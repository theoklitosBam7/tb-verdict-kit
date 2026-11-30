import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { DecisionError } from "../src/errors.js";
import { DecisionProviderError } from "../src/http.js";
import { loadPolicyProfile } from "../src/policy/registry.js";
import { createProviderRegistry } from "../src/providers/index.js";
import {
  createConsensusRegistry,
  evaluateConsensusActionPolicy,
  loadConsensusRegistry,
  runConsensus,
} from "../src/routing/consensus.js";
import { loadTemplateRegistry } from "../src/templates/registry.js";
import type { DecisionAnswer, DecisionProvider, DecisionRequest } from "../src/types.js";

const templates = loadTemplateRegistry();
const policy = loadPolicyProfile("engineering-default@1", templates);
const base = {
  id: "fixture.consensus",
  version: 1,
  members: [
    { provider: "ollama", model: "one" },
    { provider: "ollama", model: "two" },
    { provider: "ollama", model: "three" },
  ],
  quorum: 2,
  max_calls: 3,
  agreement: "unanimous",
  noul_threshold: 0.5,
  score_tolerance: 0.5,
  allow_non_local: false,
};
const routeProfile = { ...base, template: { id: "engineering.task-route", version: 1 } };
const riskProfile = { ...base, template: { id: "engineering.action-risk", version: 1 } };

type Reply = Record<string, DecisionAnswer> | Error;

function setup(
  t: TestContext,
  replies: Record<string, Reply>,
  env: NodeJS.ProcessEnv = {},
  profiles: object[] = [routeProfile, { ...riskProfile, id: "fixture.risk" }],
) {
  t.mock.method(performance, "now", () => 0);
  const calls: DecisionRequest[] = [];
  const provider: DecisionProvider = {
    id: "ollama",
    description: "fixture",
    timeoutMs: 10_000,
    available: async () => ({ ok: true }),
    async decide(request) {
      calls.push(request);
      const reply = replies[String(request.model)];
      if (reply instanceof Error) throw reply;
      return { provider: "ollama", model: request.model, answers: reply ?? {} };
    },
  };
  const registry = {
    ...createProviderRegistry({
      OLLAMA_DECISION_MODEL: "one",
      OLLAMA_ALLOWED_MODELS: "one,two,three",
      ...env,
    }),
    getProvider: () => provider,
  };
  const consensus = createConsensusRegistry(profiles, templates);
  return {
    calls,
    models: () =>
      calls.map((call) => String(call.model)).sort((left, right) => left.localeCompare(right)),
    route: (signal?: AbortSignal) =>
      runConsensus(consensus.get({ id: "fixture.consensus", version: 1 }), state, registry, {
        signal,
      }),
    policy: (command: string) =>
      evaluateConsensusActionPolicy(
        { toolName: "Bash", toolInput: { command }, scope: "all" },
        registry,
        policy,
        consensus.get({ id: "fixture.risk", version: 1 }),
      ),
  };
}

const state = { task: "private task text" };
const route = (choice: string): Record<string, DecisionAnswer> => ({
  route: { type: "choice", choice },
});
const risk = (
  choice: "routine" | "review" | "block",
  destructive = 0,
): Record<string, DecisionAnswer> => ({
  risk: { type: "choice", choice },
  destructive: { type: "noul", noul: destructive },
  production: { type: "noul", noul: 0 },
  irreversible: { type: "noul", noul: 0 },
  sensitive: { type: "noul", noul: 0 },
});
const busy = () => new DecisionProviderError("http", "busy", "ollama", 503);

void test("identical answers reach quorum and return the first member's result", async (t) => {
  const { route: run, models } = setup(t, {
    one: route("implement"),
    two: route("implement"),
    three: route("implement"),
  });
  const outcome = await run();
  assert.equal(outcome.status, "agreed");
  assert.equal(outcome.result?.model, "one");
  assert.deepEqual(outcome.members, [
    { provider: "ollama", model: "one", outcome: "ok", answers: { route: "implement" } },
    { provider: "ollama", model: "two", outcome: "ok", answers: { route: "implement" } },
    { provider: "ollama", model: "three", outcome: "ok", answers: { route: "implement" } },
  ]);
  assert.deepEqual(models(), ["one", "three", "two"]);
  assert.doesNotMatch(JSON.stringify(outcome.members), /private task text/);
});

