import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { cases } from "./cases.mjs";
import { sandboxArgs } from "./runtime-sandbox.mjs";

const { values } = parseArgs({ options: { list: { type: "boolean" }, match: { type: "string" } } });
const ids = cases.map(({ id }) => id);
assert.equal(new Set(ids).size, ids.length, "Duplicate packed consumer case ID");
const selected = cases.filter(({ id }) => !values.match || id.includes(values.match));
assert(selected.length, `No packed consumer cases match ${JSON.stringify(values.match)}`);
if (values.list) {
  console.log(selected.map(({ id }) => id).join("\n"));
} else {
  await runPackedCases(selected);
}

async function runPackedCases(fixtures) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  assert(major > 24 || (major === 24 && minor >= 5), "Use Node 24.5 or later for proxy support");
  const proxy = process.env.https_proxy || process.env.HTTPS_PROXY;
  assert(
    proxy && ["http:", "https:"].includes(new URL(proxy).protocol),
    "Set HTTPS_PROXY to your configured proxy",
  );
  // Verify isolation before downloading or executing any fixture code.
  run("bwrap", [...sandboxArgs, "--", "/node", "--permission", "-e", ""], {
    env: {},
    timeout: 5000,
  });

  const sandbox = await mkdtemp(join(tmpdir(), "esbuild-cdn-packed-"));
  const packageDir = join(sandbox, "package");
  const consumer = join(sandbox, "consumer");
  const reportDir = join(sandbox, "reports");
  console.log(`Packed consumer and reports: ${sandbox}`);
  await mkdir(packageDir);
  await mkdir(reportDir);
  const repo = fileURLToPath(new URL("../../", import.meta.url));
  await cp(fileURLToPath(new URL(".", import.meta.url)), consumer, {
    recursive: true,
    filter: (path) => !path.endsWith(".md"),
  });
  run("pnpm", ["run", "build"], { cwd: repo });
  run("pnpm", ["pack", "--pack-destination", packageDir], { cwd: repo });
  const [tarball, ...others] = await readdir(packageDir);
  assert(tarball?.endsWith(".tgz") && others.length === 0, "Expected one freshly packed tarball");
  await writeFile(
    join(consumer, "package.json"),
    JSON.stringify({
      name: "esbuild-cdn-packed-consumer",
      private: true,
      type: "module",
      dependencies: {
        esbuild: "0.28.2",
        "esbuild-plugin-cdn-imports": `file:../package/${tarball}`,
      },
    }),
  );
  await writeFile(
    join(consumer, "pnpm-workspace.yaml"),
    "minimumReleaseAge: 7200\nminimumReleaseAgeStrict: true\n",
  );
  // Install from the existing store so this step cannot bypass the configured proxy.
  run("sfw", ["pnpm", "install", "--offline", "--ignore-scripts"], { cwd: consumer });

  if (process.env.PACKED_NETWORK_HOSTS) {
    console.log(`Every case builds with network.hosts: ${process.env.PACKED_NETWORK_HOSTS}`);
  }
  const report = [];
  for (const { id, issue } of fixtures) {
    const child = spawnSync(process.execPath, ["build-case.mjs", id], {
      cwd: consumer,
      env: {
        ...process.env,
        HTTPS_PROXY: proxy,
        https_proxy: proxy,
        HTTP_PROXY: proxy,
        http_proxy: proxy,
        NODE_USE_ENV_PROXY: "1",
        NO_PROXY: "",
        no_proxy: "",
      },
      encoding: "utf8",
      timeout: 45_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const result = readCaseReport(id, child);
    await writeFile(join(reportDir, `${id}.json`), JSON.stringify(result, null, 2));
    report.push({ id, status: result.status, issue });
    console.log(`${result.status.padEnd(17)} ${id}${issue ? ` — ${issue}` : ""}`);
  }
  await writeFile(join(reportDir, "summary.json"), JSON.stringify(report, null, 2));
  const failures = report.filter(({ status }) => status.endsWith("failure")).length;
  console.log(`${report.length} cases, ${failures} failures. Details: ${reportDir}`);
  if (failures) process.exitCode = 1;
}

function readCaseReport(id, child) {
  try {
    if (child.error) throw child.error;
    if (child.status !== 0) throw new Error(child.stderr.trim() || `Exit ${child.status}`);
    const result = JSON.parse(child.stdout);
    assert(result.id === id && typeof result.status === "string", "Invalid case report");
    return result;
  } catch (error) {
    return { id, status: "harness-failure", errors: [error.message] };
  }
}

function run(command, args, options) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${command} ${args.join(" ")} failed`);
}
