import assert from "node:assert/strict";
import test from "node:test";

import { gate } from "../src/decision.js";
import { gateInputSchema } from "../src/schemas.js";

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
