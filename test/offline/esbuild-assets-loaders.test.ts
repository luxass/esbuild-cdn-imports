import { basename } from "node:path";
import { types } from "node:util";

import type { BuildOptions } from "esbuild";
import { describe, expect, it } from "vitest";

import { readCdnCaseValue, runnable } from "./build-cdn-case";
import {
  buildErrors,
  buildFeature,
  buildFeatureWithWarnings,
  cdnInput,
  cdnModuleIds,
  outputFile,
  outputImports,
  outputText,
} from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";
import { cdnBytes } from "./cdn-http";
import type { SyntheticCdn, SyntheticPackageMode } from "./synthetic-cdn-packages";
import {
  esmSh,
  jsdelivr,
  modeOptions,
  publishedCdns,
  publishedFiles,
  publishedManifest,
  publishedPackage,
  unpkg,
  importDefault,
  published,
} from "./synthetic-cdn-packages";
import { syntheticCdnModes } from "./synthetic-cdn-packages";

// Assets, import attributes, and esbuild's `loader` option for files of a package. The plugin
// selects the loader of each downloaded file; esbuild names an emitted file after the module
// ID, which is the URL of the file.
const serve = useCdnHttp();

const notes = "Notes of the fixture package.\n";
const wasmBytes = Uint8Array.from(Buffer.from("0061736d01000000", "hex"));

describe('new URL("./asset.wasm", import.meta.url) in a CDN module', () => {
  const files = {
    "index.js": 'export const actual = new URL("./asset.wasm", import.meta.url).href;',
  };

  // esbuild behaviour: esbuild has no asset form of `new URL`. It keeps the expression and asks
  // no plugin about "./asset.wasm". In the bundle, `import.meta.url` is the URL of the bundle,
  // so the browser requests "asset.wasm" beside the bundle and not from the CDN.
  it("stays as written in ESM output, and the plugin requests no asset", async () => {
    // No route serves asset.wasm: the ledger fails the test if the plugin requests it.
    serve(publishedPackage(unpkg, "pkg@1.0.0", files));
    const result = await buildFeature('export { actual } from "pkg@1.0.0";', unpkg.options, {
      format: "esm",
      outdir: "out",
    });
    expect(outputText(result, "stdin.js")).toContain(
      'new URL("./asset.wasm", import.meta.url).href',
    );
    expect(result.outputFiles).toHaveLength(1);
    expect(cdnModuleIds(result)).toEqual(["https://unpkg.com/pkg@1.0.0/index.js"]);
  });

  // esbuild behaviour: IIFE and CommonJS output have no `import.meta`. esbuild replaces it with
  // an empty object and warns. The warning names the CDN module.
  it("gets an empty import.meta in IIFE output, with esbuild's warning for the CDN module", async () => {
    serve(publishedPackage(unpkg, "pkg@1.0.0", files));
    const result = await buildFeatureWithWarnings(
      'export { actual } from "pkg@1.0.0";',
      unpkg.options,
      runnable,
    );
    expect(result.warnings.map(({ id, location }) => [id, location?.file])).toEqual([
      ["empty-import-meta", cdnInput("https://unpkg.com/pkg@1.0.0/index.js")],
    ]);
    const output = result.outputFiles[0]?.text ?? "";
    expect(output).toContain("var import_meta = {};");
    // The base of the URL is `undefined` when the bundle runs, so `new URL` throws.
    expect(output).toContain('new URL("./asset.wasm", import_meta.url).href');
  });
});

