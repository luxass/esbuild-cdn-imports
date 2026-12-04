import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { readBuildErrors, readBuildErrorTexts } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

// The `network` option: which hosts and protocols the plugin can request.
//
// Source code selects the URLs that the plugin requests: an import of a URL in a file of the
// user, in a published file of a package, and in a CDN build. In a service that bundles code of
// its users, that import can name a host that only the server can reach, and the answer goes
// back to the user in the bundle or in the build error. `network.hosts` is the control. The
// plugin checks each request in one place, `src/cdn-fetch.ts`, so the rule holds for a
// `package.json`, a probe for a file, and a `url` from the `resolvePackage` hook too.
//
// The strict ledger proves each "no request": a request that no route serves fails the test.
const serve = useCdnHttp();

const internalUrls: Array<[string, string]> = [
  [
    "a cloud metadata address",
    "http://169.254.169.254/latest/meta-data/iam/security-credentials/build-role",
  ],
  ["a loopback IPv4 address with a port", "http://127.0.0.1:2375/info"],
  ["localhost with a port", "http://localhost:9200/_cluster/settings"],
  ["a loopback IPv6 address with a port", "http://[::1]:8500/v1/kv/config"],
  ["a private network address", "http://10.0.0.5/admin/export"],
  [
    "an internal DNS name with a port that is not the default",
    "https://internal.example:8443/api/config",
  ],
];
const httpAllowed = { protocols: ["https:", "http:"] } satisfies Options["network"];
const cdnHosts = "esm.sh, cdn.jsdelivr.net, unpkg.com, esm.unpkg.com";

function importJson(url: string): string {
  return `import data from ${JSON.stringify(url)}; export const actual = data;`;
}

describe("the default: each host, and https: only", () => {
  it.each(internalUrls.filter(([, url]) => url.startsWith("http:")))(
    "refuses %s, because it is an http: URL, and makes no request",
    async (_label, url) => {
      const errors = await readBuildErrors(buildCdnCaseWithWarnings(importJson(url), {}));

      expect(errors.map((error) => error.text)).toEqual([
        `Refused to request ${url}: the "network.protocols" option does not allow http: URLs. To allow them, set network: { protocols: ["https:", "http:"] } in the plugin options.`,
      ]);
      // The error is on the import, and has no stack of the plugin.
      expect(errors[0]?.location).toMatchObject({ file: "<stdin>", line: 1 });
      expect(errors[0]?.notes).toEqual([]);
    },
  );

  it("requests an https: URL on any host, so a service must set network.hosts", async () => {
    const url = "https://internal.example:8443/api/config";
    const secret = { token: "only-the-server-can-read-this" };
    serve([{ url, response: () => HttpResponse.json(secret) }]);

    const result = await buildCdnCase(importJson(url), {});

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toEqual(secret);
  });

  it.each(internalUrls)(
    "requests %s when network.protocols allows http:, as before version 3",
    async (_label, url) => {
      const secret = { SecretAccessKey: "only-the-server-can-read-this" };
      serve([{ url, response: () => HttpResponse.json(secret) }]);

      const result = await buildCdnCase(importJson(url), { network: httpAllowed });

      expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toEqual(secret);
    },
  );
});