void test("disagreement and missing quorum return no result", async (t) => {
  const split = setup(t, { one: route("implement"), two: route("design"), three: busy() }, {}, [
    { ...routeProfile, quorum: 3 },
  ]);
  const disagreed = await split.route();
  assert.equal(disagreed.status, "disagreed");
  assert.equal(disagreed.result, undefined);
  assert.equal(disagreed.members[2].outcome, "http");

  const failed = setup(t, { one: route("implement"), two: busy(), three: busy() });
  const missing = await failed.route();
  assert.equal(missing.status, "no_quorum");
  assert.equal(missing.result, undefined);
});

void test("noul agreement uses the threshold side and score agreement uses the tolerance", async (t) => {
  const profile = (template: string) => ({
    ...base,
    template: { id: template, version: 1 },
    members: base.members.slice(0, 2),
    max_calls: 2,
  });
  const noul = (value: number) => ({ sensitive: { type: "noul", noul: value } as DecisionAnswer });
  const score = (value: number) => ({ risk: { type: "score", score: value } as DecisionAnswer });
  const cases: Array<[string, Reply, Reply, string]> = [
    ["engineering.security-sensitivity", noul(0.9), noul(0.6), "agreed"],
    ["engineering.security-sensitivity", noul(0.5), noul(0.49), "disagreed"],
    ["engineering.pr-risk", score(1.2), score(1.7), "agreed"],
    ["engineering.pr-risk", score(1.2), score(1.71), "disagreed"],
  ];
  for (const [template, one, two, expected] of cases) {
    const { route: run } = setup(t, { one, two }, {}, [profile(template)]);
    assert.equal((await run()).status, expected, `${template} ${JSON.stringify([one, two])}`);
  }
});

void test("every question must agree when a template has several question types", async (t) => {
  const { route: decide } = setup(
    t,
    { one: risk("routine", 0.2), two: risk("routine", 0.8), three: risk("routine", 0.2) },
    {},
    [{ ...riskProfile, id: "fixture.consensus" }],
  );
  const outcome = await decide();
  assert.equal(outcome.status, "disagreed");
  assert.deepEqual(outcome.members[1].answers, {
    risk: "routine",
    destructive: true,
    production: false,
    irreversible: false,
    sensitive: false,
  });
});

void test("max_calls limits members, and disallowed members fail before inference", async (t) => {
  const limited = setup(t, { one: route("explain"), two: route("explain") }, {}, [
    { ...routeProfile, max_calls: 2 },
  ]);
  const outcome = await limited.route();
  assert.equal(outcome.status, "agreed");
  assert.deepEqual(limited.models(), ["one", "two"]);
  assert.equal(outcome.members[2].outcome, "budget");

  for (const env of [
    { OLLAMA_ALLOWED_MODELS: "one,two" },
    { OLLAMA_BASE_URL: "https://ollama.example.invalid" },
  ]) {
    const denied = setup(t, { one: route("explain") }, env);
    await assert.rejects(denied.route(), { code: "configuration" }, JSON.stringify(env));
    assert.equal(denied.calls.length, 0);
  }
});

void test("cancellation stops consensus and a timed-out member counts as missing", async (t) => {
  const controller = new AbortController();
  controller.abort();
  const cancelled = setup(t, {
    one: new DecisionError("cancelled", "Decision request was cancelled."),
  });
  await assert.rejects(cancelled.route(controller.signal), { code: "cancelled" });

  const slow = setup(t, {
    one: route("explain"),
    two: route("explain"),
    three: new DecisionError("timeout", "Decision request timed out."),
  });
  const outcome = await slow.route();
  assert.equal(outcome.status, "agreed");
  assert.equal(outcome.members[2].outcome, "timeout");
});

