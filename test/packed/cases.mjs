import { agentsCases } from "./agents-cases.mjs";
import { assetCases } from "./asset-cases.mjs";
import { browserCases } from "./browser-cases.mjs";
import { browserLibraryCases } from "./browser-library-cases.mjs";
import { exportCases } from "./export-cases.mjs";
import { identityCases } from "./identity-cases.mjs";
import { nodeCases } from "./node-cases.mjs";
import { nodeLibraryCases } from "./node-library-cases.mjs";
import { unpkgEsmCases } from "./unpkg-esm-cases.mjs";

export const providers = {
  esm: { cdn: "esm" },
  "jsdelivr-esm": { cdn: "jsdelivr", useJsdelivrEsm: true },
  "jsdelivr-raw": { cdn: "jsdelivr", useJsdelivrEsm: false },
  "unpkg-raw": { cdn: "unpkg" },
  "unpkg-provider": { cdnOptions: { cdn: "unpkg" } },
  "unpkg-esm": { cdnOptions: { cdn: "unpkg", esm: true } },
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
];
