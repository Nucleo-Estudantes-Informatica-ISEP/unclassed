/**
 * Smoke test — 1 VU, 30 s
 *
 * Validates authentication, critical read endpoints, paced swap-request
 * creation/cleanup and API integrity invariants on a live server. Intended to
 * run automatically after every staging deploy (see .github/workflows/k6-smoke.yml).
 */
import { THRESHOLDS } from "../lib/config.js";
import {
  runScenarioIteration,
  setupScenario,
  teardownScenario,
} from "../lib/workflow.js";

export const options = {
  vus: 1,
  duration: "30s",
  setupTimeout: "1m",
  teardownTimeout: "1m",
  thresholds: THRESHOLDS,
};

export function setup() {
  return setupScenario(1);
}

export default function run(data) {
  runScenarioIteration(data);
}

export function teardown(data) {
  teardownScenario(data);
}
