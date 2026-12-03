import type { BuildFailure, Message } from "esbuild";

/** Waits for a build that must fail, and returns its errors; rejects when the build passes. */
export async function readBuildErrors(build: Promise<unknown>): Promise<Message[]> {
  const failure = await build.then(
    () => {
      throw new Error("The build did not fail.");
    },
    (error: unknown) => error as BuildFailure,
  );
  // An error that is not a build failure of esbuild is a fault of the test.
  if (!Array.isArray(failure.errors)) throw failure;
  return failure.errors;
}

/** Waits for a build that must fail, and returns the text of each error. */
export async function readBuildErrorTexts(build: Promise<unknown>): Promise<string[]> {
  return (await readBuildErrors(build)).map((error) => error.text);
}
