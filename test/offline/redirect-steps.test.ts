import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { readBuildErrorTexts } from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";

// Redirects. The plugin follows a redirect itself (`redirect: "manual"` in `src/cdn-fetch.ts`),
// so that each step is checked against the `network` option before it is requested, and so
// that `limits.maxRedirects` bounds the number of steps. A check of the first URL alone would
// let an allowed host send the plugin to any other host.
//
// Each step is a request in the strict ledger. A step that the plugin refuses has no route, so
// a request for it fails the test.
const serve = useCdnHttp();

function redirect(url: string, location: string, status = 302) {
  return {
    url,
    response: () => new HttpResponse(null, { status, headers: { location } }),
  };
}

const entry = "https://esm.sh/pkg@1.0.0?target=es2022";
const esmSh = { cdn: "esm", versions: { pkg: "1.0.0" } } as const;

describe("the network option at each step", () => {
  it("refuses a redirect from an allowed host to a host that network.hosts does not allow", async () => {
    const internalUrl = "https://10.0.0.5:8500/v1/kv/secret.json";
    serve([redirect(entry, internalUrl)]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import data from "pkg"; export const actual = data;', {
        ...esmSh,
        network: { hosts: "cdn" },
      }),
    );

    expect(texts).toEqual([
      `Refused to follow a redirect from ${entry} to ${internalUrl}: the "network.hosts" option does not allow the host 10.0.0.5. It allows: esm.sh, cdn.jsdelivr.net, unpkg.com, esm.unpkg.com.`,
    ]);
  });

  it("refuses a redirect from https: to http: by default", async () => {
    const httpUrl = "http://esm.sh/pkg@1.0.0/es2022/pkg.mjs";
    serve([redirect(entry, httpUrl)]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "pkg";', { ...esmSh, network: { hosts: "cdn" } }),
    );

    expect(texts).toEqual([
      `Refused to follow a redirect from ${entry} to ${httpUrl}: the "network.protocols" option does not allow http: URLs. To allow them, set network: { protocols: ["https:", "http:"] } in the plugin options.`,
    ]);
  });

  it("refuses the second step of a chain when the first step is allowed", async () => {
    const second = "https://esm.sh/pkg@1.0.0/es2022/pkg.mjs";
    const third = "https://attacker.example/pkg.mjs";
    serve([redirect(entry, second), redirect(second, third, 307)]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "pkg";', { ...esmSh, network: { hosts: ["esm.sh"] } }),
    );

    expect(texts).toEqual([
      `Refused to follow a redirect from ${second} to ${third}: the "network.hosts" option does not allow the host attacker.example. It allows: esm.sh.`,
    ]);
  });

  it("refuses a redirect to a scheme that is not http: or https:", async () => {
    serve([redirect(entry, "file:///etc/passwd")]);

    const [text] = await readBuildErrorTexts(buildCdnCaseWithWarnings('import "pkg";', esmSh));

    expect(text).toBe(
      `Refused to follow a redirect from ${entry} to file:///etc/passwd: the "network.protocols" option does not allow file: URLs.`,
    );
  });

  it("follows a redirect to another host and to http: when the options allow both", async () => {
    // The loader comes from the final URL: its `.json` path selects the JSON loader. The
    // module keeps the URL of the request as its ID.
    const internalUrl = "http://10.0.0.5:8500/v1/kv/secret.json";
    serve([
      redirect(entry, internalUrl),
      { url: internalUrl, response: () => HttpResponse.json({ token: "after a redirect" }) },
    ]);

    const result = await buildCdnCase('import data from "pkg"; export const actual = data;', {
      ...esmSh,
      network: { protocols: ["https:", "http:"] },
    });

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toEqual({
      token: "after a redirect",
    });
    expect(Object.keys(result.metafile?.inputs ?? {})).toContain(`cdn-imports:${entry}`);
  });
});

