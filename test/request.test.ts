import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_MAX_CONCURRENCY, mapWithConcurrency, normalizeRequest } from "../src/request.ts";

test("normalizes a single task", () => {
  const request = normalizeRequest({ task: "  inspect auth  " });
  assert.deepEqual(request.tasks, [{ task: "inspect auth" }]);
  assert.equal(request.maxConcurrency, 1);
});

test("rejects ambiguous and oversized requests", () => {
  assert.throws(() => normalizeRequest({}), /exactly one/);
  assert.throws(() => normalizeRequest({ task: "a", tasks: [{ task: "b" }] }), /exactly one/);
  assert.throws(() => normalizeRequest({ tasks: Array.from({ length: 9 }, () => ({ task: "x" })) }), /at most 8/);
});

test("normalizes terminal mode and child labels", () => {
  const request = normalizeRequest({ task: "inspect", label: "Auth audit", mode: "terminal" });
  assert.equal(request.mode, "terminal");
  assert.equal(request.tasks[0].label, "Auth audit");
});

test("uses the documented default concurrency", () => {
  const request = normalizeRequest({ tasks: [{ task: "a" }, { task: "b" }, { task: "c" }, { task: "d" }, { task: "e" }] });
  assert.equal(request.maxConcurrency, DEFAULT_MAX_CONCURRENCY);
});

test("limits parallel work while retaining order", async () => {
  let active = 0;
  let maximum = 0;
  const result = await mapWithConcurrency([1, 2, 3, 4], 2, async (value) => {
    active++;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active--;
    return value * 2;
  });
  assert.deepEqual(result, [2, 4, 6, 8]);
  assert.equal(maximum, 2);
});
