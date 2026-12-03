import { strict as assert } from "node:assert";
import { createRequire } from "node:module";

import { CDNImports } from "esbuild-plugin-cdn-imports";

const require = createRequire(import.meta.url);
const commonjs = require("esbuild-plugin-cdn-imports");

assert.equal(CDNImports().name, "esbuild-cdn-imports");
assert.equal(commonjs.CDNImports().name, "esbuild-cdn-imports");
