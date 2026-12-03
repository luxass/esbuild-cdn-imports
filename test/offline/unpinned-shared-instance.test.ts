import { describe, expect, it } from "vitest";

import { buildCdnCase, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";
import { cdnModuleIds } from "./synthetic-cdn-packages";

// An app that pins nothing imports React and a library that uses React. Each CDN names React
// in the library's build in its own way, and none of them names the version that the app gets.
// The request ledger is strict: each route must be requested exactly once, so a second React,
// or a second request for the first one, fails the test.
const serve = useCdnHttp();

// React keeps the hook dispatcher in one object. The library reads it and the app sets it, so
// the hook works only when both load one React.
const react = "export const dispatcher = { current: null };";
const library = (reactSpecifier: string) =>
  `import { dispatcher } from ${JSON.stringify(reactSpecifier)};
   export const useValue = () => dispatcher.current.value;`;
const appSource = `
  import { dispatcher } from "react";
  import { useValue } from "lib";
  dispatcher.current = { value: 42 };
  export const actual = useValue();
`;

function valueOf(result: { outputFiles?: { text: string }[] }): unknown {
  return readCdnCaseValue(result.outputFiles?.[0]?.text ?? "");
}

describe("one React for an app and a library, with no pin", () => {
  it("on jsDelivr, whose build of the library names an older exact version", async () => {
    const npm = "https://cdn.jsdelivr.net/npm";
    serve([
      cdnManifest(`${npm}/react@latest/package.json`, { name: "react", version: "19.3.1" }),
      cdnManifest(`${npm}/lib@latest/package.json`, { name: "lib", version: "1.0.0" }),
      // jsDelivr resolved the library's peer range when it made this build, some releases ago.
      cdnBody(`${npm}/lib@1.0.0/+esm`, library("/npm/react@19.0.0/+esm")),
      cdnBody(`${npm}/react@19.3.1/+esm`, react),
    ]);
    const result = await buildCdnCase(appSource, { cdn: "jsdelivr" });
    expect(valueOf(result)).toBe(42);
    expect(cdnModuleIds(result)).toEqual([`${npm}/lib@1.0.0/+esm`, `${npm}/react@19.3.1/+esm`]);
  });

  it("on esm.sh, whose build of the library names the peer range", async () => {
    const esm = "https://esm.sh";
    const target = "?target=es2022";
    serve([
      cdnManifest(`${esm}/react@latest/package.json`, { name: "react", version: "19.3.1" }),
      cdnManifest(`${esm}/lib@latest/package.json`, { name: "lib", version: "1.0.0" }),
      cdnBody(`${esm}/lib@1.0.0${target}`, 'export * from "/lib@1.0.0/es2022/lib.mjs";'),
      // esm.sh resolves this range on each request. The plugin never sends it: the range allows
      // the version that the build already has.
      cdnBody(`${esm}/lib@1.0.0/es2022/lib.mjs`, library(`/react@>=18.0.0${target}`)),
      cdnBody(`${esm}/react@19.3.1${target}`, 'export * from "/react@19.3.1/es2022/react.mjs";'),
      cdnBody(`${esm}/react@19.3.1/es2022/react.mjs`, react),
    ]);
    const result = await buildCdnCase(appSource, { cdn: "esm" });
    expect(valueOf(result)).toBe(42);
    expect(cdnModuleIds(result)).toEqual([
      `${esm}/lib@1.0.0/es2022/lib.mjs`,
      `${esm}/lib@1.0.0${target}`,
      `${esm}/react@19.3.1/es2022/react.mjs`,
      `${esm}/react@19.3.1${target}`,
    ]);
  });

  it('on esm.unpkg.com with mode: "cdn-build", whose build of the library names an older exact URL', async () => {
    const esm = "https://esm.unpkg.com";
    const unpkg = "https://unpkg.com";
    serve([
      cdnManifest(`${unpkg}/react@latest/package.json`, { name: "react", version: "19.3.1" }),
      cdnManifest(`${unpkg}/lib@latest/package.json`, { name: "lib", version: "1.0.0" }),
      cdnBody(`${esm}/lib@1.0.0`, library(`${esm}/react@19.0.0`)),
      cdnBody(`${esm}/react@19.3.1`, react),
    ]);
    const result = await buildCdnCase(appSource, { cdn: "unpkg", mode: "cdn-build" });
    expect(valueOf(result)).toBe(42);
    expect(cdnModuleIds(result)).toEqual([`${esm}/lib@1.0.0`, `${esm}/react@19.3.1`]);
  });
});
