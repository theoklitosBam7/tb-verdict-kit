import { appendFileSync, renameSync, rmSync, statSync } from "node:fs";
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
    let size: number;
    try {
      size = statSync(file as string).size;
    } catch {
      return;
    }
    if (size + incoming <= maxBytes) return;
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
        appendFileSync(file, line, { mode: 0o600 });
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
