import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmod,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFilePromise = promisify(execFile);
const repoRoot = path.resolve(new URL("..", import.meta.url).pathname);
const bundlePath = path.join(repoRoot, "dist", "bundle.mjs");
const utilsPath = path.join(repoRoot, "dist", "utils.mjs");

test("CLI does not delete output when configuration fails to load", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "html-bundle-config-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  await mkdir(path.join(cwd, "build"));
  await writeFile(path.join(cwd, "build", "keep.txt"), "keep");
  await writeFile(
    path.join(cwd, "bundle.config.js"),
    'throw new Error("broken config");',
  );

  await assert.rejects(
    execFilePromise(process.execPath, [bundlePath], { cwd }),
    (error) => {
      assert.match(String(error.stderr), /broken config/);
      return true;
    },
  );
  assert.equal(
    await readFile(path.join(cwd, "build", "keep.txt"), "utf8"),
    "keep",
  );
});

test("CLI loads configuration from a path containing a hash", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "html-bundle-config-#-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  await mkdir(path.join(cwd, "pages"));
  await writeFile(
    path.join(cwd, "pages", "index.html"),
    "<main>Configured</main>",
  );
  await writeFile(
    path.join(cwd, "bundle.config.js"),
    'module.exports = { src: "pages", build: "output" };',
  );

  await execFilePromise(process.execPath, [bundlePath], { cwd });
  assert.equal(
    await readFile(path.join(cwd, "output", "index.html"), "utf8"),
    "<main>Configured</main>",
  );
});

test("CLI preserves and builds authored files resembling inline bundles", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "html-bundle-source-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  await mkdir(path.join(cwd, "src"));
  await writeFile(
    path.join(cwd, "src", "index.html"),
    '<script type="module">console.log("page");</script>',
  );
  const authored = path.join(cwd, "src", "index-bundle-0.tsx");
  await writeFile(authored, 'console.log("authored");');

  await execFilePromise(process.execPath, [bundlePath], { cwd });
  assert.equal(await readFile(authored, "utf8"), 'console.log("authored");');
  assert.match(
    await readFile(path.join(cwd, "build", "index-bundle-0.js"), "utf8"),
    /authored/,
  );
});

test("CLI cleans up prepared scripts if a later CSS file fails", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "html-bundle-cleanup-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const source = path.join(cwd, "src");
  await mkdir(path.join(source, "styles"), { recursive: true });
  await writeFile(
    path.join(source, "index.html"),
    '<script type="module">console.log("page");</script>',
  );
  await writeFile(
    path.join(source, "styles", "broken.css"),
    "main { color: red;",
  );

  await assert.rejects(
    execFilePromise(process.execPath, [bundlePath], { cwd }),
    (error) => {
      assert.match(String(error.stderr), /Unclosed block/);
      return true;
    },
  );
  assert.deepEqual((await readdir(source)).sort(), ["index.html", "styles"]);
});

test("CLI preserves multiline template literals in emitted HTML", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "html-bundle-literal-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  await mkdir(path.join(cwd, "src"));
  await writeFile(
    path.join(cwd, "src", "index.html"),
    '<script type="module">globalThis.value = `first\n  second`;</script>',
  );

  await execFilePromise(process.execPath, [bundlePath], { cwd });
  const html = await readFile(path.join(cwd, "build", "index.html"), "utf8");
  assert.ok(html.includes("`first\n  second`"));
});

test("CLI builds HTML, CSS, JS, and static files", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "html-bundle-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));

  await mkdir(path.join(cwd, "src", "assets"), { recursive: true });
  await writeFile(
    path.join(cwd, "src", "index.html"),
    `<!DOCTYPE html>
<html lang="en">
  <head>
    <title>Fixture</title>
    <link rel="stylesheet" href="./styles.css">
    <style>
      main { color: red; }
    </style>
    <script type="module" src="./app.js"></script>
    <script type="module">
      const value: string = "inline";
      window.inlineResult = value;
    </script>
  </head>
  <body>
    <main>Fixture</main>
  </body>
</html>`,
  );
  await writeFile(
    path.join(cwd, "src", "styles.css"),
    "body { margin: 0; color: #ff0000; }",
  );
  await writeFile(
    path.join(cwd, "src", "app.ts"),
    `const message: string = "external";
document.body.dataset.external = message;`,
  );
  await writeFile(path.join(cwd, "src", "assets", "note.txt"), "static");

  await execFilePromise(process.execPath, [bundlePath], { cwd });

  const html = await readFile(path.join(cwd, "build", "index.html"), "utf8");
  const css = await readFile(path.join(cwd, "build", "styles.css"), "utf8");
  const js = await readFile(path.join(cwd, "build", "app.js"), "utf8");
  const copied = await readFile(
    path.join(cwd, "build", "assets", "note.txt"),
    "utf8",
  );

  assert.match(html, /main\{color:red\}/);
  assert.match(html, /inlineResult/);
  assert.match(html, /inline/);
  assert.doesNotMatch(html, /value: string/);
  assert.equal(css, "body{margin:0;color:red}");
  assert.match(js, /external/);
  assert.equal(copied, "static");

  await assert.rejects(
    readFile(path.join(cwd, "src", "index-bundle-1.tsx"), "utf8"),
    { code: "ENOENT" },
  );
});

