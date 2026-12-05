import { describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";

/** Options as a JavaScript caller, or a config written for version 2, can pass them. */
function untyped(options: Record<string, unknown>): Options {
  return options as Options;
}

const esmTargets =
  '"es2015", "es2016", "es2017", "es2018", "es2019", "es2020", "es2021", "es2022", "es2023", "es2024", "esnext", "node", "deno", "denonext"';
const unpkgTargets =
  '"es2015", "es2016", "es2017", "es2018", "es2019", "es2020", "es2021", "es2022", "es2023", "es2024", "esnext", "node"';

describe("options that version 3 removed", () => {
  it.each([{ value: true }, { value: false }])(
    "rejects useJsdelivrEsm: $value and names the replacement",
    ({ value }) => {
      expect(() => CDNImports(untyped({ cdn: "jsdelivr", useJsdelivrEsm: value }))).toThrow(
        'The "useJsdelivrEsm" option was removed in version 3. Use mode: "published" instead of useJsdelivrEsm: false, and mode: "cdn-build" or no "mode" instead of useJsdelivrEsm: true.',
      );
    },
  );

  it.each([
    { name: "esm.sh settings", cdnOptions: { cdn: "esm", deps: ["react@19.1.0"] } },
    { name: "esm.sh raw", cdnOptions: { cdn: "esm", raw: true } },
    { name: "an esm.unpkg.com build", cdnOptions: { cdn: "unpkg", esm: true } },
    { name: "UNPKG conditions", cdnOptions: { cdn: "unpkg", conditions: ["browser"] } },
  ])("rejects cdnOptions with $name and names the replacements", ({ cdnOptions }) => {
    expect(() => CDNImports(untyped({ cdnOptions }))).toThrow(
      'The "cdnOptions" option was removed in version 3. Use "cdn" for the CDN, "build" for its build settings (deps, alias, dev, external, bundle, target, conditions), mode: "cdn-build" instead of esm: true, and mode: "published" instead of raw: true.',
    );
  });

  it("accepts a removed option that is present but undefined", () => {
    const options = untyped({ cdn: "jsdelivr", useJsdelivrEsm: undefined, cdnOptions: undefined });
    expect(CDNImports(options).name).toBe("esbuild-cdn-imports");
  });
});

describe("unknown cdn and mode values", () => {
  it("rejects an unknown global cdn", () => {
    expect(() => CDNImports(untyped({ cdn: "skypack" }))).toThrow(
      'Unknown CDN name in the "cdn" option: "skypack". Use one of "esm", "jsdelivr", "unpkg".',
    );
  });

  it("rejects an unknown cdn in a packages entry and names the entry", () => {
    expect(() => CDNImports(untyped({ packages: { "@scope/*": { cdn: "esm.sh" } } }))).toThrow(
      'Unknown CDN name in the "packages["@scope/*"].cdn" option: "esm.sh". Use one of "esm", "jsdelivr", "unpkg".',
    );
  });

  it("rejects an unknown global mode", () => {
    expect(() => CDNImports(untyped({ mode: "raw" }))).toThrow(
      'Unknown package mode in the "mode" option: "raw". Use one of "auto", "cdn-build", "published".',
    );
  });

  it("rejects an unknown mode in a packages entry and names the entry", () => {
    expect(() => CDNImports(untyped({ packages: { react: { mode: "esm" } } }))).toThrow(
      'Unknown package mode in the "packages["react"].mode" option: "esm". Use one of "auto", "cdn-build", "published".',
    );
  });

  it.each([
    { name: "a boolean cdn", options: { cdn: true }, message: "Unknown CDN name" },
    { name: "a null mode", options: { mode: null }, message: "Unknown package mode" },
  ])("rejects $name", ({ options, message }) => {
    expect(() => CDNImports(untyped(options))).toThrow(message);
  });
});

describe("build options on jsDelivr", () => {
  const message = (option: string) =>
    `jsDelivr builds accept no options, but the "${option}" option is set for a package on jsDelivr. Remove it, or set "cdn" to "esm" or "unpkg" there.`;

  it("rejects a global build with the global cdn jsdelivr", () => {
    expect(() => CDNImports({ cdn: "jsdelivr", build: { dev: true } })).toThrow(message("build"));
  });

  it.each([{ build: {} }, { build: { dev: undefined } }])(
    "accepts the global build $build, which sets nothing, with the global cdn jsdelivr",
    ({ build }) => {
      expect(CDNImports({ cdn: "jsdelivr", build }).name).toBe("esbuild-cdn-imports");
    },
  );

  it("rejects build in a packages entry that names jsdelivr", () => {
    expect(() =>
      CDNImports({ packages: { react: { cdn: "jsdelivr", build: { target: "es2020" } } } }),
    ).toThrow(message('packages["react"].build'));
  });

  it("rejects build in a packages entry that inherits the global cdn jsdelivr", () => {
    expect(() =>
      CDNImports({ cdn: "jsdelivr", packages: { "@scope/*": { build: { dev: true } } } }),
    ).toThrow(message('packages["@scope/*"].build'));
  });

  it("accepts build in a packages entry that moves the package off jsDelivr", () => {
    const plugin = CDNImports({
      cdn: "jsdelivr",
      packages: { react: { cdn: "esm", build: { dev: true } } },
    });
    expect(plugin.name).toBe("esbuild-cdn-imports");
  });

  it("accepts a global build beside a packages entry that names jsdelivr without build", () => {
    // The global build cannot be removed for one package, so jsDelivr ignores it there.
    const plugin = CDNImports({
      cdn: "esm",
      build: { dev: true },
      packages: { react: { cdn: "jsdelivr" } },
    });
    expect(plugin.name).toBe("esbuild-cdn-imports");
  });
});

describe("build.target", () => {
  it.each(["es5", "es2025", "node18", "bun", "browser", "chrome120", ""])(
    "rejects the global target %j on esm.sh and lists the accepted values",
    (target) => {
      expect(() => CDNImports({ build: { target } })).toThrow(
        `Unknown build target in the "build.target" option: ${JSON.stringify(target)}. esm.sh accepts ${esmTargets}.`,
      );
    },
  );

  it.each(["es2015", "es2024", "esnext", "node", "deno", "denonext", "ES2022", "ESNext"])(
    "accepts the target %j on esm.sh",
    (target) => {
      expect(CDNImports({ cdn: "esm", build: { target } }).name).toBe("esbuild-cdn-imports");
    },
  );

  it.each(["deno", "denonext", "es2025", "es5"])(
    "rejects the global target %j on UNPKG and lists the accepted values",
    (target) => {
      expect(() => CDNImports({ cdn: "unpkg", mode: "cdn-build", build: { target } })).toThrow(
        `Unknown build target in the "build.target" option: ${JSON.stringify(target)}. UNPKG accepts ${unpkgTargets}.`,
      );
    },
  );

  it.each(["es2015", "es2024", "esnext", "node", "ES2020"])(
    "accepts the target %j on UNPKG",
    (target) => {
      expect(CDNImports({ cdn: "unpkg", build: { target } }).name).toBe("esbuild-cdn-imports");
    },
  );

  it("rejects a target in a packages entry for the CDN of that entry", () => {
    expect(() =>
      CDNImports({ packages: { react: { cdn: "unpkg", build: { target: "deno" } } } }),
    ).toThrow(
      `Unknown build target in the "packages["react"].build.target" option: "deno". UNPKG accepts ${unpkgTargets}.`,
    );
  });

  it("rejects a target in a packages entry for the inherited global CDN", () => {
    expect(() => CDNImports({ packages: { "@scope/*": { build: { target: "es5" } } } })).toThrow(
      `Unknown build target in the "packages["@scope/*"].build.target" option: "es5". esm.sh accepts ${esmTargets}.`,
    );
  });

  it("rejects a global target that a packages entry inherits on a CDN that does not accept it", () => {
    expect(() =>
      CDNImports({ cdn: "esm", build: { target: "deno" }, packages: { react: { cdn: "unpkg" } } }),
    ).toThrow(
      `Unknown build target in the "build.target" option, which packages["react"] inherits: "deno". UNPKG accepts ${unpkgTargets}.`,
    );
  });

  it("accepts a global target that a packages entry replaces for its own CDN", () => {
    const plugin = CDNImports({
      cdn: "esm",
      build: { target: "deno" },
      packages: { react: { cdn: "unpkg", build: { target: "node" } } },
    });
    expect(plugin.name).toBe("esbuild-cdn-imports");
  });

  it("accepts any global target for a packages entry on jsDelivr, which takes none", () => {
    const plugin = CDNImports({
      cdn: "esm",
      build: { target: "deno" },
      packages: { react: { cdn: "jsdelivr" } },
    });
    expect(plugin.name).toBe("esbuild-cdn-imports");
  });

  it("rejects a target that is not a string", () => {
    const options = { build: { target: 2022 } } as unknown as Options;
    expect(() => CDNImports(options)).toThrow(
      'Unknown build target in the "build.target" option: 2022.',
    );
  });
});

describe("valid options", () => {
  it.each<{ name: string; options: Options | undefined }>([
    { name: "no options", options: undefined },
    { name: "empty options", options: {} },
    { name: "every cdn and mode", options: { cdn: "unpkg", mode: "cdn-build" } },
    {
      name: "every build setting on esm.sh",
      options: {
        cdn: "esm",
        mode: "auto",
        build: {
          target: "es2022",
          conditions: ["worker"],
          deps: ["react@19.1.0"],
          alias: { react: "preact/compat" },
          dev: true,
          external: true,
          bundle: "no-bundle",
        },
      },
    },
    {
      name: "packages entries with patterns",
      options: {
        cdn: "jsdelivr",
        mode: "published",
        packages: {
          react: { mode: "cdn-build" },
          "@scope/*": { cdn: "unpkg", mode: "cdn-build", build: { target: "node" } },
          "*": {},
        },
      },
    },
  ])("accepts $name", ({ options }) => {
    expect(CDNImports(options).name).toBe("esbuild-cdn-imports");
  });
});

describe("the build.bundle setting", () => {
  it.each(["bundle", "no-bundle"] as const)("accepts %s", (bundle) => {
    expect(() => CDNImports({ cdn: "esm", build: { bundle } })).not.toThrow();
  });

  it.each([
    { name: "the version 2 name", options: { cdn: "esm", build: { bundle: "bundle-deps" } } },
    { name: "an unknown value", options: { cdn: "esm", build: { bundle: "all" } } },
    {
      name: "an unknown value for one package",
      options: { packages: { react: { build: { bundle: "yes" } } } },
    },
  ])("rejects $name", ({ options }) => {
    expect(() => CDNImports(options as Options)).toThrow("Unknown bundle setting in the");
  });
});

describe("the duplicates option", () => {
  it.each(["warn", "error", "ignore"] as const)("accepts %s", (duplicates) => {
    expect(() => CDNImports({ duplicates })).not.toThrow();
  });

  it.each([
    { name: "a misspelled value", duplicates: "errors" },
    { name: "a boolean", duplicates: false },
    { name: "null", duplicates: null },
  ])("rejects $name and lists the values", ({ duplicates }) => {
    expect(() => CDNImports(untyped({ duplicates }))).toThrow(
      `Unknown duplicates setting in the "duplicates" option: ${JSON.stringify(duplicates)}. Use one of "warn", "error", "ignore".`,
    );
  });
});

describe("the packageJson option", () => {
  it.each([true, false, "package.json", "./packages/app", "/projects/app/package.json"])(
    "accepts %j",
    (packageJson) => {
      expect(() => CDNImports({ packageJson })).not.toThrow();
    },
  );

  it("accepts a present but undefined value, which means the default", () => {
    expect(() => CDNImports({ packageJson: undefined })).not.toThrow();
  });

  it.each([
    { name: "null", packageJson: null },
    { name: "a number", packageJson: 1 },
    { name: "an empty path", packageJson: "" },
    { name: "an object", packageJson: { path: "package.json" } },
    { name: "a list of paths", packageJson: ["package.json"] },
  ])("rejects $name and lists the values", ({ packageJson }) => {
    expect(() => CDNImports(untyped({ packageJson }))).toThrow(
      `Unknown packageJson setting in the "packageJson" option: ${JSON.stringify(packageJson)}. Use true, false, or the path of a package.json file or of the directory that holds it.`,
    );
  });

  it("does not read the file when the plugin is created: a build reports a path that cannot be read", () => {
    expect(() => CDNImports({ packageJson: "/no/such/directory/package.json" })).not.toThrow();
  });
});

describe("the lockfile option", () => {
  it.each([
    true,
    false,
    "cdn-imports-lock.json",
    "./config/versions.json",
    "/projects/app/cdn-imports-lock.json",
    {},
    { path: "locks/app.json" },
    { frozen: true },
    { frozen: false },
    { path: "locks/app.json", frozen: true },
    { path: undefined, frozen: undefined },
  ])("accepts %j", (lockfile) => {
    expect(() => CDNImports({ lockfile })).not.toThrow();
  });

  it("accepts a present but undefined value, which means the default", () => {
    expect(() => CDNImports({ lockfile: undefined })).not.toThrow();
  });

  it.each([
    { name: "null", lockfile: null },
    { name: "a number", lockfile: 1 },
    { name: "an empty path", lockfile: "" },
    { name: "a list of paths", lockfile: ["cdn-imports-lock.json"] },
  ])("rejects $name and lists the values", ({ lockfile }) => {
    expect(() => CDNImports(untyped({ lockfile }))).toThrow(
      `Unknown lockfile setting in the "lockfile" option: ${JSON.stringify(lockfile)}. Use true, false, the path of the lockfile, or an object with "path" and "frozen".`,
    );
  });

  // A misspelled "frozen" would leave a CI build free to ask the CDNs.
  it.each([
    { name: "a misspelled frozen", lockfile: { freeze: true }, key: "freeze" },
    { name: "file in place of path", lockfile: { file: "lock.json", frozen: true }, key: "file" },
  ])("rejects $name and lists the keys", ({ lockfile, key }) => {
    expect(() => CDNImports(untyped({ lockfile }))).toThrow(
      `Unknown key in the "lockfile" option: "${key}". Use one of "path", "frozen".`,
    );
  });

  it.each([
    { name: "an empty path", path: "" },
    { name: "a path that is not a string", path: 1 },
    { name: "a path that is null", path: null },
  ])("rejects $name in the object form", ({ path }) => {
    expect(() => CDNImports(untyped({ lockfile: { path } }))).toThrow(
      `Unknown path in the "lockfile.path" option: ${JSON.stringify(path)}. Use the path of the lockfile, such as "cdn-imports-lock.json".`,
    );
  });

  it.each([
    { name: "a string", frozen: "true" },
    { name: "a number", frozen: 1 },
    { name: "null", frozen: null },
  ])("rejects frozen: $name", ({ frozen }) => {
    expect(() => CDNImports(untyped({ lockfile: { frozen } }))).toThrow(
      `Unknown frozen setting in the "lockfile.frozen" option: ${JSON.stringify(frozen)}. Use true or false.`,
    );
  });

  it("does not read the file when the plugin is created: a build reports a file that is not valid", () => {
    expect(() => CDNImports({ lockfile: "/no/such/directory/lock.json" })).not.toThrow();
  });
});

describe("the resolvePackage option", () => {
  it.each<{ name: string; resolvePackage: NonNullable<Options["resolvePackage"]> }>([
    { name: "a function", resolvePackage: () => undefined },
    { name: "an async function", resolvePackage: async () => ({ cdn: "jsdelivr" }) },
    {
      name: "a function that returns an override",
      resolvePackage: (request) => (request.name === "react" ? { version: "19.1.0" } : undefined),
    },
  ])("accepts $name", ({ resolvePackage }) => {
    expect(() => CDNImports({ resolvePackage })).not.toThrow();
  });

  it("accepts a present but undefined value, which means no hook", () => {
    expect(() => CDNImports({ resolvePackage: undefined })).not.toThrow();
  });

  it.each([
    { name: "a mode", resolvePackage: "published" },
    { name: "a boolean", resolvePackage: true },
    { name: "null", resolvePackage: null },
    { name: "an override", resolvePackage: { cdn: "jsdelivr" } },
    { name: "a list of functions", resolvePackage: [] },
  ])("rejects $name, which is no function", ({ resolvePackage }) => {
    expect(() => CDNImports(untyped({ resolvePackage }))).toThrow(
      `Unknown resolvePackage setting in the "resolvePackage" option: ${JSON.stringify(resolvePackage)}. Use a function that takes a package request and returns an override, or nothing.`,
    );
  });

  it("does not call the function when the plugin is created", () => {
    let calls = 0;
    CDNImports({
      resolvePackage() {
        calls += 1;
      },
    });
    expect(calls).toBe(0);
  });
});

describe("the shape of each option", () => {
  // A JavaScript caller can pass any value; the TypeScript types already reject these.
  it.each([
    [null, "Unknown options: null. Pass an object, or nothing."],
    [{ lockFile: true }, 'Unknown option "lockFile".'],
    [{ versions: { react: 19 } }, 'Unknown setting in the "versions["react"]" option: 19.'],
    [{ exclude: "react-dom" }, 'Unknown setting in the "exclude" option: "react-dom".'],
    [
      { relativeImportsHandler: "x" },
      'Unknown setting in the "relativeImportsHandler" option: "x".',
    ],
    [{ packages: { react: null } }, 'Unknown setting in the "packages["react"]" option: null.'],
    [
      { packages: { react: { mod: "published" } } },
      'Unknown key in the "packages["react"]" option: "mod".',
    ],
    [{ build: { targt: "es2020" } }, 'Unknown key in the "build" option: "targt".'],
    [{ build: { dev: "false" } }, 'Unknown setting in the "build.dev" option: "false".'],
    [
      { build: { conditions: "worker" } },
      'Unknown setting in the "build.conditions" option: "worker".',
    ],
    [
      { build: { alias: "react:preact" } },
      'Unknown setting in the "build.alias" option: "react:preact".',
    ],
    [{ build: { external: "react" } }, 'Unknown setting in the "build.external" option: "react".'],
  ])("rejects %j", (options, message) => {
    expect(() => CDNImports(options as unknown as Options)).toThrow(message);
  });

  it("accepts every setting in its documented shape", () => {
    expect(() =>
      CDNImports({
        cdn: "esm",
        versions: { react: "19.1.0" },
        exclude: ["zod"],
        relativeImportsHandler: () => undefined,
        build: {
          dev: true,
          conditions: ["worker"],
          deps: ["react@19.1.0"],
          external: true,
          alias: { a: "b" },
        },
        packages: {
          react: { cdn: "unpkg", mode: "published" },
          "react-dom": { build: { external: ["react"] } },
        },
      }),
    ).not.toThrow();
  });
});
