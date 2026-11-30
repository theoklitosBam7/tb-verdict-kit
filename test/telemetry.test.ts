import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readTelemetryConfig } from "../src/config.js";
import { toolEvent } from "../src/telemetry/events.js";
import { createTelemetrySink } from "../src/telemetry/sink.js";

void test("events keep bounded identifiers and drop free text, secrets and long lists", () => {
  const event = toolEvent(
    "decision_decide",
    {
      structuredContent: {
        provider: "ollama",
        model: "token=abc123",
        reasonCode: "The model said: delete everything",
        action: "maybe",
        template: { id: "engineering.task-route", version: 1 },
        profile: { id: "x", version: 0 },
      },
      _meta: {
        "decision-models/routing": {
          attempts: Array.from({ length: 12 }, () => ({
            provider: "ollama",
            model: "d3:4b",
            outcome: "transport",
          })),
        },
      },
    },
    12.6,
    { errorCode: "Some arbitrary message" },
  );
  assert.equal(event.provider, "ollama");
  assert.equal(event.model, undefined);
  assert.equal(event.reasonCode, undefined);
  assert.equal(event.action, undefined);
  assert.equal(event.profile, undefined);
  assert.deepEqual(event.template, { id: "engineering.task-route", version: 1 });
  assert.equal((event.attempts as unknown[]).length, 8);
  assert.equal(event.errorCode, "internal");
  assert.equal(event.latencyMs, 13);
});

void test("the audit file rotates at its size limit and keeps a bounded number of files", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "decision-telemetry-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "audit.jsonl");
  const sink = createTelemetrySink({ file, maxBytes: 100, maxFiles: 2 });
  for (let index = 0; index < 10; index++) sink.emit({ index, padding: "x".repeat(40) });
  const lines = (path: string) => readFileSync(path, "utf8").trim().split("\n");
  assert.deepEqual(
    lines(file).map((line) => JSON.parse(line).index),
    [9],
  );
  assert.deepEqual(
    lines(`${file}.1`).map((line) => JSON.parse(line).index),
    [8],
  );
  assert.deepEqual(
    lines(`${file}.2`).map((line) => JSON.parse(line).index),
    [7],
  );
  assert.equal(existsSync(`${file}.3`), false);
});

void test("an unavailable audit file does not throw and is reported once on stderr", (t) => {
  const messages: unknown[] = [];
  t.mock.method(console, "error", (message: unknown) => messages.push(message));
  const sink = createTelemetrySink({
    file: join(tmpdir(), "missing-decision-telemetry-dir", "nested", "audit.jsonl"),
    maxBytes: 65_536,
    maxFiles: 1,
  });
  assert.doesNotThrow(() => {
    sink.emit({ event: "one" });
    sink.emit({ event: "two" });
  });
  assert.equal(messages.length, 1);
});

void test("telemetry is off by default and needs an absolute path", () => {
  assert.equal(createTelemetrySink(readTelemetryConfig({})).enabled, false);
  assert.throws(() => readTelemetryConfig({ DECISION_TELEMETRY_FILE: "audit.jsonl" }), {
    message: "DECISION_TELEMETRY_FILE must be an absolute path.",
  });
});

void test("telemetry rejects devices and refuses a symlink created after configuration", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "decision-telemetry-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  t.mock.method(console, "error", () => undefined);
  const target = join(directory, "target");
  const file = join(directory, "audit.jsonl");
  const config = readTelemetryConfig({ DECISION_TELEMETRY_FILE: file });
  writeFileSync(target, "unchanged");
  symlinkSync(target, file);
  createTelemetrySink(config).emit({ event: "must not write" });
  assert.equal(readFileSync(target, "utf8"), "unchanged");
  for (const path of [file, "/dev/stdout", "/dev/null", directory]) {
    assert.throws(() => readTelemetryConfig({ DECISION_TELEMETRY_FILE: path }), /regular file/);
  }
});

void test("events keep every supported provider ID", () => {
  for (const provider of ["ollama", "typesafe", "opencode-go"]) {
    const event = toolEvent("decision_decide", { structuredContent: { provider } }, 1);
    assert.equal(event.provider, provider);
  }
});
