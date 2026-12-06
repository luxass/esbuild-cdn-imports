import type { BuildOptions } from "esbuild";
import type { Options as CDNImportsOptions } from "../src";
import { join } from "node:path";
import { build as esbuildBuild } from "esbuild";
import { expect } from "vitest";
import { CDNImports } from "../src";

interface TestSetupOptions {
  cdn: CDNImportsOptions["cdn"];
  mode?: CDNImportsOptions["mode"];
  build?: CDNImportsOptions["build"];
  packages?: CDNImportsOptions["packages"];
  versions?: CDNImportsOptions["versions"];
  exclude?: CDNImportsOptions["exclude"];
  defaultLoader?: CDNImportsOptions["defaultLoader"];
  relativeImportsHandler?: CDNImportsOptions["relativeImportsHandler"];
  esbuildOptions?: BuildOptions;
  fileName: string;
  allowWarnings?: boolean;
}
export async function buildWithCDN(
  fixturePath: string,
  options: TestSetupOptions,
) {
  // The build writes nothing, so it reads the fixture where it is.
  const fixtureRoot = join(process.cwd(), fixturePath);

  if (options.cdn == null || !options.cdn) {
    throw new Error("cdn option is required");
  }

  const buildOptions: BuildOptions = {
    entryPoints: [join(fixtureRoot, `src/${options.fileName}`)],
    format: "esm",
    bundle: true,
    write: false,
    plugins: [
      CDNImports({
        cdn: options.cdn,
        mode: options.mode,
        build: options.build,
        packages: options.packages,
        versions: options.versions,
        exclude: options.exclude,
        defaultLoader: options.defaultLoader,
        relativeImportsHandler: options.relativeImportsHandler,
        debug: true,
      }),
    ],
    outfile: join(fixtureRoot, "dist/out.js"),
  };

  const result = await esbuildBuild({
    ...buildOptions,
    ...options.esbuildOptions,
  });

  if (!options.allowWarnings) {
    expect(result.warnings).toEqual([]);
  }

  expect(result.errors).toEqual([]);

  return { result };
}
