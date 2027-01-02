const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const root = fs.mkdtempSync(
  path.join(require("node:os").tmpdir(), "receipt-scan-"),
);
for (const key of Object.keys(process.env))
  if (key.startsWith("PROMETHEUS_")) delete process.env[key];
for (const key of [
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "PROMETHEUS_DATA_DIR",
  "PROMETHEUS_APP_DATA_DIR",
  "PROMETHEUS_WORKSPACE_DIR",
])
  process.env[key] = root;
process.env.PROMETHEUS_CONFIG_PATH = path.join(root, "config.json");
try {
  const config = require("../src/config/config.ts").getConfig();
  config.getConfigDir = config.getWorkspacePath = () => root;
  const runner = require("../src/gateway/tasks/task-runner.ts");
  const store = require("../src/gateway/tasks/background-execution-store.ts");
  const record = {
    id: "bg_test-0",
    state: "completed",
    prompt: "fixture",
    startedAt: Date.now(),
    workDir: root,
    timeoutMs: 10000,
    joinPolicy: "wait_all",
    toolCategories: [],
    outstandingTools: [],
    spawnerSessionId: "owner",
    continuationHistory: [{ role: "assistant", content: "x".repeat(420000) }],
  };
  for (let i = 0; i < 70; i++)
    store.saveBackgroundExecution({ ...record, id: "bg_test-" + i });
  const original = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function (file, ...args) {
    if (
      typeof file === "string" &&
      path.dirname(file) === path.join(root, "background-executions")
    )
      reads++;
    return original.call(this, file, ...args);
  };
  for (let i = 0; i < 3; i++) {
    reads = 0;
    const start = performance.now();
    assert.deepEqual(runner.listActiveBackgroundIdsForSession("owner"), []);
    console.log({ reads, ms: Math.round(performance.now() - start) });
  }
  assert.equal(reads, 0);
  store.saveBackgroundExecution({ ...record, state: "in_progress" });
  assert.deepEqual(runner.listActiveBackgroundIdsForSession("owner"), [
    record.id,
  ]);
  store.saveBackgroundExecution({
    ...record,
    workerStopRequested: true,
    workerStoppedAt: Date.now(),
  });
  assert.deepEqual(runner.listStoppableBackgroundIdsForSession("owner"), [
    record.id,
  ]);
  store.vetoBackgroundRestart(record.id);
  assert.deepEqual(runner.listStoppableBackgroundIdsForSession("owner"), []);
  assert.equal(
    store.readBackgroundExecution(record.id).record.continuationHistory[0]
      .content.length,
    420000,
  );
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
process.exit(process.exitCode || 0);
