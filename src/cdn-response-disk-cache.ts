import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** A response that the cache keeps: what a module, a probe, or a manifest read needs of it. */
export interface KeptCdnResponse {
  /** Always 200: no other answer is kept. Stored so that a later format can keep others. */
  status: number;
  /** The URL that answered, after redirects; relative imports resolve against it. */
  url: string;
  contentType: string | null;
  contents: Uint8Array;
}

/**
 * The version of the files in the cache directory. A plugin version that writes another form
 * uses another subdirectory, so that it never reads files that it does not understand.
 */
const DISK_CACHE_FORMAT = 1;

/** The metadata file of one entry. The body is a file beside it. */
interface DiskCacheEntryMetadata {
  format: typeof DISK_CACHE_FORMAT;
  /** The URL of the request. Two URLs whose hashes are equal never share an entry. */
  url: string;
  responseUrl: string;
  status: number;
  contentType: string | null;
  byteLength: number;
  /** SHA-256 of the body, in hexadecimal. A body that does not match it is a miss. */
  sha256: string;
  /** When the entry was written, in ISO 8601. Only for a person who reads the directory. */
  storedAt: string;
}

function hashHex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function isEntryMetadata(value: unknown, url: string): value is DiskCacheEntryMetadata {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Partial<DiskCacheEntryMetadata>;
  return (
    entry.format === DISK_CACHE_FORMAT &&
    entry.url === url &&
    typeof entry.responseUrl === "string" &&
    URL.canParse(entry.responseUrl) &&
    entry.status === 200 &&
    (entry.contentType === null || typeof entry.contentType === "string") &&
    typeof entry.byteLength === "number" &&
    Number.isSafeInteger(entry.byteLength) &&
    typeof entry.sha256 === "string" &&
    /^[\da-f]{64}$/u.test(entry.sha256)
  );
}

/** Writes a file through a temporary file and a rename, so that a reader never sees part of it. */
async function writeFileAtomically(path: string, data: string | Uint8Array): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, data);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/** The disk tier of the response cache: one directory that builds and processes can share. */
export interface CdnResponseDiskCache {
  /**
   * Reads the entry for a URL. A missing, unreadable, or damaged entry, or one whose body does
   * not match its hash, is a miss; the next `write` replaces it.
   */
  read(url: string): Promise<KeptCdnResponse | undefined>;
  /** Starts writing the entry for a URL. A failed write turns the disk tier off for writes until the next build, with one warning. */
  write(url: string, response: KeptCdnResponse): void;
  /** Lets writes start again after a build in which one failed. */
  startBuild(): void;
  /** Waits for the writes that the build started, and returns the text of the warning of a failed write, if any. */
  endBuild(): Promise<string[]>;
}

/**
 * Creates the disk tier in `directory`. Each entry is two files named by the SHA-256 of the
 * URL: `<hash>.json` with the metadata and `<hash>.body`. The body is written first and the
 * metadata last, each through a rename, so that a crash leaves no entry that reads as valid. Two
 * processes that write one entry at once write the same bytes, because only an answer that never
 * changes is kept. Should their bodies differ, the body of one can end beside the metadata of
 * the other; the hash in the metadata then makes the entry a miss, never a wrong answer.
 */
export function createCdnResponseDiskCache(directory: string): CdnResponseDiskCache {
  const entries = join(directory, `v${DISK_CACHE_FORMAT}`);
  const pendingWrites = new Set<Promise<void>>();
  let writeFailure: string | undefined;
  let directoryReady: Promise<unknown> | undefined;

  const entryPaths = (url: string) => {
    const name = hashHex(url);
    return { metadata: join(entries, `${name}.json`), body: join(entries, `${name}.body`) };
  };

  async function writeEntry(url: string, response: KeptCdnResponse): Promise<void> {
    directoryReady ??= mkdir(entries, { recursive: true });
    await directoryReady;
    const paths = entryPaths(url);
    const metadata: DiskCacheEntryMetadata = {
      format: DISK_CACHE_FORMAT,
      url,
      responseUrl: response.url,
      status: response.status,
      contentType: response.contentType,
      byteLength: response.contents.byteLength,
      sha256: hashHex(response.contents),
      storedAt: new Date().toISOString(),
    };
    await writeFileAtomically(paths.body, response.contents);
    await writeFileAtomically(paths.metadata, `${JSON.stringify(metadata, null, 2)}\n`);
  }

  return {
    async read(url) {
      const paths = entryPaths(url);
      let metadata: unknown;
      try {
        metadata = JSON.parse(await readFile(paths.metadata, "utf8"));
      } catch {
        return undefined;
      }
      if (!isEntryMetadata(metadata, url)) return undefined;
      let body: Uint8Array;
      try {
        body = new Uint8Array(await readFile(paths.body));
      } catch {
        return undefined;
      }
      if (body.byteLength !== metadata.byteLength || hashHex(body) !== metadata.sha256) {
        return undefined;
      }
      return {
        status: metadata.status,
        url: metadata.responseUrl,
        contentType: metadata.contentType,
        contents: body,
      };
    },
    write(url, response) {
      if (writeFailure !== undefined) return;
      const pending = writeEntry(url, response).catch((error: unknown) => {
        // A read-only or full disk: the build goes on, and only the memory tier keeps answers.
        writeFailure ??= `Could not write the CDN response cache in ${directory}: ${error instanceof Error ? error.message : String(error)}. This build keeps responses in memory only.`;
        directoryReady = undefined;
      });
      pendingWrites.add(pending);
      void pending.finally(() => pendingWrites.delete(pending));
    },
    startBuild() {
      writeFailure = undefined;
    },
    async endBuild() {
      while (pendingWrites.size > 0) await Promise.all(pendingWrites);
      const warning = writeFailure;
      return warning === undefined ? [] : [warning];
    },
  };
}
