import { CdnImportsError, CdnRequestError, rethrowCdnImportsError } from "#core/messages";
import type { CdnResponseCache } from "#core/network/cache";
import type { RequestLimitName, RequestLimits } from "#core/network/limits";
import { describeLimitReached } from "#core/network/limits";
import type { NetworkPolicy } from "#core/network/policy";
import { checkUrlAgainstNetworkPolicy } from "#core/network/policy";

// 500 is here because esm.sh answers "Storage error, please try again" for a build file that it
// serves a second later. A real build failure also answers 500, and then costs two more requests.
const TRANSIENT_STATUS = new Set([429, 500, 502, 503, 504]);
const ATTEMPTS = 3;
// An attempt that takes longer than `limits.requestTimeout` is tried one more time. A host that
// sends nothing then costs two times that limit, and not three.
const TIMEOUT_ATTEMPTS = 2;
const RETRY_DELAY_MS = 150;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
// esm.sh answers by User-Agent. To Node's fetch ("node") and to Deno it serves a JSON file as a
// JavaScript module, `export default {...}`, which a bundler reads as broken JSON. A fixed name
// gets the file itself, and the same answer on every runtime that runs the build.
const CDN_REQUEST_USER_AGENT = "esbuild-plugin-cdn-imports";

/** A response whose body the plugin has read in full, within the limits of the build. */
export interface CdnResponse {
  status: number;
  /** Whether the status is in the range 200 to 299. */
  ok: boolean;
  /** The URL that answered, after redirects and without a fragment; relative imports resolve against it. */
  url: string;
  contentType: string | null;
  /** The body. Empty for a response that is not OK when the caller asked for no error body. */
  contents: Uint8Array;
  /** The `cache-control` header; `null` for an answer from the response cache. */
  cacheControl: string | null;
}

/**
 * Makes every request of one plugin `setup` call. This is the one place that checks a URL
 * against the `network` option and counts a request against the `limits` option, so no request
 * of the plugin can go around them. It is also the one place that makes a request once: in one
 * build, every caller that asks for a URL gets the same answer, whatever its status. A search
 * for an omitted extension, the loader, and a second importer therefore share one request. The
 * counters and the answers belong to one build.
 */
export interface CdnFetcher {
  /** Starts the limits of a new build at zero, and its `buildTimeout` clock; lets the response cache write to disk again. */
  startBuild(): void;
  /**
   * Stops the `buildTimeout` clock of the build, so that it does not keep the process alive, and
   * waits for the disk writes of the response cache. Returns the text of each warning of the build.
   */
  endBuild(): Promise<string[]>;
  /**
   * Requests a URL and reads the body, or gives the answer that this build already has for it,
   * or that the response cache keeps for it. It follows redirects itself, so that each step is
   * checked. It tries up to three times when the CDN is overloaded or the connection fails,
   * and up to two times when an attempt takes longer than `limits.requestTimeout`. Rejects
   * with a `CdnRequestError` when the `network` option refuses a URL or the build reaches a
   * limit; such an error is not tried again. Rejects with the error of `fetch` when no
   * response arrives in three attempts. `errorBody: false` leaves the body of a response that
   * is not OK unread, for a request whose failure only means "no such file"; by default it is
   * read, because a CDN writes the reason of a failed build there.
   */
  fetch(url: URL | string, options?: { errorBody?: boolean }): Promise<CdnResponse>;
  /**
   * Keeps an answer under another URL that names the same file of an exact version, as the
   * `package.json` that answers a tag is the `package.json` of the version that it names: for
   * the rest of the build, and in the response cache where its rules allow the URL.
   */
  keepResponseAs(url: URL | string, response: CdnResponse): void;
}

/** An answer of one build. `bodyRead` is false for an answer that is not OK whose body the caller did not want. */
interface BuildAnswer {
  response: Promise<CdnResponse>;
  bodyRead: boolean;
}

/** The requests of one build: what they have used of each limit, who waits for a request slot, and the answer for each URL. */
interface BuildRequests {
  answers: Map<string, BuildAnswer>;
  requests: number;
  totalBytes: number;
  activeRequests: number;
  waitingRequests: Array<{ start: () => void; stop: () => void }>;
  /** Aborts when `limits.buildTimeout` is over. */
  deadline: AbortController;
  deadlineTimer?: ReturnType<typeof setTimeout>;
}

