// The provider keys that request published files. Each library below runs on all of them.
const publishedProviders = ["jsdelivr-raw", "unpkg-raw", "esm-published"];

// esbuild cannot turn require("util") into an import in ESM output, so an ESM bundle of a
// CommonJS graph that loads Node builtins needs a require function of its own.
const nodeEsmCreateRequireBanner = {
  banner: {
    js: `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);`,
  },
};

function escapePattern(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** Matches one published file on any provider, such as `semver@7.6.3/index.js`. */
function publishedFile(path) {
  return new RegExp(`/${escapePattern(path)}$`, "u");
}

// A request to esm.sh that is neither a published file nor a package.json, so a build. A
// relative import that lost the `?raw` mark shows as one.
const esmShBuildRequest = /^https:\/\/esm\.sh\/(?!.*(?:[?&]raw=true|\/package\.json)$)/u;
const requestOffEsmSh = /^https:\/\/(?!esm\.sh\/)/u;

/** Replaces the `$` that ends a file pattern at the path, so that the pattern accepts a query. */
function withFileQuery(pattern, query) {
  if (!pattern.source.endsWith("$") || pattern.source.endsWith("\\$")) return pattern;
  return new RegExp(`${pattern.source.slice(0, -1)}${query}$`, pattern.flags);
}

/**
 * Adapts the file patterns of a case to its provider. esm.sh serves a published file with the
 * mark `?raw=true`: a file that must be present has it, and a file that must be absent or
 * single is matched with any query, so that a copy without the mark counts too.
 */
function publishedProviderCase(fixture) {
  if (fixture.provider !== "esm-published") return fixture;
  const marked = (patterns) => patterns?.map((pattern) => withFileQuery(pattern, "\\?raw=true"));
  const anyQuery = (patterns) =>
    patterns?.map((pattern) => withFileQuery(pattern, "(?:\\?[^/]*)?"));
  const adapted = {
    ...fixture,
    inputs: marked(fixture.inputs),
    requiredRequests: marked(fixture.requiredRequests),
    excludedInputs: anyQuery(fixture.excludedInputs),
    uniqueInputs: anyQuery(fixture.uniqueInputs),
    forbiddenRequests: [
      ...(anyQuery(fixture.forbiddenRequests) ?? []),
      esmShBuildRequest,
      requestOffEsmSh,
    ],
  };
  // build-case.mjs treats a present key as set, also when its value is undefined.
  return Object.fromEntries(Object.entries(adapted).filter(([, value]) => value !== undefined));
}

/** Matches one file of a package at any version; in `uniqueInputs` it proves a single copy. */
function fileOfAnyVersion(name, path) {
  return new RegExp(`/${escapePattern(name)}@[^/]+/${escapePattern(path)}$`, "u");
}

/**
 * Expands one library into a case per published-files provider and output format.
 * `require` and `import` hold the statements that load the library; `probe` runs in both.
 * `cjs` and `esm` add or replace fields of the cases for that format.
 */
function libraryCases({
  name,
  require: requireSource,
  import: importSource,
  probe,
  needsCreateRequire = false,
  cjs = {},
  esm = {},
  ...shared
}) {
  const formats = [];
  if (requireSource !== undefined) {
    formats.push({ format: "cjs", source: `${requireSource}\n${probe}`, ...cjs });
  }
  if (importSource !== undefined) {
    formats.push({
      format: "esm",
      source: `${importSource}\n${probe}`,
      ...(needsCreateRequire ? { buildOptions: nodeEsmCreateRequireBanner } : {}),
      ...esm,
    });
  }
  return publishedProviders.flatMap((provider) =>
    formats.map((formatCase) =>
      publishedProviderCase({
        id: `node-library-${name}-${provider}-${formatCase.format}`,
        provider,
        platform: "node",
        ...shared,
        ...formatCase,
      }),
    ),
  );
}

// qs reaches get-intrinsic, es-errors, and function-bind through several packages at once.
const qsGraphVersions = {
  qs: "6.13.0",
  "side-channel": "1.0.6",
  "call-bind": "1.0.7",
  "es-errors": "1.3.0",
  "get-intrinsic": "1.2.4",
  "object-inspect": "1.13.2",
  "function-bind": "1.1.2",
  "has-proto": "1.0.3",
  "has-symbols": "1.0.3",
  hasown: "2.0.2",
  "es-define-property": "1.0.0",
  "set-function-length": "1.2.2",
  "define-data-property": "1.1.4",
  gopd: "1.0.1",
  "has-property-descriptors": "1.0.2",
};
const readableStreamVersions = {
  "readable-stream": "3.6.2",
  inherits: "2.0.4",
  "util-deprecate": "1.0.2",
  string_decoder: "1.3.0",
  "safe-buffer": "5.2.1",
};

const libraries = [
  // Deep CommonJS graphs: extensionless and directory requires, many small files.
  {
    name: "semver",
    versions: { semver: "7.6.3" },
    require: `const semver = require("semver");`,
    import: `import semver from "semver";`,
    probe: `globalThis.smokeResult = [
  semver.satisfies("1.2.3", "^1.2.0 || >=3"),
  semver.maxSatisfying(["1.0.0", "1.5.0", "2.0.0"], "^1"),
  semver.inc("1.2.3-beta.1", "prerelease"),
  semver.coerce("v2").version,
  semver.valid("not a version"),
  semver.rsort(["1.0.0", "1.10.0", "1.2.0"]),
];`,
    expected: [true, "1.5.0", "1.2.3-beta.2", "2.0.0", null, ["1.10.0", "1.2.0", "1.0.0"]],
    inputs: [
      publishedFile("semver@7.6.3/index.js"),
      publishedFile("semver@7.6.3/classes/range.js"),
      publishedFile("semver@7.6.3/functions/satisfies.js"),
      publishedFile("semver@7.6.3/internal/re.js"),
    ],
  },
  {
    name: "qs",
    versions: qsGraphVersions,
    require: `const qs = require("qs");`,
    import: `import qs from "qs";`,
    probe: `globalThis.smokeResult = [
  qs.parse("a[b]=1&a[c][]=2&a[c][]=3&d=x%20y"),
  qs.stringify({ a: { b: [1, 2] }, c: "x y" }, { encode: false }),
  qs.stringify({ a: ["x", "y"], b: null }, { arrayFormat: "repeat", skipNulls: true }),
];`,
    expected: [{ a: { b: "1", c: ["2", "3"] }, d: "x y" }, "a[b][0]=1&a[b][1]=2&c=x y", "a=x&a=y"],
    // object-inspect loads util.inspect.js, which requires the util builtin.
    needsCreateRequire: true,
    inputs: [
      publishedFile("qs@6.13.0/lib/index.js"),
      publishedFile("side-channel@1.0.6/index.js"),
      publishedFile("object-inspect@1.13.2/util.inspect.js"),
    ],
    uniqueInputs: [
      publishedFile("get-intrinsic@1.2.4/index.js"),
      publishedFile("es-errors@1.3.0/type.js"),
      publishedFile("function-bind@1.1.2/index.js"),
    ],
  },
  {
    name: "minimist",
    versions: { minimist: "1.2.8" },
    require: `const minimist = require("minimist");`,
    import: `import minimist from "minimist";`,
    probe: `globalThis.smokeResult = minimist(["-x", "3", "--name=cdn", "--no-color", "-abc", "rest", "--", "--raw"]);`,
    // The last flag of a short group takes the next argument as its value.
    expected: { _: ["--raw"], x: 3, name: "cdn", color: false, a: true, b: true, c: "rest" },
    inputs: [publishedFile("minimist@1.2.8/index.js")],
  },
  {
    // The exports field is an array whose first entry holds the import and require conditions.
    name: "yargs-parser",
    versions: { "yargs-parser": "21.1.1" },
    require: `const yargsParser = require("yargs-parser");`,
    import: `import yargsParser from "yargs-parser";`,
    probe: `globalThis.smokeResult = yargsParser(["--foo-bar", "3", "-v", "--no-x", "pos"], { boolean: ["v"] });`,
    expected: { _: ["pos"], "foo-bar": 3, fooBar: 3, v: true, x: false },
    cjs: { inputs: [publishedFile("yargs-parser@21.1.1/build/index.cjs")] },
    esm: {
      inputs: [
        publishedFile("yargs-parser@21.1.1/build/lib/index.js"),
        publishedFile("yargs-parser@21.1.1/build/lib/yargs-parser.js"),
      ],
    },
  },
  {
    // Every builtin is required with the node: prefix.
    name: "commander",
    versions: { commander: "12.1.0" },
    require: `const { Command } = require("commander");`,
    import: `import { Command } from "commander";`,
    probe: `const program = new Command();
program
  .name("tool")
  .exitOverride()
  .option("-p, --port <number>", "port", "80")
  .option("-d, --debug")
  .argument("<file>");
program.parse(["-d", "--port", "81", "in.txt"], { from: "user" });
globalThis.smokeResult = [program.opts(), program.args, program.helpInformation().split("\\n")[0]];`,
    expected: [{ port: "81", debug: true }, ["in.txt"], "Usage: tool [options] <file>"],
    // esm.mjs imports the CommonJS index.js.
    needsCreateRequire: true,
    externalImports: ["node:events", "node:child_process", "node:path", "node:fs", "node:process"],
    cjs: {
      inputs: [
        publishedFile("commander@12.1.0/index.js"),
        publishedFile("commander@12.1.0/lib/command.js"),
        publishedFile("commander@12.1.0/lib/suggestSimilar.js"),
      ],
      excludedInputs: [publishedFile("commander@12.1.0/esm.mjs")],
    },
    esm: {
      inputs: [
        publishedFile("commander@12.1.0/esm.mjs"),
        publishedFile("commander@12.1.0/index.js"),
        publishedFile("commander@12.1.0/lib/command.js"),
      ],
    },
  },
  {
    name: "micromatch",
    versions: {
      micromatch: "4.0.8",
      braces: "3.0.3",
      picomatch: "2.3.1",
      "fill-range": "7.1.1",
      "to-regex-range": "5.0.1",
      "is-number": "7.0.0",
    },
    require: `const micromatch = require("micromatch");`,
    import: `import micromatch from "micromatch";`,
    probe: `globalThis.smokeResult = [
  micromatch(["a.js", "b.md", "lib/c.js"], ["**/*.js", "!lib/**"]),
  micromatch.isMatch("src/a.test.ts", "src/**/*.{ts,tsx}"),
  micromatch.braces("file{1..3}.txt", { expand: true }),
  micromatch.makeRe("*.js").test("x.js"),
];`,
    expected: [["a.js"], true, ["file1.txt", "file2.txt", "file3.txt"], true],
    needsCreateRequire: true,
    inputs: [
      publishedFile("micromatch@4.0.8/index.js"),
      publishedFile("braces@3.0.3/lib/expand.js"),
      publishedFile("picomatch@2.3.1/lib/picomatch.js"),
      publishedFile("to-regex-range@5.0.1/index.js"),
    ],
    uniqueInputs: [publishedFile("picomatch@2.3.1/index.js")],
  },
  {
    name: "glob-parent",
    versions: { "glob-parent": "6.0.2", "is-glob": "4.0.3", "is-extglob": "2.1.1" },
    require: `const globParent = require("glob-parent");`,
    import: `import globParent from "glob-parent";`,
    probe: `globalThis.smokeResult = [
  globParent("path/to/*.js"),
  globParent("/root/{a,b}/**/*.md"),
  globParent("plain/dir/"),
  globParent("plain/file.js"),
];`,
    expected: ["path/to", "/root", "plain/dir", "plain"],
    needsCreateRequire: true,
    inputs: [
      publishedFile("glob-parent@6.0.2/index.js"),
      publishedFile("is-glob@4.0.3/index.js"),
      publishedFile("is-extglob@2.1.1/index.js"),
    ],
  },
  {
    // A deep graph where every relative require spells its extension and main does not.
    name: "graphql",
    versions: { graphql: "16.9.0" },
    require: `const { buildSchema, graphqlSync } = require("graphql");`,
    import: `import { buildSchema, graphqlSync } from "graphql";`,
    probe: `const schema = buildSchema("type Query { hello(name: String!): String, answer: Int }");
const rootValue = { hello: ({ name }) => "hi " + name, answer: 42 };
const invalid = graphqlSync({ schema, source: "{ missing }", rootValue });
globalThis.smokeResult = [
  graphqlSync({ schema, source: '{ hello(name: "cdn") answer }', rootValue }).data,
  invalid.errors.map((error) => error.message),
];`,
    expected: [{ hello: "hi cdn", answer: 42 }, ['Cannot query field "missing" on type "Query".']],
    // graphql has "main" and "module" and no exports. On Node an import reads "main" as well, so
    // both formats bundle the CommonJS files, as a local esbuild build does.
    inputs: [
      publishedFile("graphql@16.9.0/index.js"),
      publishedFile("graphql@16.9.0/execution/execute.js"),
    ],
    excludedInputs: [/\/graphql@16\.9\.0\/.+\.mjs$/u],
  },

  {
    // lib/index.js requires "../dist/cjs/handlebars" and reaches source-map inside try/catch.
    name: "handlebars",
    versions: { handlebars: "4.7.8", "source-map": "0.6.1" },
    require: `const Handlebars = require("handlebars");`,
    import: `import Handlebars from "handlebars";`,
    probe: `Handlebars.registerHelper("shout", (value) => String(value).toUpperCase());
const template = Handlebars.compile(
  "Hi {{shout name}}!{{#each items}} [{{@index}}:{{this}}]{{/each}} {{{raw}}} {{raw}}",
);
globalThis.smokeResult = [
  template({ name: "cdn", items: ["a", "b"], raw: "<b>" }),
  Handlebars.VERSION,
];`,
    expected: ["Hi CDN! [0:a] [1:b] <b> &lt;b&gt;", "4.7.8"],
    needsCreateRequire: true,
    inputs: [
      publishedFile("handlebars@4.7.8/lib/index.js"),
      publishedFile("handlebars@4.7.8/dist/cjs/handlebars.js"),
      publishedFile("handlebars@4.7.8/dist/cjs/handlebars/compiler/compiler.js"),
      publishedFile("source-map@0.6.1/source-map.js"),
    ],
  },

  // Entry fields: a directory main, a main without an extension, and no main at all.
  {
    // cli-table's main is the directory "lib"; colors' main is "./lib/index".
    name: "cli-table",
    versions: { "cli-table": "0.3.11", colors: "1.0.3" },
    require: `const Table = require("cli-table");`,
    import: `import Table from "cli-table";`,
    probe: `const table = new Table({ head: ["id", "name"], style: { head: [], border: [], compact: true } });
table.push(["1", "alpha"], ["22", "b"]);
globalThis.smokeResult = table.toString().split("\\n");`,
    expected: [
      "\u250c\u2500\u2500\u2500\u2500\u252c\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2510",
      "\u2502 id \u2502 name  \u2502",
      "\u251c\u2500\u2500\u2500\u2500\u253c\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2524",
      "\u2502 1  \u2502 alpha \u2502",
      "\u2502 22 \u2502 b     \u2502",
      "\u2514\u2500\u2500\u2500\u2500\u2534\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2518",
    ],
    needsCreateRequire: true,
    inputs: [
      publishedFile("cli-table@0.3.11/lib/index.js"),
      publishedFile("cli-table@0.3.11/lib/utils.js"),
      publishedFile("colors@1.0.3/safe.js"),
      publishedFile("colors@1.0.3/lib/colors.js"),
    ],
  },
  {
    // xml2js' main is "./lib/xml2js" and xmlbuilder's is "./lib/index".
    name: "xml2js",
    versions: { xml2js: "0.6.2", sax: "1.4.1", xmlbuilder: "11.0.1" },
    require: `const xml2js = require("xml2js");`,
    import: `import xml2js from "xml2js";`,
    probe: `const xml = new xml2js.Builder({ headless: true, renderOpts: { pretty: false } }).buildObject({
  root: { $: { id: "1" }, item: ["a", "b"] },
});
globalThis.smokeResult = xml2js.parseStringPromise(xml).then((parsed) => ({ xml, parsed }));`,
    expected: {
      xml: '<root id="1"><item>a</item><item>b</item></root>',
      parsed: { root: { $: { id: "1" }, item: ["a", "b"] } },
    },
    needsCreateRequire: true,
    inputs: [
      publishedFile("xml2js@0.6.2/lib/xml2js.js"),
      publishedFile("xml2js@0.6.2/lib/parser.js"),
      publishedFile("xmlbuilder@11.0.1/lib/index.js"),
      publishedFile("sax@1.4.1/lib/sax.js"),
    ],
  },
  {
    // xtend's main is "immutable", next to a second entry that is only reachable as a subpath.
    name: "xtend",
    versions: { xtend: "4.0.2" },
    require: `const xtend = require("xtend");
const mutable = require("xtend/mutable");`,
    import: `import xtend from "xtend";
import mutable from "xtend/mutable";`,
    probe: `const target = { a: 1 };
globalThis.smokeResult = [xtend({ a: 1 }, { b: 2 }, { a: 3 }), mutable(target, { c: 4 }) === target, target];`,
    expected: [{ a: 3, b: 2 }, true, { a: 1, c: 4 }],
    inputs: [publishedFile("xtend@4.0.2/immutable.js"), publishedFile("xtend@4.0.2/mutable.js")],
  },
  {
    // None of the three packages has a main; two of them publish index.json and no index.js.
    name: "spdx-expression-parse",
    versions: {
      "spdx-expression-parse": "4.0.0",
      "spdx-license-ids": "3.0.20",
      "spdx-exceptions": "2.5.0",
    },
    require: `const parse = require("spdx-expression-parse");
const ids = require("spdx-license-ids");
const deprecated = require("spdx-license-ids/deprecated");`,
    import: `import parse from "spdx-expression-parse";
import ids from "spdx-license-ids";
import deprecated from "spdx-license-ids/deprecated";`,
    probe: `globalThis.smokeResult = [
  parse("MIT OR (Apache-2.0 WITH LLVM-exception)"),
  ids.includes("MIT"),
  ids.includes("GPL-2.0"),
  deprecated.includes("GPL-2.0"),
];`,
    expected: [
      {
        left: { license: "MIT" },
        conjunction: "or",
        right: { license: "Apache-2.0", exception: "LLVM-exception" },
      },
      true,
      false,
      true,
    ],
    inputs: [
      publishedFile("spdx-expression-parse@4.0.0/index.js"),
      publishedFile("spdx-expression-parse@4.0.0/scan.js"),
      publishedFile("spdx-exceptions@2.5.0/index.json"),
      publishedFile("spdx-license-ids@3.0.20/deprecated.json"),
    ],
    uniqueInputs: [publishedFile("spdx-license-ids@3.0.20/index.json")],
  },
  {
    // main is "./lib/cookie"; universalify has no main; "punycode/" names the npm package.
    name: "tough-cookie",
    versions: {
      "tough-cookie": "4.1.4",
      psl: "1.9.0",
      punycode: "2.3.1",
      universalify: "0.2.0",
      "url-parse": "1.5.10",
      "requires-port": "1.0.0",
      querystringify: "2.2.0",
    },
    require: `const tough = require("tough-cookie");`,
    import: `import tough from "tough-cookie";`,
    probe: `const cookie = tough.Cookie.parse("sid=abc; Domain=example.com; Path=/app; HttpOnly; Max-Age=60");
const jar = new tough.CookieJar();
jar.setCookieSync("theme=dark; Path=/", "https://www.example.com/app/start");
jar.setCookieSync("sid=abc; Path=/app; Secure", "https://www.example.com/app/start");
globalThis.smokeResult = [
  [cookie.key, cookie.domain, cookie.maxAge, cookie.httpOnly],
  jar.getCookieStringSync("https://www.example.com/app/next"),
  jar.getCookieStringSync("http://www.example.com/"),
  tough.getPublicSuffix("www.example.co.uk"),
  // Only the npm punycode package converts this name; the code path is skipped without it.
  tough.canonicalDomain("m\\u00fcnchen.de"),
];`,
    expected: [
      ["sid", "example.com", 60, true],
      "sid=abc; theme=dark",
      "theme=dark",
      "example.co.uk",
      "xn--mnchen-3ya.de",
    ],
    needsCreateRequire: true,
    inputs: [
      publishedFile("tough-cookie@4.1.4/lib/cookie.js"),
      publishedFile("tough-cookie@4.1.4/lib/memstore.js"),
      publishedFile("universalify@0.2.0/index.js"),
      publishedFile("psl@1.9.0/data/rules.json"),
      publishedFile("punycode@2.3.1/punycode.js"),
    ],
  },

  // JSON requires, require("../package.json"), and tables loaded through extensionless paths.
  {
    // safer-buffer is left to the declared range ">= 2.1.2 < 3.0.0".
    name: "iconv-lite",
    versions: { "iconv-lite": "0.6.3" },
    require: `const iconv = require("iconv-lite");`,
    import: `import iconv from "iconv-lite";`,
    probe: `globalThis.smokeResult = [
  [...iconv.encode("\\u00e9\\u20ac", "win1252")],
  iconv.decode(Buffer.from([0x82, 0xa0, 0x82, 0xa2]), "shift_jis"),
  iconv.decode(Buffer.from([0xc4, 0xe3, 0xba, 0xc3]), "gbk"),
  iconv.encodingExists("big5"),
  iconv.encodingExists("nope"),
];`,
    expected: [[233, 128], "\u3042\u3044", "\u4f60\u597d", true, false],
    needsCreateRequire: true,
    inputs: [
      publishedFile("iconv-lite@0.6.3/lib/index.js"),
      publishedFile("iconv-lite@0.6.3/encodings/index.js"),
      publishedFile("iconv-lite@0.6.3/encodings/tables/shiftjis.json"),
      publishedFile("safer-buffer@2.1.2/safer.js"),
    ],
  },
  {
    name: "ajv",
    versions: {
      ajv: "8.17.1",
      "fast-deep-equal": "3.1.3",
      "fast-uri": "3.0.3",
      "json-schema-traverse": "1.0.0",
    },
    require: `const Ajv = require("ajv");`,
    import: `import Ajv from "ajv";`,
    probe: `const ajv = new Ajv({ allErrors: true });
const validate = ajv.compile({
  type: "object",
  properties: { port: { type: "integer", minimum: 1 }, host: { type: "string" } },
  required: ["port"],
  additionalProperties: false,
});
const valid = validate({ port: 8080, host: "localhost" });
const invalid = validate({ port: 0, extra: true });
globalThis.smokeResult = [
  valid,
  invalid,
  validate.errors.map((error) => error.keyword).sort(),
  ajv.validateSchema({ type: "nope" }),
];`,
    expected: [true, false, ["additionalProperties", "minimum"], false],
    inputs: [
      publishedFile("ajv@8.17.1/dist/ajv.js"),
      publishedFile("ajv@8.17.1/dist/compile/index.js"),
      publishedFile("ajv@8.17.1/dist/refs/json-schema-draft-07.json"),
      publishedFile("ajv@8.17.1/dist/refs/data.json"),
      publishedFile("fast-uri@3.0.3/index.js"),
    ],
  },
  {
    // Only http-errors is pinned; statuses is declared as ">= 1.5.0 < 2" and depd as "~1.1.2".
    name: "http-errors",
    versions: { "http-errors": "1.8.1" },
    require: `const createError = require("http-errors");`,
    import: `import createError from "http-errors";`,
    probe: `const notFound = createError(404);
const custom = createError(503, "down", { retryAfter: 5 });
globalThis.smokeResult = [
  [notFound.message, notFound.statusCode, notFound.expose, notFound.name],
  [custom.expose, custom.retryAfter],
  new createError.ImATeapot().status,
  createError.isHttpError(notFound),
];`,
    expected: [["Not Found", 404, true, "NotFoundError"], [false, 5], 418, true],
    needsCreateRequire: true,
    inputs: [
      publishedFile("http-errors@1.8.1/index.js"),
      publishedFile("statuses@1.5.0/index.js"),
      publishedFile("statuses@1.5.0/codes.json"),
      publishedFile("depd@1.1.2/index.js"),
      publishedFile("depd@1.1.2/lib/compat/index.js"),
      publishedFile("inherits@2.0.4/inherits.js"),
    ],
  },
  {
    // lib/elliptic.js requires "../package.json"; bn.js and hash.js are names that end in ".js".
    name: "elliptic",
    versions: {
      elliptic: "6.5.7",
      "bn.js": "4.12.0",
      brorand: "1.1.0",
      "hash.js": "1.1.7",
      "hmac-drbg": "1.0.1",
      inherits: "2.0.4",
      "minimalistic-assert": "1.0.1",
      "minimalistic-crypto-utils": "1.0.1",
    },
    require: `const elliptic = require("elliptic");`,
    import: `import elliptic from "elliptic";`,
    probe: `const key = new elliptic.ec("secp256k1").keyFromPrivate("01", "hex");
const digest = "ab".repeat(32);
globalThis.smokeResult = [
  elliptic.version,
  key.getPublic(true, "hex"),
  key.verify(digest, key.sign(digest)),
  key.verify("cd".repeat(32), key.sign(digest)),
];`,
    expected: [
      "6.5.7",
      "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
      true,
      false,
    ],
    needsCreateRequire: true,
    inputs: [
      publishedFile("elliptic@6.5.7/lib/elliptic.js"),
      publishedFile("elliptic@6.5.7/package.json"),
      publishedFile("bn.js@4.12.0/lib/bn.js"),
      publishedFile("hash.js@1.1.7/lib/hash.js"),
      publishedFile("hash.js@1.1.7/lib/hash/sha/256.js"),
    ],
    uniqueInputs: [publishedFile("bn.js@4.12.0/lib/bn.js")],
  },

  // Dual packages: exports with separate import and require files.
  {
    // The "module" condition inside "node" selects the ESM build for require() too.
    name: "uuid",
    versions: { uuid: "9.0.1" },
    require: `const uuid = require("uuid");`,
    import: `import * as uuid from "uuid";`,
    probe: `const random = uuid.v4();
globalThis.smokeResult = [
  uuid.v5("hello.example.com", uuid.v5.DNS),
  uuid.v3("hello.example.com", uuid.v3.DNS),
  uuid.validate(random),
  uuid.version(random),
  uuid.stringify(uuid.parse(uuid.NIL)),
];`,
    expected: [
      "fdda765f-fc57-5604-a269-52a7df8164ec",
      "9125a8dc-52ee-365b-a5aa-81b0b3681cf6",
      true,
      4,
      "00000000-0000-0000-0000-000000000000",
    ],
    // The entry only re-exports, so ESM output holds none of its bytes; the request proves it.
    requiredRequests: [publishedFile("uuid@9.0.1/dist/esm-node/index.js")],
    inputs: [
      publishedFile("uuid@9.0.1/dist/esm-node/rng.js"),
      publishedFile("uuid@9.0.1/dist/esm-node/v5.js"),
    ],
    excludedInputs: [
      /\/uuid@9\.0\.1\/dist\/(?!esm-node\/)/u,
      publishedFile("uuid@9.0.1/wrapper.mjs"),
    ],
    externalImports: ["crypto"],
  },
  {
    // The "node" condition selects the CommonJS build for import and require alike.
    name: "yaml",
    versions: { yaml: "2.5.1" },
    require: `const YAML = require("yaml");`,
    import: `import * as YAML from "yaml";`,
    probe: `globalThis.smokeResult = [
  YAML.parse("a: 1\\nb:\\n  - x\\n  - { c: true }\\n"),
  YAML.stringify({ a: [1, "two"], b: { c: null } }),
  YAML.parseDocument("a: [1").errors.length > 0,
];`,
    expected: [{ a: 1, b: ["x", { c: true }] }, "a:\n  - 1\n  - two\nb:\n  c: null\n", true],
    inputs: [
      publishedFile("yaml@2.5.1/dist/index.js"),
      publishedFile("yaml@2.5.1/dist/compose/composer.js"),
    ],
    excludedInputs: [/\/yaml@2\.5\.1\/browser\//u],
  },
  {
    // The require entry starts an extensionless CommonJS graph; the import entry is one file.
    name: "zod",
    versions: { zod: "3.23.8" },
    require: `const { z } = require("zod");`,
    import: `import { z } from "zod";`,
    probe: `const schema = z.object({
  name: z.string().min(1),
  age: z.number().int().nonnegative(),
  tags: z.array(z.string()).default([]),
});
const failure = schema.safeParse({ name: "", age: -1 });
globalThis.smokeResult = [
  schema.parse({ name: "Ada", age: 36 }),
  failure.success,
  failure.error.issues.map((issue) => [issue.path.join("."), issue.code]),
];`,
    expected: [
      { name: "Ada", age: 36, tags: [] },
      false,
      [
        ["name", "too_small"],
        ["age", "too_small"],
      ],
    ],
    cjs: {
      inputs: [
        publishedFile("zod@3.23.8/lib/index.js"),
        publishedFile("zod@3.23.8/lib/external.js"),
        publishedFile("zod@3.23.8/lib/types.js"),
      ],
      excludedInputs: [publishedFile("zod@3.23.8/lib/index.mjs")],
    },
    esm: {
      inputs: [publishedFile("zod@3.23.8/lib/index.mjs")],
      excludedInputs: [publishedFile("zod@3.23.8/lib/index.js")],
    },
  },
  {
    name: "nanoid",
    versions: { nanoid: "3.3.8" },
    require: `const nanoid = require("nanoid");`,
    import: `import * as nanoid from "nanoid";`,
    probe: `const id = nanoid.nanoid();
globalThis.smokeResult = [
  id.length,
  /^[\\w-]+$/.test(id),
  nanoid.customAlphabet("ab", 8)().replace(/[ab]/g, ""),
  nanoid.urlAlphabet.length,
  nanoid.customRandom("x", 3, (size) => new Uint8Array(size))(),
];`,
    expected: [21, true, "", 64, "xxx"],
    externalImports: ["crypto"],
    cjs: {
      inputs: [
        publishedFile("nanoid@3.3.8/index.cjs"),
        publishedFile("nanoid@3.3.8/url-alphabet/index.cjs"),
      ],
      excludedInputs: [/\/nanoid@3\.3\.8\/index(?:\.browser)?\.js$/u],
    },
    esm: {
      inputs: [
        publishedFile("nanoid@3.3.8/index.js"),
        publishedFile("nanoid@3.3.8/url-alphabet/index.js"),
      ],
      excludedInputs: [/\/nanoid@3\.3\.8\/index(?:\.browser)?\.cjs$/u],
    },
  },
  {
    name: "kleur",
    versions: { kleur: "4.1.5" },
    require: `const kleur = require("kleur");
const colors = require("kleur/colors");`,
    import: `import kleur from "kleur";
import * as colors from "kleur/colors";`,
    probe: `kleur.enabled = true;
colors.$.enabled = true;
globalThis.smokeResult = [kleur.red().bold("x"), colors.green("y"), kleur.bgBlue("z")];`,
    expected: [
      "\u001b[31m\u001b[1mx\u001b[39m\u001b[22m",
      "\u001b[32my\u001b[39m",
      "\u001b[44mz\u001b[49m",
    ],
    cjs: {
      inputs: [publishedFile("kleur@4.1.5/index.js"), publishedFile("kleur@4.1.5/colors.js")],
    },
    esm: {
      inputs: [publishedFile("kleur@4.1.5/index.mjs"), publishedFile("kleur@4.1.5/colors.mjs")],
    },
  },
  {
    // The top-level "module" condition selects tslib.es6.mjs for import and require alike.
    name: "tslib",
    versions: { tslib: "2.8.1" },
    require: `const tslib = require("tslib");`,
    import: `import * as tslib from "tslib";`,
    probe: `globalThis.smokeResult = [
  tslib.__assign({ a: 1 }, { b: 2 }),
  tslib.__spreadArray([1], [2, 3], true),
  tslib.__rest({ a: 1, b: 2, c: 3 }, ["a"]),
  tslib.__read(new Set([4, 5]), 1),
];`,
    expected: [{ a: 1, b: 2 }, [1, 2, 3], { b: 2, c: 3 }, [4]],
    inputs: [publishedFile("tslib@2.8.1/tslib.es6.mjs")],
    excludedInputs: [
      publishedFile("tslib@2.8.1/tslib.js"),
      publishedFile("tslib@2.8.1/modules/index.js"),
    ],
  },
  {
    // "uvu/assert" imports "uvu/diff" by package name, from inside uvu itself.
    name: "uvu-assert",
    versions: { uvu: "0.5.6", dequal: "2.0.3", diff: "5.2.0", kleur: "4.1.5" },
    require: `const assert = require("uvu/assert");`,
    import: `import * as assert from "uvu/assert";`,
    probe: `let failure;
try {
  assert.equal({ a: 1, b: [1, 2] }, { a: 1, b: [1, 3] });
} catch (error) {
  failure = error;
}
assert.is(1, 1);
globalThis.smokeResult = [
  failure.name,
  failure.code,
  failure.operator,
  failure.generated,
  failure.details.includes("Expected"),
  failure instanceof assert.Assertion,
];`,
    expected: ["Assertion", "ERR_ASSERTION", "equal", true, true, true],
    cjs: {
      inputs: [
        publishedFile("uvu@0.5.6/assert/index.js"),
        publishedFile("uvu@0.5.6/diff/index.js"),
        publishedFile("dequal@2.0.3/dist/index.js"),
        publishedFile("diff@5.2.0/lib/index.js"),
      ],
      uniqueInputs: [/\/uvu@[^/]+\/diff\/index\.js$/u],
    },
    esm: {
      inputs: [
        publishedFile("uvu@0.5.6/assert/index.mjs"),
        publishedFile("uvu@0.5.6/diff/index.mjs"),
        publishedFile("dequal@2.0.3/dist/index.mjs"),
        publishedFile("diff@5.2.0/lib/index.mjs"),
      ],
      uniqueInputs: [/\/uvu@[^/]+\/diff\/index\.mjs$/u],
    },
  },

  {
    // htmlparser2 imports the subpath export "entities/lib/decode.js"; dom-serializer imports
    // the entities root, which loads the same file.
    name: "htmlparser2",
    versions: {
      htmlparser2: "8.0.2",
      domelementtype: "2.3.0",
      domhandler: "5.0.3",
      domutils: "3.1.0",
      entities: "4.5.0",
      "dom-serializer": "2.0.0",
    },
    require: `const { DomUtils, parseDocument } = require("htmlparser2");`,
    import: `import { DomUtils, parseDocument } from "htmlparser2";`,
    probe: `const document = parseDocument('<ul id="list"><li class="a">one &amp; two</li><li>three</li></ul>');
const items = DomUtils.getElementsByTagName("li", document);
globalThis.smokeResult = [
  items.map((item) => DomUtils.textContent(item)),
  DomUtils.getAttributeValue(DomUtils.getElementById("list", document.children), "id"),
  DomUtils.getOuterHTML(items[0]),
];`,
    expected: [["one & two", "three"], "list", '<li class="a">one &amp; two</li>'],
    cjs: {
      inputs: [
        publishedFile("htmlparser2@8.0.2/lib/Parser.js"),
        publishedFile("domutils@3.1.0/lib/querying.js"),
        publishedFile("dom-serializer@2.0.0/lib/index.js"),
      ],
      uniqueInputs: [
        publishedFile("entities@4.5.0/lib/decode.js"),
        publishedFile("domhandler@5.0.3/lib/node.js"),
      ],
      excludedInputs: [/\/lib\/esm\//u],
    },
    esm: {
      inputs: [
        publishedFile("htmlparser2@8.0.2/lib/esm/Parser.js"),
        publishedFile("domutils@3.1.0/lib/esm/querying.js"),
        publishedFile("dom-serializer@2.0.0/lib/esm/index.js"),
      ],
      uniqueInputs: [
        publishedFile("entities@4.5.0/lib/esm/decode.js"),
        publishedFile("domhandler@5.0.3/lib/esm/node.js"),
      ],
    },
  },
  {
    // A dual package whose dependencies have dotted names: "uc.micro" and "punycode.js".
    name: "markdown-it",
    versions: {
      "markdown-it": "14.1.0",
      entities: "4.5.0",
      "linkify-it": "5.0.0",
      mdurl: "2.0.0",
      "punycode.js": "2.3.1",
      "uc.micro": "2.1.0",
    },
    require: `const MarkdownIt = require("markdown-it");`,
    import: `import MarkdownIt from "markdown-it";`,
    probe: `const markdown = new MarkdownIt({ linkify: true });
globalThis.smokeResult = [
  markdown.render("# hi *there*"),
  markdown.renderInline("see example.com &amp; \`code\`"),
];`,
    expected: [
      "<h1>hi <em>there</em></h1>\n",
      'see <a href="http://example.com">example.com</a> &amp; <code>code</code>',
    ],
    cjs: {
      inputs: [
        publishedFile("markdown-it@14.1.0/dist/index.cjs.js"),
        publishedFile("linkify-it@5.0.0/build/index.cjs.js"),
        publishedFile("mdurl@2.0.0/build/index.cjs.js"),
        publishedFile("uc.micro@2.1.0/build/index.cjs.js"),
        publishedFile("punycode.js@2.3.1/punycode.js"),
        publishedFile("entities@4.5.0/lib/decode.js"),
      ],
    },
    esm: {
      inputs: [
        publishedFile("markdown-it@14.1.0/lib/index.mjs"),
        publishedFile("linkify-it@5.0.0/index.mjs"),
        publishedFile("mdurl@2.0.0/lib/parse.mjs"),
        // punycode.js has "main" and "module" and no exports, so the import loads "main", as
        // in a local esbuild build; see the mri case below.
        publishedFile("punycode.js@2.3.1/punycode.js"),
        publishedFile("entities@4.5.0/lib/esm/decode.js"),
      ],
      excludedInputs: [publishedFile("punycode.js@2.3.1/punycode.es6.js")],
    },
  },

  {
    // utils.js imports "@noble/hashes/crypto" from inside the package; the "node" condition of
    // that subpath selects cryptoNode.js, which loads node:crypto.
    name: "noble-hashes",
    versions: { "@noble/hashes": "1.4.0" },
    require: `const { sha256 } = require("@noble/hashes/sha256");
const { bytesToHex, randomBytes } = require("@noble/hashes/utils");`,
    import: `import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, randomBytes } from "@noble/hashes/utils";`,
    probe: `globalThis.smokeResult = [
  bytesToHex(sha256(new TextEncoder().encode("abc"))),
  randomBytes(8).length,
];`,
    expected: ["ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", 8],
    externalImports: ["node:crypto"],
    cjs: {
      inputs: [
        publishedFile("@noble/hashes@1.4.0/sha256.js"),
        publishedFile("@noble/hashes@1.4.0/cryptoNode.js"),
      ],
      uniqueInputs: [/\/@noble\/hashes@[^/]+\/utils\.js$/u],
      excludedInputs: [/\/@noble\/hashes@1\.4\.0\/(?:esm\/)?crypto\.js$/u],
    },
    esm: {
      inputs: [
        publishedFile("@noble/hashes@1.4.0/esm/sha256.js"),
        publishedFile("@noble/hashes@1.4.0/esm/cryptoNode.js"),
      ],
      uniqueInputs: [/\/@noble\/hashes@[^/]+\/esm\/utils\.js$/u],
      excludedInputs: [/\/@noble\/hashes@1\.4\.0\/(?:esm\/)?crypto\.js$/u],
    },
  },

  // ESM-only packages, with "#name" imports that select a file or a Node builtin.
  {
    name: "chalk5",
    versions: { chalk: "5.3.0" },
    require: `const { Chalk } = require("chalk");`,
    import: `import { Chalk } from "chalk";`,
    probe: `const chalk = new Chalk({ level: 1 });
globalThis.smokeResult = [
  chalk.red.bold("hi"),
  chalk.bgGreen("x"),
  new Chalk({ level: 3 }).hex("#ff8800")("y"),
];`,
    expected: [
      "\u001b[31m\u001b[1mhi\u001b[22m\u001b[39m",
      "\u001b[42mx\u001b[49m",
      "\u001b[38;2;255;136;0my\u001b[39m",
    ],
    inputs: [
      publishedFile("chalk@5.3.0/source/index.js"),
      publishedFile("chalk@5.3.0/source/vendor/ansi-styles/index.js"),
      publishedFile("chalk@5.3.0/source/vendor/supports-color/index.js"),
    ],
    excludedInputs: [publishedFile("chalk@5.3.0/source/vendor/supports-color/browser.js")],
    externalImports: ["node:process", "node:os", "node:tty"],
  },
  {
    // "#async_hooks" maps to the async_hooks builtin on Node and to a stub file elsewhere.
    name: "p-limit",
    versions: { "p-limit": "5.0.0", "yocto-queue": "1.1.1" },
    require: `const { default: pLimit } = require("p-limit");`,
    import: `import pLimit from "p-limit";`,
    probe: `const limit = pLimit(2);
let active = 0;
let peak = 0;
globalThis.smokeResult = Promise.all(
  [1, 2, 3, 4, 5].map((value) =>
    limit(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return value * 2;
    }),
  ),
).then((results) => ({ results, peak, pending: limit.pendingCount }));`,
    expected: { results: [2, 4, 6, 8, 10], peak: 2, pending: 0 },
    inputs: [publishedFile("p-limit@5.0.0/index.js"), publishedFile("yocto-queue@1.1.1/index.js")],
    excludedInputs: [publishedFile("p-limit@5.0.0/async-hooks-stub.js")],
    externalImports: ["async_hooks"],
  },
  {
    name: "string-width",
    versions: {
      "string-width": "7.2.0",
      "strip-ansi": "7.1.0",
      "ansi-regex": "6.1.0",
      "emoji-regex": "10.4.0",
      "get-east-asian-width": "1.3.0",
    },
    require: `const { default: stringWidth } = require("string-width");`,
    import: `import stringWidth from "string-width";`,
    probe: `globalThis.smokeResult = [
  stringWidth("abc"),
  stringWidth("\\u53e4\\u6c60\\u3084"),
  stringWidth("\\u001b[1m\\u53e4\\u001b[22m"),
  stringWidth("\\u{1f468}\\u200d\\u{1f469}\\u200d\\u{1f467}"),
  stringWidth("a\\u0301"),
];`,
    expected: [3, 6, 2, 2, 1],
    inputs: [
      publishedFile("string-width@7.2.0/index.js"),
      publishedFile("strip-ansi@7.1.0/index.js"),
      publishedFile("ansi-regex@6.1.0/index.js"),
      publishedFile("get-east-asian-width@1.3.0/index.js"),
      // emoji-regex has "main" and "module" and no exports, so the import in string-width loads
      // "main", as in a local esbuild build.
      publishedFile("emoji-regex@10.4.0/index.js"),
    ],
    excludedInputs: [publishedFile("emoji-regex@10.4.0/index.mjs")],
  },

  // npm: aliases, optional peers, and ranges that are more than one comparator.
  {
    // The CommonJS build requires "string-width-cjs", an alias for npm:string-width@^4.2.0, and
    // two more like it. The ESM build imports the real names at their newer, ESM-only majors.
    name: "isaacs-cliui",
    require: `const cliui = require("@isaacs/cliui");`,
    import: `import cliui from "@isaacs/cliui";`,
    probe: `const ui = cliui({ width: 24 });
ui.div({ text: "name", width: 8 }, { text: "\\u001b[32mgreen value wraps\\u001b[39m" });
globalThis.smokeResult = ui.toString().split("\\n");`,
    expected: ["name    \u001b[32mgreen value\u001b[39m", "        \u001b[32mwraps\u001b[39m"],
    cjs: {
      // Pins keyed by alias; wrap-ansi@7 then reaches string-width and strip-ansi by range.
      versions: {
        "@isaacs/cliui": "8.0.2",
        "string-width-cjs": "4.2.3",
        "strip-ansi-cjs": "6.0.1",
        "wrap-ansi-cjs": "7.0.0",
      },
      inputs: [
        publishedFile("@isaacs/cliui@8.0.2/build/index.cjs"),
        publishedFile("wrap-ansi@7.0.0/index.js"),
        publishedFile("ansi-styles@4.3.0/index.js"),
      ],
      uniqueInputs: [
        publishedFile("string-width@4.2.3/index.js"),
        publishedFile("strip-ansi@6.0.1/index.js"),
        fileOfAnyVersion("string-width", "index.js"),
        fileOfAnyVersion("strip-ansi", "index.js"),
        fileOfAnyVersion("ansi-regex", "index.js"),
      ],
      // An alias names no published package.
      forbiddenRequests: [/\/(?:string-width|strip-ansi|wrap-ansi)-cjs(?:@|\/|$)/u],
    },
    esm: {
      versions: {
        "@isaacs/cliui": "8.0.2",
        "string-width": "5.1.2",
        "strip-ansi": "7.1.0",
        "wrap-ansi": "8.1.0",
        "ansi-regex": "6.1.0",
        "ansi-styles": "6.2.1",
        "emoji-regex": "9.2.2",
        eastasianwidth: "0.2.0",
      },
      inputs: [
        publishedFile("@isaacs/cliui@8.0.2/index.mjs"),
        publishedFile("@isaacs/cliui@8.0.2/build/lib/index.js"),
        publishedFile("wrap-ansi@8.1.0/index.js"),
      ],
      uniqueInputs: [
        publishedFile("string-width@5.1.2/index.js"),
        publishedFile("strip-ansi@7.1.0/index.js"),
      ],
    },
  },
  {
    // whatwg-url's lib/URL.js requires ".//URL-impl.js", with a doubled slash. node-fetch also
    // requires its optional peer "encoding" inside try/catch; tr46 is declared as "~0.0.3".
    name: "node-fetch",
    versions: {
      "node-fetch": "2.7.0",
      "whatwg-url": "5.0.0",
      "webidl-conversions": "3.0.1",
      encoding: "0.1.13",
      "iconv-lite": "0.6.3",
    },
    require: `const fetch = require("node-fetch");
const { Headers, Request, Response } = fetch;`,
    import: `import fetch, { Headers, Request, Response } from "node-fetch";`,
    probe: `const headers = new Headers({ "Content-Type": "text/plain" });
headers.append("X-Trace", "a");
headers.append("x-trace", "b");
const request = new Request("https://example.com/a?b=1", { method: "post", headers });
globalThis.smokeResult = new Response("body", { status: 201 })
  .text()
  .then((text) => [
    typeof fetch,
    headers.get("x-trace"),
    request.method,
    request.url,
    request.headers.get("content-type"),
    text,
    new Response(null, { status: 404 }).ok,
  ]);`,
    expected: [
      "function",
      "a, b",
      "POST",
      "https://example.com/a?b=1",
      "text/plain",
      "body",
      false,
    ],
    needsCreateRequire: true,
    inputs: [
      // node-fetch has "main" and "module" and no exports, so the import loads "main", as in a
      // local esbuild build.
      publishedFile("node-fetch@2.7.0/lib/index.js"),
      publishedFile("whatwg-url@5.0.0/lib/public-api.js"),
      publishedFile("whatwg-url@5.0.0/lib/URL-impl.js"),
      publishedFile("tr46@0.0.3/index.js"),
      publishedFile("tr46@0.0.3/lib/mappingTable.json"),
    ],
    excludedInputs: [publishedFile("node-fetch@2.7.0/lib/index.mjs")],
    // The doubled slash is collapsed before the request.
    forbiddenRequests: [/\/whatwg-url@[^/]+\/lib\/\//u],
  },

  // Node builtins, required with and without packages of the same name in the graph.
  {
    // "string_decoder/" names the npm package, not the builtin, and setEncoding() loads it.
    name: "readable-stream",
    versions: readableStreamVersions,
    require: `const { Readable, Transform, pipeline } = require("readable-stream");`,
    import: `import readableStream from "readable-stream";
const { Readable, Transform, pipeline } = readableStream;`,
    probe: `globalThis.smokeResult = new Promise((resolve, reject) => {
  const chunks = [];
  const source = new Readable({ read() {} });
  const upper = new Transform({
    transform(chunk, _encoding, callback) {
      callback(null, chunk.toString().toUpperCase());
    },
  });
  upper.setEncoding("utf8");
  upper.on("data", (chunk) => chunks.push(chunk));
  pipeline(source, upper, (error) =>
    error ? reject(error) : resolve([chunks.join(""), typeof chunks[0]]),
  );
  source.push("h\\u00e9llo ");
  source.push("w\\u00f6rld");
  source.push(null);
});`,
    expected: ["H\u00c9LLO W\u00d6RLD", "string"],
    needsCreateRequire: true,
    inputs: [
      publishedFile("readable-stream@3.6.2/readable.js"),
      publishedFile("readable-stream@3.6.2/lib/_stream_readable.js"),
      publishedFile("readable-stream@3.6.2/lib/internal/streams/stream.js"),
      publishedFile("readable-stream@3.6.2/errors.js"),
      publishedFile("string_decoder@1.3.0/lib/string_decoder.js"),
      publishedFile("safe-buffer@5.2.1/index.js"),
      publishedFile("util-deprecate@1.0.2/node.js"),
    ],
    excludedInputs: [publishedFile("readable-stream@3.6.2/errors-browser.js")],
  },
  {
    // bl declares the npm "buffer" package, but on Node require("buffer") is the builtin.
    name: "bl",
    versions: { bl: "4.1.0", ...readableStreamVersions },
    require: `const { BufferList } = require("bl");`,
    import: `import bl from "bl";
const { BufferList } = bl;`,
    probe: `const list = new BufferList();
list.append("abc");
list.append(Buffer.from("def"));
globalThis.smokeResult = [
  list.length,
  list.slice(1, 5).toString(),
  list.toString("hex", 0, 2),
  list.indexOf("de"),
  list.readUInt16BE(0),
];`,
    expected: [6, "bcde", "6162", 3, 24930],
    needsCreateRequire: true,
    inputs: [
      publishedFile("bl@4.1.0/bl.js"),
      publishedFile("bl@4.1.0/BufferList.js"),
      publishedFile("readable-stream@3.6.2/readable.js"),
    ],
    excludedInputs: [/\/buffer@/u],
  },
  {
    name: "builtin-wrappers",
    versions: { "safe-buffer": "5.2.1", inherits: "2.0.4", "util-deprecate": "1.0.2" },
    require: `const { Buffer: SafeBuffer } = require("safe-buffer");
const inherits = require("inherits");
const deprecate = require("util-deprecate");
const util = require("util");`,
    import: `import safeBuffer from "safe-buffer";
import inherits from "inherits";
import deprecate from "util-deprecate";
import util from "node:util";
const { Buffer: SafeBuffer } = safeBuffer;`,
    probe: `function Parent() {}
Parent.prototype.hello = () => "hi";
function Child() {}
inherits(Child, Parent);
globalThis.smokeResult = [
  SafeBuffer.from("hi").toString("hex"),
  SafeBuffer === Buffer,
  [new Child().hello(), Child.super_ === Parent, inherits === util.inherits],
  [deprecate((value) => value * 2, "old api")(21), deprecate === util.deprecate],
];`,
    expected: ["6869", true, ["hi", true, true], [42, true]],
    needsCreateRequire: true,
    inputs: [
      publishedFile("safe-buffer@5.2.1/index.js"),
      publishedFile("inherits@2.0.4/inherits.js"),
      publishedFile("util-deprecate@1.0.2/node.js"),
    ],
    excludedInputs: [publishedFile("util-deprecate@1.0.2/browser.js")],
  },

  // One shared version: two importers declare different ranges for the same package.
  {
    // chalk declares ansi-styles "^4.1.0" and wrap-ansi declares "^4.0.0"; nothing pins it.
    name: "chalk-wrap-ansi",
    versions: { chalk: "4.1.2", "wrap-ansi": "7.0.0" },
    require: `const chalk = require("chalk");
const wrapAnsi = require("wrap-ansi");`,
    import: `import chalk from "chalk";
import wrapAnsi from "wrap-ansi";`,
    probe: `globalThis.smokeResult = wrapAnsi(new chalk.Instance({ level: 1 }).red("hello world"), 5).split("\\n");`,
    expected: ["\u001b[31mhello\u001b[39m", "\u001b[31mworld\u001b[39m"],
    needsCreateRequire: true,
    inputs: [
      publishedFile("chalk@4.1.2/source/index.js"),
      publishedFile("wrap-ansi@7.0.0/index.js"),
      publishedFile("string-width@4.2.3/index.js"),
    ],
    uniqueInputs: [
      publishedFile("ansi-styles@4.3.0/index.js"),
      fileOfAnyVersion("ansi-styles", "index.js"),
      fileOfAnyVersion("color-convert", "index.js"),
      fileOfAnyVersion("strip-ansi", "index.js"),
    ],
    // The second range shares the version that the first one got, so nothing is in twice.
    forbiddenWarnings: [/^Two versions of one package are in the bundle/u],
  },
  {
    // Two majors side by side: slice-ansi declares ansi-styles "^3.2.0" and wrap-ansi "^4.0.0".
    // Each importer must get the version it declares, down to color-convert and color-name.
    name: "two-majors-ansi-styles",
    versions: { "slice-ansi": "2.1.0", "wrap-ansi": "7.0.0" },
    require: `const sliceAnsi = require("slice-ansi");
const wrapAnsi = require("wrap-ansi");`,
    import: `import sliceAnsi from "slice-ansi";
import wrapAnsi from "wrap-ansi";`,
    probe: `globalThis.smokeResult = [
  sliceAnsi("\\u001b[31mhello\\u001b[39m", 1, 3),
  wrapAnsi("\\u001b[31mhello world\\u001b[39m", 5).split("\\n"),
];`,
    expected: [
      "\u001b[31mel\u001b[39m",
      ["\u001b[31mhello\u001b[39m", "\u001b[31mworld\u001b[39m"],
    ],
    inputs: [
      publishedFile("slice-ansi@2.1.0/index.js"),
      publishedFile("ansi-styles@3.2.1/index.js"),
      publishedFile("color-convert@1.9.3/index.js"),
      publishedFile("color-name@1.1.3/index.js"),
      publishedFile("is-fullwidth-code-point@2.0.0/index.js"),
      publishedFile("wrap-ansi@7.0.0/index.js"),
      publishedFile("ansi-styles@4.3.0/index.js"),
      publishedFile("color-convert@2.0.1/index.js"),
      publishedFile("color-name@1.1.4/index.js"),
      publishedFile("is-fullwidth-code-point@3.0.0/index.js"),
    ],
    // The bundle has four packages in two versions. The app imports none of them, no package
    // declares one as a peer dependency, and none has a pin, so the build reports none: two
    // majors of a regular dependency are what npm installs too.
    forbiddenWarnings: [/^Two versions of one package are in the bundle/u],
  },
  {
    // The app uses ansi-styles 6 itself, so it pins that version. wrap-ansi 7 declares "^4.0.0"
    // and calls the CommonJS API of that major. The range excludes the pin, so wrap-ansi keeps
    // its range, the bundle holds both majors, and the build says so in a warning.
    name: "pin-beside-declared-range",
    versions: { "ansi-styles": "6.2.1", "wrap-ansi": "7.0.0" },
    require: `const { default: ansiStyles } = require("ansi-styles");
const wrapAnsi = require("wrap-ansi");`,
    import: `import ansiStyles from "ansi-styles";
import wrapAnsi from "wrap-ansi";`,
    probe: `globalThis.smokeResult = [
  ansiStyles.red.open,
  wrapAnsi("\\u001b[31mhello world\\u001b[39m", 5).split("\\n"),
];`,
    expected: ["\u001b[31m", ["\u001b[31mhello\u001b[39m", "\u001b[31mworld\u001b[39m"]],
    inputs: [
      publishedFile("ansi-styles@6.2.1/index.js"),
      publishedFile("wrap-ansi@7.0.0/index.js"),
      publishedFile("ansi-styles@4.3.0/index.js"),
    ],
    // One copy for the app and one for wrap-ansi, and no third.
    uniqueInputs: [
      publishedFile("ansi-styles@6.2.1/index.js"),
      /\/ansi-styles@(?!6\.2\.1\/)[^/]+\/index\.js$/u,
    ],
    requiredWarnings: [
      /^"versions" pins ansi-styles to 6\.2\.1, but wrap-ansi depends on ansi-styles@\^4\.0\.0\./u,
    ],
  },
  {
    // A subpath that is a directory whose own package.json names the file: "../lib/function.js".
    name: "fp-ts",
    versions: { "fp-ts": "2.16.9" },
    require: `const { pipe } = require("fp-ts/function");
const O = require("fp-ts/Option");`,
    import: `import { pipe } from "fp-ts/function";
import * as O from "fp-ts/Option";`,
    probe: `globalThis.smokeResult = [
  pipe(
    O.some(2),
    O.map((value) => value * 3),
    O.getOrElse(() => 0),
  ),
  pipe(
    O.none,
    O.map((value) => value * 3),
    O.getOrElse(() => -1),
  ),
  O.isSome(O.fromNullable(null)),
];`,
    expected: [6, -1, false],
    // Each subpath package.json has "main" and "module". On Node an import reads "main" as
    // well, so both formats bundle lib/, as a local esbuild build does.
    inputs: [
      publishedFile("fp-ts@2.16.9/lib/function.js"),
      publishedFile("fp-ts@2.16.9/lib/Option.js"),
    ],
    excludedInputs: [/\/fp-ts@2\.16\.9\/es6\//u],
  },
];

// About 220 extensionless requires behind the "node" export condition. An import selects the same
// CommonJS files, so require() suffices. One build makes about 450 requests, the most of any case
// here, so these cases run last.
const rxjsLibrary = {
  name: "rxjs",
  versions: { rxjs: "7.8.1" },
  require: `const { Subject, filter, map, of, toArray } = require("rxjs");`,
  probe: `const seen = [];
const subject = new Subject();
subject
.pipe(
  filter((value) => value % 2 === 1),
  map((value) => value * 10),
)
.subscribe((value) => seen.push(value));
[1, 2, 3].forEach((value) => subject.next(value));
let collected;
of("a", "b")
.pipe(toArray())
.subscribe((values) => {
  collected = values;
});
globalThis.smokeResult = [seen, collected];`,
  expected: [
    [10, 30],
    ["a", "b"],
  ],
  inputs: [
    publishedFile("rxjs@7.8.1/dist/cjs/index.js"),
    publishedFile("rxjs@7.8.1/dist/cjs/internal/Observable.js"),
    publishedFile("rxjs@7.8.1/dist/cjs/internal/operators/toArray.js"),
  ],
  excludedInputs: [/\/rxjs@7\.8\.1\/dist\/esm5?\//u],
};

// These packages have "main" and "module" but no exports. esbuild's Node default reads main
// before module for import and require alike, so both statements load one file and share one
// module instance. graphql compares classes with instanceof, so two instances cannot cooperate.
const importAndRequireCases = [
  {
    name: "mri-import-and-require",
    formats: ["cjs", "esm"],
    versions: { mri: "1.2.0" },
    source: `import mri from "mri";
const required = require("mri");
globalThis.smokeResult = [mri(["--port", "80"]).port, required(["-v"]).v, mri === required];`,
    expected: [80, true, true],
    inputs: [publishedFile("mri@1.2.0/lib/index.js")],
    uniqueInputs: [/\/mri@1\.2\.0\/lib\/index\.m?js$/u],
  },
  {
    name: "graphql-import-and-require",
    formats: ["cjs"],
    versions: { graphql: "16.9.0" },
    source: `import { graphqlSync } from "graphql";
const { buildSchema } = require("graphql");
const schema = buildSchema("type Query { answer: Int }");
globalThis.smokeResult = graphqlSync({ schema, source: "{ answer }", rootValue: { answer: 42 } }).data;`,
    expected: { answer: 42 },
    inputs: [publishedFile("graphql@16.9.0/type/schema.js")],
    uniqueInputs: [/\/graphql@16\.9\.0\/type\/schema\.m?js$/u],
  },
];

// On esm.sh, the build of vue@3.5.13 for Node exports no names (see mode-cases.mjs). The
// published files work: for Node, `import` reaches index.mjs, which re-exports the CommonJS
// build, and `require` reaches that build through index.js.
const vueCases = [
  {
    name: "vue-named-import",
    formats: ["esm"],
    source: `import { ref } from "vue";
const count = ref(1);
count.value += 2;
globalThis.smokeResult = count.value;`,
    expected: 3,
  },
  {
    name: "vue-namespace-import",
    formats: ["esm"],
    source: `import * as Vue from "vue";
globalThis.smokeResult = [
  typeof Vue.ref,
  typeof Vue.computed,
  typeof Vue.createSSRApp,
  Object.keys(Vue).filter((name) => name !== "default").length > 50,
];`,
    expected: ["function", "function", "function", true],
  },
  {
    name: "vue-require",
    formats: ["cjs"],
    source: `const { ref, computed } = require("vue");
const count = ref(1);
const double = computed(() => count.value * 2);
count.value = 4;
globalThis.smokeResult = double.value;`,
    expected: 8,
  },
].map((vueCase) => ({
  ...vueCase,
  versions: { vue: "3.5.13" },
  inputs: [publishedFile("vue@3.5.13/dist/vue.cjs.prod.js")],
}));

/** Covers popular Node libraries on published files, grouped by how each package is published. */
export const nodeLibraryCases = [
  ...libraries.flatMap((library) => libraryCases(library)),
  ...[...importAndRequireCases, ...vueCases].flatMap(({ name, formats, ...shared }) =>
    publishedProviders.flatMap((provider) =>
      formats.map((format) =>
        publishedProviderCase({
          id: `node-library-${name}-${provider}-${format}`,
          provider,
          platform: "node",
          format,
          ...shared,
        }),
      ),
    ),
  ),
  ...libraryCases(rxjsLibrary),
];
