import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createContext, Script } from "node:vm";

// The parent runs this process without network access, with Node permissions,
// an empty environment, and a short timeout. The VM only supplies browser globals;
// it is not the security boundary.
const [filename, platform, format] = process.argv.slice(2);
let result;
if (platform === "browser") {
  if (format !== "iife") throw new Error("Browser runtime cases must use IIFE output");
  const context = createContext(
    {
      MessageChannel,
      ReadableStream,
      TextEncoder,
      TextDecoder,
      TransformStream,
      WritableStream,
      performance,
      queueMicrotask,
      setTimeout,
      clearTimeout,
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  new Script(await readFile(filename, "utf8"), { filename }).runInContext(context, {
    timeout: 1000,
  });
  result = await context.smokeResult;
} else {
  await import(pathToFileURL(filename));
  result = await globalThis.smokeResult;
}
console.log(JSON.stringify(result));
// Some libraries keep a scheduler port open after they return the expected value.
process.stdout.write("", () => process.exit());
