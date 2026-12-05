import assert from "node:assert/strict";
import test from "node:test";
import { platformForStatus } from "./model.ts";
import { supportsUpdates } from "./updates.ts";

test("host platform decides update availability even when initial status failed", () => {
  const failedStatus = null;
  assert.equal(supportsUpdates(platformForStatus(undefined, failedStatus)), false);
  assert.equal(supportsUpdates(platformForStatus("linux", failedStatus)), false);
  assert.equal(supportsUpdates(platformForStatus("macos", failedStatus)), true);
  assert.equal(supportsUpdates(platformForStatus("windows", failedStatus)), true);
});
