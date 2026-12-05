import {
  shortenUrlForMessage,
  checkOptionKeys,
  isJsonObject,
  CdnRequestError,
} from "#core/messages";
import { cdnProviders } from "#core/providers/registry";

/** A protocol that the plugin can request. */
export type NetworkProtocol = "https:" | "http:";

/**
 * Which URLs the plugin can request. The plugin checks each request and each step of a
 * redirect: a module, a `package.json`, a file that a `package.json` or a CDN build names, and a
 * `url` from the `resolvePackage` hook. It checks the host name and the protocol of the URL. It
 * does not look at the address that a name resolves to.
 */
export interface NetworkOptions {
  /**
   * The hosts that the plugin can request. `"any"` is every host. `"cdn"` is the hosts of the
   * three CDNs: `esm.sh`, `cdn.jsdelivr.net`, `unpkg.com`, and `esm.unpkg.com`. A list holds
   * exact host names, such as `["esm.sh"]`. An entry that starts with `*.`, such as
   * `"*.example.com"`, allows each name below that domain, and not the domain itself. A port
   * is not part of a host name: an allowed host is allowed on each port.
   * @default "any"
   */
  hosts?: "any" | "cdn" | string[];

  /**
   * The protocols that the plugin can request. With the default, an import of an `http:` URL
   * and a redirect to an `http:` URL are build errors.
   * Example: `protocols: ["https:", "http:"]`.
   * @default ["https:"]
   */
  protocols?: NetworkProtocol[];
}

/** The `network` option with its defaults applied and its host names in the form that a URL has. */
export interface NetworkPolicy {
  /** `undefined` allows each host. A name is in lower case; `*.example.com` stays a pattern. */
  hosts: readonly string[] | undefined;
  protocols: readonly NetworkProtocol[];
}

const NETWORK_OPTION_KEYS = ["hosts", "protocols"];
const NETWORK_PROTOCOLS: readonly NetworkProtocol[] = ["https:", "http:"];
const DEFAULT_NETWORK_PROTOCOLS: readonly NetworkProtocol[] = ["https:"];
const SUBDOMAIN_PREFIX = "*.";

/** The hosts of `hosts: "cdn"`: each host that a provider in the registry serves. */
export function readCdnHosts(): string[] {
  return Object.values(cdnProviders).flatMap((provider) => provider.hosts);
}

