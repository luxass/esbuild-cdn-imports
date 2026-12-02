import { posix } from "node:path";

// Files with these extensions are requested as written. Anything else may be an
// extensionless import (`./utils`), a directory (`./source`), or a dotted name (`./util.inspect`).
const PUBLISHED_FILE_EXTENSIONS = [
  // Code and data that esbuild or a configured loader can bundle.
  ".js",
  ".mjs",
  ".cjs",
  ".json",
  ".jsx",
  ".ts",
  ".mts",
  ".cts",
  ".tsx",
  ".css",
  ".wasm",
  ".node",
  // Assets and documents, which are never module names with a dot in them.
  ".map",
  ".txt",
  ".md",
  ".html",
  ".vue",
  ".svelte",
  ".astro",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
];
const REQUIRE_PROBE_EXTENSIONS = [".js", ".json", ".node", ".cjs"];
const IMPORT_PROBE_EXTENSIONS = [".js", ".mjs", ".json"];

export interface RawFileProbe {
  /** Returns the URL of the published file for a raw import, or the given URL if no candidate exists. */
  findPublishedFile: (url: URL, commonJs: boolean) => Promise<string>;
  /** Forgets earlier answers, so that a rebuild sees files published since. */
  clear: () => void;
}

async function probeRawFileCandidates(url: URL, extensions: string[]): Promise<string> {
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

/** Creates the HEAD-probe cache that finds raw files whose import omits the extension or names a directory. */
export function createRawFileProbe(configuredExtensions: Iterable<string> = []): RawFileProbe {
  const requestedAsWritten = new Set([...PUBLISHED_FILE_EXTENSIONS, ...configuredExtensions]);
  const answers = new Map<string, Promise<string>>();
  return {
    findPublishedFile(url, commonJs) {
      if (requestedAsWritten.has(posix.extname(url.pathname))) return Promise.resolve(url.href);
      const key = `${commonJs ? "require" : "import"} ${url.href}`;
      let answer = answers.get(key);
      if (!answer) {
        answer = probeRawFileCandidates(
          url,
          commonJs ? REQUIRE_PROBE_EXTENSIONS : IMPORT_PROBE_EXTENSIONS,
        );
        answers.set(key, answer);
      }
      return answer;
    },
    clear: () => answers.clear(),
  };
}
