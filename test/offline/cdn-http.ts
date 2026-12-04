import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, expect } from "vitest";

/** One answer of the CDN model for one URL. */
export interface Route {
  method?: "GET" | "HEAD";
  url: string;
  response: () => Response;
}

/** Intercepts exact CDN requests and rejects unmatched or unused routes, even after a build error. */
export function useCdnHttp() {
  const expected: string[] = [];
  const seen: string[] = [];
  const unexpected: string[] = [];
  const queued = new Map<string, Array<() => Response>>();
  // The fallback answers with a network error, so a request that no route serves is
  // recorded and can never reach a real CDN.
  const server = setupServer(
    http.all("*", ({ request }) => {
      unexpected.push(`${request.method} ${request.url}`);
      return HttpResponse.error();
    }),
  );

  beforeAll(() => {
    server.listen({ onUnhandledRequest: "error" });
  });
  const verify = () => {
    const received = seen.splice(0).sort();
    const routes = expected.splice(0).sort();
    const missed = unexpected.splice(0);
    server.resetHandlers();
    queued.clear();
    expect(missed, "unmatched CDN requests").toEqual([]);
    expect(received, "CDN request ledger").toEqual(routes);
  };
  afterEach(verify);
  afterAll(() => server.close());

  const serve = (routes: Route[]) => {
    for (const route of routes) {
      const method = route.method ?? "GET";
      const url = new URL(route.url).href;
      const key = `${method} ${url}`;
      expected.push(key);
      // Routes for one method and URL answer in the order served: a 503, then the retry's 200.
      const responses = queued.get(key);
      if (responses) {
        responses.push(route.response);
        continue;
      }
      const answers = [route.response];
      queued.set(key, answers);
      let requests = 0;
      const register = method === "HEAD" ? http.head : http.get;
      server.use(
        register(
          ({ request }) => request.url === url,
          () => {
            seen.push(key);
            const respond = answers[requests] ?? answers.at(-1);
            requests += 1;
            return respond?.() ?? HttpResponse.error();
          },
        ),
      );
    }
  };
  return Object.assign(serve, { verify });
}

/** Serves source or package JSON without using live dependencies in the offline graph. */
export function cdnBody(url: string, body: string): Route {
  return { url, response: () => HttpResponse.text(body) };
}

/** Serves npm package metadata from the provider's raw package path. */
export function cdnManifest(url: string, manifest: Record<string, unknown>): Route {
  return { url, response: () => HttpResponse.json(manifest) };
}

/** Serves bytes with exactly this content type, or with no content-type header at all. */
export function cdnBytes(url: string, bytes: Uint8Array, contentType?: string): Route {
  const headers = contentType === undefined ? undefined : { "content-type": contentType };
  return { url, response: () => new HttpResponse(bytes, { headers }) };
}

/** Answers 404, as a CDN does for a file that a package does not contain. */
export function cdnMissing(url: string): Route {
  return { url, response: () => new HttpResponse(null, { status: 404 }) };
}