describe('import attributes: with { type: "json" }', () => {
  const source =
    'import data from "pkg@1.0.0/data.json" with { type: "json" }; export const actual = data.answer;';

  it.each(publishedCdns)("loads a published .json file on $name", async ({ cdn }) => {
    serve(publishedPackage(cdn, "pkg@1.0.0", { "data.json": '{"answer":42}' }));
    const result = await buildFeature(source, published(cdn), runnable);
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
    expect(cdnModuleIds(result)).toEqual([cdn.fileUrl("pkg@1.0.0/data.json")]);
  });

  it("loads the published .json file on jsDelivr in auto mode, where a script would get a build", async () => {
    serve(publishedPackage(jsdelivr, "pkg@1.0.0", { "data.json": '{"answer":42}' }));
    const result = await buildFeature(source, jsdelivr.options, runnable);
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
  });

  // esbuild behaviour: the attributes of an import are part of the identity of a module. An
  // import with the attribute and one without it are two modules, so esbuild loads the file
  // two times. The second load takes the answer that the response cache kept from the first.
  it("loads a file as two modules, with one request, when one import has the attribute and one has none", async () => {
    const data = cdnBody("https://unpkg.com/pkg@1.0.0/data.json", '{"answer":42}');
    serve([publishedManifest(unpkg, "pkg@1.0.0"), data]);
    const result = await buildFeature(
      `import typed from "pkg@1.0.0/data.json" with { type: "json" };
       import plain from "pkg@1.0.0/data.json";
       export const actual = [typed.answer, plain.answer, typed === plain];`,
      unpkg.options,
      runnable,
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toEqual([42, 42, false]);
  });

  // esbuild leaves the meaning of an attribute to the plugin that loads the module. Without
  // the attribute, a URL with no ".json" extension and no JSON content type is JavaScript.
  it("loads a URL with no .json extension as JSON when the import has the attribute", async () => {
    const settings = "https://example.test/settings";
    serve([cdnBytes(settings, new TextEncoder().encode('{"answer":42}'), "text/plain")]);
    const result = await buildFeature(
      `import data from "${settings}" with { type: "json" }; export const actual = data.answer;`,
      unpkg.options,
      runnable,
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
  });

  it("gives a named import of a JSON file one key of it", async () => {
    // The module of package.json takes the answer that the response cache kept when the plugin
    // read the manifest: one request.
    serve([publishedManifest(unpkg, "pkg@1.0.0", { main: "./index.js", license: "MIT" })]);
    const result = await buildFeature(
      'import { license } from "pkg@1.0.0/package.json"; export const actual = license;',
      unpkg.options,
      runnable,
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe("MIT");
    expect(result.outputFiles[0]?.text).not.toContain('"1.0.0"');
  });
});

describe("esbuild's loader option for a .txt file of a package", () => {
  const txt = "https://unpkg.com/pkg@1.0.0/notes.txt";
  const textPackage = () => publishedPackage(unpkg, "pkg@1.0.0", { "notes.txt": notes });
  const source = importDefault("pkg@1.0.0/notes.txt");

  /** Builds the import of `notes.txt` with one loader and returns the value of the default import. */
  async function importNotes(options: BuildOptions = {}) {
    serve(textPackage());
    const result = await buildFeature(source, unpkg.options, { ...runnable, ...options });
    expect(cdnModuleIds(result)).toEqual([txt]);
    return readCdnCaseValue(result.outputFiles[0]?.text ?? "");
  }

  it("is the text of the file by default", async () => {
    expect(await importNotes()).toBe(notes);
  });

  it("is the text of the file with the text loader", async () => {
    expect(await importNotes({ loader: { ".txt": "text" } })).toBe(notes);
  });

  it("is a Base64 string with the base64 loader", async () => {
    expect(await importNotes({ loader: { ".txt": "base64" } })).toBe(
      Buffer.from(notes).toString("base64"),
    );
  });

  it("is a Uint8Array with the binary loader", async () => {
    // The bundle runs in this Node. For a newer target esbuild decodes the bytes with
    // Uint8Array.fromBase64, which Node 24 does not have.
    const actual = await importNotes({ loader: { ".txt": "binary" }, target: "node22" });
    // The bundle runs in another realm, where `instanceof Uint8Array` would be false.
    expect(types.isUint8Array(actual)).toBe(true);
    expect(Buffer.from(actual as Uint8Array).toString()).toBe(notes);
  });

  it("is a text/plain data URL with the dataurl loader", async () => {
    const actual = await importNotes({ loader: { ".txt": "dataurl" } });
    expect(actual).toMatch(/^data:text\/plain;charset=utf-8,/u);
    expect(decodeURIComponent(String(actual).split(",")[1] ?? "")).toBe(notes);
  });

  it("is the path of an emitted file with the file loader", async () => {
    serve(textPackage());
    const result = await buildFeature(source, unpkg.options, {
      ...runnable,
      loader: { ".txt": "file" },
      outdir: "out",
    });
    const asset = outputFile(result, ".txt");
    expect(basename(asset.path)).toMatch(/^notes-[A-Z0-9]{8}\.txt$/u);
    expect(asset.text).toBe(notes);
    expect(readCdnCaseValue(outputText(result, "stdin.js"))).toBe(`./${basename(asset.path)}`);
  });

  // esbuild behaviour: the copy loader copies the file and keeps the import, with the path of
  // the copy. The output is an ES module that imports a .txt file, so a browser cannot run it.
  it("stays an import of the copied file with the copy loader", async () => {
    serve(textPackage());
    const result = await buildFeature(source, unpkg.options, {
      format: "esm",
      loader: { ".txt": "copy" },
      outdir: "out",
    });
    const asset = outputFile(result, ".txt");
    expect(basename(asset.path)).toMatch(/^notes-[A-Z0-9]{8}\.txt$/u);
    expect(asset.text).toBe(notes);
    expect(outputImports(result)).toEqual([
      { path: `out/${basename(asset.path)}`, kind: "import-statement" },
    ]);
    expect(outputText(result, "stdin.js")).toContain(`from "./${basename(asset.path)}"`);
  });

  it("requests the published file on jsDelivr in auto mode", async () => {
    serve(publishedPackage(jsdelivr, "pkg@1.0.0", { "notes.txt": notes }));
    const result = await buildFeature(source, jsdelivr.options, runnable);
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(notes);
    expect(cdnModuleIds(result)).toEqual([jsdelivr.fileUrl("pkg@1.0.0/notes.txt")]);
  });

  it("requests the file from esm.sh by its build URL in auto mode", async () => {
    const built = "https://esm.sh/pkg@1.0.0/notes.txt?target=es2022";
    serve([cdnBody(built, notes)]);
    const result = await buildFeature(source, esmSh.options, runnable);
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(notes);
    expect(cdnModuleIds(result)).toEqual([built]);
  });
});

describe("a .wasm file of a package with a loader that emits or inlines it", () => {
  const source = importDefault("pkg@1.0.0/module.wasm");

  /**
   * The routes of `pkg@1.0.0/module.wasm` on a CDN in a mode. jsDelivr builds JavaScript only,
   * so it serves the published file in both modes. esm.sh and esm.unpkg.com serve the file as
   * it is at the URL of a build, which has a query on esm.sh.
   */
  function wasmRoutes(cdn: SyntheticCdn, mode: SyntheticPackageMode) {
    if (mode === "published" || cdn === jsdelivr) {
      return publishedPackage(cdn, "pkg@1.0.0", { "module.wasm": wasmBytes });
    }
    return [cdnBytes(cdn.buildUrl("pkg@1.0.0/module.wasm"), wasmBytes)];
  }

  // esbuild takes the extension of an emitted file, and the type of a data URL, from the
  // module ID. On esm.sh the URL of every package file has a query: "?target=es2022" for a
  // build and "?raw=true" for a published file. The plugin gives a file that esbuild emits or
  // inlines an ID with no query. With the query, the name is "module-<hash>.wasm?raw=true".
  it.each(syntheticCdnModes)(
    "emits module-<hash>.wasm with the file loader from $name as $mode",
    async ({ cdn, mode }) => {
      serve(wasmRoutes(cdn, mode));
      const result = await buildFeature(source, modeOptions(cdn, mode), {
        ...runnable,
        loader: { ".wasm": "file" },
        outdir: "out",
      });
      const asset = outputFile(result, ".wasm");
      expect(Buffer.from(asset.contents)).toEqual(Buffer.from(wasmBytes));
      expect(basename(asset.path)).toMatch(/^module-[A-Z0-9]{8}\.wasm$/u);
      expect(readCdnCaseValue(outputText(result, "stdin.js"))).toBe(`./${basename(asset.path)}`);
      // The module ID is the URL of the file with no query.
      expect(cdnModuleIds(result)).toEqual([
        expect.stringMatching(/^https:\/\/[^?#]+\/pkg@1\.0\.0\/module\.wasm$/u),
      ]);
    },
  );

  it.each(syntheticCdnModes)(
    "copies module-<hash>.wasm with the copy loader from $name as $mode",
    async ({ cdn, mode }) => {
      serve(wasmRoutes(cdn, mode));
      const result = await buildFeature(source, modeOptions(cdn, mode), {
        format: "esm",
        loader: { ".wasm": "copy" },
        outdir: "out",
      });
      const asset = outputFile(result, ".wasm");
      expect(Buffer.from(asset.contents)).toEqual(Buffer.from(wasmBytes));
      expect(basename(asset.path)).toMatch(/^module-[A-Z0-9]{8}\.wasm$/u);
      expect(outputText(result, "stdin.js")).toContain(`from "./${basename(asset.path)}"`);
    },
  );

  it.each(syntheticCdnModes)(
    "inlines the file as an application/wasm data URL with the dataurl loader from $name as $mode",
    async ({ cdn, mode }) => {
      serve(wasmRoutes(cdn, mode));
      const result = await buildFeature(source, modeOptions(cdn, mode), {
        ...runnable,
        loader: { ".wasm": "dataurl" },
      });
      // esbuild writes the shorter of the Base64 form and the percent-encoded form.
      expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toMatch(
        /^data:application\/wasm[;,]/u,
      );
    },
  );

  it("emits module-<hash>.wasm on esm.sh in auto mode, which is the default", async () => {
    serve([cdnBytes("https://esm.sh/pkg@1.0.0/module.wasm?target=es2022", wasmBytes)]);
    const result = await buildFeature(source, esmSh.options, {
      ...runnable,
      loader: { ".wasm": "file" },
      outdir: "out",
    });
    expect(basename(outputFile(result, ".wasm").path)).toMatch(/^module-[A-Z0-9]{8}\.wasm$/u);
  });

  it.each([
    {
      name: "esm.sh",
      cdn: esmSh,
      url: "https://esm.sh/pkg@1.0.0/module.wasm?dev=true&target=es2020",
    },
    {
      name: "esm.unpkg.com",
      cdn: unpkg,
      url: "https://esm.unpkg.com/pkg@1.0.0/module.wasm?dev=&target=es2020",
    },
  ])(
    "keeps the build settings of $name out of the name of the emitted file",
    async ({ cdn, url }) => {
      serve([cdnBytes(url, wasmBytes)]);
      const result = await buildFeature(
        source,
        { ...modeOptions(cdn, "cdn-build"), build: { target: "es2020", dev: true } },
        { ...runnable, loader: { ".wasm": "file" }, outdir: "out" },
      );
      const asset = outputFile(result, ".wasm");
      expect(basename(asset.path)).toMatch(/^module-[A-Z0-9]{8}\.wasm$/u);
      expect(readCdnCaseValue(outputText(result, "stdin.js"))).toBe(`./${basename(asset.path)}`);
    },
  );

  // A query that the user writes stays in the path that the import gives, after the name of
  // the emitted file, as esbuild keeps it for a file on disk.
  it("emits module-<hash>.wasm for a URL import with a query, and keeps the query in the path", async () => {
    serve([cdnBytes("https://unpkg.com/pkg@1.0.0/module.wasm?v=2", wasmBytes)]);
    const result = await buildFeature(
      importDefault("https://unpkg.com/pkg@1.0.0/module.wasm?v=2"),
      unpkg.options,
      { ...runnable, loader: { ".wasm": "file" }, outdir: "out" },
    );
    const asset = outputFile(result, ".wasm");
    expect(basename(asset.path)).toMatch(/^module-[A-Z0-9]{8}\.wasm$/u);
    expect(readCdnCaseValue(outputText(result, "stdin.js"))).toBe(`./${basename(asset.path)}?v=2`);
  });

  it("emits a file with no extension in its URL under the plugin's defaultLoader", async () => {
    serve([cdnBytes("https://example.test/download?id=7", wasmBytes, "application/wasm")]);
    const result = await buildFeature(
      importDefault("https://example.test/download?id=7"),
      { ...unpkg.options, defaultLoader: "file" },
      { ...runnable, outdir: "out" },
    );
    const asset = result.outputFiles.find((file) => !file.path.endsWith(".js"));
    expect(basename(asset?.path ?? "")).toMatch(/^download-[A-Z0-9]{8}$/u);
    expect(readCdnCaseValue(outputText(result, "stdin.js"))).toBe(
      `./${basename(asset?.path ?? "")}?id=7`,
    );
  });

  it("keeps the query in the module ID of a module that esbuild does not emit", async () => {
    // The text loader puts the file into the JavaScript, so no name comes from the module ID.
    serve([cdnBody("https://esm.sh/pkg@1.0.0/notes.txt?target=es2022", notes)]);
    const result = await buildFeature(
      importDefault("pkg@1.0.0/notes.txt"),
      esmSh.options,
      runnable,
    );
    expect(cdnModuleIds(result)).toEqual(["https://esm.sh/pkg@1.0.0/notes.txt?target=es2022"]);
  });
});

describe("a file that esbuild has no loader for", () => {
  const pngBytes = Uint8Array.from(Buffer.from("89504e470d0a1a0a", "hex"));
  const hint = (extension: string) =>
    `Set a loader for the extension in esbuild's "loader" option, such as loader: { "${extension}": "file" }, or set the plugin's "defaultLoader" option.`;

  // README, "Loaders": esbuild reports 'No loader is configured for ".png" files' for a file
  // on disk. The plugin reports the same for a downloaded file, with its URL and the option
  // to set, where the bytes of the file would give a JavaScript syntax error.
  it.each(publishedCdns)(
    "fails with an error that names the URL, the extension, and the loader option on $name",
    async ({ cdn }) => {
      serve(publishedPackage(cdn, "pkg@1.0.0", { "logo.png": pngBytes }));
      const errors = await buildErrors(
        buildFeature(importDefault("pkg@1.0.0/logo.png"), published(cdn), runnable),
      );
      expect(errors).toEqual([
        `No loader is configured for ".png" files: ${cdn.fileUrl("pkg@1.0.0/logo.png")}. ${hint(".png")}`,
      ]);
    },
  );

  it.each([
    { file: "module.wasm", type: "application/wasm" },
    { file: "README.md", type: "text/plain" },
    { file: "page.html", type: "text/html" },
    { file: "Button.vue", type: "text/plain" },
  ])("fails for $file, a known file type that is no script", async ({ file, type }) => {
    const url = `https://example.test/${file}`;
    serve([cdnBytes(url, new TextEncoder().encode("not a script"), type)]);
    const errors = await buildErrors(buildFeature(importDefault(url), unpkg.options, runnable));
    const extension = file.slice(file.lastIndexOf("."));
    expect(errors).toEqual([
      `No loader is configured for "${extension}" files: ${url}. ${hint(extension)}`,
    ]);
  });

  it("fails for an extension that it does not know when the content type is that of an image", async () => {
    const url = "https://example.test/photo.heic";
    serve([cdnBytes(url, pngBytes, "image/heic")]);
    const errors = await buildErrors(buildFeature(importDefault(url), unpkg.options, runnable));
    expect(errors).toEqual([`No loader is configured for ".heic" files: ${url}. ${hint(".heic")}`]);
  });

  it("loads the file when esbuild's loader option has the extension", async () => {
    serve(publishedPackage(unpkg, "pkg@1.0.0", { "logo.png": pngBytes }));
    const result = await buildFeature(importDefault("pkg@1.0.0/logo.png"), unpkg.options, {
      ...runnable,
      loader: { ".png": "base64" },
    });
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(
      Buffer.from(pngBytes).toString("base64"),
    );
  });

  it("loads the file when the plugin's defaultLoader option is set", async () => {
    serve(publishedPackage(unpkg, "pkg@1.0.0", { "logo.png": pngBytes }));
    const result = await buildFeature(
      importDefault("pkg@1.0.0/logo.png"),
      { ...unpkg.options, defaultLoader: "base64" },
      runnable,
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(
      Buffer.from(pngBytes).toString("base64"),
    );
  });

  // README, "Loaders": a URL with no extension keeps the content-type rule. JSON and CSS have
  // their loaders, and everything else is JavaScript.
  it("loads a URL with no extension as JavaScript, whatever its content type is", async () => {
    const url = "https://example.test/download";
    serve([
      cdnBytes(url, new TextEncoder().encode("export default 42;"), "application/octet-stream"),
    ]);
    const result = await buildFeature(importDefault(url), unpkg.options, runnable);
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
  });

  it("loads a module with a dot in its name and no known file type as JavaScript", async () => {
    // core-js and object-inspect publish modules such as "es.array.map" and "util.inspect".
    const url = "https://example.test/modules/es.array.map";
    serve([cdnBody(url, "export default 42;")]);
    const result = await buildFeature(importDefault(url), unpkg.options, runnable);
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
  });

  it("loads a URL whose content type is JavaScript as JavaScript, whatever its extension is", async () => {
    const url = "https://example.test/widget.svg";
    serve([
      cdnBytes(
        url,
        new TextEncoder().encode("export default 42;"),
        "text/javascript; charset=utf-8",
      ),
    ]);
    const result = await buildFeature(importDefault(url), unpkg.options, runnable);
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
  });
});

describe("assetNames and publicPath for a file of a package", () => {
  const source = importDefault("pkg@1.0.0/media/logo.png");
  const pngBytes = Uint8Array.from(Buffer.from("89504e470d0a1a0a", "hex"));
  const logoPackage = () => publishedPackage(unpkg, "pkg@1.0.0", { "media/logo.png": pngBytes });
  const fileLoader: BuildOptions = { ...runnable, loader: { ".png": "file" }, outdir: "out" };

  it("puts the file where assetNames says", async () => {
    serve(logoPackage());
    const result = await buildFeature(source, unpkg.options, {
      ...fileLoader,
      assetNames: "static/[name].[hash]",
    });
    const asset = outputFile(result, ".png");
    expect(asset.path).toMatch(/[/\\]out[/\\]static[/\\]logo\.[A-Z0-9]{8}\.png$/u);
    expect(readCdnCaseValue(outputText(result, "stdin.js"))).toBe(
      `./static/${basename(asset.path)}`,
    );
  });

  it("writes publicPath in front of the path that the import gives", async () => {
    serve(logoPackage());
    const result = await buildFeature(source, unpkg.options, {
      ...fileLoader,
      publicPath: "https://static.example.test/app/",
    });
    const asset = outputFile(result, ".png");
    expect(readCdnCaseValue(outputText(result, "stdin.js"))).toBe(
      `https://static.example.test/app/${basename(asset.path)}`,
    );
  });

  // esbuild behaviour: "[dir]" is the directory of a file below `outbase`. A CDN module is not
  // a file, so esbuild has no directory for it and puts the asset at the top of `outdir`.
  it("has no [dir] for a CDN module: the file lands at the top of outdir", async () => {
    serve(logoPackage());
    const result = await buildFeature(source, unpkg.options, {
      ...fileLoader,
      assetNames: "[dir]/[name]",
    });
    const asset = outputFile(result, ".png");
    expect(asset.path).toMatch(/[/\\]out[/\\]logo\.png$/u);
  });

  it("names the file after [ext] where assetNames uses it", async () => {
    serve(logoPackage());
    const result = await buildFeature(source, unpkg.options, {
      ...fileLoader,
      assetNames: "[ext]/[name]",
    });
    expect(outputFile(result, ".png").path).toMatch(/[/\\]out[/\\]png[/\\]logo\.png$/u);
  });

  it("emits one file for an asset that two modules import", async () => {
    serve([
      ...publishedPackage(unpkg, "pkg@1.0.0", {
        "index.js": 'export { default as viaPackage } from "./media/logo.png";',
      }),
      ...publishedFiles(unpkg, "pkg@1.0.0", { "media/logo.png": pngBytes }),
    ]);
    const result = await buildFeature(
      `import direct from "pkg@1.0.0/media/logo.png";
       import { viaPackage } from "pkg@1.0.0";
       export const actual = direct === viaPackage;`,
      unpkg.options,
      fileLoader,
    );
    expect(result.outputFiles.filter((file) => file.path.endsWith(".png"))).toHaveLength(1);
    expect(readCdnCaseValue(outputText(result, "stdin.js"))).toBe(true);
  });
});

describe('import attributes: with { type: "text" } and { type: "bytes" }', () => {
  // esbuild gives a file on disk with these attributes as a string and as a Uint8Array.
  const url = "https://unpkg.com/m@1.0.0/mod.js";

  it("loads a module as its text", async () => {
    serve([cdnBody(url, "export default 42;")]);
    const result = await buildFeature(
      `import text from "${url}" with { type: "text" }; export const actual = text;`,
      unpkg.options,
      runnable,
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe("export default 42;");
  });

  it("loads a module as its bytes", async () => {
    serve([cdnBody(url, "export default 42;")]);
    const result = await buildFeature(
      `import bytes from "${url}" with { type: "bytes" }; export const actual = bytes.length;`,
      unpkg.options,
      { ...runnable, target: "node22" },
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(18);
  });
});
