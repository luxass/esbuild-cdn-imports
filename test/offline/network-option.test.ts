import { describeRefusedUrl, readCdnHosts, resolveNetworkPolicy } from "#core/network/policy";
import { resolveCdnImportsOptions } from "#core/options";
import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import {
  buildCdnCase,
  buildCdnCaseWithWarnings,
  readCdnCaseValue,
  readBuildErrors,
  readBuildErrorTexts,
} from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

// The `network` option: its defaults, the values that it accepts, and the errors for the ones
// that it does not. Then the hosts that an import by URL can reach, and each step of a redirect.

/** Passes a value that the type of the option does not allow, as a JavaScript caller can. */
function createPlugin(network: unknown) {
  return () => CDNImports({ network } as Options);
}

describe("defaults", () => {
  it("allows each host and https: only", () => {
    expect(resolveCdnImportsOptions().network).toEqual({ hosts: undefined, protocols: ["https:"] });
    expect(resolveCdnImportsOptions({ network: {} }).network).toEqual({
      hosts: undefined,
      protocols: ["https:"],
    });
    expect(resolveCdnImportsOptions({ network: { hosts: "any" } }).network.hosts).toBeUndefined();
  });

  it('takes the hosts of "cdn" from the provider registry', () => {
    expect(readCdnHosts()).toEqual(["esm.sh", "cdn.jsdelivr.net", "unpkg.com", "esm.unpkg.com"]);
    expect(resolveNetworkPolicy({ hosts: "cdn" }).hosts).toEqual(readCdnHosts());
  });

  it("keeps a setting that is present but undefined at its default", () => {
    expect(resolveNetworkPolicy({ hosts: undefined, protocols: undefined })).toEqual({
      hosts: undefined,
      protocols: ["https:"],
    });
  });
});

describe("host names", () => {
  it("stores a name in the form that a URL has", () => {
    expect(
      resolveNetworkPolicy({
        hosts: ["ESM.sh", "*.Example.COM", "0x7f.1", "[::1]", "bücher.example"],
      }).hosts,
    ).toEqual(["esm.sh", "*.example.com", "127.0.0.1", "[::1]", "xn--bcher-kva.example"]);
  });

  it.each([
    ["a URL", "https://esm.sh"],
    ["a name with a port", "esm.sh:443"],
    ["a name with a trailing dot, which a URL keeps and would never match", "esm.sh."],
    ["a name with a path", "esm.sh/react"],
    ["a name with a user", "user@esm.sh"],
    ["a star that is not the first label", "cdn.*.example.com"],
    ["a star alone", "*"],
    ["a star without a dot", "*example.com"],
    ["an empty name", ""],
    ["a pattern with no name", "*."],
    ["a number", 443],
  ])("rejects %s in the list", (_label, entry) => {
    expect(createPlugin({ hosts: [entry] })).toThrow(
      `Unknown host in the "network.hosts" option: ${JSON.stringify(entry)}. Use a host name such as "esm.sh", or "*.example.com" for each name below example.com. A host name has no protocol, no port, and no path.`,
    );
  });

  it.each([
    ["a word that is not a setting", "cdns"],
    ["a number", 1],
    ["null", null],
    ["an object", {}],
  ])("rejects %s for hosts", (_label, hosts) => {
    expect(createPlugin({ hosts })).toThrow(
      `Unknown hosts setting in the "network.hosts" option: ${JSON.stringify(hosts)}. Use "any", "cdn", or a list of host names such as ["esm.sh"].`,
    );
  });
});