// Reads a host name as a URL holds it: lower case, and an IP address in its usual form.
// `undefined` for text that is not only a host name, such as a name with a port or a path.
function readHostName(text: string): string | undefined {
  if (text === "" || !URL.canParse(`https://${text}/`)) return undefined;
  const url = new URL(`https://${text}/`);
  const isHostOnly =
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    url.pathname === "/" &&
    url.search === "" &&
    url.hash === "" &&
    // "esm.sh:443" has no port after parsing, and "a/" has no path.
    !/[/:?#@\\*]/u.test(text.replace(/^\[.*\]$/u, ""));
  // "esm.sh." is valid DNS, but a URL keeps the dot, so such an entry would never match.
  return isHostOnly && !url.hostname.endsWith(".") ? url.hostname : undefined;
}

function resolveNetworkHosts(hosts: unknown): readonly string[] | undefined {
  if (hosts === undefined || hosts === "any") return undefined;
  if (hosts === "cdn") return readCdnHosts();
  if (!Array.isArray(hosts)) {
    throw new Error(
      `Unknown hosts setting in the "network.hosts" option: ${JSON.stringify(hosts)}. Use "any", "cdn", or a list of host names such as ["esm.sh"].`,
    );
  }
  return hosts.map((entry: unknown) => {
    const pattern = typeof entry === "string" && entry.startsWith(SUBDOMAIN_PREFIX);
    const name =
      typeof entry === "string"
        ? readHostName(pattern ? entry.slice(SUBDOMAIN_PREFIX.length) : entry)
        : undefined;
    if (name === undefined) {
      throw new Error(
        `Unknown host in the "network.hosts" option: ${JSON.stringify(entry)}. Use a host name such as "esm.sh", or "*.example.com" for each name below example.com. A host name has no protocol, no port, and no path.`,
      );
    }
    return pattern ? SUBDOMAIN_PREFIX + name : name;
  });
}

function resolveNetworkProtocols(protocols: unknown): readonly NetworkProtocol[] {
  if (protocols === undefined) return DEFAULT_NETWORK_PROTOCOLS;
  const valid =
    Array.isArray(protocols) &&
    protocols.length > 0 &&
    protocols.every((protocol) => NETWORK_PROTOCOLS.includes(protocol as NetworkProtocol));
  if (!valid) {
    throw new Error(
      `Unknown protocols setting in the "network.protocols" option: ${JSON.stringify(protocols)}. Use a list with "https:", "http:", or both.`,
    );
  }
  return [...new Set(protocols as NetworkProtocol[])];
}

/** Checks the `network` option and applies its defaults; throws an error that names the setting when a value is not valid. */
export function resolveNetworkPolicy(network: unknown): NetworkPolicy {
  if (network === undefined) return { hosts: undefined, protocols: DEFAULT_NETWORK_PROTOCOLS };
  if (!isJsonObject(network)) {
    throw new Error(
      `Unknown network setting in the "network" option: ${JSON.stringify(network)}. Use an object with "hosts" and "protocols".`,
    );
  }
  checkOptionKeys("network", network, NETWORK_OPTION_KEYS);
  const { hosts, protocols } = network as { hosts?: unknown; protocols?: unknown };
  return { hosts: resolveNetworkHosts(hosts), protocols: resolveNetworkProtocols(protocols) };
}

function allowsHost(hosts: readonly string[], hostname: string): boolean {
  return hosts.some((entry) =>
    entry.startsWith(SUBDOMAIN_PREFIX)
      ? // "*.example.com" allows "a.example.com", and not "example.com" or "notexample.com".
        hostname.endsWith(entry.slice(1)) && hostname.length > entry.length - 1
      : entry === hostname,
  );
}

/**
 * Says why the `network` option refuses a URL; `undefined` when the plugin can request it. The
 * text is the reason only, such as `the "network.hosts" option does not allow the host
 * 10.0.0.5.`, so that the caller can name the request or the redirect that it belongs to.
 */
export function describeRefusedUrl(policy: NetworkPolicy, url: URL): string | undefined {
  if (!policy.protocols.includes(url.protocol as NetworkProtocol)) {
    const allowHttp =
      url.protocol === "http:"
        ? ' To allow them, set network: { protocols: ["https:", "http:"] } in the plugin options.'
        : "";
    return `the "network.protocols" option does not allow ${url.protocol} URLs.${allowHttp}`;
  }
  // Node's fetch rejects such a URL. The plugin says so at once, and makes no attempt.
  if (url.username !== "" || url.password !== "") {
    return "the URL holds a user name or a password, and the plugin sends no credentials.";
  }
  if (policy.hosts && !allowsHost(policy.hosts, url.hostname)) {
    const allowed = policy.hosts.length ? policy.hosts.join(", ") : "no host";
    return `the "network.hosts" option does not allow the host ${url.hostname}. It allows: ${allowed}.`;
  }
  return undefined;
}

/**
 * Throws the `CdnRequestError` of the build when the `network` option refuses a URL, of a request
 * or of a kept answer. `redirectedFrom` is the URL whose response named this one.
 */
export function checkUrlAgainstNetworkPolicy(
  policy: NetworkPolicy,
  url: URL,
  redirectedFrom?: URL,
): void {
  const reason = describeRefusedUrl(policy, url);
  if (reason === undefined) return;
  const target = shortenUrlForMessage(url.href);
  throw new CdnRequestError(
    redirectedFrom
      ? `Refused to follow a redirect from ${shortenUrlForMessage(redirectedFrom.href)} to ${target}: ${reason}`
      : `Refused to request ${target}: ${reason}`,
  );
}
