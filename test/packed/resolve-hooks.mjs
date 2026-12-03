// The `resolvePackage` hooks of the packed cases. A case record holds data only, so a case
// names its hook with the field `resolveHook`, and `build-case.mjs` passes the function of that
// name to the plugin. resolve-hook-cases.mjs describes what each case asserts.

// React's two packages, which must have one version.
function isReactPackage(name) {
  return name === "react" || name === "react-dom";
}

/** The hooks by the name that a case gives in `resolveHook`. */
export const resolveHooks = {
  // Sends one package to its published files, whoever imports it.
  reactPublished(request) {
    if (request.name === "react") {
      return { mode: "published" };
    }
  },

  // Pins two packages by the version that it returns.
  react18(request) {
    if (isReactPackage(request.name)) {
      return { version: "18.3.1" };
    }
  },

  // Sends one package to another CDN than the `cdn` option names.
  reactOnEsmSh(request) {
    if (request.name === "react") {
      return { cdn: "esm" };
    }
  },

  // Names the module by URL. The target in the query is not the one that the plugin writes.
  async msByUrl(request) {
    if (request.name === "ms") {
      return { url: "https://esm.sh/ms@2.1.3?target=es2020" };
    }
  },

  // Leaves one package out of the bundle.
  reactExternal(request) {
    if (request.name === "react") {
      return { external: true };
    }
  },

  // Decides by the importer: only the library `debug` gets this version of `ms`.
  ms212ForDebug(request) {
    const { importer } = request;
    if (
      request.name === "ms" &&
      importer.type === "cdn-module" &&
      importer.package?.name === "debug"
    ) {
      return { version: "2.1.2" };
    }
  },
};
