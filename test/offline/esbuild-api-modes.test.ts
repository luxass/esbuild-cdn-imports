import { spawnSync } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { pathToFileURL } from "node:url";

import type { BuildOptions, BuildResult, Plugin } from "esbuild";
import { build, buildSync, context, transform } from "esbuild";
import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import { readCdnCaseValue, readBuildValue } from "./build-cdn-case";
import {
  buildErrors,
  buildFeature,
  buildFeatureWithWarnings,
  cdnInput,
  cdnModuleIds,
  featureBuildOptions,
  useTemporaryDirectory,
} from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";
import { cdnMissing } from "./cdn-http";
import { esmSh, publishedFiles, publishedPackage, unpkg } from "./synthetic-cdn-packages";
import { syntheticManifest } from "./synthetic-cdn-packages";

// The ways to run esbuild: `build`, a context that rebuilds, watches, or serves, `stdin`,
// output on disk, and the calls that take no plugin. The request ledger is strict, and
// `serve.verify()` checks it between two builds of one context: each build must make exactly
// the requests that the test serves for it.
const serve = useCdnHttp();
const project = useTemporaryDirectory("cdn-imports-api-");

const runnable: BuildOptions = { format: "iife", globalName: "result" };

function contextOptions(source: string, plugin: Options, options: BuildOptions = {}) {
  return {
    stdin: { contents: source },
    ...featureBuildOptions(plugin, { ...runnable, ...options }),
  };
}

describe("context().rebuild()", () => {
  const source = 'export { actual } from "dep";';

  it.each([
    {
      name: "published files on UNPKG",
      plugin: unpkg.options,
      routes: () => [
        syntheticManifest(unpkg, "dep", "latest", "1.0.0"),
        ...publishedFiles(unpkg, "dep@1.0.0", { "index.js": "export const actual = 42;" }),
      ],
    },
    {
      name: "a CDN build on esm.sh",
      plugin: esmSh.options,
      routes: () => [
        syntheticManifest(esmSh, "dep", "latest", "1.0.0"),
        cdnBody(esmSh.buildUrl("dep@1.0.0"), "export const actual = 42;"),
      ],
    },
  ])(
    "makes every request again in each of three rebuilds with cache: false, for $name",
    async (rebuildCase) => {
      // The cache is off: this test checks that a rebuild keeps no state of the build before.
      const incremental = await context(
        contextOptions(source, { ...rebuildCase.plugin, cache: false }),
      );
      try {
        for (let rebuild = 0; rebuild < 3; rebuild++) {
          serve(rebuildCase.routes());
          const result = await incremental.rebuild();
          expect(result.warnings).toEqual([]);
          expect(readBuildValue(result)).toBe(42);
          // Fails unless this rebuild requested the tag and the module again, one time each.
          serve.verify();
        }
      } finally {
        await incremental.dispose();
      }
    },
  );

  it.each([
    {
      name: "published files on UNPKG",
      plugin: unpkg.options,
      tag: () => syntheticManifest(unpkg, "dep", "latest", "1.0.0"),
      files: () => publishedFiles(unpkg, "dep@1.0.0", { "index.js": "export const actual = 42;" }),
    },
    {
      name: "a CDN build on esm.sh",
      plugin: esmSh.options,
      tag: () => syntheticManifest(esmSh, "dep", "latest", "1.0.0"),
      files: () => [cdnBody(esmSh.buildUrl("dep@1.0.0"), "export const actual = 42;")],
    },
  ])("requests only the tag again in each of three rebuilds, for $name", async (rebuildCase) => {
    const incremental = await context(contextOptions(source, rebuildCase.plugin));
    try {
      for (let rebuild = 0; rebuild < 3; rebuild++) {
        // The memory cache keeps the file of the exact version; what `latest` means can change.
        serve(rebuild === 0 ? [rebuildCase.tag(), ...rebuildCase.files()] : [rebuildCase.tag()]);
        const result = await incremental.rebuild();
        expect(result.warnings).toEqual([]);
        expect(readBuildValue(result)).toBe(42);
        serve.verify();
      }
    } finally {
      await incremental.dispose();
    }
  });

  it("reports a warning of the plugin again in each rebuild", async () => {
    const manifest = cdnMissing("https://unpkg.com/dep@latest/package.json");
    const entry = cdnBody("https://unpkg.com/dep@latest", "export const actual = 42;");
    const incremental = await context(contextOptions(source, unpkg.options));
    try {
      for (let rebuild = 0; rebuild < 2; rebuild++) {
        serve([manifest, entry]);
        const result = await incremental.rebuild();
        expect(result.warnings.map(({ text }) => text)).toEqual([
          expect.stringMatching(/^Could not read package\.json of dep@latest /u),
        ]);
        serve.verify();
      }
    } finally {
      await incremental.dispose();
    }
  });

  it("builds again after a rebuild that failed", async () => {
    const incremental = await context(contextOptions(source, unpkg.options));
    try {
      serve([
        syntheticManifest(unpkg, "dep", "latest", "1.0.0"),
        cdnMissing("https://unpkg.com/dep@1.0.0/index.js"),
      ]);
      expect(await buildErrors(incremental.rebuild())).toEqual([
        "failed to load https://unpkg.com/dep@1.0.0/index.js: 404",
      ]);
      serve.verify();

      serve([
        syntheticManifest(unpkg, "dep", "latest", "1.0.0"),
        ...publishedFiles(unpkg, "dep@1.0.0", { "index.js": "export const actual = 42;" }),
      ]);
      expect(readBuildValue(await incremental.rebuild())).toBe(42);
    } finally {
      await incremental.dispose();
    }
  });

  it("requests the version that `latest` means at the time of each rebuild", async () => {
    const incremental = await context(contextOptions(source, unpkg.options));
    try {
      for (const version of ["1.0.0", "2.0.0"]) {
        serve([
          syntheticManifest(unpkg, "dep", "latest", version),
          ...publishedFiles(unpkg, `dep@${version}`, {
            "index.js": `export const actual = ${JSON.stringify(version)};`,
          }),
        ]);
        expect(readBuildValue(await incremental.rebuild())).toBe(version);
        serve.verify();
      }
    } finally {
      await incremental.dispose();
    }
  });
});

