import {
  appendFileSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  renameSync,
  rmSync,
} from "node:fs";
import type { TelemetryConfig } from "../config.js";
import type { TelemetryEvent } from "./events.js";

export type TelemetrySink = { enabled: boolean; emit(event: TelemetryEvent): void };

// Appends one JSON line per event to a local audit file that only its owner can read.
// Writes are synchronous so lines from concurrent decisions never interleave. A write
// failure is reported once on stderr and never changes a decision result.
export function createTelemetrySink(config: TelemetryConfig): TelemetrySink {
  const { file, maxBytes, maxFiles } = config;
  if (file === undefined) return { enabled: false, emit() {} };
  let reported = false;

  function rotate(incoming: number) {
    const stat = lstatSync(file as string, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile()) throw new Error("Not a regular file.");
    if (stat.size + incoming <= maxBytes) return;
    rmSync(`${file}.${maxFiles}`, { force: true });
    for (let index = maxFiles - 1; index >= 1; index--) {
      try {
        renameSync(`${file}.${index}`, `${file}.${index + 1}`);
      } catch {
        // A missing older file leaves a gap, which the next rotation fills.
      }
    }
    renameSync(file as string, `${file}.1`);
  }

  return {
    enabled: true,
    emit(event) {
      try {
        const line = JSON.stringify(event) + "\n";
        rotate(Buffer.byteLength(line));
        const { O_APPEND, O_CREAT, O_WRONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
        const fd = openSync(file, O_APPEND | O_CREAT | O_WRONLY | O_NOFOLLOW | O_NONBLOCK, 0o600);
        try {
          if (!fstatSync(fd).isFile()) throw new Error("Not a regular file.");
          appendFileSync(fd, line);
        } finally {
          closeSync(fd);
        }
      } catch {
        if (reported) return;
        reported = true;
        try {
          console.error("Decision telemetry could not write to DECISION_TELEMETRY_FILE.");
        } catch {
          // A diagnostic sink must not change the decision.
        }
      }
    },
  };
}