void test("action consensus keeps any valid block and reviews disagreement or missing quorum", async (t) => {
  const cases: Array<[Record<string, Reply>, string, string]> = [
    [
      { one: risk("routine"), two: risk("routine"), three: risk("routine") },
      "allow",
      "consensus_allow",
    ],
    [
      {
        one: risk("routine"),
        two: risk("block"),
        three: new DecisionError("invalid_request", "Too large"),
      },
      "block",
      "consensus_block",
    ],
    [
      { one: risk("routine"), two: risk("review"), three: risk("routine") },
      "review",
      "consensus_disagreement",
    ],
    [
      { one: risk("review"), two: risk("review"), three: risk("review") },
      "review",
      "consensus_review",
    ],
    [{ one: risk("routine"), two: busy(), three: busy() }, "review", "consensus_no_quorum"],
    [{ one: risk("routine"), two: risk("routine"), three: busy() }, "review", "consensus_review"],
    [
      { one: risk("routine", 0.9), two: risk("routine"), three: risk("routine") },
      "review",
      "consensus_disagreement",
    ],
  ];
  for (const [replies, action, reasonCode] of cases) {
    const result = await setup(t, replies).policy("project-task");
    assert.equal(result.action, action, JSON.stringify(replies));
    assert.equal(result.reasonCode, reasonCode, JSON.stringify(replies));
    assert.equal(result.members.length, 3);
  }
});

void test("action consensus never turns a failure into an allow", async (t) => {
  const result = await setup(t, { one: busy(), two: busy(), three: busy() }).policy("project-task");
  assert.equal(result.status, "evaluated");
  assert.equal(result.action, "review");
  assert.deepEqual(
    result.members.map((member) => member.status),
    ["failed", "failed", "failed"],
  );
});

void test("action consensus skips out-of-scope actions without inference", async (t) => {
  const run = setup(t, { one: risk("block") });
  const profileless = await evaluateConsensusActionPolicy(
    { toolName: "Bash", toolInput: { command: "git status" } },
    createProviderRegistry({
      OLLAMA_DECISION_MODEL: "one",
      OLLAMA_ALLOWED_MODELS: "one,two,three",
    }),
    policy,
    createConsensusRegistry([{ ...riskProfile, id: "fixture.risk" }], templates).get({
      id: "fixture.risk",
      version: 1,
    }),
  );
  assert.equal(profileless.status, "skipped");
  assert.equal(profileless.action, "allow");
  assert.equal(profileless.reasonCode, "out_of_scope");
  assert.deepEqual(profileless.members, []);
  assert.equal(run.calls.length, 0);
});

void test("action consensus needs the policy's template", async (t) => {
  const { policy: run } = setup(t, {}, {}, [{ ...routeProfile, id: "fixture.risk" }]);
  await assert.rejects(run("project-task"), { code: "configuration" });
});

void test("consensus definitions are validated against templates and limits", () => {
  for (const invalid of [
    { ...routeProfile, template: { id: "engineering.unknown", version: 1 } },
    { ...routeProfile, members: [base.members[0]] },
    { ...routeProfile, members: [base.members[0], base.members[0]] },
    { ...routeProfile, quorum: 1 },
    { ...routeProfile, quorum: 4 },
    { ...routeProfile, max_calls: 1 },
    { ...routeProfile, max_calls: 4 },
    { ...routeProfile, agreement: "majority" },
    { ...routeProfile, noul_threshold: 1.5 },
    { ...routeProfile, score_tolerance: -1 },
  ]) {
    assert.throws(() => createConsensusRegistry([invalid], templates), { code: "configuration" });
  }
  assert.throws(
    () => createConsensusRegistry([routeProfile, routeProfile], templates),
    /Duplicate/,
  );
  assert.doesNotThrow(() => loadConsensusRegistry(templates));
});