describe("the final URL", () => {
  it.each([301, 302, 303, 307, 308])("follows status %i", async (status) => {
    const finalUrl = "https://esm.sh/pkg@1.0.0/es2022/pkg.mjs";
    serve([redirect(entry, finalUrl, status), cdnBody(finalUrl, "export const actual = 42;")]);

    const result = await buildCdnCase('export { actual } from "pkg";', esmSh);

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("resolves a relative Location against the URL of its step, and a relative import against the final URL", async () => {
    const start = "https://files.example/a/start.js";
    serve([
      // "../b/moved.js" from /a/start.js is /b/moved.js, and "./next/final.js" from there is
      // /b/next/final.js.
      redirect(start, "../b/moved.js"),
      redirect("https://files.example/b/moved.js", "./next/final.js?v=2"),
      cdnBody(
        "https://files.example/b/next/final.js?v=2",
        'export { actual } from "./sibling.js";',
      ),
      cdnBody("https://files.example/b/next/sibling.js", "export const actual = 42;"),
    ]);

    const result = await buildCdnCase(`export { actual } from ${JSON.stringify(start)};`, {});

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("takes a redirect status without a Location header for the answer", async () => {
    serve([{ url: entry, response: () => new HttpResponse(null, { status: 302 }) }]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "pkg";', { ...esmSh, mode: "cdn-build" }),
    );

    expect(texts).toEqual([`failed to load ${entry}: 302`]);
  });

  it("refuses a Location header that is not a URL", async () => {
    serve([redirect(entry, "https://")]);

    const texts = await readBuildErrorTexts(buildCdnCaseWithWarnings('import "pkg";', esmSh));

    expect(texts).toEqual([
      `Refused to follow a redirect from ${entry}: its Location header is not a valid URL.`,
    ]);
  });
});

describe("limits.maxRedirects", () => {
  it("stops a redirect loop after 10 steps, the default, and does not try again", async () => {
    // The request and 10 redirects are 11 requests. The 11th answer is one redirect too many.
    serve(Array.from({ length: 11 }, () => redirect(entry, entry)));

    const texts = await readBuildErrorTexts(buildCdnCaseWithWarnings('import "pkg";', esmSh));

    expect(texts).toEqual([
      `The request for ${entry} reached the limit "limits.maxRedirects" (10): the request was redirected more than 10 times. To change the limit, set "limits.maxRedirects" in the plugin options.`,
    ]);
  });

  it("stops a loop between two URLs", async () => {
    const other = "https://esm.sh/pkg@1.0.0/es2022/pkg.mjs";
    serve([redirect(entry, other), redirect(other, entry), redirect(entry, other)]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "pkg";', { ...esmSh, limits: { maxRedirects: 2 } }),
    );

    expect(texts).toEqual([
      `The request for ${entry} reached the limit "limits.maxRedirects" (2): the request was redirected more than 2 times. To change the limit, set "limits.maxRedirects" in the plugin options.`,
    ]);
  });

  const step = (index: number) => `https://esm.sh/pkg@1.0.0/step-${index}.mjs`;

  it("follows as many steps as the limit", async () => {
    serve([
      redirect(entry, step(1)),
      redirect(step(1), step(2)),
      cdnBody(step(2), "export const actual = 42;"),
    ]);

    const result = await buildCdnCase('export { actual } from "pkg";', {
      ...esmSh,
      limits: { maxRedirects: 2 },
    });

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("fails for one step more than the limit, and does not request that step", async () => {
    serve([redirect(entry, step(1)), redirect(step(1), step(2)), redirect(step(2), step(3))]);

    const [text] = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "pkg";', { ...esmSh, limits: { maxRedirects: 2 } }),
    );

    expect(text).toContain('reached the limit "limits.maxRedirects" (2)');
  });

  it("follows no redirect with maxRedirects: 0, and names the option", async () => {
    // One route: the plugin does not request the URL that the answer names, and it does not
    // try the request again.
    serve([redirect(entry, step(1))]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "pkg";', { ...esmSh, limits: { maxRedirects: 0 } }),
    );

    expect(texts).toEqual([
      `The request for ${entry} reached the limit "limits.maxRedirects" (0): the answer is a redirect, and the plugin follows no redirect. To change the limit, set "limits.maxRedirects" in the plugin options.`,
    ]);
  });

  it("still loads a module that answers with no redirect with maxRedirects: 0", async () => {
    serve([cdnBody(entry, "export const actual = 42;")]);

    const result = await buildCdnCase('export { actual } from "pkg";', {
      ...esmSh,
      limits: { maxRedirects: 0 },
    });

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("counts each step as a request of the build", async () => {
    serve([redirect(entry, step(1)), redirect(step(1), step(2))]);

    const [text] = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "pkg";', { ...esmSh, limits: { maxRequests: 2 } }),
    );

    expect(text).toBe(
      `The request for ${step(2)} reached the limit "limits.maxRequests" (2): the build has already made 2 requests. To change the limit, set "limits.maxRequests" in the plugin options.`,
    );
  });
});
