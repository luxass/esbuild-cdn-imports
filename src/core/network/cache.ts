import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { checkOptionKeys, isJsonObject, CdnOfflineCacheMissError } from "#core/messages";
import type { CdnResponse } from "#core/network/fetch";
import { findCdnProviderByUrl } from "#core/providers/registry";
import { isExactNpmVersion } from "#core/versions/ranges";

/** What the disk tier stores of a response; the rest of a `CdnResponse` is the same for each kept answer. */
type KeptResponseFields = Pick<CdnResponse, "status" | "url" | "contentType" | "contents">;

/**
 * The version of the files in the cache directory. A plugin version that writes another form
 * uses another subdirectory, so that it never reads files that it does not understand. 2: the
 * plugin sends its own User-Agent, and version 1 may hold JSON files that esm.sh served as
 * JavaScript to Node's fetch.
 */
const DISK_CACHE_FORMAT = 2;

/** The metadata file of one entry. The body is a file beside it. */
interface DiskCacheEntryMetadata {
  format: typeof DISK_CACHE_FORMAT;
  /** The URL of the request. Two URLs whose hashes are equal never share an entry. */
  url: string;
  responseUrl: string;
  /** Always 200: no other answer is kept. Stored so that a later format can keep others. */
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
    await rename(temporary, path).catch(async (error: unknown) => {
      // Windows refuses to replace a file that another process is renaming or reading. That
      // process wrote the same answer, and a read checks the hash, so the file can stay.
      if (!existsSync(path)) throw error;
      await rm(temporary, { force: true });
    });
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/** The disk tier of the response cache: one directory that builds and processes can share. */
interface CdnResponseDiskCache {
  /**
   * Reads the entry for a URL. A missing, unreadable, or damaged entry, or one whose body does
   * not match its hash, is a miss; the next `write` replaces it.
   */
  read(url: string): Promise<CdnResponse | undefined>;
  /** Starts writing the entry for a URL. A failed write turns the disk tier off for writes until the next build, with one warning. */
  write(url: string, response: KeptResponseFields): void;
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

