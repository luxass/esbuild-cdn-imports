/**
 * An error for a failure that the plugin expects: a request that fails or that an option
 * refuses, a limit, an import or a `package.json` that the plugin does not accept. Its message
 * says what failed. The hooks turn it into a build error on the import that caused it, without
 * the stack of the plugin. Any other error that leaves a hook is a fault in the plugin and
 * keeps its stack.
 */
export class CdnImportsError extends Error {
  override name = "CdnImportsError";
}

/**
 * A request that the plugin did not make or did not finish, because the `network` option
 * refuses the URL or because the build reached one of its `limits`. A step that treats a
 * failed request as "this file does not exist" must not treat this error so: it throws it again.
 */
export class CdnRequestError extends CdnImportsError {
  override name = "CdnRequestError";
}

/** Throws the error again when the `network` or `limits` option stopped a request; any other error is left to the caller. */
export function rethrowCdnRequestError(error: unknown): void {
  if (error instanceof CdnRequestError) throw error;
}

/** Throws the error again when the plugin wrote it for the user; any other error is left to the caller. */
export function rethrowCdnImportsError(error: unknown): void {
  if (error instanceof CdnImportsError) throw error;
}
