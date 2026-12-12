import { readFile } from "node:fs/promises";
import { LOCAL, provisionLocal } from "./evals/capacity-local.mjs";
import { preview, runCampaign, stagingTarget, workload } from "./evals/capacity.mjs";

// No credential discovery. Dry runs compute the upload plan without reading files or opening connections.
const env = process.env;
const flags = process.argv.slice(2);
if (flags.some(flag => !["--local", "--dry-run"].includes(flag))) throw new Error("Use --dry-run to preview the workload.");
const plan = workload(env, flags.includes("--local"));
if (process.argv.includes("--dry-run")) {
  console.log(JSON.stringify({ dryRun: true, ...preview(plan), networkRequestsSent: 0 }, null, 2));
} else if (plan.mode === "local") {
  const forecast = preview(plan);
  if (!forecast.withinHttpBudget) throw new Error("Planned requests exceed HTTP_BUDGET. Review --local --dry-run first.");
  const started = Date.now();
  const local = await provisionLocal(env, forecast);
  const setupMs = Date.now() - started;
  const result = await runCampaign(plan, LOCAL, local.collectors, { local });
  console.log(JSON.stringify({ setupMs, ...result }, null, 2));
  process.exitCode = result.accountingVerified ? 0 : 1;
} else {
  const target = stagingTarget(env, plan);
  let collectors;
  try {
    collectors = env.USAGEMAX_LOADTEST_CREDENTIALS_FILE
      ? JSON.parse(await readFile(env.USAGEMAX_LOADTEST_CREDENTIALS_FILE, "utf8"))
      : [{ token: env.USAGEMAX_LOADTEST_TOKEN, deviceId: env.USAGEMAX_LOADTEST_DEVICE_ID }];
  } catch {
    throw new Error("Cannot read the dedicated staging credentials file.");
  }
  const result = await runCampaign(plan, target, collectors);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.failed || result.abortReason ? 1 : 0;
}
