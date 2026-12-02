const TRANSIENT_STATUS = new Set([429, 502, 503, 504]);
const ATTEMPTS = 3;
const RETRY_DELAY_MS = 150;

function waitBeforeRetry(attempt: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * attempt));
}

/** Fetches a CDN URL, trying up to three times when the CDN is overloaded or the connection fails. */
export async function fetchFromCdn(url: URL | string, init?: RequestInit): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, init);
      if (attempt === ATTEMPTS || !TRANSIENT_STATUS.has(response.status)) return response;
      // Release the connection before the next attempt.
      await response.body?.cancel();
    } catch (error) {
      if (attempt === ATTEMPTS) throw error;
    }
    await waitBeforeRetry(attempt);
  }
}