describe("protocols", () => {
  it("accepts each of the two protocols, and both", () => {
    expect(resolveNetworkPolicy({ protocols: ["http:"] }).protocols).toEqual(["http:"]);
    expect(resolveNetworkPolicy({ protocols: ["https:", "http:", "https:"] }).protocols).toEqual([
      "https:",
      "http:",
    ]);
  });

  it.each([
    ["a protocol without its colon", ["https"]],
    ["another protocol", ["https:", "file:"]],
    ["an empty list", []],
    ["a string", "https:"],
    ["null", null],
  ])("rejects %s", (_label, protocols) => {
    expect(createPlugin({ protocols })).toThrow(
      `Unknown protocols setting in the "network.protocols" option: ${JSON.stringify(protocols)}. Use a list with "https:", "http:", or both.`,
    );
  });
});

describe("the option itself", () => {
  it.each([
    ["a string", "cdn"],
    ["a list", ["esm.sh"]],
    ["null", null],
    ["true", true],
  ])("rejects %s", (_label, network) => {
    expect(createPlugin(network)).toThrow(
      `Unknown network setting in the "network" option: ${JSON.stringify(network)}. Use an object with "hosts" and "protocols".`,
    );
  });

  it("rejects a key that it does not know, so that a misspelled key does not leave each host allowed", () => {
    expect(createPlugin({ host: "cdn" })).toThrow(
      'Unknown key in the "network" option: "host". Use one of "hosts", "protocols".',
    );
    // The removed design had this setting. The plugin does not look at addresses.
    expect(createPlugin({ privateAddresses: false })).toThrow(
      'Unknown key in the "network" option: "privateAddresses". Use one of "hosts", "protocols".',
    );
  });
});

describe("the reason for a refused URL", () => {
  const cdn = resolveNetworkPolicy({ hosts: "cdn" });

  it("is undefined for a URL that the policy allows", () => {
    expect(describeRefusedUrl(cdn, new URL("https://esm.sh/react"))).toBeUndefined();
    expect(
      describeRefusedUrl(resolveNetworkPolicy(undefined), new URL("https://10.0.0.5/")),
    ).toBeUndefined();
  });

  it("names the protocol in front of the host", () => {
    expect(describeRefusedUrl(cdn, new URL("http://10.0.0.5/"))).toBe(
      'the "network.protocols" option does not allow http: URLs. To allow them, set network: { protocols: ["https:", "http:"] } in the plugin options.',
    );
  });

  it("does not look at the address that a name resolves to", () => {
    // The name is in the list, so the URL is allowed, whatever address the name has.
    const policy = resolveNetworkPolicy({ hosts: ["internal.example"] });
    expect(describeRefusedUrl(policy, new URL("https://internal.example/"))).toBeUndefined();
  });
});

// The `network` option: which hosts and protocols the plugin can request.
//
// Source code selects the URLs that the plugin requests: an import of a URL in a file of the
// user, in a published file of a package, and in a CDN build. In a service that bundles code of
// its users, that import can name a host that only the server can reach, and the answer goes
// back to the user in the bundle or in the build error. `network.hosts` is the control. The
// plugin checks each request in one place, `src/core/network/fetch.ts`, so the rule holds for a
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

// Redirects. The plugin follows a redirect itself (`redirect: "manual"` in `src/core/network/fetch.ts`),
// so that each step is checked against the `network` option before it is requested, and so
// that `limits.maxRedirects` bounds the number of steps. A check of the first URL alone would
// let an allowed host send the plugin to any other host.
//
// Each step is a request in the strict ledger. A step that the plugin refuses has no route, so
// a request for it fails the test.

function redirect(url: string, location: string, status = 302) {
  return {
    url,
    response: () => new HttpResponse(null, { status, headers: { location } }),
  };
}

const entry = "https://esm.sh/pkg@1.0.0?target=es2022";

const esmSh = { cdn: "esm", versions: { pkg: "1.0.0" } } as const;