test("CLI collects license texts and notices from bundled dependencies", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "html-bundle-licenses-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  await mkdir(path.join(cwd, "src"), { recursive: true });
  await writeFile(
    path.join(cwd, "package.json"),
    JSON.stringify({ type: "module" }),
  );
  await writeFile(
    path.join(cwd, "bundle.config.js"),
    "export default { licenseNotices: false };",
  );
  for (const name of ["@fixture/used", "transitive", "unused"]) {
    const directory = path.join(cwd, "node_modules", name);
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, "package.json"),
      JSON.stringify({
        name,
        version: "1.0.0",
        license: "MIT",
        main: "index.js",
        type: "module",
      }),
    );
    await writeFile(
      path.join(directory, "LICENSE"),
      `Full permission text for ${name}`,
    );
    await writeFile(
      path.join(directory, "index.js"),
      name === "@fixture/used"
        ? 'export { value } from "transitive";'
        : 'export const value = "fixture";',
    );
  }
  await writeFile(
    path.join(cwd, "node_modules", "transitive", "NOTICE.txt"),
    "Original attribution",
  );
  await writeFile(
    path.join(cwd, "src", "index.html"),
    '<script type="module">import { value } from "@fixture/used"; console.log(value);</script>',
  );
  await writeFile(
    path.join(cwd, "src", "app.ts"),
    'import { value } from "@fixture/used"; console.log(value);',
  );
  await execFilePromise(process.execPath, [bundlePath, "--licenseNotices"], {
    cwd,
  });
  const notices = await readFile(
    path.join(cwd, "build", "THIRD-PARTY-NOTICES.txt"),
    "utf8",
  );
  assert.match(notices, /Full permission text for @fixture\/used/);
  assert.match(notices, /Full permission text for transitive/);
  assert.match(notices, /Original attribution/);
  assert.doesNotMatch(notices, /unused/);
  assert.equal(
    notices.match(/Full permission text for @fixture\/used/g).length,
    1,
  );
  await writeFile(
    path.join(cwd, "src", "index.html"),
    "<main>No dependencies</main>",
  );
  await writeFile(path.join(cwd, "src", "app.ts"), 'console.log("local");');
  await execFilePromise(process.execPath, [bundlePath, "--licenseNotices"], {
    cwd,
  });
  const rebuilt = await readFile(
    path.join(cwd, "build", "THIRD-PARTY-NOTICES.txt"),
    "utf8",
  );
  assert.doesNotMatch(rebuilt, /Full permission text|Original attribution/);
});

test("CLI collects reported CSS licenses and warns about missing license files", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "html-bundle-css-licenses-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const cssDirectory = path.join(cwd, "node_modules", "fixture-css");
  const missingDirectory = path.join(cwd, "node_modules", "fixture-missing");
  await mkdir(path.join(cwd, "src"), { recursive: true });
  await mkdir(cssDirectory, { recursive: true });
  await mkdir(missingDirectory, { recursive: true });
  await writeFile(
    path.join(cwd, "package.json"),
    JSON.stringify({ type: "module" }),
  );
  await writeFile(
    path.join(cssDirectory, "package.json"),
    JSON.stringify({ name: "fixture-css", version: "1.0.0", license: "MIT" }),
  );
  await writeFile(
    path.join(cssDirectory, "LICENCE.txt"),
    "Complete CSS permission text",
  );
  await writeFile(
    path.join(cssDirectory, "styles.css"),
    "main { color: red; }",
  );
  await writeFile(
    path.join(missingDirectory, "package.json"),
    JSON.stringify({
      name: "fixture-missing",
      version: "1.0.0",
      license: "ISC",
      main: "index.js",
    }),
  );
  await writeFile(
    path.join(missingDirectory, "index.js"),
    'console.log("missing license");',
  );
  await writeFile(
    path.join(cwd, "postcss.config.js"),
    `export default { plugins: [{
    postcssPlugin: "fixture-dependency",
    Once(root, { result }) {
      result.messages.push({ type: "dependency", plugin: "fixture-dependency", file: ${JSON.stringify(
        path.join(cssDirectory, "styles.css"),
      )} });
    },
  }] };`,
  );
  await writeFile(
    path.join(cwd, "src", "index.html"),
    '<style>main { color: red; }</style><script type="module">import "fixture-missing";</script>',
  );
  for (const config of [undefined, false]) {
    if (config === false) {
      await writeFile(
        path.join(cwd, "bundle.config.js"),
        "export default { licenseNotices: false };",
      );
    }
    const disabled = await execFilePromise(process.execPath, [bundlePath], {
      cwd,
    });
    assert.doesNotMatch(disabled.stderr, /No root license file found/);
    await assert.rejects(
      readFile(path.join(cwd, "build", "THIRD-PARTY-NOTICES.txt")),
      { code: "ENOENT" },
    );
  }
  await writeFile(
    path.join(cwd, "bundle.config.js"),
    "export default { licenseNotices: true };",
  );
  const result = await execFilePromise(process.execPath, [bundlePath], { cwd });
  const notices = await readFile(
    path.join(cwd, "build", "THIRD-PARTY-NOTICES.txt"),
    "utf8",
  );
  assert.match(notices, /Complete CSS permission text/);
  assert.match(notices, /License: ISC/);
  assert.match(
    result.stderr,
    /No root license file found for fixture-missing@1\.0\.0/,
  );
});

