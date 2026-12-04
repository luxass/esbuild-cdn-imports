import { describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import { describeRefusedUrl, readCdnHosts, resolveNetworkPolicy } from "../../src/network-policy";
import { resolveCdnImportsOptions } from "../../src/plugin-options";

// The `network` option: its defaults, the values that it accepts, and the errors for the ones
// that it does not. `url-import-host-reach.test.ts` and `redirect-steps.test.ts` build with it.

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
      'Unknown key in the "network" option: "host". Use "hosts" and "protocols".',
    );
    // The removed design had this setting. The plugin does not look at addresses.
    expect(createPlugin({ privateAddresses: false })).toThrow(
      'Unknown key in the "network" option: "privateAddresses". Use "hosts" and "protocols".',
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
