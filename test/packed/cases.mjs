import { agentsCases } from "./agents-cases.mjs";
import { assetCases } from "./asset-cases.mjs";
import { browserCases } from "./browser-cases.mjs";
import { browserLibraryCases } from "./browser-library-cases.mjs";
import { buildFallbackCases } from "./build-fallback-cases.mjs";
import { buildFileVersionCases } from "./build-file-version-cases.mjs";
import { buildSettingsCases } from "./build-settings-cases.mjs";
import { ecosystemCases } from "./ecosystem-cases.mjs";
import { esbuildFeatureCases } from "./esbuild-feature-cases.mjs";
import { exportCases } from "./export-cases.mjs";
import { identityCases } from "./identity-cases.mjs";
import { lockfileCases } from "./lockfile-cases.mjs";
import { modeCases } from "./mode-cases.mjs";
import { nodeCases } from "./node-cases.mjs";
import { nodeLibraryCases } from "./node-library-cases.mjs";
import { projectVersionCases } from "./project-version-cases.mjs";
import { resolveHookCases } from "./resolve-hook-cases.mjs";
import { responseCacheCases } from "./response-cache-cases.mjs";
import { sharedRequireCases } from "./shared-require-cases.mjs";
import { unpinnedCases } from "./unpinned-cases.mjs";
import { unpkgEsmCases } from "./unpkg-esm-cases.mjs";

export const providers = {
  esm: { cdn: "esm" },
  "esm-build": { cdn: "esm", mode: "cdn-build" },
  "esm-published": { cdn: "esm", mode: "published" },
  "jsdelivr-auto": { cdn: "jsdelivr" },
  "jsdelivr-esm": { cdn: "jsdelivr", mode: "cdn-build" },
  "jsdelivr-raw": { cdn: "jsdelivr", mode: "published" },
  "unpkg-raw": { cdn: "unpkg" },
  "unpkg-esm": { cdn: "unpkg", mode: "cdn-build" },
};

export const cases = [
  ...browserCases,
  ...browserLibraryCases,
  ...nodeCases,
  ...nodeLibraryCases,
  ...exportCases,
  ...assetCases,
  ...agentsCases,
  ...identityCases,
  ...unpkgEsmCases,
  ...modeCases,
  ...unpinnedCases,
  ...projectVersionCases,
  ...lockfileCases,
  ...responseCacheCases,
  ...resolveHookCases,
  ...buildFallbackCases,
  ...buildFileVersionCases,
  ...buildSettingsCases,
  ...sharedRequireCases,
  ...ecosystemCases,
  ...esbuildFeatureCases,
];
