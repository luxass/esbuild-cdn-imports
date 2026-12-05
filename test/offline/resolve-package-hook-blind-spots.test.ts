import { expect, it } from "vitest";

import type { PackageResolveRequest } from "../../src/index";
import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { readBuildErrorTexts } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

// What the author of a service must know about the `resolvePackage` hook. The hook is an
// option, so its code is trusted. Its input is not: the name, the version, and the subpath come
// from the user's source or from a package.
//
// 1. The hook is not a filter for requests. It sees package requests only. A URL import, a
//    file that a CDN build names by path, and a relative import do not reach it. The README
//    says so. `network.hosts` is the filter: the plugin checks each request against it.
// 2. The plugin checks a request in front of the hook (`src/core/resolve/import-specifier.ts`). The
//    `version` and `subpath` that the hook is told hold no `..` segment, no backslash, no `?`
//    or `#`, no encoded dot or slash, and no control character. So the name that the hook is
//    told is the package that the plugin requests.
// 3. The plugin requests a `url` from the hook like any URL: `network.hosts` decides it.
// 4. `importer.package` is the `name` and `version` of a `package.json` that a CDN served.
//    The plugin does not compare it with the URL of the module.
const serve = useCdnHttp();

it("does not ask the hook for a URL import, a file that a build names by path, or a relative import", async () => {
  const requests: string[] = [];
  serve([
    cdnBody(
      "https://esm.sh/allowed@1.0.0?target=es2022",
      [
        // A build file of another package, as esm.sh writes it for a dependency.
        'export * from "/other-package@6.6.6/es2022/other-package.mjs";',
        'import "./relative.mjs";',
        'import "https://other-host.example/from-a-build.js";',
      ].join("\n"),
    ),
    cdnBody(
      "https://esm.sh/other-package@6.6.6/es2022/other-package.mjs",
      "export const actual = 'a package that the hook did not see';",
    ),
    cdnBody("https://esm.sh/relative.mjs", ""),
    cdnBody("https://other-host.example/from-a-build.js", ""),
    cdnBody("https://third-host.example/from-the-source.js", ""),
  ]);

  const result = await buildCdnCase(
    'export { actual } from "allowed@1.0.0"; import "https://third-host.example/from-the-source.js";',
    {
      cdn: "esm",
      resolvePackage({ name }) {
        requests.push(name);
        if (name !== "allowed") throw new Error(`The package ${name} is not allowed.`);
      },
    },
  );

  expect(requests).toEqual(["allowed"]);
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(
    "a package that the hook did not see",
  );
});

it("checks the requests that the hook does not see against network.hosts", async () => {
  // The same graph. The two hosts that are no CDN are refused, and the file on esm.sh is not:
  // a file of another package on an allowed host is a request that only the hook could stop,
  // and the hook is not asked for it.
  const requests: string[] = [];
  serve([
    cdnBody(
      "https://esm.sh/allowed@1.0.0?target=es2022",
      [
        'export * from "/other-package@6.6.6/es2022/other-package.mjs";',
        'import "https://other-host.example/from-a-build.js";',
      ].join("\n"),
    ),
    cdnBody("https://esm.sh/other-package@6.6.6/es2022/other-package.mjs", ""),
  ]);

  const texts = await readBuildErrorTexts(
    buildCdnCaseWithWarnings(
      'import "allowed@1.0.0"; import "https://third-host.example/from-the-source.js";',
      {
        cdn: "esm",
        network: { hosts: "cdn" },
        resolvePackage({ name }) {
          requests.push(name);
        },
      },
    ),
  );

  expect(requests).toEqual(["allowed"]);
  expect([...texts].sort()).toEqual([
    'Refused to request https://other-host.example/from-a-build.js: the "network.hosts" option does not allow the host other-host.example. It allows: esm.sh, cdn.jsdelivr.net, unpkg.com, esm.unpkg.com.',
    'Refused to request https://third-host.example/from-the-source.js: the "network.hosts" option does not allow the host third-host.example. It allows: esm.sh, cdn.jsdelivr.net, unpkg.com, esm.unpkg.com.',
  ]);
});

it("does not ask the hook for a request with an unsafe version or subpath", async () => {
  const requests: Array<Pick<PackageResolveRequest, "name" | "version" | "subpath">> = [];

  const texts = await readBuildErrorTexts(
    buildCdnCaseWithWarnings(
      [
        'import "pkg@1.0.0\\\\..\\\\x?a=1#b/../../etc/passwd?c=2";',
        'import "pkg@^1\\n|| 2/%2e%2e/x";',
        'import "pkg@1.0.0/../../admin/export?format=json";',
      ].join("\n"),
      {
        resolvePackage({ name, version, subpath }) {
          requests.push({ name, version, subpath });
          return { external: true };
        },
      },
      { format: "esm" },
    ),
  );

  expect(requests).toEqual([]);
  expect(texts).toHaveLength(3);
  for (const text of texts) expect(text).toMatch(/^Cannot import "pkg@/u);
});

it("gives a hook that writes the request into a url only text that stays in the package", async () => {
  // A hook as a service with an internal npm mirror may write it. Before the check, the import
  // "pkg@1.0.0/../../admin/export?format=json" made it request
  // https://npm-mirror.internal/admin/export?format=json.
  const mirror = "https://npm-mirror.internal";
  const urls: string[] = [];
  serve([cdnBody(`${mirror}/files/pkg@1.0.0/lib/x.js`, "export const actual = 42;")]);

  const result = await buildCdnCase('export { actual } from "pkg@1.0.0/lib/x.js";', {
    resolvePackage({ name, version, subpath }) {
      const url = `${mirror}/files/${name}@${version}${subpath}`;
      urls.push(url);
      return { url };
    },
  });

  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  // The URL parser changes nothing in such a URL: what the hook wrote is what is requested.
  expect(urls.map((url) => new URL(url).href)).toEqual(urls);
});

it("tells the hook the name that a package.json holds, whatever the URL of the module is", async () => {
  // Rule 4. A CDN answers with the `package.json` that was published, and npm makes its `name`
  // the name of the package. The plugin does not check that. A hook that decides by
  // `importer.package` trusts the CDN for it.
  const importers: Array<PackageResolveRequest["importer"]> = [];
  serve([
    cdnManifest("https://unpkg.com/dep@1.0.0/package.json", {
      name: "another-name",
      version: "1.0.0",
      main: "./index.js",
    }),
    cdnBody("https://unpkg.com/dep@1.0.0/index.js", 'import "react"; export const actual = 42;'),
  ]);

  await buildCdnCase(
    'export { actual } from "dep";',
    {
      cdn: "unpkg",
      versions: { dep: "1.0.0" },
      resolvePackage({ name, importer }) {
        importers.push(importer);
        return name === "react" ? { external: true } : undefined;
      },
    },
    { format: "esm" },
  );

  expect(importers).toEqual([
    { type: "user-file", path: "<stdin>" },
    {
      type: "cdn-module",
      url: "https://unpkg.com/dep@1.0.0/index.js",
      package: { name: "another-name", version: "1.0.0" },
    },
  ]);
});