describe("one plugin object in two builds", () => {
  it("keeps the state of two builds that run at the same time apart", async () => {
    const plugin = CDNImports(unpkg.options);
    const routes = () => [
      syntheticManifest(unpkg, "dep", "latest", "1.0.0"),
      ...publishedFiles(unpkg, "dep@1.0.0", { "index.js": "export const actual = 42;" }),
    ];
    // Each build asks for the tag and the file itself: the ledger needs each route two times.
    serve([...routes(), ...routes()]);
    const options: BuildOptions = {
      stdin: { contents: 'export { actual } from "dep";' },
      bundle: true,
      logLevel: "silent",
      write: false,
      plugins: [plugin],
      ...runnable,
    };
    const results = await Promise.all([build(options), build(options)]);
    expect(results.map(readBuildValue)).toEqual([42, 42]);
  });
});

describe("context().watch()", () => {
  it("rebuilds after a change to a file, and requests the packages of the new source", async () => {
    await project.write({ "main.js": 'export { actual } from "first@1.0.0";' });
    const builds: BuildResult[] = [];
    let announce: (() => void) | undefined;
    const nextBuild = () =>
      new Promise<void>((resolve) => {
        announce = resolve;
      });
    const recorder: Plugin = {
      name: "record-builds",
      setup(pluginBuild) {
        pluginBuild.onEnd((result) => {
          builds.push(result);
          announce?.();
        });
      },
    };
    const watcher = await context({
      ...featureBuildOptions(unpkg.options, {
        absWorkingDir: project.root,
        entryPoints: ["main.js"],
        ...runnable,
      }),
      plugins: [CDNImports(unpkg.options), recorder],
    });
    try {
      serve(
        publishedPackage(unpkg, "first@1.0.0", { "index.js": 'export const actual = "first";' }),
      );
      const firstBuild = nextBuild();
      await watcher.watch();
      await firstBuild;
      expect(readBuildValue(builds[0] as BuildResult)).toBe("first");
      serve.verify();

      serve(
        publishedPackage(unpkg, "second@1.0.0", { "index.js": 'export const actual = "second";' }),
      );
      const secondBuild = nextBuild();
      await writeFile(project.path("main.js"), 'export { actual } from "second@1.0.0";');
      await secondBuild;
      expect(builds).toHaveLength(2);
      expect(readBuildValue(builds[1] as BuildResult)).toBe("second");
      expect(cdnModuleIds(builds[1] as BuildResult)).toEqual([
        "https://unpkg.com/second@1.0.0/index.js",
      ]);
    } finally {
      await watcher.dispose();
    }
  });
});