describe('network.hosts: "cdn"', () => {
  const network = { hosts: "cdn", ...httpAllowed } satisfies Options["network"];

  it.each(internalUrls)(
    "refuses %s in the user's source and makes no request",
    async (_label, url) => {
      const errors = await readBuildErrors(buildCdnCaseWithWarnings(importJson(url), { network }));

      expect(errors.map((error) => error.text)).toEqual([
        `Refused to request ${url}: the "network.hosts" option does not allow the host ${new URL(url).hostname}. It allows: ${cdnHosts}.`,
      ]);
      expect(errors[0]?.location).toMatchObject({ file: "<stdin>", line: 1 });
    },
  );

  it.each([
    "https://esm.sh/pkg@1.0.0/es2022/pkg.mjs",
    "https://cdn.jsdelivr.net/npm/pkg@1.0.0/index.js",
    "https://unpkg.com/pkg@1.0.0/index.js",
    "https://esm.unpkg.com/pkg@1.0.0",
    // A port is not part of a host name, and a host name has no upper case.
    "https://ESM.SH:8443/pkg@1.0.0/es2022/pkg.mjs",
  ])("requests %s", async (url) => {
    serve([cdnBody(url, "export const actual = 42;")]);

    const result = await buildCdnCase(`export { actual } from ${JSON.stringify(url)};`, {
      network,
    });

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it.each([
    [
      "a name that starts with a CDN host",
      "https://esm.sh.attacker.example/x.js",
      "esm.sh.attacker.example",
    ],
    ["a name that ends with a CDN host", "https://attacker-esm.sh/x.js", "attacker-esm.sh"],
    ["a subdomain of a CDN host", "https://cdn.esm.sh/x.js", "cdn.esm.sh"],
    ["a CDN host with a final dot", "https://esm.sh./x.js", "esm.sh."],
  ])("refuses %s", async (_label, url, host) => {
    expect(
      await readBuildErrorTexts(buildCdnCaseWithWarnings(importJson(url), { network })),
    ).toEqual([
      `Refused to request ${url}: the "network.hosts" option does not allow the host ${host}. It allows: ${cdnHosts}.`,
    ]);
  });

  it("refuses a URL in a published file of a package", async () => {
    const internalUrl = "https://internal.example/v1/secrets.json";
    serve([
      cdnManifest("https://unpkg.com/dep@1.0.0/package.json", {
        name: "dep",
        version: "1.0.0",
        main: "./index.js",
      }),
      cdnBody("https://unpkg.com/dep@1.0.0/index.js", importJson(internalUrl)),
    ]);

    const errors = await readBuildErrors(
      buildCdnCaseWithWarnings('export { actual } from "dep";', {
        cdn: "unpkg",
        versions: { dep: "1.0.0" },
        network,
      }),
    );

    expect(errors.map((error) => error.text)).toEqual([
      `Refused to request ${internalUrl}: the "network.hosts" option does not allow the host internal.example. It allows: ${cdnHosts}.`,
    ]);
    // The import that asked for the URL is the one in the file of the package.
    expect(errors[0]?.location?.file).toBe("cdn-imports:https://unpkg.com/dep@1.0.0/index.js");
  });

  it("refuses a URL in a CDN build", async () => {
    const internalUrl = "https://localhost:3000/internal/flags.json";
    serve([cdnBody("https://esm.sh/dep@1.0.0?target=es2022", importJson(internalUrl))]);

    const errors = await readBuildErrors(
      buildCdnCaseWithWarnings('export { actual } from "dep";', {
        cdn: "esm",
        versions: { dep: "1.0.0" },
        network,
      }),
    );

    expect(errors.map((error) => error.text)).toEqual([
      `Refused to request ${internalUrl}: the "network.hosts" option does not allow the host localhost. It allows: ${cdnHosts}.`,
    ]);
    expect(errors[0]?.location?.file).toBe("cdn-imports:https://esm.sh/dep@1.0.0?target=es2022");
  });

  it("refuses a url that the resolvePackage hook returns", async () => {
    const mirrorUrl = "https://npm-mirror.internal/dep.js";

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "dep";', {
        network,
        resolvePackage: () => ({ url: mirrorUrl }),
      }),
    );

    expect(texts).toEqual([
      `Refused to request ${mirrorUrl}: the "network.hosts" option does not allow the host npm-mirror.internal. It allows: ${cdnHosts}.`,
    ]);
  });
});

