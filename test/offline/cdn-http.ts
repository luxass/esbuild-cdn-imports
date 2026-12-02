import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, expect } from "vitest";

interface Route {
  method?: "GET" | "HEAD";
  url: string;
  response: () => Response;
}

/** Intercepts exact CDN requests and rejects unmatched or unused routes, even after a build error. */
export function useCdnHttp() {
  const expected: string[] = [];
  const seen: string[] = [];
  const unexpected: string[] = [];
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
    expect(missed, "unmatched CDN requests").toEqual([]);
    expect(received, "CDN request ledger").toEqual(routes);
  };
  afterEach(verify);
  afterAll(() => server.close());

  const serve = (routes: Route[]) => {
    for (const route of routes) {
      const method = route.method ?? "GET";
      const url = new URL(route.url).href;
      expected.push(`${method} ${url}`);
      const register = method === "HEAD" ? http.head : http.get;
      server.use(
        register(
          ({ request }) => request.url === url,
          () => {
            seen.push(`${method} ${url}`);
            return route.response();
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
