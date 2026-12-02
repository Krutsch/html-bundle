import { readFile, rm, writeFile } from "fs/promises";
import { randomUUID } from "crypto";
import type { Node, TextNode } from "@web/parse5-utils";
import { parse, parseFragment, serialize } from "parse5";
import {
  createScript,
  findElement,
  findElements,
  getTagName,
} from "@web/parse5-utils";

const hmrIds = new Map<string, string>();

let hmrClientTemplate = "";
try {
  hmrClientTemplate = await readFile(
    new URL("./hmr-client.js", import.meta.url),
    "utf-8",
  );
} catch {
  // The template is optional outside a compiled package, such as type checks.
}

export type ParsedHTML = ReturnType<typeof parse | typeof parseFragment>;

type InlineScript = {
  index: number;
  node: TextNode;
  sourceFile: string;
};

export type HTMLTransformerOptions = {
  src: string;
  build: string;
  hmr: boolean;
};

export class HTMLFileTransformation {
  readonly file: string;
  readonly DOM: ParsedHTML;
  readonly scripts: readonly InlineScript[];

  constructor(file: string, DOM: ParsedHTML, scripts: InlineScript[]) {
    this.file = file;
    this.DOM = DOM;
    this.scripts = scripts;
  }

  getInlineStyles(): TextNode[] {
    return findElements(this.DOM as Node, (e) => getTagName(e) === "style").map(
      (style) => style.childNodes[0] as TextNode,
    );
  }

  async applyBundledScripts(buildFile: string): Promise<void> {
    for (const { node, sourceFile } of this.scripts) {
      const suffix = sourceFile.slice(this.file.length - ".html".length);
      const buildInlineScript = buildFile.replace(
        /\.html$/,
        suffix.replace(/\.tsx$/, ".js"),
      );

      try {
        const scriptContent = await readFile(buildInlineScript, {
          encoding: "utf-8",
        });
        await rm(buildInlineScript);
        node.value = scriptContent;
      } catch {
        // esbuild may not emit a file after a recoverable transformation error.
      }
    }
  }

  serialize(): string {
    return serialize(this.DOM as any);
  }
}

export class HTMLTransformer {
  private readonly files = new Map<string, HTMLFileTransformation>();
  private readonly generatedFilesSet = new Set<string>();
  private readonly removedFilesSet = new Set<string>();

  constructor(private readonly options: HTMLTransformerOptions) {}

  async prepare(file: string): Promise<HTMLFileTransformation> {
    const previous = this.files.get(file);
    let fileText = await readFile(file, { encoding: "utf-8" });
    let DOM = parseHTML(fileText);

    if (this.options.hmr) {
      fileText = addHMRCode(fileText, file, DOM, this.options.src);
      DOM = parseHTML(fileText);
    }

    const scripts = findElements(DOM as Node, (e) => getTagName(e) === "script")
      .map((script, index) => {
        const scriptTextNode = script.childNodes[0] as TextNode;
        const isReferencedScript = script.attrs.find(
          (a: { name: string }) => a.name === "src",
        );
        const type = script.attrs.find(
          (a: { name: string }) => a.name === "type",
        );
        const scriptContent = scriptTextNode?.value;
        const scriptType = type?.value?.split(";", 1)[0].trim().toLowerCase();
        const executable =
          !scriptType ||
          scriptType === "module" ||
          scriptType === "text/javascript" ||
          scriptType === "application/javascript" ||
          scriptType === "application/ecmascript" ||
          scriptType === "text/ecmascript";

        if (!scriptContent || isReferencedScript || !executable) {
          return undefined;
        }

        const sourceFile =
          previous?.scripts.find((entry) => entry.index === index)
            ?.sourceFile ||
          file.replace(/\.html$/, `-bundle-${index}-${randomUUID()}.tsx`);
        return { index, node: scriptTextNode, sourceFile };
      })
      .filter((script): script is InlineScript => script !== undefined);

    const currentFiles = new Set(scripts.map(({ sourceFile }) => sourceFile));
    const staleFiles =
      previous?.scripts
        .map(({ sourceFile }) => sourceFile)
        .filter((sourceFile) => !currentFiles.has(sourceFile)) || [];
    await Promise.all(
      staleFiles.map((sourceFile) => this.removeGeneratedFile(sourceFile)),
    );

    for (const { sourceFile, node } of scripts) {
      if (this.generatedFilesSet.has(sourceFile)) {
        await writeFile(sourceFile, node.value);
      } else {
        await writeFile(sourceFile, node.value, { flag: "wx" });
        this.generatedFilesSet.add(sourceFile);
      }
    }

    const transformation = new HTMLFileTransformation(file, DOM, scripts);
    this.files.set(file, transformation);
    return transformation;
  }

