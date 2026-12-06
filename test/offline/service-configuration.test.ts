import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CDNImports } from "../../src/index";
import { readCdnCaseValue } from "./build-cdn-case";
import { readBuildErrors } from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";

// The configuration that the README gives for a service that bundles code from its users
// ("Use in a service that bundles code from its users"), as one function. Each test gives it
// source that a user of such a service can write.
const serve = useCdnHttp();

let serviceRoot = "";
let workingDirectoryBefore = "";

beforeEach(() => {
  // The service runs in a directory with its own `package.json` and a file that is its secret.
  serviceRoot = realpathSync(mkdtempSync(join(tmpdir(), "cdn-imports-service-")));
  mkdirSync(join(serviceRoot, "node_modules", "installed"), { recursive: true });
  writeFileSync(join(serviceRoot, "service-secret.txt"), "a secret of the service");
  writeFileSync(
    join(serviceRoot, "package.json"),
    JSON.stringify({ name: "the-service", dependencies: { react: "17.0.0" } }),
  );
  workingDirectoryBefore = process.cwd();
  process.chdir(serviceRoot);
});

afterEach(() => {
  process.chdir(workingDirectoryBefore);
  rmSync(serviceRoot, { recursive: true, force: true });
});

/** The function of the README, with a format that the tests can run. */
function bundleUserCode(source: string) {
  return build({
    // No resolveDir: esbuild then reads no file from disk for an import in the source.
    stdin: { contents: source, loader: "tsx", sourcefile: "user-code.tsx" },
    bundle: true,
    write: false,
    format: "iife",
    globalName: "result",
    logLevel: "silent",
    plugins: [
      CDNImports({
        cdn: "esm",
        // The package.json of the service is not the project of the user.
        packageJson: false,
        // Only the hosts of the three CDNs, and https: only.
        network: { hosts: "cdn" },
        limits: {
          requestTimeout: 15_000,
          buildTimeout: 60_000,
          maxRequests: 1_000,
          maxResponseBytes: 5 * 1024 * 1024,
          maxTotalBytes: 50 * 1024 * 1024,
        },
      }),
    ],
  });
}

describe("the configuration for a service", () => {
  it("bundles an import of a package, at the version that the CDN gives and not the one of the service", async () => {
    serve([
      {
        url: "https://esm.sh/react@latest/package.json",
        response: () => Response.json({ name: "react", version: "19.1.0" }),
      },
      cdnBody("https://esm.sh/react@19.1.0?target=es2022", "export const version = '19.1.0';"),
    ]);

    const result = await bundleUserCode(
      'import { version } from "react"; export const actual: string = version;',
    );

    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe("19.1.0");
  });

  it.each([
    ["a cloud metadata address", "http://169.254.169.254/latest/meta-data/", "network.protocols"],
    ["a loopback address", "https://127.0.0.1:2375/info", "network.hosts"],
    ["an internal host name", "https://internal.example/config.json", "network.hosts"],
    ["a host of the user", "https://attacker.example/module.js", "network.hosts"],
  ])("refuses an import of %s and sends no request", async (_label, url, option) => {
    const errors = await readBuildErrors(bundleUserCode(`import ${JSON.stringify(url)};`));

    expect(errors).toHaveLength(1);
    expect(errors[0]?.text).toContain(`Refused to request ${url}: the "${option}" option`);
    expect(errors[0]?.location?.file).toBe("user-code.tsx");
  });

  it("refuses a redirect from a CDN to another host", async () => {
    serve([
      {
        url: "https://esm.sh/pkg@1.0.0?target=es2022",
        response: () => Response.redirect("https://internal.example/config.json", 302),
      },
    ]);

    const errors = await readBuildErrors(bundleUserCode('import "pkg@1.0.0";'));

    expect(errors.map((error) => error.text)).toEqual([
      'Refused to follow a redirect from https://esm.sh/pkg@1.0.0?target=es2022 to https://internal.example/config.json: the "network.hosts" option does not allow the host internal.example. It allows: esm.sh, cdn.jsdelivr.net, unpkg.com, esm.unpkg.com.',
    ]);
  });

  it.each([
    ["a relative path", "./service-secret.txt"],
    ["a path above the working directory", "../service-secret.txt"],
    ["an absolute path", () => join(serviceRoot, "service-secret.txt")],
    ["a file: URL", () => pathToFileURL(join(serviceRoot, "service-secret.txt")).href],
    ["the package.json of the service", "./package.json"],
  ])("reads no file of the service for an import of %s", async (_label, path) => {
    const specifier = typeof path === "string" ? path : path();

    const errors = await readBuildErrors(
      bundleUserCode(`import text from ${JSON.stringify(specifier)}; export const actual = text;`),
    );

    // esbuild has no directory to resolve the path against, and the plugin requests nothing.
    // esbuild writes the specifier as a JSON string, with each backslash of a Windows path doubled.
    expect(errors.map((error) => error.text)).toEqual([
      `Could not resolve ${JSON.stringify(specifier)}`,
    ]);
  });

  it("refuses an import that leaves its package", async () => {
    const errors = await readBuildErrors(bundleUserCode('import "react/../../etc/passwd";'));

    expect(errors).toHaveLength(1);
    expect(errors[0]?.text).toContain('the path "/../../etc/passwd" has a ".." segment');
  });
});