describe("the network option at each step", () => {
  it("refuses a redirect from an allowed host to a host that network.hosts does not allow", async () => {
    const internalUrl = "https://10.0.0.5:8500/v1/kv/secret.json";
    serve([redirect(entry, internalUrl)]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import data from "pkg"; export const actual = data;', {
        ...esmSh,
        network: { hosts: "cdn" },
      }),
    );

    expect(texts).toEqual([
      `Refused to follow a redirect from ${entry} to ${internalUrl}: the "network.hosts" option does not allow the host 10.0.0.5. It allows: esm.sh, cdn.jsdelivr.net, unpkg.com, esm.unpkg.com.`,
    ]);
  });

  it("refuses a redirect from https: to http: by default", async () => {
    const httpUrl = "http://esm.sh/pkg@1.0.0/es2022/pkg.mjs";
    serve([redirect(entry, httpUrl)]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "pkg";', { ...esmSh, network: { hosts: "cdn" } }),
    );

    expect(texts).toEqual([
      `Refused to follow a redirect from ${entry} to ${httpUrl}: the "network.protocols" option does not allow http: URLs. To allow them, set network: { protocols: ["https:", "http:"] } in the plugin options.`,
    ]);
  });

  it("refuses the second step of a chain when the first step is allowed", async () => {
    const second = "https://esm.sh/pkg@1.0.0/es2022/pkg.mjs";
    const third = "https://attacker.example/pkg.mjs";
    serve([redirect(entry, second), redirect(second, third, 307)]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "pkg";', { ...esmSh, network: { hosts: ["esm.sh"] } }),
    );

    expect(texts).toEqual([
      `Refused to follow a redirect from ${second} to ${third}: the "network.hosts" option does not allow the host attacker.example. It allows: esm.sh.`,
    ]);
  });

  it("refuses a redirect to a scheme that is not http: or https:", async () => {
    serve([redirect(entry, "file:///etc/passwd")]);

    const [text] = await readBuildErrorTexts(buildCdnCaseWithWarnings('import "pkg";', esmSh));

    expect(text).toBe(
      `Refused to follow a redirect from ${entry} to file:///etc/passwd: the "network.protocols" option does not allow file: URLs.`,
    );
  });

  it("follows a redirect to another host and to http: when the options allow both", async () => {
    // The loader comes from the final URL: its `.json` path selects the JSON loader. The
    // module keeps the URL of the request as its ID.
    const internalUrl = "http://10.0.0.5:8500/v1/kv/secret.json";
    serve([
      redirect(entry, internalUrl),
      { url: internalUrl, response: () => HttpResponse.json({ token: "after a redirect" }) },
    ]);

    const result = await buildCdnCase('import data from "pkg"; export const actual = data;', {
      ...esmSh,
      network: { protocols: ["https:", "http:"] },
    });

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toEqual({
      token: "after a redirect",
    });
    expect(Object.keys(result.metafile?.inputs ?? {})).toContain(`cdn-imports:${entry}`);
  });
});