test("CLI fails cleanly when inline code cannot be bundled", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "html-bundle-invalid-code-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));

  await mkdir(path.join(cwd, "src"), { recursive: true });
  await writeFile(
    path.join(cwd, "src", "index.html"),
    `<!DOCTYPE html>
<html lang="en">
  <head>
    <title>Invalid code</title>
    <script type="module">const value: = "invalid";</script>
  </head>
  <body><main>Invalid code</main></body>
</html>`,
  );

  await assert.rejects(
    execFilePromise(process.execPath, [bundlePath], { cwd }),
    (error) => {
      assert.match(String(error.stderr), /Unexpected "="/);
      return true;
    },
  );

  const srcEntries = await readdir(path.join(cwd, "src"));
  assert.ok(
    !srcEntries.some((entry) => /-bundle-\d+-[0-9a-f-]{36}\.tsx$/.test(entry)),
  );
});

test("CLI does not pass unresolved local imports to npm", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "html-bundle-local-import-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));

  const binDirectory = path.join(cwd, "bin");
  const npmMarker = path.join(cwd, "npm-was-called");
  await mkdir(path.join(cwd, "src"), { recursive: true });
  await mkdir(binDirectory);
  await writeFile(
    path.join(cwd, "src", "index.html"),
    `<!DOCTYPE html><html><head><title>Missing local import</title><script type="module">import "./missing.js";</script></head><body></body></html>`,
  );

  const fakeNpm = path.join(
    binDirectory,
    process.platform === "win32" ? "npm.cmd" : "npm",
  );
  await writeFile(
    fakeNpm,
    process.platform === "win32"
      ? `@echo called>"%NPM_MARKER%"\r\n@exit /b 1\r\n`
      : `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(process.env.NPM_MARKER, "called");\nprocess.exit(1);\n`,
  );
  if (process.platform !== "win32") await chmod(fakeNpm, 0o755);

  await assert.rejects(
    execFilePromise(process.execPath, [bundlePath], {
      cwd,
      env: {
        ...process.env,
        PATH: `${binDirectory}${path.delimiter}${process.env.PATH}`,
        NPM_MARKER: npmMarker,
      },
    }),
    (error) => {
      assert.match(String(error.stderr), /Could not resolve/);
      return true;
    },
  );
  await assert.rejects(readFile(npmMarker, "utf8"), { code: "ENOENT" });
});

test("CLI fails on inline PostCSS failures", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "html-bundle-postcss-error-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));

  await mkdir(path.join(cwd, "src"), { recursive: true });
  await writeFile(
    path.join(cwd, "package.json"),
    JSON.stringify({ type: "module" }),
  );
  await writeFile(
    path.join(cwd, "postcss.config.js"),
    `export default {
  plugins: [{
    postcssPlugin: "fixture-error",
    Once() { throw new Error("INLINE_CSS_FAILURE"); },
  }],
};\n`,
  );
  await writeFile(
    path.join(cwd, "src", "index.html"),
    `<!DOCTYPE html><html><head><title>CSS error</title><style>main { color: red; }</style></head><body><main>CSS error</main></body></html>`,
  );

  await assert.rejects(
    execFilePromise(process.execPath, [bundlePath], { cwd }),
    (error) => {
      assert.match(String(error.stderr), /INLINE_CSS_FAILURE/);
      assert.doesNotMatch(String(error.stderr), /err is not defined|undefined/);
      return true;
    },
  );
});

