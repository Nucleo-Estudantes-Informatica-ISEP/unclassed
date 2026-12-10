/**
 * Average-load test — ramp 0 → 15 VUs over 1 min, hold 3 min, ramp down 1 min
 *
 * Simulates expected concurrent read/write traffic on staging.
 * Adjust MAX_VUS via --env K6_MAX_VUS if the staging baseline differs.
 * Run manually or as part of release validation — not wired to CI.
 */
import { THRESHOLDS } from "../lib/config.js";
import {
  runScenarioIteration,
  setupScenario,
  teardownScenario,
} from "../lib/workflow.js";

const MAX_VUS = Math.max(1, parseInt(__ENV.K6_MAX_VUS || "15", 10) || 15);

export const options = {
  stages: [
    { duration: "1m", target: MAX_VUS }, // ramp up
    { duration: "3m", target: MAX_VUS }, // sustain
    { duration: "1m", target: 0 }, // ramp down
  ],
  setupTimeout: "3m",
  teardownTimeout: "3m",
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