describe("the final URL", () => {
  it.each([301, 302, 303, 307, 308])("follows status %i", async (status) => {
    const finalUrl = "https://esm.sh/pkg@1.0.0/es2022/pkg.mjs";
    serve([redirect(entry, finalUrl, status), cdnBody(finalUrl, "export const actual = 42;")]);

    const result = await buildCdnCase('export { actual } from "pkg";', esmSh);

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("resolves a relative Location against the URL of its step, and a relative import against the final URL", async () => {
    const start = "https://files.example/a/start.js";
    serve([
      // "../b/moved.js" from /a/start.js is /b/moved.js, and "./next/final.js" from there is
      // /b/next/final.js.
      redirect(start, "../b/moved.js"),
      redirect("https://files.example/b/moved.js", "./next/final.js?v=2"),
      cdnBody(
        "https://files.example/b/next/final.js?v=2",
        'export { actual } from "./sibling.js";',
      ),
      cdnBody("https://files.example/b/next/sibling.js", "export const actual = 42;"),
    ]);

    const result = await buildCdnCase(`export { actual } from ${JSON.stringify(start)};`, {});

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("takes a redirect status without a Location header for the answer", async () => {
    serve([{ url: entry, response: () => new HttpResponse(null, { status: 302 }) }]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "pkg";', { ...esmSh, mode: "cdn-build" }),
    );

    expect(texts).toEqual([`failed to load ${entry}: 302`]);
  });

  it("refuses a Location header that is not a URL", async () => {
    serve([redirect(entry, "https://")]);

    const texts = await readBuildErrorTexts(buildCdnCaseWithWarnings('import "pkg";', esmSh));

    expect(texts).toEqual([
      `Refused to follow a redirect from ${entry}: its Location header is not a valid URL.`,
    ]);
  });
});

describe("limits.maxRedirects", () => {
  it("stops a redirect loop after 10 steps, the default, and does not try again", async () => {
    // The request and 10 redirects are 11 requests. The 11th answer is one redirect too many.
    serve(Array.from({ length: 11 }, () => redirect(entry, entry)));

    const texts = await readBuildErrorTexts(buildCdnCaseWithWarnings('import "pkg";', esmSh));

    expect(texts).toEqual([
      `The request for ${entry} reached the limit "limits.maxRedirects" (10): the request was redirected more than 10 times. To change the limit, set "limits.maxRedirects" in the plugin options.`,
    ]);
  });

  it("stops a loop between two URLs", async () => {
    const other = "https://esm.sh/pkg@1.0.0/es2022/pkg.mjs";
    serve([redirect(entry, other), redirect(other, entry), redirect(entry, other)]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "pkg";', { ...esmSh, limits: { maxRedirects: 2 } }),
    );

    expect(texts).toEqual([
      `The request for ${entry} reached the limit "limits.maxRedirects" (2): the request was redirected more than 2 times. To change the limit, set "limits.maxRedirects" in the plugin options.`,
    ]);
  });

  const step = (index: number) => `https://esm.sh/pkg@1.0.0/step-${index}.mjs`;

  it("follows as many steps as the limit", async () => {
    serve([
      redirect(entry, step(1)),
      redirect(step(1), step(2)),
      cdnBody(step(2), "export const actual = 42;"),
    ]);

    const result = await buildCdnCase('export { actual } from "pkg";', {
      ...esmSh,
      limits: { maxRedirects: 2 },
    });

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("fails for one step more than the limit, and does not request that step", async () => {
    serve([redirect(entry, step(1)), redirect(step(1), step(2)), redirect(step(2), step(3))]);

    const [text] = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "pkg";', { ...esmSh, limits: { maxRedirects: 2 } }),
    );

    expect(text).toContain('reached the limit "limits.maxRedirects" (2)');
  });

  it("follows no redirect with maxRedirects: 0, and names the option", async () => {
    // One route: the plugin does not request the URL that the answer names, and it does not
    // try the request again.
    serve([redirect(entry, step(1))]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "pkg";', { ...esmSh, limits: { maxRedirects: 0 } }),
    );

    expect(texts).toEqual([
      `The request for ${entry} reached the limit "limits.maxRedirects" (0): the answer is a redirect, and the plugin follows no redirect. To change the limit, set "limits.maxRedirects" in the plugin options.`,
    ]);
  });

  it("still loads a module that answers with no redirect with maxRedirects: 0", async () => {
    serve([cdnBody(entry, "export const actual = 42;")]);

    const result = await buildCdnCase('export { actual } from "pkg";', {
      ...esmSh,
      limits: { maxRedirects: 0 },
    });

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("counts each step as a request of the build", async () => {
    serve([redirect(entry, step(1)), redirect(step(1), step(2))]);

    const [text] = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "pkg";', { ...esmSh, limits: { maxRequests: 2 } }),
    );

    expect(text).toBe(
      `The request for ${step(2)} reached the limit "limits.maxRequests" (2): the build has already made 2 requests. To change the limit, set "limits.maxRequests" in the plugin options.`,
    );
  });
});