  get(file: string): HTMLFileTransformation | undefined {
    return this.files.get(file);
  }

  generatedFiles(): string[] {
    return Array.from(this.generatedFilesSet);
  }

  takeRemovedFiles(): string[] {
    const files = Array.from(this.removedFilesSet);
    this.removedFilesSet.clear();
    return files;
  }

  async remove(file: string): Promise<void> {
    const transformation = this.files.get(file);
    if (!transformation) return;

    this.files.delete(file);
    await Promise.all(
      transformation.scripts.map(({ sourceFile }) =>
        this.removeGeneratedFile(sourceFile),
      ),
    );
  }

  async cleanupGeneratedFiles(): Promise<void> {
    const files = this.generatedFiles();
    await Promise.all(files.map((file) => rm(file, { force: true })));
    this.generatedFilesSet.clear();
  }

  private async removeGeneratedFile(sourceFile: string): Promise<void> {
    const owned = this.generatedFilesSet.delete(sourceFile);
    this.removedFilesSet.add(sourceFile);

    const buildFile = this.getBuildPath(sourceFile).replace(/\.tsx$/, ".js");
    await Promise.all([
      ...(owned ? [rm(sourceFile, { force: true })] : []),
      rm(buildFile, { force: true }),
      rm(`${buildFile}.map`, { force: true }),
    ]);
  }

  private getBuildPath(file: string): string {
    return file.replace(`${this.options.src}/`, `${this.options.build}/`);
  }
}

export function addHMRCode(
  html: string,
  file: string,
  ast?: ParsedHTML,
  src = "__HMR_SRC__",
): string {
  if (!hmrIds.has(file)) hmrIds.set(file, randomText());
  const id = hmrIds.get(file)!;
  const script = createScript(
    { type: "module", "data-hmr-client": id },
    buildHMRClient(file, id, src),
  );

  let DOM: ParsedHTML;
  if (isDocumentHTML(html)) {
    DOM = ast || parse(html);
    const headNode = findElement(DOM as Node, (e) => getTagName(e) === "head");
    insertHeadClient(headNode as Node, script);
  } else {
    DOM = ast || parseFragment(html);
    prependChild(DOM as Node, script);
  }

  //@ts-ignore parse5 utility node shape is intentionally structural here.
  DOM.childNodes.forEach((node) =>
    node.attrs?.push({ name: "data-hmr", value: id }),
  );

  return serialize(DOM as any);
}

function parseHTML(html: string): ParsedHTML {
  return isDocumentHTML(html) ? parse(html) : parseFragment(html);
}

function isDocumentHTML(html: string): boolean {
  const trimmed = html.trimStart().toLowerCase();
  return trimmed.startsWith("<!doctype html") || trimmed.startsWith("<html");
}

function buildHMRClient(file: string, id: string, src: string): string {
  return hmrClientTemplate
    .replaceAll("__HMR_FILE__", file)
    .replaceAll("__HMR_ID__", id)
    .replaceAll("__HMR_SRC__", src);
}

function prependChild(parent: Node, node: unknown): void {
  (node as { parentNode?: unknown }).parentNode = parent;
  (parent as unknown as { childNodes: unknown[] }).childNodes.unshift(node);
}

function insertHeadClient(parent: Node, node: unknown): void {
  const children = (parent as unknown as { childNodes: Node[] }).childNodes;
  const lastBaseIndex = children.findLastIndex(
    (child) => getTagName(child) === "base",
  );

  (node as { parentNode?: unknown }).parentNode = parent;
  children.splice(lastBaseIndex + 1, 0, node as Node);
}

function randomText(): string {
  return Math.random().toString(32).slice(2);
}