test("addHMRCode injects stable HMR wiring", async () => {
  const { addHMRCode } = await import(pathToFileURL(utilsPath).href);

  const fullDocument = addHMRCode(
    "<!DOCTYPE html><html><head><title>Fixture</title></head><body><main>Hi</main></body></html>",
    "src/index.html",
  );
  const fragment = addHMRCode("<main>Hi</main>", "src/fragment.html");

  assert.match(fullDocument, /<script type="module" data-hmr-client="[^\"]+">/);
  assert.match(fullDocument, /new EventSource\("\/hmr"\)/);
  // Single shared hub + public opt-in API replace the old per-page globals.
  assert.match(fullDocument, /window\.__htmlBundleHMR/);
  assert.match(fullDocument, /window\.htmlBundleHMR = \{/);
  assert.match(fullDocument, /hub\.register\(FILE, ID/);
  assert.match(fullDocument, /"pagehide"/);
  assert.match(fullDocument, /\.close\(\)/);
  assert.match(fullDocument, /data-hmr="[^"]+"/);
  assert.match(fullDocument, /function patchDocument\(/);
  assert.match(fullDocument, /function patchScript\(/);
  // Single-root fragments must be normalised (hydro-js returns the element, not
  // a DocumentFragment) so patching targets the right nodes.
  assert.match(fullDocument, /Node\.DOCUMENT_FRAGMENT_NODE/);
  // tsc formats the tagged template with a space (`html `...``), so allow it.
  assert.match(fullDocument, /html\s*`\$\{htmlText\}`/);
  assert.doesNotMatch(fullDocument, /document\.head\.remove\(\)/);
  assert.doesNotMatch(fullDocument, /DOMParser/);
  // The client is injected first in <head> so it runs before the page's own
  // scripts (needed for window.htmlBundleHMR.dispose()/data on initial load).
  assert.ok(
    fullDocument.indexOf("<head>") <
      fullDocument.indexOf('<script type="module" data-hmr-client='),
  );

  assert.match(fragment, /<main data-hmr="[^"]+">Hi<\/main>/);
  assert.match(fragment, /new EventSource\("\/hmr"\)/);
  assert.match(fragment, /hub\.register\(FILE, ID/);
});

test("addHMRCode injects fragment client before fragment scripts", async () => {
  const { addHMRCode } = await import(pathToFileURL(utilsPath).href);

  const fragment = addHMRCode(
    '<script type="module">window.htmlBundleHMR.dispose(() => {});</script><main>Hi</main>',
    "src/scripted-fragment.html",
  );

  assert.ok(
    fragment.indexOf("data-hmr-client") <
      fragment.indexOf("window.htmlBundleHMR.dispose"),
  );
});

test("addHMRCode injects full-document client after base and before scripts", async () => {
  const { addHMRCode } = await import(pathToFileURL(utilsPath).href);

  const html = addHMRCode(
    '<!DOCTYPE html><html><head><base href="/"><script type="module">window.started = true;</script></head><body><main>Hi</main></body></html>',
    "src/index.html",
  );

  assert.ok(html.indexOf('<base href="/">') < html.indexOf("data-hmr-client"));
  assert.ok(html.indexOf("data-hmr-client") < html.indexOf("window.started"));
});

test("HMR full-document detection survives template-literal escaping", async () => {
  const { addHMRCode } = await import(pathToFileURL(utilsPath).href);

  const doc = addHMRCode(
    "<!DOCTYPE html><html><head></head><body>x</body></html>",
    "src/detect.html",
  );
  const code = doc.match(/data-hmr-client="[^"]+">([\s\S]*?)<\/script>/)[1];
  const start = code.indexOf("function isFullDocument");
  const end = code.indexOf("function parseHTML");
  const fnText = code.slice(start, end);
  const isFullDocument = new Function(`${fnText}\n return isFullDocument;`)();

  // Real payloads emitted by the server (parse5 + html-minifier-terser).
  assert.equal(
    isFullDocument("<!DOCTYPE html><html><body></body></html>"),
    true,
  );
  assert.equal(
    isFullDocument("<!doctype html><html><body></body></html>"),
    true,
  );
  assert.equal(isFullDocument('<html lang="en"><body></body></html>'), true);
  // Fragments must still take the fragment path.
  assert.equal(isFullDocument("<main>fragment</main>"), false);
});

test("getBuildPath maps src paths into the build directory", async () => {
  const { getBuildPath } = await import(pathToFileURL(utilsPath).href);

  assert.equal(getBuildPath("src/index.html"), "build/index.html");
  assert.equal(
    getBuildPath("src/nested/deep/app.ts"),
    "build/nested/deep/app.ts",
  );
});

test("addHMRCode ids are stable per file and unique across files", async () => {
  const { addHMRCode } = await import(pathToFileURL(utilsPath).href);

  const idOf = (html) => html.match(/data-hmr="([^"]+)"/)?.[1];

  const first = addHMRCode("<main>Hi</main>", "src/stable.html");
  const second = addHMRCode("<main>Hi</main>", "src/stable.html");
  const other = addHMRCode("<main>Hi</main>", "src/other.html");

  assert.equal(idOf(first), idOf(second));
  assert.notEqual(idOf(first), idOf(other));
});

test("addHMRCode tags every fragment root node with the same id", async () => {
  const { addHMRCode } = await import(pathToFileURL(utilsPath).href);

  const fragment = addHMRCode(
    "<main>Hi</main><section>Yo</section>",
    "src/multi.html",
  );
  const mainId = fragment.match(/<main data-hmr="([^"]+)">Hi<\/main>/)?.[1];
  const sectionId = fragment.match(
    /<section data-hmr="([^"]+)">Yo<\/section>/,
  )?.[1];

  assert.ok(mainId);
  assert.equal(mainId, sectionId);
});

test("CLI keeps importmap and JSON-LD scripts and cleans generated bundles", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "html-bundle-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));

  await mkdir(path.join(cwd, "src"), { recursive: true });
  await writeFile(
    path.join(cwd, "src", "app.ts"),
    `export const x: number = 1;`,
  );
  await writeFile(
    path.join(cwd, "src", "index.html"),
    `<!DOCTYPE html>
<html lang="en">
  <head>
    <title>Fixture</title>
    <script type="importmap">{ "imports": { "app": "./app.js" } }</script>
    <script type="application/ld+json">{ "@context": "https://schema.org", "@type": "WebSite" }</script>
    <script type="module">globalThis.__real__ = true;</script>
  </head>
  <body>
    <main>Hi</main>
  </body>
</html>`,
  );

  await execFilePromise(process.execPath, [bundlePath], { cwd });

  const html = await readFile(path.join(cwd, "build", "index.html"), "utf8");

  assert.match(html, /type="importmap"/);
  assert.match(html, /"imports"/);
  assert.match(html, /application\/ld\+json/);
  assert.match(html, /schema\.org/);
  assert.match(html, /__real__/);

  const srcEntries = await readdir(path.join(cwd, "src"), { recursive: true });
  const buildEntries = await readdir(path.join(cwd, "build"), {
    recursive: true,
  });
  assert.ok(
    !srcEntries.some((e) => /-bundle-\d+-[0-9a-f-]{36}\.tsx$/.test(String(e))),
  );
  assert.ok(
    !buildEntries.some((e) => /-bundle-\d+-[0-9a-f-]{36}\.js$/.test(String(e))),
  );
});

