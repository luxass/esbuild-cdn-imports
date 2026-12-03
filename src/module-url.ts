import { posix } from "node:path";

/** Tests whether a CDN import is a URL path rather than a bare npm specifier. */
export function isCdnUrlPath(specifier: string): boolean {
  return specifier.startsWith("/") || /^\.{1,2}(?:\/|$)/u.test(specifier);
}

/** Resolves a path against the response URL, including jsDelivr's implicit raw npm entry. */
export function resolveCdnUrlPath(specifier: string, importer: string): URL {
  const base = new URL(importer);
  // jsDelivr can return a package's entry without redirecting the package-root URL.
  // Keep the package segment when the response imports a sibling of that implicit entry.
  if (base.hostname === "cdn.jsdelivr.net" && /^\/npm\/(?:@[^/]+\/)?[^/]+$/u.test(base.pathname)) {
    base.pathname += "/";
  }
  return new URL(specifier, base);
}

/** Finds a CommonJS file or directory entry on the same origin as the resolved URL. */
export async function probeCommonJsUrl(url: URL, extensions: string[]): Promise<string> {
  if (posix.extname(url.pathname)) return url.href;
  const base = url.pathname.replace(/\/$/u, "");
  const paths = [
    ...(url.pathname.endsWith("/") ? [] : extensions.map((extension) => base + extension)),
    ...extensions.map((extension) => `${base}/index${extension}`),
  ];
  for (const pathname of paths) {
    const candidate = new URL(url);
    candidate.pathname = pathname;
    try {
      const response = await fetch(candidate, { method: "HEAD" });
      if (response.ok) return candidate.href;
    } catch {
      // A missed probe does not prevent trying another candidate.
    }
  }
  return url.href;
}
