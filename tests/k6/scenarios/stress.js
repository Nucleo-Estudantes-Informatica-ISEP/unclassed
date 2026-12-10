/**
 * Stress test — ramp 0 → 10 → 25 → 50 VUs across ~13 min
 *
 * Pushes beyond expected load to find where latency degrades or errors
 * appear. Use p95 latency output to establish staging latency thresholds
 * rather than guessing. Run manually against staging only.
 *
 * POST /api/admin/cron (trigger actions) is intentionally excluded —
 * it runs the matching engine and is not safe to hammer under load.
 */
import { THRESHOLDS } from "../lib/config.js";
import {
  runScenarioIteration,
  setupScenario,
  teardownScenario,
} from "../lib/workflow.js";

const MAX_VUS = 50;

export const options = {
  stages: [
    { duration: "2m", target: 10 }, // warm up
    { duration: "3m", target: 10 }, // hold at low load
    { duration: "3m", target: 25 }, // ramp to medium
    { duration: "3m", target: MAX_VUS }, // ramp to peak
    { duration: "2m", target: 0 }, // ramp down
  ],
  setupTimeout: "4m",
  teardownTimeout: "4m",
  thresholds: THRESHOLDS,
};

export function setup() {
  return setupScenario(MAX_VUS);
}

export default function run(data) {
  runScenarioIteration(data);
}

export function teardown(data) {
  teardownScenario(data);
}