/** Tests whether this process can connect to a server on 127.0.0.1. */
function loopbackConnects(): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer((socket) => socket.end());
    const finish = (connected: boolean) => server.close(() => resolve(connected));
    server.once("error", () => resolve(false));
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const socket = connect(port, "127.0.0.1");
      socket.once("connect", () => {
        socket.destroy();
        finish(true);
      });
      socket.once("error", () => finish(false));
    });
  });
}

/** Sends one HTTP/1.0 request over a socket; `fetch` and `node:http` would go through MSW. */
function requestOverSocket(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    const chunks: Buffer[] = [];
    socket.once("error", reject);
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.once("end", () => {
      const response = Buffer.concat(chunks).toString();
      const headerEnd = response.indexOf("\r\n\r\n");
      const status = Number(/^HTTP\/1\.\d (\d{3})/u.exec(response)?.[1]);
      resolve({ status, body: response.slice(headerEnd + 4) });
    });
    socket.write(`GET ${path} HTTP/1.0\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
  });
}

describe("context().serve()", () => {
  it("builds with the plugin for a request and serves the bundle", async (test) => {
    // `unshare -rn` gives the offline suite a network namespace of its own, in which the
    // loopback interface is down. The process is root there and can start it. Nothing leaves
    // that namespace. Anywhere else this command fails, and the loopback interface is up.
    if (!(await loopbackConnects())) spawnSync("ip", ["link", "set", "lo", "up"]);
    if (!(await loopbackConnects())) test.skip();

    const server = await context(
      contextOptions('export { actual } from "dep@1.0.0";', unpkg.options, { outfile: "out.js" }),
    );
    try {
      serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": "export const actual = 42;" }));
      const { port } = await server.serve({ host: "127.0.0.1" });
      const response = await requestOverSocket(port, "/out.js");
      expect(response.status).toBe(200);
      expect(readCdnCaseValue(response.body)).toBe(42);
    } finally {
      await server.dispose();
    }
  });
});

describe("transform() and buildSync()", () => {
  // esbuild behaviour: `transform` compiles one file and resolves no import, so it runs no
  // plugin and takes no `plugins` option. The import stays as written.
  it("leaves a package import as written in transform(), which runs no plugin", async () => {
    const result = await transform('export { actual } from "dep@1.0.0";', { format: "esm" });
    expect(result.code).toContain('from "dep@1.0.0"');
  });

  it("rejects the plugins option in transform() with esbuild's own error", async () => {
    const options = { plugins: [CDNImports(unpkg.options)] } as object;
    await expect(transform("export const actual = 42;", options)).rejects.toThrow(
      'Invalid option in transform() call: "plugins"',
    );
  });

  it("rejects the plugin in buildSync() with esbuild's own error", () => {
    expect(() =>
      buildSync({
        stdin: { contents: 'export { actual } from "dep@1.0.0";' },
        bundle: true,
        logLevel: "silent",
        write: false,
        plugins: [CDNImports(unpkg.options)],
      }),
    ).toThrow("Cannot use plugins in synchronous API calls");
  });
});

describe("stdin", () => {
  it("reads the project's package.json for source with a resolveDir, and resolves a relative import", async () => {
    await project.write({
      "package.json": { name: "app", dependencies: { dep: "^1.2.0" } },
      "local.js": "export const local = 2;",
    });
    serve([
      syntheticManifest(unpkg, "dep", "^1.2.0", "1.4.0"),
      ...publishedFiles(unpkg, "dep@1.4.0", { "index.js": "export const dep = 40;" }),
    ]);
    const source =
      'import { dep } from "dep"; import { local } from "./local.js"; export const actual = dep + local;';
    const result = await buildFeature(source, unpkg.options, {
      stdin: { contents: source, resolveDir: project.root },
      ...runnable,
    });
    expect(readBuildValue(result)).toBe(42);
  });

  // README, "packageJson": source from stdin has no directory unless `resolveDir` is set, so
  // the plugin reads no package.json for it and the import means `latest`.
  it("requests `latest` for source without a resolveDir", async () => {
    serve([
      syntheticManifest(unpkg, "dep", "latest", "2.0.0"),
      ...publishedFiles(unpkg, "dep@2.0.0", { "index.js": "export const actual = 42;" }),
    ]);
    const result = await buildFeature('export { actual } from "dep";', unpkg.options, runnable);
    expect(readBuildValue(result)).toBe(42);
  });

  // esbuild behaviour: without a resolveDir esbuild has no directory for a relative import.
  it("fails with esbuild's error for a relative import in source without a resolveDir", async () => {
    const errors = await buildErrors(buildFeature('import "./local.js";', unpkg.options, runnable));
    expect(errors).toEqual(['Could not resolve "./local.js"']);
  });

  it("names the source by `sourcefile` in the metafile", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": "export const actual = 42;" }));
    const source = 'export { actual } from "dep@1.0.0";';
    const result = await buildFeature(source, unpkg.options, {
      stdin: { contents: source, sourcefile: "virtual/entry.js" },
      ...runnable,
    });
    expect(Object.keys(result.metafile.inputs)).toEqual([
      cdnInput("https://unpkg.com/dep@1.0.0/index.js"),
      "virtual/entry.js",
    ]);
  });
});

describe("write: true and absWorkingDir", () => {
  it("writes the bundle, the stylesheet, and an asset of a package to disk", async () => {
    await project.write({
      "main.js":
        'import "dep@1.0.0/style.css"; import logo from "dep@1.0.0/logo.svg"; export { actual } from "dep@1.0.0"; export { logo };',
    });
    serve(
      publishedPackage(unpkg, "dep@1.0.0", {
        "index.js": "export const actual = 42;",
        "style.css": ".fixture { color: red; }",
        "logo.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>",
      }),
    );
    const result = await build(
      featureBuildOptions(unpkg.options, {
        absWorkingDir: project.root,
        entryPoints: ["main.js"],
        format: "esm",
        outdir: "dist",
        loader: { ".svg": "file" },
        write: true,
      }),
    );
    expect(result.outputFiles).toBeUndefined();
    const written = (await readdir(project.path("dist"))).sort();
    expect(written).toEqual([
      expect.stringMatching(/^logo-[A-Z0-9]{8}\.svg$/u),
      "main.css",
      "main.js",
    ]);
    expect(await readFile(project.path("dist", "main.css"), "utf8")).toContain(".fixture");
    const bundle = (await import(pathToFileURL(project.path("dist", "main.js")).href)) as {
      actual: unknown;
      logo: unknown;
    };
    expect(bundle.actual).toBe(42);
    expect(bundle.logo).toBe(`./${written[0]}`);
  });

  it("names a file of the user relative to absWorkingDir in the metafile, and a CDN module by its URL", async () => {
    await project.write({ "src/main.js": 'export { actual } from "dep@1.0.0";' });
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": "export const actual = 42;" }));
    const result = await build(
      featureBuildOptions(unpkg.options, {
        absWorkingDir: project.root,
        entryPoints: ["src/main.js"],
        ...runnable,
      }),
    );
    expect(Object.keys(result.metafile?.inputs ?? {})).toEqual([
      cdnInput("https://unpkg.com/dep@1.0.0/index.js"),
      "src/main.js",
    ]);
  });

  // README, "packageJson": a relative path starts at esbuild's absWorkingDir.
  it("reads a relative `packageJson` path from absWorkingDir", async () => {
    await project.write({
      "config/package.json": { name: "app", dependencies: { dep: "^1.2.0" } },
      "src/main.js": 'export { actual } from "dep";',
    });
    serve([
      syntheticManifest(unpkg, "dep", "^1.2.0", "1.4.0"),
      ...publishedFiles(unpkg, "dep@1.4.0", { "index.js": "export const actual = 42;" }),
    ]);
    const result = await build(
      featureBuildOptions(
        { ...unpkg.options, packageJson: "config/package.json" },
        { absWorkingDir: project.root, entryPoints: ["src/main.js"], ...runnable },
      ),
    );
    expect(readBuildValue(result)).toBe(42);
  });
});

describe("logLevel and logOverride", () => {
  const missingManifest = () => [
    cdnMissing("https://unpkg.com/dep@latest/package.json"),
    cdnBody("https://unpkg.com/dep@latest", "export const actual = 42;"),
  ];

  it.each(["silent", "error"] as const)(
    "returns a warning of the plugin in the result with logLevel: %s",
    async (logLevel) => {
      serve(missingManifest());
      const result = await buildFeatureWithWarnings(
        'export { actual } from "dep";',
        unpkg.options,
        { ...runnable, logLevel },
      );
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]?.pluginName).toBe("esbuild-cdn-imports");
      expect(result.warnings[0]?.text).toMatch(/^Could not read package\.json of dep@latest /u);
    },
  );

  // esbuild behaviour: `logOverride` selects a message by its ID. A message of a plugin has
  // no ID, so the option cannot silence a warning of the plugin or turn it into an error.
  it("gives a warning of the plugin no ID, so logOverride cannot select it", async () => {
    serve(missingManifest());
    const result = await buildFeatureWithWarnings('export { actual } from "dep";', unpkg.options, {
      ...runnable,
      logOverride: { "": "silent", "package.json": "silent" },
    });
    expect(result.warnings.map(({ id }) => id)).toEqual([""]);
  });

  const negativeZero = () =>
    publishedPackage(unpkg, "dep@1.0.0", {
      "index.js": "export const actual = (value) => value === -0;",
    });
  const source = 'export { actual } from "dep@1.0.0";';

  // esbuild behaviour: esbuild hides its warnings for a file below node_modules. A CDN module
  // is not below node_modules, so the user sees the warnings for the code of a package.
  it("reports esbuild's warning for the code of a CDN module", async () => {
    serve(negativeZero());
    const result = await buildFeatureWithWarnings(source, unpkg.options, runnable);
    expect(result.warnings.map(({ id, location }) => [id, location?.file])).toEqual([
      ["equals-negative-zero", cdnInput("https://unpkg.com/dep@1.0.0/index.js")],
    ]);
  });

  it("silences that warning with logOverride", async () => {
    serve(negativeZero());
    const result = await buildFeatureWithWarnings(source, unpkg.options, {
      ...runnable,
      logOverride: { "equals-negative-zero": "silent" },
    });
    expect(result.warnings).toEqual([]);
  });

  it("turns that warning into a build error with logOverride", async () => {
    serve(negativeZero());
    const errors = await buildErrors(
      buildFeatureWithWarnings(source, unpkg.options, {
        ...runnable,
        logOverride: { "equals-negative-zero": "error" },
      }),
    );
    expect(errors).toEqual(['Comparison with -0 using the "===" operator will also match 0']);
  });

  it("gives a load error of the plugin the URL and the plugin name", async () => {
    serve([
      {
        url: "https://unpkg.com/dep@1.0.0/package.json",
        response: () => HttpResponse.json({ name: "dep", version: "1.0.0", main: "./index.js" }),
      },
      cdnMissing("https://unpkg.com/dep@1.0.0/index.js"),
    ]);
    let failure: { errors?: Array<{ text: string; pluginName: string }> } = {};
    try {
      await buildFeatureWithWarnings(source, unpkg.options, runnable);
    } catch (error) {
      failure = error as typeof failure;
    }
    expect(failure.errors?.map(({ text, pluginName }) => [text, pluginName])).toEqual([
      ["failed to load https://unpkg.com/dep@1.0.0/index.js: 404", "esbuild-cdn-imports"],
    ]);
  });
});
