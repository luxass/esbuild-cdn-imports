// 500 is here because esm.sh answers "Storage error, please try again" for a build file that it
// serves a second later. A real build failure also answers 500, and then costs two more requests.
const TRANSIENT_STATUS = new Set([429, 500, 502, 503, 504]);
const ATTEMPTS = 3;
const RETRY_DELAY_MS = 150;

function waitBeforeRetry(attempt: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * attempt));
}

// A graph such as rxjs asks for hundreds of files at once. Without a cap each request opens
// its own connection, and the CDN starts to answer 503.
const MAX_CONCURRENT_REQUESTS = 24;
let activeRequests = 0;
const waitingRequests: Array<() => void> = [];

async function withRequestSlot<Result>(request: () => Promise<Result>): Promise<Result> {
  if (activeRequests >= MAX_CONCURRENT_REQUESTS) {
    await new Promise<void>((resolve) => waitingRequests.push(resolve));
  } else {
    activeRequests += 1;
  }
  try {
    return await request();
  } finally {
    // Hand the slot to the next waiting request, or free it.
    const next = waitingRequests.shift();
    if (next) next();
    else activeRequests -= 1;
  }
}

/** Fetches a CDN URL with a shared concurrency cap, and up to three tries when the CDN is overloaded. */
export async function fetchFromCdn(url: URL | string, init?: RequestInit): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await withRequestSlot(() => fetch(url, init));
      if (attempt === ATTEMPTS || !TRANSIENT_STATUS.has(response.status)) return response;
      // Release the connection before the next attempt.
      await response.body?.cancel();
    } catch (error) {
      if (attempt === ATTEMPTS) throw error;
    }
    await waitBeforeRetry(attempt);
  }
}