test("CLI honors a custom bundle.config.js src and build directories", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "html-bundle-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));

  await mkdir(path.join(cwd, "source"), { recursive: true });
  await writeFile(
    path.join(cwd, "package.json"),
    JSON.stringify({ type: "module" }),
  );
  await writeFile(
    path.join(cwd, "bundle.config.js"),
    `export default { src: "source", build: "out" };`,
  );
  await writeFile(
    path.join(cwd, "source", "index.html"),
    `<!DOCTYPE html><html lang="en"><head><title>T</title><style>main { color: red; }</style></head><body><main>Hi</main></body></html>`,
  );
  await writeFile(
    path.join(cwd, "source", "styles.css"),
    "body { margin: 0; color: #ff0000; }",
  );

  await execFilePromise(process.execPath, [bundlePath], { cwd });

  const html = await readFile(path.join(cwd, "out", "index.html"), "utf8");
  const css = await readFile(path.join(cwd, "out", "styles.css"), "utf8");

  assert.match(html, /main\{color:red\}/);
  assert.equal(css, "body{margin:0;color:red}");
  await assert.rejects(
    readFile(path.join(cwd, "build", "index.html"), "utf8"),
    { code: "ENOENT" },
  );
});

test("CLI removes development-only process.env.NODE_ENV branches in production", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "html-bundle-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));

  await mkdir(path.join(cwd, "src"), { recursive: true });
  await writeFile(
    path.join(cwd, "src", "index.html"),
    `<!DOCTYPE html>
<html lang="en">
  <head>
    <title>Fixture</title>
    <script type="module">
      if (process.env.NODE_ENV !== "production") {
        window.__devOnly = "dev-only-hmr-hook";
      }
      window.__env = process.env.NODE_ENV;
    </script>
  </head>
  <body><main>Hi</main></body>
</html>`,
  );

  await execFilePromise(process.execPath, [bundlePath], { cwd });

  const html = await readFile(path.join(cwd, "build", "index.html"), "utf8");
  assert.doesNotMatch(html, /dev-only-hmr-hook/);
  assert.doesNotMatch(html, /__devOnly/);
  assert.match(html, /production/);
});

