#!/usr/bin/env node
// Path filtering and aggregate gates share this fail-closed decision contract.
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const filters = JSON.parse(
  readFileSync(new URL("../.github/ci-paths.json", import.meta.url), "utf8"),
);

export function decideScopes(event, filtered) {
  const full = event === "schedule" || event === "workflow_dispatch";
  if (!full && event !== "push" && event !== "pull_request") {
    throw new Error(`Unsupported CI event: ${event}`);
  }
  const outputs = { full: String(full) };
  for (const scope of Object.keys(filters)) {
    if (!full && filtered[scope] !== "true" && filtered[scope] !== "false") {
      throw new Error(`Missing or invalid path-filter result: ${scope}`);
    }
    outputs[scope] = full ? "true" : filtered[scope];
  }
  // Product builds already install dependencies and run the shared checks.
  // Only allocate a separate runner when quality is the sole frontend work.
  outputs.quality_only = String(outputs.quality === "true" && outputs.frontend === "false");
  return outputs;
}

export function checkGate(needs, jobScopes, opts = {}) {
  if (needs.changes?.result !== "success") {
    throw new Error("Path filtering did not succeed");
  }
  // Scheduled full runs on this fork queue for GitHub-hosted macOS runners at
  // low priority, and the platform cancels a job that never gets a runner
  // after ~15 queued minutes with zero steps run. That is capacity, not a
  // regression, so a scheduled gate tolerates a cancelled result only for the
  // macOS-fleet jobs named by the caller and says how to retry. Every other
  // event (and every non-macOS job, or any non-cancelled result) stays
  // fail-closed.
  const runnerStarved = opts.event === "schedule" ? new Set(opts.infraCancelledJobs ?? []) : new Set();
  for (const [job, scope] of Object.entries(jobScopes)) {
    const selected = needs.changes.outputs?.[scope];
    if (selected !== "true" && selected !== "false") {
      throw new Error(`Missing or invalid scope: ${scope}`);
    }
    const expected = selected === "true" ? "success" : "skipped";
    const result = needs[job]?.result;
    if (result === expected) continue;
    if (selected === "true" && result === "cancelled" && runnerStarved.has(job)) {
      console.warn(`${job}: cancelled while queued for a macOS runner on a scheduled run — capacity, not a regression; re-run failed jobs to retry`);
      continue;
    }
    throw new Error(`${job}: expected ${expected}, got ${result ?? "missing"}`);
  }
  // A newly added dependency must have a declared scope before the gate can pass.
  for (const job of Object.keys(needs)) {
    if (job !== "changes" && !Object.hasOwn(jobScopes, job)) {
      throw new Error(`Unchecked dependency: ${job}`);
    }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    switch (process.argv[2]) {
      case "decide": {
        const outputs = decideScopes(process.env.EVENT_NAME, JSON.parse(process.env.FILTER_RESULTS));
        appendFileSync(process.env.GITHUB_OUTPUT,
          Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join(""));
        break;
      }
      case "gate":
        checkGate(JSON.parse(process.env.NEEDS_JSON), JSON.parse(process.env.JOB_SCOPES), {
          event: process.env.EVENT_NAME,
          infraCancelledJobs: process.env.INFRA_CANCELLED_JOBS?.split(",").filter(Boolean) ?? [],
        });
        console.log("All selected CI jobs succeeded; only unselected jobs were skipped.");
        break;
      default:
        throw new Error("Usage: node scripts/ci-scope.mjs decide|gate");
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
