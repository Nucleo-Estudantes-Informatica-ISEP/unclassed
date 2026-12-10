/**
 * Spike test — 5 VUs baseline → burst 100 VUs for 30 s → back to 5 VUs
 *
 * Tests elasticity under sudden traffic bursts (e.g. a news mention or
 * scheduled notification email that sends all at once). Run manually
 * against staging only — never automated against production.
 */
import { THRESHOLDS } from "../lib/config.js";
import {
  runScenarioIteration,
  setupScenario,
  teardownScenario,
} from "../lib/workflow.js";

const MAX_VUS = 100;

export const options = {
  stages: [
    { duration: "1m", target: 5 }, // baseline
    { duration: "30s", target: MAX_VUS }, // spike
    { duration: "1m", target: 5 }, // recover
    { duration: "30s", target: 0 }, // ramp down
  ],
  setupTimeout: "5m",
  teardownTimeout: "5m",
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