async function createTerserFixture(t, config, files = {
  "src/index.js": `import "./theme.css";
let debug = false;
export function label(value) {
  return debug ? "DEBUG_BRANCH_MARKER" + value : value;
}
console.log(label("ok"));
`,
  "src/index.html":
    '<script type="module">let debug = false; console.log(debug ? "INLINE_MARKER" : "inline-ok");</script>',
  "src/theme.css": "body { color: #ff0000; margin: 0px; }",
}) {
  const cwd = await mkdtemp(path.join(tmpdir(), "html-bundle-terser-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  await mkdir(path.join(cwd, "src"));
  await writeFile(
    path.join(cwd, "package.json"),
    JSON.stringify({ type: "module" }),
  );
  for (const [file, contents] of Object.entries(files)) {
    await writeFile(path.join(cwd, file), contents);
  }
  await writeFile(
    path.join(cwd, "bundle.config.js"),
    `export default ${JSON.stringify(config)};`,
  );
  return cwd;
}

test("CLI minifies with terser instead of esbuild when configured", async (t) => {
  const plain = await createTerserFixture(t, {});
  const withTerser = await createTerserFixture(t, { terser: true });
  for (const cwd of [plain, withTerser]) {
    await execFilePromise(process.execPath, [bundlePath], { cwd });
  }
  const read = (cwd, file) => readFile(path.join(cwd, "build", file), "utf8");

  // esbuild keeps branches guarded by a never-assigned `let`; terser folds them
  assert.match(await read(plain, "index.js"), /DEBUG_BRANCH_MARKER/);
  assert.match(await read(plain, "index.html"), /INLINE_MARKER/);
  assert.doesNotMatch(await read(withTerser, "index.js"), /DEBUG_BRANCH_MARKER/);
  assert.doesNotMatch(await read(withTerser, "index.html"), /INLINE_MARKER/);
  assert.match(await read(withTerser, "index.html"), /inline-ok/);
  assert.equal(await read(withTerser, "index.css"), await read(plain, "index.css"));

  const run = async (cwd) =>
    (
      await execFilePromise(process.execPath, [
        path.join(cwd, "build", "index.js"),
      ])
    ).stdout;
  assert.equal(await run(withTerser), "ok\n");
  assert.equal(await run(withTerser), await run(plain));
});

test("CLI keeps esbuild banner and footer verbatim when terser is enabled", async (t) => {
  const esbuild = {
    banner: { js: "/* BANNER_MARKER */", css: "/* CSS_BANNER */" },
    footer: { js: "/* FOOTER_MARKER */", css: "/* CSS_FOOTER */" },
  };
  const files = {
    "src/index.js": `#!/usr/bin/env node
import "./theme.css";
let debug = false;
console.log(debug ? "DEBUG_BRANCH_MARKER" : "ok");
`,
    "src/theme.css": "body { color: #ff0000; margin: 0px; }",
  };
  const plain = await createTerserFixture(t, { esbuild }, files);
  const withTerser = await createTerserFixture(t, { terser: true, esbuild }, files);
  for (const cwd of [plain, withTerser]) {
    await execFilePromise(process.execPath, [bundlePath], { cwd });
  }
  const read = (cwd, file) => readFile(path.join(cwd, "build", file), "utf8");

  const code = await read(withTerser, "index.js");
  assert.ok(code.startsWith("#!/usr/bin/env node\n/* BANNER_MARKER */\n"));
  assert.ok(code.endsWith("\n/* FOOTER_MARKER */\n"));
  assert.doesNotMatch(code, /DEBUG_BRANCH_MARKER/);
  assert.equal(await read(withTerser, "index.css"), await read(plain, "index.css"));
  const { stdout } = await execFilePromise(process.execPath, [
    path.join(withTerser, "build", "index.js"),
  ]);
  assert.equal(stdout, "ok\n");
});

test("CLI skips terser when the JavaScript banner or footer contains code", async (t) => {
  const files = {
    "src/index.js": 'let debug = false;\nif (debug) console.log("debug");\nconsole.log("always");\n',
  };
  for (const esbuild of [
    // the banner's `if` guards whichever statement the minifier emits first
    { banner: { js: "if (globalThis.enabled)" } },
    { banner: { js: "/* comment */" }, footer: { js: '(function () { console.log("footer"); })();' } },
  ]) {
    const plain = await createTerserFixture(t, { esbuild }, files);
    const withTerser = await createTerserFixture(t, { terser: true, esbuild }, files);
    await execFilePromise(process.execPath, [bundlePath], { cwd: plain });
    const { stderr } = await execFilePromise(process.execPath, [bundlePath], {
      cwd: withTerser,
    });

    assert.match(
      stderr,
      /terser is skipped because esbuild\.banner\.js or esbuild\.footer\.js contains code/,
    );
    const read = (cwd) => readFile(path.join(cwd, "build", "index.js"), "utf8");
    assert.equal(await read(withTerser), await read(plain));
  }
});

test("CLI leaves literal hash placeholders in banners and footers alone", async (t) => {
  const placeholder = "/* __html_bundle_hash_0_ */";
  const cwd = await createTerserFixture(
    t,
    {
      terser: true,
      esbuild: {
        banner: { js: placeholder, css: placeholder },
        footer: { js: placeholder, css: placeholder },
      },
    },
    {
      "src/s.js": "export const shared = () => 'shared';",
      "src/a.js": 'import "./theme.css"; import { shared } from "./s.js"; export const a = () => "a-" + shared();',
      "src/b.js": 'import { shared } from "./s.js"; export const b = () => "b-" + shared();',
      "src/theme.css": "body { margin: 0px; }",
    },
  );
  await execFilePromise(process.execPath, [bundlePath], { cwd });

  const build = path.join(cwd, "build");
  assert.ok((await readdir(build)).some((file) => /^chunk-/.test(file)));
  for (const file of ["a.js", "s.js", "a.css"]) {
    const text = await readFile(path.join(build, file), "utf8");
    assert.ok(text.startsWith(`${placeholder}\n`), file);
    assert.ok(text.endsWith(`\n${placeholder}\n`), file);
  }
});

test("CLI disables all esbuild JavaScript minification when terser is enabled", async (t) => {
  const cwd = await createTerserFixture(t, {
    terser: { compress: false, mangle: false },
    esbuild: {
      minify: true,
      minifyIdentifiers: true,
      minifySyntax: true,
      minifyWhitespace: true,
    },
  }, {
    "src/index.js": `export function keepName(descriptiveParameter) {
      if (descriptiveParameter) return true;
      return false;
    }`,
  });
  await execFilePromise(process.execPath, [bundlePath], { cwd });

  const code = await readFile(path.join(cwd, "build", "index.js"), "utf8");
  assert.match(code, /if\s*\(descriptiveParameter\)/);
});

test("CLI minifies custom JavaScript outputs without touching copied assets", async (t) => {
  const worker = 'var appMode = "legacy";\n';
  const cwd = await createTerserFixture(t, {
    terser: true,
    esbuild: {
      loader: { ".js": "file" },
      outExtension: { ".js": ".custom" },
    },
  }, {
    "worker.js": worker,
    "src/index.ts": `import worker from "../worker.js";
      let debug = false;
      console.log(worker, debug ? "DEBUG_BRANCH_MARKER" : "ok");`,
  });
  await execFilePromise(process.execPath, [bundlePath], { cwd });

  const build = path.join(cwd, "build");
  const code = await readFile(path.join(build, "index.custom"), "utf8");
  assert.doesNotMatch(code, /DEBUG_BRANCH_MARKER/);
  const asset = (await readdir(build)).find((file) => /^worker-.*\.js$/.test(file));
  assert.ok(asset);
  assert.ok(code.includes(asset));
  assert.equal(await readFile(path.join(build, asset), "utf8"), worker);
});

test("CLI hashes final terser contents and updates split entry links", async (t) => {
  const config = (value) => ({
    terser: { compress: { global_defs: { BUILD_VALUE: value } } },
    esbuild: {
      entryNames: "[name]-[hash]",
      chunkNames: "chunks/[hash]/shared",
    },
  });
  const entry = 'import { message } from "../shared.js"; console.log(message());';
  const cwd = await createTerserFixture(t, config("first"), {
    "shared.js": "export function message() { return BUILD_VALUE; }",
    "src/index.js": entry,
    "src/other.js": entry,
  });
  const build = path.join(cwd, "build");
  const run = async (value) => {
    await execFilePromise(process.execPath, [bundlePath], { cwd });
    const files = (await readdir(build, { recursive: true })).sort();
    const main = files.find((file) => /^index-.*\.js$/.test(file));
    const shared = files.find((file) => file.endsWith("shared.js"));
    assert.ok(main);
    assert.ok(shared);
    const { stdout } = await execFilePromise(process.execPath, [path.join(build, main)]);
    assert.equal(stdout, `${value}\n`);
    return { main, shared };
  };

  const first = await run("first");
  assert.deepEqual(await run("first"), first);
  await writeFile(
    path.join(cwd, "bundle.config.js"),
    `export default ${JSON.stringify(config("second"))};`,
  );
  const second = await run("second");
  assert.notEqual(second.main, first.main);
  assert.notEqual(second.shared, first.shared);
});

test("CLI fails instead of emitting incomplete terser output", async (t) => {
  for (const [terser, expected] of [
    [{ sourceMap: { url: "index.js.map" } }, /Use esbuild\.sourcemap instead/],
    [{ format: { code: false } }, /terser did not return JavaScript code/],
  ]) {
    const cwd = await createTerserFixture(t, { terser });
    await assert.rejects(execFilePromise(process.execPath, [bundlePath], { cwd }), (error) => {
      assert.match(error.stderr, expected);
      return true;
    });
    await assert.rejects(readFile(path.join(cwd, "build", "index.js")), { code: "ENOENT" });
  }
});

test("CLI skips terser and keeps esbuild minification when source maps are requested", async (t) => {
  const cwd = await createTerserFixture(t, {
    terser: true,
    esbuild: { sourcemap: true },
  });
  const { stderr } = await execFilePromise(process.execPath, [bundlePath], {
    cwd,
  });

  assert.match(stderr, /terser is skipped because esbuild\.sourcemap is set/);
  const code = await readFile(path.join(cwd, "build", "index.js"), "utf8");
  assert.match(code, /DEBUG_BRANCH_MARKER/);
  assert.match(code, /sourceMappingURL=index\.js\.map/);
  await readFile(path.join(cwd, "build", "index.js.map"), "utf8");
});

test("getTerserOptions keeps reduce_funcs off and follows the esbuild format", async () => {
  const { getTerserOptions } = await import(
    pathToFileURL(path.join(repoRoot, "dist", "terser.mjs")).href
  );

  assert.deepEqual(getTerserOptions(true), {
    module: true,
    compress: { passes: 3, reduce_funcs: false },
  });
  assert.deepEqual(getTerserOptions({ compress: { passes: 1 } }).compress, {
    passes: 1,
    reduce_funcs: false,
  });
  assert.equal(getTerserOptions({ compress: false }).compress, false);
  assert.equal(getTerserOptions(true, "iife").module, false);
});

test("CLI limits concurrent handler processes and waits for them", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "html-bundle-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));

  await mkdir(path.join(cwd, "src", "assets"), { recursive: true });
  await writeFile(
    path.join(cwd, "src", "index.html"),
    `<!DOCTYPE html><html lang="en"><head><title>Fixture</title></head><body><main>Hi</main></body></html>`,
  );

  for (let index = 0; index < 5; index++) {
    await writeFile(
      path.join(cwd, "src", "assets", `image-${index}.raw`),
      `image ${index}`,
    );
  }

  await writeFile(
    path.join(cwd, "handler.mjs"),
    `import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const file = process.argv[2];
const name = path.basename(file);
const start = Date.now();
await new Promise((resolve) => setTimeout(resolve, 120));
const end = Date.now();

await mkdir(path.join(process.cwd(), "build", "assets"), { recursive: true });
await writeFile(
  path.join(process.cwd(), "build", "assets", name),
  await readFile(file),
);
await writeFile(
  path.join(process.cwd(), "build", name + ".json"),
  JSON.stringify({ name, start, end }),
);
`,
  );

  await execFilePromise(
    process.execPath,
    [bundlePath, "--handler", "handler.mjs", "--handlerConcurrency", "2"],
    { cwd },
  );

  const records = [];
  for (let index = 0; index < 5; index++) {
    const name = `image-${index}.raw`;
    const output = await readFile(
      path.join(cwd, "build", "assets", name),
      "utf8",
    );
    records.push(
      JSON.parse(
        await readFile(path.join(cwd, "build", name + ".json"), "utf8"),
      ),
    );
    assert.equal(output, `image ${index}`);
  }

  const events = records
    .flatMap(({ start, end }) => [
      { time: start, delta: 1 },
      { time: end, delta: -1 },
    ])
    .sort((a, b) => a.time - b.time || a.delta - b.delta);
  let active = 0;
  let maxActive = 0;
  for (const event of events) {
    active += event.delta;
    maxActive = Math.max(maxActive, active);
  }

  assert.ok(maxActive <= 2, `expected max concurrency <= 2, got ${maxActive}`);
});
