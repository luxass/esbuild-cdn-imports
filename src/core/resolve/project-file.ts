import { isAbsolute, sep } from "node:path";

import type { CdnImportsContext } from "#core/context";
import type { OnResolveArgs, OnResolveResult } from "esbuild";

/**
 * The `pluginData` of the request with which the plugin asks esbuild's own resolver about an
 * import. esbuild hands such a request to every plugin first, so the plugin's hooks must leave
 * it alone.
 */
const PROJECT_FILE_QUESTION = { cdnImportsAsksEsbuildResolver: true };

const NODE_MODULES_DIRECTORY = /[\\/]node_modules[\\/]/u;

/** The questions that wait for esbuild's answer, by importer and import, for one plugin setup. */
export type ProjectFileQuestions = Set<string>;

function describeQuestion(args: OnResolveArgs): string {
  return [args.namespace, args.importer, args.resolveDir, args.kind, args.path].join("\0");
}

/**
 * Tests for a request that no hook of the plugin answers, so that esbuild's own resolver does:
 *
 * - The plugin's own question to esbuild's resolver.
 * - A request for an import whose question still waits for its answer. esbuild hands the
 *   question to the plugins that come after this one too. Such a plugin may ask esbuild about
 *   the same import with a request of its own, which reaches this plugin again. Without this
 *   rule the two plugins would ask each other without end.
 */
export function isProjectFileQuestion(context: CdnImportsContext, args: OnResolveArgs): boolean {
  return (
    args.pluginData === PROJECT_FILE_QUESTION ||
    context.projectFileQuestions.has(describeQuestion(args))
  );
}

function isBelowDirectory(file: string, directory: string): boolean {
  const prefix = directory.endsWith(sep) ? directory : directory + sep;
  return file.startsWith(prefix);
}

/**
 * Asks esbuild's own resolver whether an import in a file of the user that looks like a package
 * is a file of the project. esbuild applies these rules only to an import that no plugin
 * answers, and this plugin answers for every package name:
 *
 * - tsconfig `paths` and `baseUrl` map a name such as `@app/util` or `lib/util` to a file.
 * - The `browser` field of the project's `package.json` maps a package to a file.
 * - In a stylesheet, `theme.css` and `img/logo.png` are relative paths first, for `@import`
 *   and for `url()`.
 *
 * A package that is installed in `node_modules`, or in a `nodePaths` directory, is no file of
 * the project: the plugin requests it from the CDN, as it always did. `undefined` means that
 * esbuild found no file of the project.
 */
export async function findProjectFile(
  context: CdnImportsContext,
  args: OnResolveArgs,
): Promise<OnResolveResult | undefined> {
  const { build, projectFileQuestions } = context;
  // esbuild resolves an import only for source that has a directory.
  if (!args.resolveDir) return undefined;

  const question = describeQuestion(args);
  projectFileQuestions.add(question);
  let result: Awaited<ReturnType<typeof build.resolve>>;
  try {
    result = await build.resolve(args.path, {
      kind: args.kind,
      importer: args.importer,
      namespace: args.namespace,
      resolveDir: args.resolveDir,
      // esbuild before 0.21 rejects the key; only an import with attributes needs it.
      ...(args.with && Object.keys(args.with).length > 0 ? { with: args.with } : {}),
      pluginData: PROJECT_FILE_QUESTION,
    });
  } finally {
    projectFileQuestions.delete(question);
  }

  // esbuild does not find the name, keeps it external, or a plugin gave it a module of its own.
  if (result.errors.length > 0 || result.external) return undefined;
  if (result.namespace !== "file" || !isAbsolute(result.path)) return undefined;
  const installed =
    NODE_MODULES_DIRECTORY.test(result.path) ||
    (build.initialOptions.nodePaths ?? []).some((directory) =>
      isBelowDirectory(result.path, directory),
    );
  if (installed) return undefined;

  context.debugLog("A file of the project wins over a package of the same name:", {
    import: args.path,
    importer: args.importer,
    file: result.path,
  });
  return {
    path: result.path,
    namespace: result.namespace,
    suffix: result.suffix,
    sideEffects: result.sideEffects,
    // esbuild hands the data of the question back when its own resolver answers.
    pluginData: result.pluginData === PROJECT_FILE_QUESTION ? undefined : result.pluginData,
  };
}