  async function writeEntry(url: string, response: KeptResponseFields): Promise<void> {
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
        ok: true,
        url: metadata.responseUrl,
        contentType: metadata.contentType,
        contents: body,
        cacheControl: null,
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

/** The object form of the `cache` option, which turns on the disk cache. */
export interface CacheOptions {
  /**
   * The directory of the disk cache. A relative path starts at esbuild's `absWorkingDir`, or
   * at the current directory. When unset, the plugin uses `node_modules/.cache/esbuild-plugin-cdn-imports`
   * when that `node_modules` directory exists, and otherwise `esbuild-plugin-cdn-imports` in
   * `$XDG_CACHE_HOME` or `~/.cache`.
   */
  dir?: string;
  /**
   * Never request the network. A response that the cache does not hold is a build error that
   * names the URL. A tag or range has no kept answer, so it needs a lockfile entry. For CI with
   * a lockfile and a cache directory that the CI restores.
   * @default false
   */
  offline?: boolean;
}

const CACHE_OPTION_KEYS = ["dir", "offline"];

/** The directory name of the cache under `node_modules/.cache` and under the user's cache directory. */
const CDN_RESPONSE_CACHE_DIRECTORY_NAME = "esbuild-plugin-cdn-imports";

/** The `cache` option with its defaults applied. */
export interface CdnResponseCacheSettings {
  /** Whether the plugin keeps immutable responses in memory, for the life of the plugin instance. */
  memory: boolean;
  /** The disk cache: the directory as the user wrote it, or `undefined` for the default. Absent when the disk cache is off. */
  disk?: { dir: string | undefined };
  /** Whether a request that the cache cannot answer is an error instead of a request. */
  offline: boolean;
}

/** Checks the `cache` option and applies its defaults; throws an error that names the setting when a value is not valid. */
export function resolveCdnResponseCacheSettings(cache: unknown): CdnResponseCacheSettings {
  if (cache === undefined) return { memory: true, offline: false };
  if (cache === false) return { memory: false, offline: false };
  if (cache === true) return { memory: true, disk: { dir: undefined }, offline: false };
  if (typeof cache === "string" && cache !== "") {
    return { memory: true, disk: { dir: cache }, offline: false };
  }
  if (!isJsonObject(cache)) {
    throw new Error(
      `Unknown cache setting in the "cache" option: ${JSON.stringify(cache)}. Use true, false, the path of a directory, or an object with "dir" and "offline".`,
    );
  }
  checkOptionKeys("cache", cache, CACHE_OPTION_KEYS);
  const { dir, offline } = cache as { dir?: unknown; offline?: unknown };
  if (dir !== undefined && (typeof dir !== "string" || dir === "")) {
    throw new Error(
      `Unknown directory in the "cache.dir" option: ${JSON.stringify(dir)}. Use the path of a directory, such as ".cache/cdn".`,
    );
  }
  if (offline !== undefined && typeof offline !== "boolean") {
    throw new Error(
      `Unknown offline setting in the "cache.offline" option: ${JSON.stringify(offline)}. Use true or false.`,
    );
  }
  return { memory: true, disk: { dir }, offline: offline ?? false };
}

/**
 * Finds the directory of the disk cache when the user named none: under `node_modules/.cache`
 * of the working directory, as other build tools keep theirs, and otherwise in the user's own
 * cache directory. Never the system's temporary directory: another user of the machine could
 * write entries there, and the plugin would bundle them.
 */
function findDefaultCdnResponseCacheDirectory(workingDirectory: string): string {
  const nodeModules = join(workingDirectory, "node_modules");
  if (existsSync(nodeModules)) {
    return join(nodeModules, ".cache", CDN_RESPONSE_CACHE_DIRECTORY_NAME);
  }
  const userCache = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(userCache, CDN_RESPONSE_CACHE_DIRECTORY_NAME);
}

/** Reports whether a URL names an exact package version on a CDN that the plugin knows, so that what it answers can never change. */
function isImmutableCdnUrl(url: URL): boolean {
  const named = findCdnProviderByUrl(url)?.readModulePackage(url);
  return named !== undefined && isExactNpmVersion(named.version);
}

/**
 * Decides whether a response may be kept and given again instead of a request, in this build
 * and in later ones. Only an answer that can never change is kept: status 200 for a URL with an
 * exact package version, or with `cache-control: immutable`.
 *
 * Never kept: any other status, an answer that `cache-control: no-store` forbids to keep, and a
 * CDN build that failed, as jsDelivr's 200 stub (the CDN may make the build later). A 404 is
 * not kept either, although a published version never gains a file: a CDN can answer 404 for
 * a short time after a release, and a rebuild must then try again. A tag, a range, and a URL
 * with no version are never immutable, also when they redirect to an exact version: the
 * fetcher keeps such an answer only under the final URL.
 */
export function canKeepCdnResponse(url: URL, response: CdnResponse): boolean {
  if (response.status !== 200) return false;
  const cacheControl = response.cacheControl?.toLowerCase() ?? "";
  if (/\bno-store\b/u.test(cacheControl)) return false;
  if (!isImmutableCdnUrl(url) && !/\bimmutable\b/u.test(cacheControl)) return false;
  const responseUrl = new URL(response.url);
  const failure = findCdnProviderByUrl(responseUrl)?.readBuildFailure({
    responseUrl,
    status: response.status,
    contents: response.contents,
  });
  return failure === undefined;
}

/**
 * Keeps immutable CDN responses for one plugin instance: in memory for its life, and in a
 * directory when the disk cache is on. The fetcher asks it before each request.
 */
export interface CdnResponseCache {
  /**
   * Gives the kept answer for a URL, from memory or from disk; `undefined` for a miss. With
   * `cache.offline`, a miss rejects with a `CdnRequestError` instead, as no request may follow.
   */
  read(url: URL): Promise<CdnResponse | undefined>;
  /** Keeps the response to a request, under the request URL and under its final URL, where `canKeepCdnResponse` allows it. */
  keep(requestUrl: URL, response: CdnResponse): void;
  /** Lets the disk cache try to write again, after a build in which a write failed. */
  startBuild(): void;
  /** Waits for the disk writes of the build, and returns the text of each warning of the build. */
  endBuild(): Promise<string[]>;
}

/** Creates the cache for the `cache` option of one plugin `setup` call; `undefined` when the option turns it off. */
export function createCdnResponseCache(
  settings: CdnResponseCacheSettings,
  workingDirectory: string,
  debugLog: (...args: unknown[]) => void,
): CdnResponseCache | undefined {
  if (!settings.memory && !settings.disk) return undefined;
  const memory = new Map<string, CdnResponse>();
  const directory =
    settings.disk &&
    (settings.disk.dir === undefined
      ? findDefaultCdnResponseCacheDirectory(workingDirectory)
      : resolve(workingDirectory, settings.disk.dir));
  const disk: CdnResponseDiskCache | undefined =
    directory === undefined ? undefined : createCdnResponseDiskCache(directory);

  function keepUnder(url: URL, response: CdnResponse) {
    if (!canKeepCdnResponse(url, response)) return;
    const kept: CdnResponse = { ...response, cacheControl: null };
    memory.set(url.href, kept);
    debugLog("Kept a CDN response:", { url: url.href, status: kept.status });
    disk?.write(url.href, kept);
  }

  return {
    async read(url) {
      const inMemory = memory.get(url.href);
      if (inMemory) {
        debugLog("CDN response from the memory cache:", url.href);
        return inMemory;
      }
      const onDisk = await disk?.read(url.href);
      if (onDisk) {
        debugLog("CDN response from the disk cache:", url.href);
        memory.set(url.href, onDisk);
        return onDisk;
      }
      debugLog("CDN response not in the cache:", url.href);
      if (settings.offline) {
        throw new CdnOfflineCacheMissError(
          `Refused to request ${url.href}: the "cache.offline" option allows no network request, and the cache${directory === undefined ? "" : ` in ${directory}`} has no answer for this URL. Build once with the network to fill the cache. A tag or range needs an entry in the lockfile.`,
        );
      }
      return undefined;
    },
    keep(requestUrl, response) {
      keepUnder(requestUrl, response);
      const finalUrl = new URL(response.url);
      if (finalUrl.href !== requestUrl.href) keepUnder(finalUrl, response);
    },
    startBuild() {
      disk?.startBuild();
    },
    async endBuild() {
      return (await disk?.endBuild()) ?? [];
    },
  };
}
