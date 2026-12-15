import assert from "node:assert/strict";
import test from "node:test";

import { gate } from "../src/decision.js";
import { gateInputSchema } from "../src/schemas.js";
import type { JsonValue } from "../src/types.js";

void test("a gate without a policy returns review", () => {
  assert.equal(gate({ risk: { noul: 0 } }).action, "review");
});

void test("out-of-range and non-finite probabilities require review", () => {
  for (const invalid of [-0.1, 1.1, NaN, Infinity]) {
    assert.equal(
      gate({ risk: { noul: invalid } }, { noul: { risk: { block_above: 0.9 } } }).action,
      "review",
    );
    assert.equal(gate({ risk: { confidence: invalid } }, { min_confidence: 0.5 }).action, "review");
  }
});

void test("a valid block takes precedence over an unrelated invalid answer", () => {
  const result = gate(
    { risk: { noul: 0.8 }, confidenceCheck: { noul: -1 } },
    { noul: { risk: { block_above: 0.8 }, confidenceCheck: { review_above: 0.5 } } },
  );
  assert.equal(result.action, "block");
  assert.match(
    result.reasons.join("\n"),
    /confidenceCheck: required noul answer is missing or invalid/,
  );
});

void test("confidence-only policy requires at least one answer", () => {
  assert.equal(gate({}, { min_confidence: 0.5 }).action, "review");
});

void test("a policy with empty rule entries requires review", () => {
  const result = gate(
    { risk: { noul: 0 }, route: { choice: "routine" } },
    { noul: { risk: {} }, choice: { route: { block: [], review: [] } } },
  );
  assert.equal(result.action, "review");
});

void test("an unknown label requires review even when the choice policy only lists blocks", () => {
  assert.equal(
    gate({ route: { choice: "unknown" } }, { choice: { route: { block: ["dangerous"] } } }).action,
    "review",
  );
});

void test("valid probabilities at threshold boundaries retain their precedence", () => {
  assert.equal(gate({ risk: { confidence: 0 } }, { min_confidence: 0 }).action, "allow");
  assert.equal(
    gate({ risk: { noul: 0.5 } }, { noul: { risk: { review_above: 0.5, block_above: 1 } } }).action,
    "review",
  );
  assert.equal(
    gate({ risk: { noul: 1 } }, { noul: { risk: { review_above: 1, block_above: 1 } } }).action,
    "block",
  );
});

const invalidPolicies = [
  { noul: { risk: { review_above: 0.8, block_above: 0.5 } } },
  { choice: { route: { allow: ["unknown"], review: ["unknown"] } } },
  { noul: { risk: { review_above: 0.95, block_abvoe: 0.5 } } },
  { choice: { route: { allow: ["routine"], blok: ["dangerous"] } } },
  { min_confidence: 0.5, nouls: { risk: { block_above: 0.5 } } },
];

void test("the gate tool schema rejects invalid rules and unknown policy keys", () => {
  for (const policy of invalidPolicies) {
    assert.equal(gateInputSchema.safeParse({ answers: {}, policy }).success, false);
  }
});

void test("explicit answer types must match their rules without suppressing an unrelated block", () => {
  const policy = {
    noul: { risk: { block_above: 0.8 } },
    choice: { route: { block: ["dangerous"] } },
  };
  assert.equal(
    gate({ risk: { type: "choice", noul: 0.05 }, route: { choice: "dangerous" } }, policy).action,
    "block",
  );
  assert.equal(
    gate({ risk: { type: "choice", noul: 0.05 } }, { noul: policy.noul }).action,
    "review",
  );
  assert.equal(
    gate({ risk: { type: "choice", noul: 0.95 } }, { noul: policy.noul }).action,
    "review",
  );
  assert.equal(
    gate({ route: { type: "noul", choice: "dangerous" } }, { choice: policy.choice }).action,
    "review",
  );
});

void test("a directly supplied invalid policy requires review", () => {
  const result = gate(
    { risk: { noul: 0.1 } },
    { noul: { risk: { review_above: 0.8, block_above: 0.5 } } },
  );
  assert.equal(result.action, "review");
});

void test("incomplete answers pass input validation and receive review", () => {
  const answers = { risk: {} };
  const input = gateInputSchema.parse({
    answers,
    policy: { noul: { risk: { block_above: 0.9 } } },
  });
  assert.equal(gate(answers, input.policy).action, "review");
});

const laneRule = { choice: { lane: { allow: ["now", "next", "later"], min_margin: 0.3 } } };

void test("a choice margin rule reviews close answers and allows clear ones", () => {
  // Margins: 0.5 - 0.26 = 0.24 and 0.69 - 0.21 = 0.48.
  const close = { choice: "now", probabilities: { now: 0.5, next: 0.24, later: 0.26 } };
  const clear = { choice: "later", probabilities: { now: 0.1, next: 0.21, later: 0.69 } };

  const reviewed = gate({ lane: close }, laneRule);
  assert.equal(reviewed.action, "review");
  assert.match(reviewed.reasons.join("\n"), /lane: margin .* is below 0\.3/);
  assert.deepEqual(gate({ lane: clear }, laneRule), { action: "allow", reasons: [] });
});

void test("a choice margin rule reviews answers without a complete distribution", () => {
  const incomplete: JsonValue[] = [
    { choice: "now" },
    // Missing "later" (0.4) would hide that the real margin is only 0.1.
    { choice: "now", probabilities: { now: 0.5, next: 0.1 } },
    // The chosen label must be the most likely one.
    { choice: "next", probabilities: { now: 0.7, next: 0.2, later: 0.1 } },
    { choice: "now", probabilities: { now: 1 } },
  ];
  for (const lane of incomplete) {
    const result = gate({ lane }, laneRule);
    assert.equal(result.action, "review");
    assert.match(
      result.reasons.join("\n"),
      /lane: probabilities are missing, incomplete, or do not favor the choice/,
    );
  }
});

void test("a margin-only choice rule checks the margin and not the label", () => {
  const rule = { choice: { lane: { min_margin: 0.3 } } };
  const clear = { choice: "someday", probabilities: { someday: 0.8, never: 0.2 } };
  assert.equal(gate({ lane: clear }, rule).action, "allow");
  // A blocked label still wins over a clear margin.
  const blocked = { choice: { lane: { block: ["someday"], min_margin: 0.3 } } };
  assert.equal(gate({ lane: clear }, blocked).action, "block");
  // Empty review and block lists add no label rule, as for policies without a margin.
  const empty = { choice: { lane: { review: [], block: [], min_margin: 0.3 } } };
  assert.equal(gate({ lane: clear }, empty).action, "allow");
});

void test("a choice margin rule allows a margin equal to the minimum, like a cascade stage", () => {
  // 0.6 - 0.3 is exactly 0.3 in floating point.
  const atMinimum = { choice: "now", probabilities: { now: 0.6, next: 0.3, later: 0.1 } };
  assert.equal(gate({ lane: atMinimum }, laneRule).action, "allow");
});

void test("a choice margin rule accepts rounding within tolerance and rejects larger gaps", () => {
  // Three labels rounded to four decimals may sum to 1 ± 0.00015.
  const rounded = { choice: "now", probabilities: { now: 0.6667, next: 0.1667, later: 0.1667 } };
  assert.equal(gate({ lane: rounded }, laneRule).action, "allow");
  const tooLarge = { choice: "now", probabilities: { now: 0.67, next: 0.17, later: 0.17 } };
  assert.equal(gate({ lane: tooLarge }, laneRule).action, "review");
});
