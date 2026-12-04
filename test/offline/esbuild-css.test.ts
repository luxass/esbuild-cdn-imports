import { basename } from "node:path";

import type { BuildOptions, Loader } from "esbuild";
import { build } from "esbuild";
import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import { readCdnCaseValue } from "./build-cdn-case";
import {
  buildErrors,
  buildFeature,
  buildStylesheet,
  cdnModuleIds,
  featureBuildOptions,
  outputFile,
  outputText,
  useTemporaryDirectory,
} from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";
import { cdnBytes, cdnMissing } from "./cdn-http";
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
} from "./synthetic-cdn-packages";
import { syntheticCdnModes, syntheticManifest } from "./synthetic-cdn-packages";

// esbuild bundles CSS as it bundles JavaScript: an `@import` rule and a `url()` token are
// imports, with the kinds "import-rule" and "url-token". Each test serves a synthetic package
// and builds with real esbuild. The request ledger is strict: each served route must be
// requested exactly once.
const serve = useCdnHttp();
const project = useTemporaryDirectory("cdn-imports-css-");

const published = (cdn: SyntheticCdn): Options => modeOptions(cdn, "published");

const rule = ".fixture { color: red; }";
const hasRule = /\.fixture\s*\{\s*color:\s*red;?\s*\}/u;
// The first bytes of a real file of each type: esbuild reads them when a path has no extension.
const pngBytes = Uint8Array.from(Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
const woff2Bytes = Uint8Array.from(Buffer.from("774f463200010000000000b4", "hex"));
const svgText = "<svg xmlns='http://www.w3.org/2000/svg'/>";

/** The `url()` tokens of a stylesheet, without their quotes. */
function cssUrls(css: string): string[] {
  return [...css.matchAll(/url\(\s*(?:"([^"]*)"|([^)]*))\s*\)/gu)].map(
    (match) => match[1] ?? match[2] ?? "",
  );
}

describe("a CSS entry point that imports a stylesheet of a package", () => {
  it.each(publishedCdns)(
    'bundles @import "pkg/style.css" from the published file on $name',
    async ({ cdn }) => {
      serve(publishedPackage(cdn, "pkg@1.0.0", { "style.css": rule }));
      const result = await buildStylesheet('@import "pkg@1.0.0/style.css";', published(cdn));
      expect(outputText(result, "stdin.css")).toMatch(hasRule);
      expect(cdnModuleIds(result)).toEqual([cdn.fileUrl("pkg@1.0.0/style.css")]);
    },
  );

  it("requests the exact version for a stylesheet import with no version", async () => {
    serve([
      syntheticManifest(unpkg, "pkg", "latest", "1.4.0"),
      ...publishedFiles(unpkg, "pkg@1.4.0", { "style.css": rule }),
    ]);
    const result = await buildStylesheet('@import "pkg/style.css";', unpkg.options);
    expect(outputText(result, "stdin.css")).toMatch(hasRule);
    expect(cdnModuleIds(result)).toEqual([unpkg.fileUrl("pkg@1.4.0/style.css")]);
  });

  it("requests the stylesheet from esm.sh by its build URL in auto mode, and a relative @import in it as written", async () => {
    // esm.sh serves a stylesheet as it is, also at a URL with build settings.
    const stylesheet = "https://esm.sh/pkg@1.0.0/style.css?target=es2022";
    serve([
      cdnBody(stylesheet, '@import "./base.css";\n.fixture { color: red; }'),
      cdnBody("https://esm.sh/pkg@1.0.0/base.css", ".base { color: blue; }"),
    ]);
    const result = await buildStylesheet('@import "pkg@1.0.0/style.css";', esmSh.options);
    const css = outputText(result, "stdin.css");
    expect(css).toMatch(hasRule);
    expect(css.indexOf(".base")).toBeLessThan(css.indexOf(".fixture"));
    expect(cdnModuleIds(result)).toEqual(["https://esm.sh/pkg@1.0.0/base.css", stylesheet]);
  });

  it('requests the published file from jsDelivr with mode: "cdn-build", because jsDelivr builds JavaScript only', async () => {
    // No route serves ".../style.css/+esm", so the ledger rejects a request for a build.
    serve(publishedPackage(jsdelivr, "pkg@1.0.0", { "style.css": rule }));
    const result = await buildStylesheet(
      '@import "pkg@1.0.0/style.css";',
      modeOptions(jsdelivr, "cdn-build"),
    );
    expect(outputText(result, "stdin.css")).toMatch(hasRule);
    expect(cdnModuleIds(result)).toEqual([jsdelivr.fileUrl("pkg@1.0.0/style.css")]);
  });

  it('requests the stylesheet from esm.unpkg.com with mode: "cdn-build" on UNPKG', async () => {
    const stylesheet = "https://esm.unpkg.com/pkg@1.0.0/style.css";
    serve([cdnBody(stylesheet, rule)]);
    const result = await buildStylesheet(
      '@import "pkg@1.0.0/style.css";',
      modeOptions(unpkg, "cdn-build"),
    );
    expect(outputText(result, "stdin.css")).toMatch(hasRule);
    expect(cdnModuleIds(result)).toEqual([stylesheet]);
  });
});

describe("@import url(https://…) and url(https://…) in a stylesheet of the user", () => {
  const remote = "https://example.test/theme/remote.css";

  it("leaves both in the output when esbuild runs without the plugin", async () => {
    // The control for the tests below. esbuild alone treats an http(s) URL in CSS as external.
    const result = await build({
      stdin: {
        contents: `@import url(${remote});\n.a { background: url(https://example.test/bg.png); }`,
        loader: "css",
      },
      bundle: true,
      logLevel: "silent",
      outdir: "out",
      write: false,
    });
    const css = result.outputFiles[0]?.text ?? "";
    expect(css).toContain(`@import "${remote}";`);
    expect(css).toContain("url(https://example.test/bg.png)");
  });

  // README, "Full URLs": an import of an https:// URL is loaded as written. So the plugin puts
  // the remote stylesheet into the bundle, where esbuild alone keeps the @import rule.
  it("puts the stylesheet of an @import url(https://…) into the bundle", async () => {
    serve([cdnBody(remote, rule)]);
    const result = await buildStylesheet(`@import url(${remote});`, unpkg.options);
    const css = outputText(result, "stdin.css");
    expect(css).toMatch(hasRule);
    expect(css).not.toContain("@import");
    expect(cdnModuleIds(result)).toEqual([remote]);
  });

  it("resolves a relative @import in that stylesheet against its URL", async () => {
    serve([
      cdnBody(remote, '@import "./tokens.css";\n.fixture { color: red; }'),
      cdnBody("https://example.test/theme/tokens.css", ".tokens { color: blue; }"),
    ]);
    const result = await buildStylesheet(`@import url(${remote});`, unpkg.options);
    expect(outputText(result, "stdin.css")).toMatch(/\.tokens[\s\S]*\.fixture/u);
  });

  it("loads an extensionless stylesheet URL as CSS when the response is text/css", async () => {
    const fonts = "https://fonts.example.test/css2?family=Inter";
    serve([cdnBytes(fonts, new TextEncoder().encode(rule), "text/css; charset=utf-8")]);
    const result = await buildStylesheet(`@import url("${fonts}");`, unpkg.options);
    expect(outputText(result, "stdin.css")).toMatch(hasRule);
  });

  // README, "How imports resolve": a url() token with an absolute URL stays in the output, as
  // in esbuild alone. No route serves the image, so the ledger fails the test on a request.
  it.each([
    { name: "an https:// URL", url: "https://example.test/bg.png" },
    { name: "an http:// URL", url: "http://example.test/bg.png" },
    { name: "a URL with no scheme", url: "//example.test/bg.png" },
  ])("keeps url() with $name in a stylesheet of the user as written", async ({ url }) => {
    const result = await buildStylesheet(
      `.a { background: url(${url}); }\n.b { background: url("${url}"); }`,
      unpkg.options,
      // A loader for the file type does not make the plugin download the file.
      { loader: { ".png": "file" } },
    );
    expect(cssUrls(outputText(result, "stdin.css"))).toEqual([url, url]);
    expect(result.outputFiles).toHaveLength(1);
    expect(cdnModuleIds(result)).toEqual([]);
  });

  it("keeps url() with an absolute URL in a stylesheet from a CDN as written", async () => {
    serve(
      publishedPackage(unpkg, "pkg@1.0.0", {
        "style.css":
          ".a { background: url(https://example.test/bg.png); }\n.b { background: url(//example.test/bg.png); }",
      }),
    );
    const result = await buildStylesheet('@import "pkg@1.0.0/style.css";', unpkg.options);
    expect(cssUrls(outputText(result, "stdin.css"))).toEqual([
      "https://example.test/bg.png",
      "//example.test/bg.png",
    ]);
    expect(cdnModuleIds(result)).toEqual(["https://unpkg.com/pkg@1.0.0/style.css"]);
  });

  it("keeps url() with an absolute URL in a stylesheet that a URL import brings", async () => {
    serve([cdnBody(remote, ".a { background: url(https://example.test/bg.png); }")]);
    const result = await buildStylesheet(`@import url(${remote});`, unpkg.options);
    expect(cssUrls(outputText(result, "stdin.css"))).toEqual(["https://example.test/bg.png"]);
  });
});

describe("a JavaScript file that imports a stylesheet of a package", () => {
  it.each(publishedCdns)(
    "emits a CSS file beside the JavaScript output on $name",
    async ({ cdn }) => {
      serve(publishedPackage(cdn, "pkg@1.0.0", { "style.css": rule }));
      const result = await buildFeature(
        'import "pkg@1.0.0/style.css"; export const actual = 42;',
        published(cdn),
        { format: "iife", globalName: "result", outdir: "out" },
      );
      expect(outputText(result, "stdin.css")).toMatch(hasRule);
      expect(readCdnCaseValue(outputText(result, "stdin.js"))).toBe(42);
    },
  );

  it("emits the stylesheet that a JavaScript file of the package imports by a relative path", async () => {
    serve(
      publishedPackage(unpkg, "pkg@1.0.0", {
        "index.js": 'import "./style.css"; export const actual = 42;',
        "style.css": rule,
      }),
    );
    const result = await buildFeature('export { actual } from "pkg@1.0.0";', unpkg.options, {
      format: "iife",
      globalName: "result",
      outdir: "out",
    });
    expect(outputText(result, "stdin.css")).toMatch(hasRule);
    expect(readCdnCaseValue(outputText(result, "stdin.js"))).toBe(42);
  });

  it("writes one CSS file with the stylesheets of two packages, in import order", async () => {
    serve([
      ...publishedPackage(unpkg, "first@1.0.0", { "style.css": ".first { color: red; }" }),
      ...publishedPackage(unpkg, "second@1.0.0", { "style.css": ".second { color: red; }" }),
    ]);
    const result = await buildFeature(
      'import "first@1.0.0/style.css"; import "second@1.0.0/style.css";',
      unpkg.options,
      { outdir: "out" },
    );
    const css = outputText(result, "stdin.css");
    expect(css.indexOf(".first")).toBeGreaterThan(-1);
    expect(css.indexOf(".first")).toBeLessThan(css.indexOf(".second"));
  });
});

describe("url() in a stylesheet from a CDN", () => {
  const stylesheet = `@font-face { font-family: Fixture; src: url(./fonts/fixture.woff2); }
.fixture { background: url(./image.png); }`;
  const assetFiles = {
    "style.css": stylesheet,
    "fonts/fixture.woff2": woff2Bytes,
    "image.png": pngBytes,
  };

  /**
   * Builds the stylesheet with one loader for both assets and checks the emitted files: each
   * has the bytes of the CDN file and a name that is only a file name, and each `url()` in
   * the CSS names one of them. A query or fragment may follow the name in the CSS, as esbuild
   * keeps it there for a local file.
   */
  async function expectEmittedAssets(cdn: SyntheticCdn, plugin: Options, loader: Loader) {
    const result = await buildStylesheet('@import "pkg@1.0.0/style.css";', plugin, {
      loader: { ".woff2": loader, ".png": loader },
    });
    const font = outputFile(result, ".woff2");
    const image = outputFile(result, ".png");
    expect(Buffer.from(font.contents)).toEqual(Buffer.from(woff2Bytes));
    expect(Buffer.from(image.contents)).toEqual(Buffer.from(pngBytes));
    const referenced = cssUrls(outputText(result, "stdin.css")).map((url) =>
      url.replace(/[?#].*$/u, ""),
    );
    expect(referenced).toEqual([`./${basename(font.path)}`, `./${basename(image.path)}`]);
    return { font, image, result };
  }

  /**
   * The routes of the stylesheet and its two assets on a CDN in a mode. jsDelivr builds
   * JavaScript only, so it serves the published files in both modes. esm.sh and esm.unpkg.com
   * serve a stylesheet as it is at the URL of a build, and its relative URLs name files on the
   * same host with no query.
   */
  function assetRoutes(cdn: SyntheticCdn, mode: SyntheticPackageMode) {
    if (mode === "published" || cdn === jsdelivr) {
      return publishedPackage(cdn, "pkg@1.0.0", assetFiles);
    }
    const origin = new URL(cdn.buildUrl("pkg@1.0.0")).origin;
    return [
      cdnBody(cdn.buildUrl("pkg@1.0.0/style.css"), stylesheet),
      cdnBytes(`${origin}/pkg@1.0.0/fonts/fixture.woff2`, woff2Bytes),
      cdnBytes(`${origin}/pkg@1.0.0/image.png`, pngBytes),
    ];
  }

  const emittedFileCases = syntheticCdnModes.flatMap(({ cdn, mode, name }) =>
    (["file", "copy"] as const).map((loader) => ({ name, cdn, mode, loader })),
  );

  // esbuild takes the extension of an emitted file from the module ID. The URL of a published
  // file on esm.sh ends with "?raw=true", so the plugin gives a file that esbuild emits an ID
  // with no query. With the query the file is named "image-<hash>.png?raw=true", and a web
  // server looks for "image-<hash>.png".
  it.each(emittedFileCases)(
    "emits the font and the image of a stylesheet from $name as $mode with the $loader loader under plain names",
    async ({ cdn, mode, loader }) => {
      serve(assetRoutes(cdn, mode));
      const { font, image, result } = await expectEmittedAssets(
        cdn,
        modeOptions(cdn, mode),
        loader,
      );
      expect(basename(font.path)).toMatch(/^fixture-[A-Z0-9]{8}\.woff2$/u);
      expect(basename(image.path)).toMatch(/^image-[A-Z0-9]{8}\.png$/u);
      // The module ID of each emitted file is its URL with no query.
      const assetIds = cdnModuleIds(result).filter((url) => !url.includes("style.css"));
      expect(assetIds.map((url) => new URL(url).pathname)).toEqual([
        expect.stringMatching(/\/pkg@1\.0\.0\/fonts\/fixture\.woff2$/u),
        expect.stringMatching(/\/pkg@1\.0\.0\/image\.png$/u),
      ]);
      expect(assetIds.join("")).not.toMatch(/[?#]/u);
    },
  );

  // The query and the fragment of the token are no part of the file name. As for a file on
  // disk, esbuild names the file "fixture-<hash>.woff2" and keeps "?v=3#iefix" in the CSS. The
  // request has the query and no fragment.
  it.each(publishedCdns)(
    "emits a font that a url() names with a query and a fragment under a plain file name, on $name",
    async ({ cdn }) => {
      const requested = new URL(cdn.fileUrl("pkg@1.0.0/fixture.woff2"));
      requested.searchParams.set("v", "3");
      // On esm.sh the request has the mark of a published file beside the query of the token.
      const query = cdn === esmSh ? "?v=3&raw=true" : "?v=3";
      serve([
        ...publishedPackage(cdn, "pkg@1.0.0", {
          "style.css": `@font-face { font-family: Fixture; src: url(./fixture.woff2?v=3#iefix); }
@font-face { font-family: Quoted; src: url("./fixture.woff2?v=3#iefix"); }`,
        }),
        cdnBytes(`${cdn.base}/pkg@1.0.0/fixture.woff2${query}`, woff2Bytes),
      ]);
      const result = await buildStylesheet('@import "pkg@1.0.0/style.css";', published(cdn), {
        loader: { ".woff2": "file" },
      });
      const font = outputFile(result, ".woff2");
      expect(basename(font.path)).toMatch(/^fixture-[A-Z0-9]{8}\.woff2$/u);
      // The quoted token and the unquoted token name one module, which is requested once.
      const reference = `./${basename(font.path)}?v=3#iefix`;
      expect(cssUrls(outputText(result, "stdin.css"))).toEqual([reference, reference]);
    },
  );

  it("keeps two tokens with different queries apart, and requests each", async () => {
    serve([
      ...publishedPackage(unpkg, "pkg@1.0.0", {
        "style.css":
          ".a { background: url(./image.png?size=1); }\n.b { background: url(./image.png?size=2); }",
      }),
      cdnBytes("https://unpkg.com/pkg@1.0.0/image.png?size=1", pngBytes),
      cdnBytes("https://unpkg.com/pkg@1.0.0/image.png?size=2", woff2Bytes),
    ]);
    const result = await buildStylesheet('@import "pkg@1.0.0/style.css";', unpkg.options, {
      loader: { ".png": "file" },
    });
    const images = result.outputFiles.filter((file) => file.path.endsWith(".png"));
    const emitted = images.map((file) => Buffer.from(file.contents).toString("hex")).sort();
    const served = [pngBytes, woff2Bytes].map((bytes) => Buffer.from(bytes).toString("hex")).sort();
    expect(emitted).toEqual(served);
    expect(cssUrls(outputText(result, "stdin.css"))).toEqual([
      expect.stringMatching(/^\.\/image-[A-Z0-9]{8}\.png\?size=1$/u),
      expect.stringMatching(/^\.\/image-[A-Z0-9]{8}\.png\?size=2$/u),
    ]);
  });

  it.each(publishedCdns)(
    "inlines a PNG as an image/png data URL with the dataurl loader on $name",
    async ({ cdn }) => {
      serve(
        publishedPackage(cdn, "pkg@1.0.0", {
          "style.css": ".fixture { background: url(./image.png); }",
          "image.png": pngBytes,
        }),
      );
      const result = await buildStylesheet('@import "pkg@1.0.0/style.css";', published(cdn), {
        loader: { ".png": "dataurl" },
      });
      const expected = `data:image/png;base64,${Buffer.from(pngBytes).toString("base64")}`;
      expect(cssUrls(outputText(result, "stdin.css"))).toEqual([expected]);
      expect(result.outputFiles).toHaveLength(1);
    },
  );

  const svgStylesheet = { "style.css": ".fixture { background: url(./icon.svg); }" };

  // esbuild reads the type of a data URL from the extension of the module ID, and an SVG has
  // no signature in its first bytes. With "icon.svg?raw=true" as the ID on esm.sh, the data
  // URL would be "data:text/plain", which no browser renders as an image.
  it.each(publishedCdns)(
    "inlines an SVG as an image/svg+xml data URL on $name",
    async ({ cdn }) => {
      serve(publishedPackage(cdn, "pkg@1.0.0", { ...svgStylesheet, "icon.svg": svgText }));
      const result = await buildStylesheet('@import "pkg@1.0.0/style.css";', published(cdn), {
        loader: { ".svg": "dataurl" },
      });
      expect(cssUrls(outputText(result, "stdin.css"))[0]).toMatch(/^data:image\/svg\+xml,/u);
    },
  );

  it("resolves url(../assets/image.png) against the URL of the stylesheet", async () => {
    serve(
      publishedPackage(unpkg, "pkg@1.0.0", {
        "css/style.css": ".fixture { background: url(../assets/image.png); }",
        "assets/image.png": pngBytes,
      }),
    );
    const result = await buildStylesheet('@import "pkg@1.0.0/css/style.css";', unpkg.options, {
      loader: { ".png": "file" },
    });
    expect(cdnModuleIds(result)).toEqual([
      "https://unpkg.com/pkg@1.0.0/assets/image.png",
      "https://unpkg.com/pkg@1.0.0/css/style.css",
    ]);
  });

  it("resolves a root-relative url() against the host of the stylesheet", async () => {
    serve([
      ...publishedPackage(unpkg, "pkg@1.0.0", {
        "style.css": ".fixture { background: url(/other@2.0.0/image.png); }",
      }),
      cdnBytes("https://unpkg.com/other@2.0.0/image.png", pngBytes),
    ]);
    const result = await buildStylesheet('@import "pkg@1.0.0/style.css";', unpkg.options, {
      loader: { ".png": "file" },
    });
    expect(cdnModuleIds(result)).toContain("https://unpkg.com/other@2.0.0/image.png");
  });

  it("applies assetNames and publicPath to a font of a CDN stylesheet", async () => {
    serve(
      publishedPackage(unpkg, "pkg@1.0.0", {
        "style.css": "@font-face { font-family: Fixture; src: url(./fixture.woff2); }",
        "fixture.woff2": woff2Bytes,
      }),
    );
    const result = await buildStylesheet('@import "pkg@1.0.0/style.css";', unpkg.options, {
      loader: { ".woff2": "file" },
      assetNames: "fonts/[name].[hash]",
      publicPath: "https://static.example.test/app",
    });
    const font = outputFile(result, ".woff2");
    expect(font.path).toMatch(/[/\\]out[/\\]fonts[/\\]fixture\.[A-Z0-9]{8}\.woff2$/u);
    expect(cssUrls(outputText(result, "stdin.css"))).toEqual([
      `https://static.example.test/app/fonts/${basename(font.path)}`,
    ]);
  });

  it("keeps a data: URL of a CDN stylesheet as it is", async () => {
    const dataUrl = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
    serve(
      publishedPackage(unpkg, "pkg@1.0.0", {
        "style.css": `.fixture { background: url(${dataUrl}); }`,
      }),
    );
    const result = await buildStylesheet('@import "pkg@1.0.0/style.css";', unpkg.options);
    expect(cssUrls(outputText(result, "stdin.css"))).toEqual([dataUrl]);
  });

  // "url(#blur)" names an element of the document. It is no "#name" import of the package's
  // "imports" field.
  it("keeps url(#blur) of a CDN stylesheet as it is, quoted or not", async () => {
    serve(
      publishedPackage(unpkg, "pkg@1.0.0", {
        "style.css": '.fixture { filter: url(#blur); clip-path: url("#clip"); }',
      }),
    );
    const result = await buildStylesheet('@import "pkg@1.0.0/style.css";', unpkg.options);
    expect(cssUrls(outputText(result, "stdin.css"))).toEqual(["#blur", "#clip"]);
  });

  it("keeps url(#blur) of a stylesheet from an esm.sh build URL as it is", async () => {
    serve([
      cdnBody(
        "https://esm.sh/pkg@1.0.0/style.css?target=es2022",
        ".fixture { filter: url(#blur); }",
      ),
    ]);
    const result = await buildStylesheet('@import "pkg@1.0.0/style.css";', esmSh.options);
    expect(cssUrls(outputText(result, "stdin.css"))).toEqual(["#blur"]);
  });

  // README, "Loaders": esbuild has no loader for a font. The plugin reports that with the URL,
  // the extension, and the option to set, where the bytes would give a JavaScript syntax error.
  it("fails with an error that names the URL and the loader option for a font that has no loader", async () => {
    serve(
      publishedPackage(unpkg, "pkg@1.0.0", {
        "style.css": "@font-face { font-family: Fixture; src: url(./fixture.woff2); }",
        "fixture.woff2": woff2Bytes,
      }),
    );
    const errors = await buildErrors(
      buildStylesheet('@import "pkg@1.0.0/style.css";', unpkg.options),
    );
    expect(errors).toEqual([
      'No loader is configured for ".woff2" files: https://unpkg.com/pkg@1.0.0/fixture.woff2. Set a loader for the extension in esbuild\'s "loader" option, such as loader: { ".woff2": "file" }, or set the plugin\'s "defaultLoader" option.',
    ]);
  });
});

describe("a path without ./ in a stylesheet from a CDN", () => {
  // In CSS, "fonts/fixture.woff2" is a relative URL. esbuild tries the relative path first for
  // "@import" and "url()", and a package of that name only when no such file exists.

  // KaTeX and many other stylesheets write URLs so. No route serves a package named "fonts",
  // so the ledger fails the test if the plugin reads the path as a package.
  it.each(publishedCdns)(
    "resolves url(fonts/fixture.woff2) against the URL of the stylesheet on $name",
    async ({ cdn }) => {
      serve(
        publishedPackage(cdn, "pkg@1.0.0", {
          "dist/style.css": "@font-face { font-family: Fixture; src: url(fonts/fixture.woff2); }",
          "dist/fonts/fixture.woff2": woff2Bytes,
        }),
      );
      const result = await buildStylesheet('@import "pkg@1.0.0/dist/style.css";', published(cdn), {
        loader: { ".woff2": "file" },
      });
      // The ledger checks the URL of the request. The module ID is that URL; on esm.sh it can
      // have a query, which is the subject of other tests, as the name of the emitted file is.
      const modulePaths = cdnModuleIds(result).map((url) => url.replace(/\?.*$/u, ""));
      expect(modulePaths).toContain(`${cdn.base}/pkg@1.0.0/dist/fonts/fixture.woff2`);
      const emitted = result.outputFiles.filter((file) =>
        Buffer.from(file.contents).equals(Buffer.from(woff2Bytes)),
      );
      expect(emitted).toHaveLength(1);
    },
  );

  // The same for "@import": "base.css" is the file beside the stylesheet, not a package.
  it('resolves @import "base.css" against the URL of the stylesheet', async () => {
    serve(
      publishedPackage(unpkg, "pkg@1.0.0", {
        "style.css": '@import "base.css";\n.fixture { color: red; }',
        "base.css": ".base { color: blue; }",
      }),
    );
    const result = await buildStylesheet('@import "pkg@1.0.0/style.css";', unpkg.options);
    expect(outputText(result, "stdin.css")).toMatch(/\.base[\s\S]*\.fixture/u);
    expect(cdnModuleIds(result)).toEqual([
      "https://unpkg.com/pkg@1.0.0/base.css",
      "https://unpkg.com/pkg@1.0.0/style.css",
    ]);
  });

  it("resolves quoted and unquoted tokens, with a query and with a fragment, as relative URLs", async () => {
    serve([
      ...publishedPackage(unpkg, "pkg@1.0.0", {
        "style.css": `@font-face { font-family: A; src: url(fonts/a.woff2?v=3#iefix); }
@font-face { font-family: B; src: url("fonts/b.woff2"); }
.icons { background: url('img/icons.svg#home'); }`,
        "fonts/b.woff2": woff2Bytes,
        "img/icons.svg": svgText,
      }),
      cdnBytes("https://unpkg.com/pkg@1.0.0/fonts/a.woff2?v=3", woff2Bytes),
    ]);
    const result = await buildStylesheet('@import "pkg@1.0.0/style.css";', unpkg.options, {
      loader: { ".woff2": "file", ".svg": "file" },
    });
    expect(cssUrls(outputText(result, "stdin.css"))).toEqual([
      expect.stringMatching(/^\.\/a-[A-Z0-9]{8}\.woff2\?v=3#iefix$/u),
      expect.stringMatching(/^\.\/b-[A-Z0-9]{8}\.woff2$/u),
      expect.stringMatching(/^\.\/icons-[A-Z0-9]{8}\.svg#home$/u),
    ]);
  });

  it("resolves the path against an esm.sh stylesheet in auto mode, with no mark on the request", async () => {
    serve([
      cdnBody(
        "https://esm.sh/pkg@1.0.0/dist/style.css?target=es2022",
        "@font-face { font-family: Fixture; src: url(fonts/fixture.woff2); }",
      ),
      cdnBytes("https://esm.sh/pkg@1.0.0/dist/fonts/fixture.woff2", woff2Bytes),
    ]);
    const result = await buildStylesheet('@import "pkg@1.0.0/dist/style.css";', esmSh.options, {
      loader: { ".woff2": "file" },
    });
    expect(basename(outputFile(result, ".woff2").path)).toMatch(/^fixture-[A-Z0-9]{8}\.woff2$/u);
  });

  it("keeps the media query and the layer of an @import with such a path", async () => {
    serve(
      publishedPackage(unpkg, "pkg@1.0.0", {
        "style.css":
          '@import "wide.css" screen and (min-width: 600px);\n@import "base.css" layer(base);\n.fixture { color: red; }',
        "wide.css": ".wide { color: blue; }",
        "base.css": ".base { color: green; }",
      }),
    );
    const result = await buildStylesheet('@import "pkg@1.0.0/style.css";', unpkg.options);
    const css = outputText(result, "stdin.css");
    expect(css).toMatch(/@media screen and \(min-width: 600px\) \{\s*\.wide \{/u);
    expect(css).toMatch(/@layer base \{\s*\.base \{/u);
  });

  it("resolves the path against the URL that a redirect of the stylesheet leads to", async () => {
    serve([
      {
        url: "https://example.test/latest/style.css",
        response: () => HttpResponse.redirect("https://example.test/v2/css/style.css", 302),
      },
      cdnBody(
        "https://example.test/v2/css/style.css",
        '@import "base.css";\n@font-face { font-family: Fixture; src: url(fonts/fixture.woff2); }',
      ),
      cdnBody("https://example.test/v2/css/base.css", ".base { color: blue; }"),
      cdnBytes("https://example.test/v2/css/fonts/fixture.woff2", woff2Bytes),
    ]);
    const result = await buildStylesheet(
      "@import url(https://example.test/latest/style.css);",
      unpkg.options,
      { loader: { ".woff2": "file" } },
    );
    expect(outputText(result, "stdin.css")).toContain(".base");
    expect(cdnModuleIds(result)).toContain("https://example.test/v2/css/fonts/fixture.woff2");
  });

  // The importing package declares "icons", so the path is a file of that package. The ledger
  // has no route for "pkg@1.0.0/icons/home.svg": the plugin must not request it.
  it("reads the path as a package when the importing package declares a dependency of that name", async () => {
    serve([
      ...publishedPackage(
        unpkg,
        "pkg@1.0.0",
        { "style.css": ".home { background: url(icons/home.svg); }" },
        { dependencies: { icons: "2.0.0" } },
      ),
      ...publishedPackage(unpkg, "icons@2.0.0", { "home.svg": svgText }),
    ]);
    const result = await buildStylesheet('@import "pkg@1.0.0/style.css";', unpkg.options, {
      loader: { ".svg": "file" },
    });
    expect(cdnModuleIds(result)).toContain("https://unpkg.com/icons@2.0.0/home.svg");
  });

  // esbuild's order for a stylesheet on disk: the relative file, and then a package.
  it("reads the path as a package when the stylesheet has no such file beside it", async () => {
    serve([
      ...publishedPackage(unpkg, "pkg@1.0.0", {
        "style.css": '@import "tokens/base.css";\n.fixture { color: red; }',
      }),
      cdnMissing("https://unpkg.com/pkg@1.0.0/tokens/base.css"),
      syntheticManifest(unpkg, "tokens", "latest", "1.3.0"),
      ...publishedFiles(unpkg, "tokens@1.3.0", { "base.css": ".tokens { color: blue; }" }),
    ]);
    const result = await buildStylesheet('@import "pkg@1.0.0/style.css";', unpkg.options);
    expect(outputText(result, "stdin.css")).toMatch(/\.tokens[\s\S]*\.fixture/u);
    expect(cdnModuleIds(result)).toEqual([
      "https://unpkg.com/pkg@1.0.0/style.css",
      "https://unpkg.com/tokens@1.3.0/base.css",
    ]);
  });

  it("requests the file of a path that two stylesheets of one directory name once", async () => {
    serve(
      publishedPackage(unpkg, "pkg@1.0.0", {
        "style.css": '@import "./a.css";\n@import "./b.css";',
        "a.css": ".a { background: url(image.png); }",
        "b.css": ".b { background: url(image.png); }",
        "image.png": pngBytes,
      }),
    );
    const result = await buildStylesheet('@import "pkg@1.0.0/style.css";', unpkg.options, {
      loader: { ".png": "file" },
    });
    expect(result.outputFiles.filter((file) => file.path.endsWith(".png"))).toHaveLength(1);
  });
});

describe("@import chains across packages", () => {
  it.each(publishedCdns)(
    "follows @import from the entry to a package and on to its dependency on $name",
    async ({ cdn }) => {
      serve([
        ...publishedPackage(
          cdn,
          "theme@1.0.0",
          { "style.css": '@import "tokens/base.css";\n.theme { color: red; }' },
          { dependencies: { tokens: "^1.2.0" } },
        ),
        // The manifest of the range is the manifest of the exact version: one request.
        syntheticManifest(cdn, "tokens", "^1.2.0", "1.3.0"),
        ...publishedFiles(cdn, "tokens@1.3.0", { "base.css": ".tokens { color: blue; }" }),
      ]);
      const result = await buildStylesheet('@import "theme@1.0.0/style.css";', published(cdn));
      const css = outputText(result, "stdin.css");
      expect(css.indexOf(".tokens")).toBeGreaterThan(-1);
      expect(css.indexOf(".tokens")).toBeLessThan(css.indexOf(".theme"));
      expect(cdnModuleIds(result)).toEqual([
        cdn.fileUrl("theme@1.0.0/style.css"),
        cdn.fileUrl("tokens@1.3.0/base.css"),
      ]);
    },
  );

  it("puts a stylesheet that two packages import into the output one time", async () => {
    const library = (name: string) =>
      publishedPackage(
        unpkg,
        `${name}@1.0.0`,
        { "style.css": `@import "tokens/base.css";\n.${name} { top: 0; }` },
        { dependencies: { tokens: "1.3.0" } },
      );
    serve([
      ...library("first"),
      ...library("second"),
      ...publishedPackage(unpkg, "tokens@1.3.0", { "base.css": ".tokens { color: blue; }" }),
    ]);
    const result = await buildStylesheet(
      '@import "first@1.0.0/style.css";\n@import "second@1.0.0/style.css";',
      unpkg.options,
    );
    expect(outputText(result, "stdin.css").match(/\.tokens/gu)).toHaveLength(1);
  });
});

describe("CSS modules from a package", () => {
  const moduleFiles = { "button.module.css": ".button { color: red; }\n.active { color: blue; }" };
  const source = 'import styles from "pkg@1.0.0/button.module.css"; export const actual = styles;';
  const runOptions: BuildOptions = { format: "iife", globalName: "result", outdir: "out" };

  /** Checks that the JavaScript exports the generated class names and that the CSS has them. */
  function expectLocalClassNames(result: Awaited<ReturnType<typeof buildFeature>>) {
    const styles = readCdnCaseValue(outputText(result, "stdin.js")) as Record<string, string>;
    expect(Object.keys(styles).sort()).toEqual(["active", "button"]);
    expect(styles.button).not.toBe("button");
    expect(outputText(result, "stdin.css")).toContain(`.${styles.button} {`);
    expect(outputText(result, "stdin.css")).toContain(`.${styles.active} {`);
  }

  // esbuild's default loader for ".module.css" is "local-css". With the "css" loader the
  // import gives an empty object, and the class names stay global.
  it.each(publishedCdns)(
    "loads a .module.css file with the local-css loader on $name, as esbuild does by default",
    async ({ cdn }) => {
      serve(publishedPackage(cdn, "pkg@1.0.0", moduleFiles));
      expectLocalClassNames(await buildFeature(source, published(cdn), runOptions));
    },
  );

  it('prefers loader: { ".module.css": "css" } to the default for the longer extension', async () => {
    serve(publishedPackage(unpkg, "pkg@1.0.0", moduleFiles));
    const result = await buildFeature(source, unpkg.options, {
      ...runOptions,
      loader: { ".module.css": "css" },
    });
    expect(readCdnCaseValue(outputText(result, "stdin.js"))).toEqual({});
    expect(outputText(result, "stdin.css")).toContain(".button {");
  });

  it('applies loader: { ".css": "text" } to style.css and not to button.module.css', async () => {
    serve(
      publishedPackage(unpkg, "pkg@1.0.0", { ...moduleFiles, "style.css": ".global { top: 0; }" }),
    );
    const result = await buildFeature(
      `import styles from "pkg@1.0.0/button.module.css";
       import text from "pkg@1.0.0/style.css";
       export const actual = [typeof styles.button, text];`,
      unpkg.options,
      { ...runOptions, loader: { ".css": "text" } },
    );
    expect(readCdnCaseValue(outputText(result, "stdin.js"))).toEqual([
      "string",
      ".global { top: 0; }",
    ]);
  });

  // An entry of esbuild's loader option can have two dots. The longest extension that has an
  // entry wins, as in esbuild.
  it('applies loader: { ".module.css": "local-css" } to a .module.css file', async () => {
    serve(publishedPackage(unpkg, "pkg@1.0.0", moduleFiles));
    expectLocalClassNames(
      await buildFeature(source, unpkg.options, {
        ...runOptions,
        loader: { ".module.css": "local-css" },
      }),
    );
  });

  it.each(publishedCdns)(
    'exports the class names with loader: { ".css": "local-css" } on $name',
    async ({ cdn }) => {
      serve(publishedPackage(cdn, "pkg@1.0.0", moduleFiles));
      expectLocalClassNames(
        await buildFeature(source, published(cdn), {
          ...runOptions,
          loader: { ".css": "local-css" },
        }),
      );
    },
  );

  it("loads a global stylesheet with the css loader: the default import is an empty object", async () => {
    serve(publishedPackage(unpkg, "pkg@1.0.0", { "style.css": rule }));
    const result = await buildFeature(
      'import styles from "pkg@1.0.0/style.css"; export const actual = styles;',
      unpkg.options,
      runOptions,
    );
    expect(readCdnCaseValue(outputText(result, "stdin.js"))).toEqual({});
  });
});

describe("a stylesheet of the user beside CDN imports", () => {
  const projectOptions = (entry: string, plugin: Options, options: BuildOptions = {}) =>
    featureBuildOptions(plugin, {
      absWorkingDir: project.root,
      entryPoints: [entry],
      outdir: "out",
      ...options,
    });

  it("bundles ./local.css and url(./image.png) from disk beside a package stylesheet", async () => {
    await project.write({
      "app.css":
        '@import "./local.css";\n@import "pkg@1.0.0/style.css";\n.app { background: url(./image.png); }',
      "local.css": ".local { color: blue; }",
      "image.png": pngBytes,
    });
    serve(publishedPackage(unpkg, "pkg@1.0.0", { "style.css": rule }));
    const result = await build(
      projectOptions("app.css", unpkg.options, { loader: { ".png": "file" } }),
    );
    expect(result.warnings).toEqual([]);
    const css = outputText(result, "app.css");
    expect(css).toMatch(/\.local[\s\S]*\.fixture[\s\S]*\.app/u);
    expect(Buffer.from(outputFile(result, ".png").contents)).toEqual(Buffer.from(pngBytes));
  });

  // esbuild resolves a CSS path without "./" as a relative path first. The plugin asks esbuild
  // before it reads the path as a package name. No route serves "other.css" as a package.
  it('resolves @import "other.css" to the file beside the stylesheet', async () => {
    await project.write({
      "app.css": '@import "other.css";\n.app { color: red; }',
      "other.css": ".other { color: blue; }",
    });
    const result = await build(projectOptions("app.css", unpkg.options));
    expect(outputText(result, "app.css")).toMatch(/\.other[\s\S]*\.app/u);
    expect(cdnModuleIds(result)).toEqual([]);
  });

  // The same for a url() token: "image.png" is the file beside the stylesheet.
  it("resolves url(image.png) to the file beside the stylesheet", async () => {
    await project.write({
      "app.css": ".app { background: url(image.png); }",
      "image.png": pngBytes,
    });
    const result = await build(
      projectOptions("app.css", unpkg.options, { loader: { ".png": "file" } }),
    );
    expect(Buffer.from(outputFile(result, ".png").contents)).toEqual(Buffer.from(pngBytes));
    expect(cdnModuleIds(result)).toEqual([]);
  });

  it("resolves a file with @ in its name, and keeps the query and fragment of a token", async () => {
    // "logo@2x.png" would be the package "logo" at the version "2x.png".
    await project.write({
      "app.css":
        '@import "print.css" print;\n.a { background: url(logo@2x.png); }\n.b { background: url("img/sprite.png?v=2#top"); }',
      "logo@2x.png": pngBytes,
      "img/sprite.png": woff2Bytes,
      "print.css": ".print { color: black; }",
    });
    const result = await build(
      projectOptions("app.css", unpkg.options, { loader: { ".png": "file" } }),
    );
    expect(result.warnings).toEqual([]);
    const css = outputText(result, "app.css");
    expect(css).toMatch(/@media print \{\s*\.print \{/u);
    expect(cssUrls(css)).toEqual([
      expect.stringMatching(/^\.\/logo@2x-[A-Z0-9]{8}\.png$/u),
      expect.stringMatching(/^\.\/sprite-[A-Z0-9]{8}\.png\?v=2#top$/u),
    ]);
    expect(cdnModuleIds(result)).toEqual([]);
  });

  it("resolves a stylesheet that a JavaScript file of the user imports, and its paths, from disk", async () => {
    await project.write({
      "main.js": 'import "./styles/app.css";',
      "styles/app.css": '@import "theme/dark.css";\n.app { background: url(image.png); }',
      "styles/theme/dark.css": ".dark { color: white; }",
      "styles/image.png": pngBytes,
    });
    const result = await build(
      projectOptions("main.js", unpkg.options, { loader: { ".png": "file" } }),
    );
    expect(outputText(result, "main.css")).toMatch(/\.dark[\s\S]*\.app/u);
    expect(cdnModuleIds(result)).toEqual([]);
  });

  it('still requests a package for @import "pkg/style.css" when no such file is beside the stylesheet', async () => {
    await project.write({ "app.css": '@import "pkg/style.css";\n.app { color: red; }' });
    serve([
      syntheticManifest(unpkg, "pkg", "latest", "1.0.0"),
      ...publishedFiles(unpkg, "pkg@1.0.0", { "style.css": rule }),
    ]);
    const result = await build(projectOptions("app.css", unpkg.options));
    expect(outputText(result, "app.css")).toMatch(hasRule);
    expect(cdnModuleIds(result)).toEqual(["https://unpkg.com/pkg@1.0.0/style.css"]);
  });

  it("keeps url(#blur) and a data: URL of the user's stylesheet as they are", async () => {
    const dataUrl = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
    const result = await buildStylesheet(
      `.app { filter: url(#blur); background: url(${dataUrl}); }`,
      unpkg.options,
    );
    expect(cssUrls(outputText(result, "stdin.css"))).toEqual(["#blur", dataUrl]);
  });

  it("requests the manifest of a package one time for its stylesheet and its JavaScript", async () => {
    await project.write({
      "app.js": 'import "pkg@1.0.0/style.css"; export { actual } from "pkg@1.0.0";',
    });
    serve([
      publishedManifest(unpkg, "pkg@1.0.0"),
      ...publishedFiles(unpkg, "pkg@1.0.0", {
        "index.js": "export const actual = 42;",
        "style.css": rule,
      }),
    ]);
    const result = await build(
      projectOptions("app.js", unpkg.options, { format: "iife", globalName: "result" }),
    );
    expect(readCdnCaseValue(outputText(result, "app.js"))).toBe(42);
    expect(outputText(result, "app.css")).toMatch(hasRule);
  });
});
