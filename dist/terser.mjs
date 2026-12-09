import { createHash, randomUUID } from "crypto";
import { mkdir, writeFile } from "fs/promises";
import { dirname, relative, resolve } from "path";
import esbuild from "esbuild";
import { minify } from "terser";
// Sticky, so each comment is matched once and scanning stays linear.
const trivia = /\s+|\/\*[\s\S]*?\*\/|\/\/.*/y;
function firstToken(code) {
    let index = 0;
    trivia.lastIndex = 0;
    while (trivia.test(code))
        index = trivia.lastIndex;
    return code.charAt(index);
}
// terser would invalidate source maps, and code in a JS banner/footer depends on the minifier's statement layout.
export function getTerserSkipReason({ sourcemap, banner, footer }) {
    if (sourcemap)
        return "esbuild.sourcemap is set";
    if ([banner?.js, footer?.js].some((text) => text && firstToken(text))) {
        return "esbuild.banner.js or esbuild.footer.js contains code";
    }
}
export function warnTerserSkipped(reason) {
    console.warn(`\u26A0\uFE0F  terser is skipped because ${reason}. esbuild handles minification.`);
}
// reduce_funcs (a terser default) turns hot helpers into per-call IIFEs, which can slow down runtime code.
export function getTerserOptions(option, format = "esm") {
    const options = option === true ? {} : option;
    const { compress, ...rest } = options;
    if (rest.sourceMap) {
        throw new Error("terser.sourceMap is not supported. Use esbuild.sourcemap instead.");
    }
    return {
        module: format === "esm",
        ...rest,
        compress: compress === false
            ? false
            : {
                passes: 3,
                reduce_funcs: false,
                ...(compress === true ? {} : compress),
            },
    };
}
export function buildWithTerser(buildOptions, options) {
    const tag = `__hb_${randomUUID().replaceAll("-", "")}_`;
    const markers = {
        js: `/*${tag}js*/`,
        css: `/*${tag}css*/`,
        cssEnd: `/*${tag}css-end*/\n`,
        hash: new RegExp(`${tag}[A-Z0-9]+_`, "g"),
    };
    const tagHashes = (template) => template.replaceAll("[hash]", `${tag}[hash]_`);
    let originalOptions;
    return esbuild.build({
        ...buildOptions,
        plugins: [
            {
                name: "html-bundle-publish",
                setup(build) {
                    build.onEnd(async (result) => {
                        if (originalOptions && !result.errors.length) {
                            await publishOutputs(result, originalOptions, options, markers);
                        }
                    });
                },
            },
            ...(buildOptions.plugins ?? []),
            {
                name: "html-bundle-stage",
                setup({ initialOptions }) {
                    const skipReason = getTerserSkipReason(initialOptions);
                    if (skipReason) {
                        warnTerserSkipped(skipReason);
                        return;
                    }
                    // Configure after user plugins; publish before their onEnd hooks.
                    originalOptions = { ...initialOptions };
                    Object.assign(initialOptions, {
                        write: false,
                        metafile: true,
                        minify: false,
                        minifyIdentifiers: false,
                        minifySyntax: false,
                        minifyWhitespace: false,
                        entryNames: tagHashes(initialOptions.entryNames || "[dir]/[name]"),
                        chunkNames: tagHashes(initialOptions.chunkNames || "[name]-[hash]"),
                        // Comment-only JS banner/footer are re-added verbatim after terser, like esbuild does
                        banner: { css: markers.css, js: markers.js },
                        footer: { css: markers.cssEnd.trimEnd() },
                    });
                },
            },
        ],
    });
}
// esbuild output layout: hashbang, banner, code, footer. Only comment-only JS banners/footers reach this point
// (see getTerserSkipReason); terser would drop their non-legal comments.
function withBanner(code, { banner, footer }) {
    const hashbang = code.startsWith("#!") ? code.slice(0, code.indexOf("\n") + 1) : "";
    return (hashbang +
        (banner?.js ? `${banner.js}\n` : "") +
        code.slice(hashbang.length) +
        (footer?.js ? `\n${footer.js}\n` : ""));
}
function getGeneratedCode(file, { js, css }) {
    const { buffer, byteOffset, byteLength } = file.contents;
    const bytes = Buffer.from(buffer, byteOffset, byteLength);
    const offset = bytes.subarray(0, 2).toString() === "#!" ? bytes.indexOf(10) + 1 : 0;
    const banner = bytes.subarray(offset, offset + css.length).toString();
    const kind = banner.startsWith(js)
        ? "js"
        : banner === css
            ? "css"
            : undefined;
    if (!kind)
        return;
    const tag = kind === "js" ? js : css;
    return {
        kind,
        text: bytes.toString("utf8", 0, offset) +
            bytes.toString("utf8", offset + tag.length + 1),
    };
}
async function publishOutputs(result, buildOptions, options, markers) {
    const { outputFiles, metafile } = result;
    if (!outputFiles || !metafile) {
        throw new Error("esbuild did not return staged outputs for terser.");
    }
    const cwd = buildOptions.absWorkingDir ?? process.cwd();
    const staged = outputFiles.map((file) => ({
        file,
        generated: getGeneratedCode(file, markers),
    }));
    // Banners and footers are written verbatim, so linking must not rewrite them either.
    const verbatim = [buildOptions.banner, buildOptions.footer].flatMap((text) => [
        text?.js,
        text?.css,
    ]);
    let prefix = "__html_bundle_hash_";
    while (staged.some(({ file, generated }) => file.path.includes(prefix) || generated?.text.includes(prefix)) ||
        verbatim.some((text) => text?.includes(prefix))) {
        prefix += "_";
    }
    const slots = new Map();
    for (const { file } of staged) {
        for (const [slot] of file.path.matchAll(markers.hash)) {
            if (!slots.has(slot))
                slots.set(slot, `${prefix}${slots.size}_`);
        }
    }
    const normalize = (text) => text.replace(markers.hash, (slot) => {
        const placeholder = slots.get(slot);
        if (!placeholder)
            throw new Error(`Unknown esbuild output hash: ${slot}`);
        return placeholder;
    });
    const stableSlot = new RegExp(`${prefix}\\d+_`, "g");
    const outputs = [];
    const revision = createHash("sha256");
    for (const { file, generated } of staged) {
        let text;
        if (generated) {
            const source = normalize(generated.text);
            if (generated.kind === "css") {
                const end = source.indexOf(markers.cssEnd);
                if (end === -1)
                    throw new Error(`Missing esbuild CSS footer in ${file.path}`);
                const { code } = await esbuild.transform(source.slice(0, end), {
                    loader: "css",
                    sourcefile: file.path,
                    charset: buildOptions.charset,
                    target: buildOptions.target,
                    supported: buildOptions.supported,
                    minify: buildOptions.minify,
                    minifyIdentifiers: buildOptions.minifyIdentifiers,
                    minifySyntax: buildOptions.minifySyntax,
                    minifyWhitespace: buildOptions.minifyWhitespace,
                    lineLimit: buildOptions.lineLimit,
                    banner: buildOptions.banner?.css,
                    footer: buildOptions.footer?.css,
                    legalComments: "inline",
                });
                text = code + source.slice(end + markers.cssEnd.length);
            }
            else {
                try {
                    const { code } = await minify(source, options);
                    if (code === undefined) {
                        throw new Error("terser did not return JavaScript code");
                    }
                    text = withBanner(code, buildOptions);
                }
                catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    throw new Error(`terser could not minify ${relative(cwd, normalize(file.path))}: ${message}`, { cause: error });
                }
            }
        }
        outputs.push({ file, text });
        const path = normalize(file.path);
        if (path !== file.path) {
            const bytes = text === undefined ? file.contents : Buffer.from(text);
            revision.update(JSON.stringify([relative(cwd, path), bytes.byteLength]));
            revision.update(bytes);
        }
    }
    // Hash the transformed graph with stable slots instead of circular filename hashes.
    const digest = revision.digest("hex");
    const names = new Map([...slots.values()].map((slot) => [
        slot,
        createHash("sha256").update(digest).update(slot).digest("hex").slice(0, 12),
    ]));
    const link = (text) => text.replace(stableSlot, (slot) => names.get(slot) ?? slot);
    const outputPath = (path) => link(normalize(path));
    const inputs = new Set(Object.keys(metafile.inputs).map((path) => resolve(cwd, path)));
    const finalized = new Map();
    for (const { file, text } of outputs) {
        const path = outputPath(file.path);
        if (finalized.has(path))
            throw new Error(`Multiple outputs have the path ${path}`);
        if (buildOptions.write !== false && !buildOptions.allowOverwrite && inputs.has(path)) {
            throw new Error(`Refusing to overwrite input file ${path}.`);
        }
        const contents = text === undefined ? file.contents : Buffer.from(link(text));
        finalized.set(path, {
            executable: text?.startsWith("#!") ?? false,
            file: {
                path,
                contents,
                hash: text === undefined
                    ? file.hash
                    : createHash("sha256").update(contents).digest("hex"),
                get text() {
                    return Buffer.from(this.contents).toString();
                },
            },
        });
    }
    if (buildOptions.write === false) {
        result.outputFiles = [...finalized.values()].map(({ file }) => file);
    }
    else {
        for (const { file: { path, contents }, executable } of finalized.values()) {
            if (path === "<stdout>") {
                process.stdout.write(contents);
            }
            else {
                await mkdir(dirname(path), { recursive: true });
                await writeFile(path, contents, { mode: executable ? 0o755 : 0o644 });
            }
        }
        result.outputFiles = undefined;
    }
    metafile.outputs = Object.fromEntries(Object.entries(metafile.outputs).map(([path, output]) => {
        const linked = outputPath(path);
        return [linked, {
                ...output,
                bytes: finalized.get(resolve(cwd, linked))?.file.contents.byteLength ?? output.bytes,
                imports: output.imports.map((entry) => ({ ...entry, path: outputPath(entry.path) })),
                ...(output.cssBundle && { cssBundle: outputPath(output.cssBundle) }),
            }];
    }));
    if (!buildOptions.metafile)
        result.metafile = undefined;
}