describe("network.hosts: a list", () => {
  it("refuses the package.json request of a CDN that the list does not hold", async () => {
    // The `cdn` option is esm.sh, and the list holds unpkg.com only. The request for the exact
    // version is the first request of the import, and it fails the import.
    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "dep";', { cdn: "esm", network: { hosts: ["unpkg.com"] } }),
    );

    expect(texts).toEqual([
      'Refused to request https://esm.sh/dep@latest/package.json: the "network.hosts" option does not allow the host esm.sh. It allows: unpkg.com.',
    ]);
  });

  it("refuses the probe for a file without an extension on a host that the list does not hold", async () => {
    // A probe takes a failed request for "no such file". A refused request is not that.
    const url = "https://unpkg.com/dep@1.0.0/index.js";
    serve([cdnBody(url, 'import "//files.example/lib/util";')]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, {
        network: { hosts: ["unpkg.com"] },
      }),
    );

    expect(texts).toEqual([
      'Refused to request https://files.example/lib/util.js: the "network.hosts" option does not allow the host files.example. It allows: unpkg.com.',
    ]);
  });

  it.each([
    ["the exact name", ["files.example"], "https://files.example/x.js", true],
    ["the exact name on another port", ["files.example"], "https://files.example:8443/x.js", true],
    ["a subdomain of an exact name", ["files.example"], "https://a.files.example/x.js", false],
    ["a name below a pattern", ["*.files.example"], "https://a.files.example/x.js", true],
    [
      "a name two levels below a pattern",
      ["*.files.example"],
      "https://a.b.files.example/x.js",
      true,
    ],
    ["the domain of a pattern itself", ["*.files.example"], "https://files.example/x.js", false],
    [
      "a name that only ends like a pattern",
      ["*.files.example"],
      "https://badfiles.example/x.js",
      false,
    ],
    ["an IPv4 address in the list", ["127.0.0.1"], "https://127.0.0.1:8443/x.js", true],
    ["another form of an IPv4 address in the list", ["127.0.0.1"], "https://0x7f.1/x.js", true],
    ["an IPv6 address in the list", ["[::1]"], "https://[::1]:8443/x.js", true],
    ["any host with an empty list", [], "https://esm.sh/x.js", false],
  ])("%s: %j and %s", async (_label, hosts, url, allowed) => {
    if (allowed) serve([cdnBody(new URL(url).href, "export const actual = 42;")]);
    const build = buildCdnCaseWithWarnings(`export { actual } from ${JSON.stringify(url)};`, {
      network: { hosts },
    });

    if (allowed) {
      expect(readCdnCaseValue((await build).outputFiles?.[0]?.text ?? "")).toBe(42);
    } else {
      const [text] = await readBuildErrorTexts(build);
      expect(text).toContain(
        `the "network.hosts" option does not allow the host ${new URL(url).hostname}.`,
      );
    }
  });
});

describe("a URL with credentials", () => {
  it("is refused at once, with each option", async () => {
    const url = "https://user:password@esm.sh/x.js";

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, {}),
    );

    expect(texts).toEqual([
      `Refused to request ${url}: the URL holds a user name or a password, and the plugin sends no credentials.`,
    ]);
  });

  it("is refused for the host that the URL names, not for the user name", async () => {
    // A URL parser reads "esm.sh" here as the user name. The host is attacker.example.
    const url = "https://esm.sh@attacker.example/x.js";

    const [text] = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, { network: { hosts: "cdn" } }),
    );

    expect(text).toContain("Refused to request https://esm.sh@attacker.example/x.js: ");
  });
});

describe("other schemes", () => {
  it("leaves a file: URL in a module from a CDN external and reads no file", async () => {
    serve([
      cdnManifest("https://unpkg.com/dep@1.0.0/package.json", {
        name: "dep",
        version: "1.0.0",
        main: "./index.js",
      }),
      cdnBody(
        "https://unpkg.com/dep@1.0.0/index.js",
        'import "file:///etc/passwd"; export const actual = 42;',
      ),
    ]);

    const result = await buildCdnCaseWithWarnings(
      'export { actual } from "dep";',
      { cdn: "unpkg", versions: { dep: "1.0.0" } },
      { format: "esm" },
    );

    expect(result.warnings.map((warning) => warning.text)).toEqual([
      '"file:///etc/passwd" is provided by the runtime, not by npm, so it was left as an external import. Add it to esbuild\'s "external" option to remove this warning.',
    ]);
    const output = Object.values(result.metafile?.outputs ?? {})[0];
    expect(output?.imports).toEqual([
      { path: "file:///etc/passwd", kind: "import-statement", external: true },
    ]);
  });

  it("reports an import that is not a valid URL as an error on the import, with no stack", async () => {
    const errors = await readBuildErrors(buildCdnCaseWithWarnings('import "https://";', {}));

    expect(errors.map((error) => error.text)).toEqual([
      'Cannot resolve "https://": it is not a valid URL.',
    ]);
    expect(errors[0]?.location).toMatchObject({ file: "<stdin>", line: 1 });
    expect(errors[0]?.notes).toEqual([]);
  });
});

describe("what the default still lets a response do", () => {
  it("puts a line of an https: answer that is not JavaScript into the build error", async () => {
    // esbuild quotes the line of the first syntax error. With `hosts: "cdn"` that line can
    // only be from a CDN. A service decides what its user sees of a build error.
    const url = "https://internal.example/admin/users";
    serve([
      cdnBody(url, "root:x:0:0:root:/root:/bin/bash\nbackup:x:34:34::/var/backups:/bin/sh\n"),
    ]);

    const errors = await readBuildErrors(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, {}),
    );

    expect(errors).toHaveLength(1);
    expect(errors[0]?.location).toMatchObject({
      file: `cdn-imports:${url}`,
      line: 1,
      lineText: "root:x:0:0:root:/root:/bin/bash",
    });
  });
});