// Marks an attempt that took longer than `limits.requestTimeout`. It is tried again one time.
class RequestAttemptTimeout extends Error {}

function isRedirect(response: Response): boolean {
  return REDIRECT_STATUS.has(response.status) && response.headers.has("location");
}

// Not awaited: a body that never settles its cancel() must not hang the build.
function discardBody(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

/** Settles like `promise`, or rejects when `signal` aborts first; a mocked or stalled body does not end with the signal of its request. */
function raceWithAbort<Value>(promise: Promise<Value>, signal: AbortSignal): Promise<Value> {
  if (signal.aborted) return Promise.reject(signal.reason as Error);
  return new Promise<Value>((resolve, reject) => {
    const abort = () => reject(signal.reason as Error);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function joinChunks(chunks: Uint8Array[], size: number): Uint8Array {
  if (chunks.length === 1 && chunks[0]) return chunks[0];
  const contents = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    contents.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return contents;
}

/**
 * Creates the fetcher for the `network`, `limits`, and `cache` options of one plugin `setup`
 * call. `responseCache` is `undefined` when the `cache` option turns the cache off.
 */
export function createCdnFetcher(
  policy: NetworkPolicy,
  limits: RequestLimits,
  responseCache?: CdnResponseCache,
): CdnFetcher {
  function createBuildRequests(): BuildRequests {
    return {
      answers: new Map(),
      requests: 0,
      totalBytes: 0,
      activeRequests: 0,
      waitingRequests: [],
      deadline: new AbortController(),
    };
  }

  // A request belongs to the build that started it, also when it ends after the next build began.
  let currentBuild = createBuildRequests();

  function limitReached(name: RequestLimitName, url: URL | string, detail: string) {
    return new CdnRequestError(describeLimitReached(name, limits, String(url), detail));
  }

  function buildTimeoutReached(url: URL | string) {
    return limitReached(
      "buildTimeout",
      url,
      `the requests of this build have taken more than ${limits.buildTimeout} milliseconds`,
    );
  }

  function checkTotalBytes(build: BuildRequests, url: URL): void {
    if (build.totalBytes > limits.maxTotalBytes) {
      throw limitReached(
        "maxTotalBytes",
        url,
        `the responses of this build are larger than ${limits.maxTotalBytes} bytes in total`,
      );
    }
  }

  /** Checks one URL, of a request or of a redirect step, before the plugin requests it. */
  function checkRequestUrl(build: BuildRequests, url: URL, redirectedFrom?: URL): void {
    if (url.href.length > limits.maxUrlLength) {
      throw limitReached("maxUrlLength", url, `the URL has ${url.href.length} characters`);
    }
    checkUrlAgainstNetworkPolicy(policy, url, redirectedFrom);
    if (build.requests >= limits.maxRequests) {
      throw limitReached(
        "maxRequests",
        url,
        `the build has already made ${limits.maxRequests} requests`,
      );
    }
    build.requests += 1;
  }

  // A graph such as rxjs asks for hundreds of files at once. Without a cap each request opens
  // its own connection, and the CDN starts to answer 503. The slots belong to one build, so a
  // build whose requests all wait for an answer does not stop the requests of another build.
  async function withRequestSlot<Result>(
    build: BuildRequests,
    url: URL,
    request: () => Promise<Result>,
  ): Promise<Result> {
    if (build.activeRequests >= limits.concurrentRequests) {
      await new Promise<void>((start, reject) => {
        build.waitingRequests.push({ start, stop: () => reject(buildTimeoutReached(url)) });
      });
    } else {
      build.activeRequests += 1;
    }
    try {
      return await request();
    } finally {
      // Hand the slot to the next waiting request, or free it.
      const next = build.waitingRequests.shift();
      if (next) next.start();
      else build.activeRequests -= 1;
    }
  }

  /** Reads a body in chunks, so that a body above a limit is stopped while it downloads. */
  async function readBody(
    build: BuildRequests,
    response: Response,
    url: URL,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    const declared = Number(response.headers.get("content-length"));
    if (declared > limits.maxResponseBytes) {
      discardBody(response);
      throw limitReached(
        "maxResponseBytes",
        url,
        `the response is ${declared} bytes, by its Content-Length header`,
      );
    }
    const reader = response.body?.getReader();
    if (!reader) return new Uint8Array();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await raceWithAbort(reader.read(), signal);
        if (done) return joinChunks(chunks, size);
        size += value.byteLength;
        build.totalBytes += value.byteLength;
        if (size > limits.maxResponseBytes) {
          throw limitReached(
            "maxResponseBytes",
            url,
            `the response is larger than ${limits.maxResponseBytes} bytes`,
          );
        }
        checkTotalBytes(build, url);
        chunks.push(value);
      }
    } catch (error) {
      void reader.cancel().catch(() => {});
      throw error;
    }
  }

  /**
   * Makes one attempt: the request, each step of a redirect, and the body. `undefined` means
   * that the CDN is overloaded and that another attempt can follow.
   */
  async function attemptRequest(
    build: BuildRequests,
    requestUrl: URL,
    canTryAgain: boolean,
    readErrorBody: boolean,
  ): Promise<CdnResponse | undefined> {
    const attempt = new AbortController();
    const timer = setTimeout(
      () => attempt.abort(new RequestAttemptTimeout()),
      limits.requestTimeout,
    );
    const signal = AbortSignal.any([attempt.signal, build.deadline.signal]);
    try {
      let url = requestUrl;
      let redirectedFrom: URL | undefined;
      for (let redirects = 0; ; redirects += 1) {
        checkRequestUrl(build, url, redirectedFrom);
        // "manual", so that the next step is checked like a request before it is made.
        const response = await fetch(url, {
          redirect: "manual",
          signal,
          headers: { "user-agent": CDN_REQUEST_USER_AGENT },
        });
        if (!isRedirect(response)) {
          // The fragment is not part of what a server answers for.
          const responseUrl = new URL(url);
          responseUrl.hash = "";
          if (canTryAgain && TRANSIENT_STATUS.has(response.status)) {
            discardBody(response);
            return undefined;
          }
          const wantsBody = response.ok || readErrorBody;
          if (!wantsBody) discardBody(response);
          return {
            status: response.status,
            ok: response.ok,
            url: responseUrl.href,
            contentType: response.headers.get("content-type"),
            contents: wantsBody ? await readBody(build, response, url, signal) : new Uint8Array(),
            cacheControl: response.headers.get("cache-control"),
          };
        }
        discardBody(response);
        if (redirects >= limits.maxRedirects) {
          throw limitReached(
            "maxRedirects",
            requestUrl,
            limits.maxRedirects === 0
              ? "the answer is a redirect, and the plugin follows no redirect"
              : `the request was redirected more than ${limits.maxRedirects} times`,
          );
        }
        const location = response.headers.get("location") ?? "";
        if (!URL.canParse(location, url)) {
          throw new CdnRequestError(
            `Refused to follow a redirect from ${url.href}: its Location header is not a valid URL.`,
          );
        }
        redirectedFrom = url;
        url = new URL(location, url);
      }
    } catch (error) {
      rethrowCdnImportsError(error);
      // The signal of a fetch that the plugin aborted gives the error of the fetch, not the cause.
      if (build.deadline.signal.aborted) throw buildTimeoutReached(requestUrl);
      if (attempt.signal.aborted) throw new RequestAttemptTimeout();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  function waitBeforeRetry(build: BuildRequests, attempt: number): Promise<void> {
    return new Promise((resolve) => {
      const { signal } = build.deadline;
      const timer = setTimeout(done, RETRY_DELAY_MS * attempt);
      // The next attempt reports the build timeout.
      signal.addEventListener("abort", done, { once: true });
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      }
    });
  }

  return {
    startBuild() {
      clearTimeout(currentBuild.deadlineTimer);
      responseCache?.startBuild();
      const build = createBuildRequests();
      currentBuild = build;
      if (limits.buildTimeout === Infinity) return;
      build.deadlineTimer = setTimeout(() => {
        build.deadline.abort();
        for (const waiting of build.waitingRequests.splice(0)) waiting.stop();
      }, limits.buildTimeout);
      // A build that is over must not keep the process alive until its timeout.
      build.deadlineTimer.unref();
    },

    async endBuild() {
      clearTimeout(currentBuild.deadlineTimer);
      return (await responseCache?.endBuild()) ?? [];
    },

    keepResponseAs(url, response) {
      const href = new URL(url).href;
      if (!currentBuild.answers.has(href)) {
        currentBuild.answers.set(href, { response: Promise.resolve(response), bodyRead: true });
      }
      responseCache?.keep(new URL(href), { ...response, url: href });
    },

    fetch(url, { errorBody = true } = {}) {
      const build = currentBuild;
      const requestUrl = new URL(url);
      const known = build.answers.get(requestUrl.href);
      if (known && (known.bodyRead || !errorBody)) return known.response;
      // An answer that is OK has its body. A failed answer without its body serves a caller that
      // wants the body only by a new request: a CDN writes the reason of a failed build there.
      const response = known
        ? known.response.then((answer) =>
            answer.ok ? answer : answerRequest(build, requestUrl, errorBody),
          )
        : answerRequest(build, requestUrl, errorBody);
      build.answers.set(requestUrl.href, { response, bodyRead: errorBody });
      return response;
    },
  };

  /**
   * Answers a URL that this build has not asked for yet: from the response cache, or else from
   * the network, and keeps what the rules of the cache allow. A kept answer is checked under the
   * options of this build: the cache may have been filled under a looser `network` policy or a
   * larger `limits.maxResponseBytes`. Such an answer is an error, as a request would be. A kept
   * answer counts toward `maxTotalBytes`, but not toward `maxRequests` or a timeout, because it
   * is no request.
   */
  async function answerRequest(
    build: BuildRequests,
    requestUrl: URL,
    errorBody: boolean,
  ): Promise<CdnResponse> {
    const kept = await responseCache?.read(requestUrl);
    if (!kept) {
      const response = await requestFromNetwork(build, requestUrl, errorBody);
      responseCache?.keep(requestUrl, response);
      return response;
    }
    checkUrlAgainstNetworkPolicy(policy, requestUrl);
    const responseUrl = new URL(kept.url);
    if (responseUrl.href !== requestUrl.href) {
      checkUrlAgainstNetworkPolicy(policy, responseUrl, requestUrl);
    }
    if (kept.contents.byteLength > limits.maxResponseBytes) {
      throw limitReached(
        "maxResponseBytes",
        requestUrl,
        `the response in the cache is ${kept.contents.byteLength} bytes`,
      );
    }
    build.totalBytes += kept.contents.byteLength;
    checkTotalBytes(build, requestUrl);
    return kept;
  }

  async function requestFromNetwork(
    build: BuildRequests,
    requestUrl: URL,
    errorBody: boolean,
  ): Promise<CdnResponse> {
    let timeouts = 0;
    for (let attempt = 1; ; attempt += 1) {
      if (build.deadline.signal.aborted) throw buildTimeoutReached(requestUrl);
      try {
        const response = await withRequestSlot(build, requestUrl, () =>
          attemptRequest(build, requestUrl, attempt < ATTEMPTS, errorBody),
        );
        if (response) return response;
      } catch (error) {
        // A refused URL and a reached limit stay what they are on the next attempt.
        rethrowCdnImportsError(error);
        if (error instanceof RequestAttemptTimeout) {
          timeouts += 1;
          if (timeouts === TIMEOUT_ATTEMPTS || attempt === ATTEMPTS) {
            throw limitReached(
              "requestTimeout",
              requestUrl,
              `no complete response arrived within ${limits.requestTimeout} milliseconds, in ${timeouts} of ${attempt} attempts`,
            );
          }
        } else if (attempt === ATTEMPTS) {
          throw error;
        }
      }
      await waitBeforeRetry(build, attempt);
    }
  }
}

/**
 * Requests a module and reads its body, also when the response is not OK: a CDN writes the
 * reason of a failed build into that body. Throws when no response arrives, when the
 * `network` option refuses the URL, and when the build reaches one of its `limits`.
 */
export function fetchCdnModule(fetcher: CdnFetcher, requestUrl: URL): Promise<CdnResponse> {
  return fetcher.fetch(requestUrl).catch((error: unknown) => {
    rethrowCdnImportsError(error);
    // The error of `fetch` is the cause. It stays on the build error as its `detail`.
    throw new CdnImportsError(`Failed to fetch CDN module ${requestUrl.href}`, { cause: error });
  });
}
