# Verdict Kit

An MCP server, SDK, and CLI for classifier and decision models. The npm package is [`@theoklitosbam7/verdict-kit`](https://www.npmjs.com/package/@theoklitosbam7/verdict-kit), and the CLI command is `verdict`. MCP hosts see the server as `decision-models`.

All three interfaces share one provider-neutral decision engine. See [Choose MCP, SDK, or CLI](#choose-mcp-sdk-or-cli).

The [evaluation page](https://theoklitosbam7.github.io/tb-verdict-kit/) shows how the evaluated models answered each development record. You can judge the action-policy records yourself and compare your answers with theirs.

The server exposes the same MCP tools across providers. Set a default with `DECISION_PROVIDER`. Per-call provider overrides are accepted only for providers listed in `DECISION_ALLOWED_PROVIDERS`; when that variable is omitted, only the default provider is allowed. An explicitly empty list prevents startup.

## Built-in providers

- **Ollama** (`ollama`) uses System One decision models through `POST /v1/systemone`.
- **TypeSafe AI** (`typesafe`) uses the official hosted Jev API at `https://api.typesafe.ai/v1/systemone`.
- **OpenCode Go** (`opencode-go`) uses the hosted decision models of an OpenCode Go subscription, such as Jev, at `https://opencode.ai/inference/go/systemone/v1/systemone`. See [OpenCode Go setup](#opencode-go-setup).

To add a provider, see [Add another provider](#add-another-provider).

## MCP tools

- `decision_decide` evaluates named choice, `noul`, or score questions in one request.
- `decision_classify` selects one label.
- `decision_boolean` makes a yes/no judgement with a `noul` question.
- `decision_score` places state on an ordered rubric.
- `decision_batch` runs the same questions across several states.
- `decision_gate` applies a local advisory `allow | review | block` policy to caller-supplied answers without another model call. Missing or invalid required answers, unknown choice labels, and policies with no effective rules require `review`. A choice rule can set `min_margin`, the smallest gap between the two most likely labels. An answer requires `review` when its margin is below `min_margin`, or when its `probabilities` have fewer than two labels, do not sum to 1 within rounding tolerance, or do not give the chosen label the highest probability. A margin equal to `min_margin` passes, as in a cascade stage. A rule with only `min_margin` accepts any label in `decision_gate` and the SDK, but a policy profile rule must still name labels. Use `min_margin` rather than `min_confidence` when the provider returns probabilities, because `min_confidence` reads the provider's own `confidence` field. A valid `block` takes precedence. Invalid policy rules, such as reversed thresholds or overlapping choice lists, return an MCP input error. Keep native host permissions enabled.
- `decision_action_policy` evaluates a proposed engineering tool call, skips routine actions in the default `consequential` scope, and combines model answers with a versioned advisory `allow | review | block` policy. It can emit Codex or Claude Code `PreToolUse` hook output directly.
- `decision_providers` lists providers and reports whether each provider and its approved models are ready. See [Provider readiness](#provider-readiness).
- `decision_templates` lists installed template versions and their resource URIs.
- `decision_profiles` lists the installed policy, cascade, and consensus profiles with their exact versions, their templates, and whether each one is bundled or external. See [External policy and routing profiles](#external-policy-and-routing-profiles).
- `decision_validate` checks state against a template version locally.
- `decision_run` evaluates state using the questions from a specific template version.
- `decision_cascade` runs a trusted cascade profile. A small model answers first, and an uncertain answer goes to a larger model. It returns `accepted` with a result or `abstained`. See [Confidence cascades](#confidence-cascades).
- `decision_consensus` runs a trusted consensus profile. Several approved models answer the same template, and the tool returns a result only when every answering model agrees. It returns `agreed`, `disagreed`, or `no_quorum`. See [Multi-model consensus](#multi-model-consensus).

Model-facing tools accept optional `provider` and `model` parameters. Set `DECISION_ALLOWED_PROVIDERS` to a comma-separated allowlist when per-call provider switching is required.

Successful MCP calls return `structuredContent` and the existing JSON text. For `decision_batch`, `structuredContent` is an object with a `results` array. The JSON text remains an array. The Codex hook still receives its existing JSON shape.

## Use cases

Use this server when an MCP host or coding agent needs a structured decision rather than an open-ended text response:

- **Route incoming requests:** Use `decision_classify` to assign support tickets, tasks, or messages to one of several labels.
- **Choose a workflow:** Use `decision_decide` to evaluate named questions about a task, such as whether to handle it directly or send it for review.
- **Score options:** Use `decision_score` to rate a state against an ordered rubric, such as task complexity or urgency.
- **Evaluate items in a batch:** Use `decision_batch` to apply the same questions across multiple states.
- **Review proposed tool calls:** Use `decision_action_policy` to assess consequential coding-agent actions and return an advisory `allow`, `review`, or `block` result. The included Codex and Pi integrations show how to use it in agent workflows.
- **Apply a local decision policy:** Use `decision_gate` to combine caller-supplied answers into an advisory `allow`, `review`, or `block` result without another model call.

Policy outputs are advisory, not an authorization boundary. Keep your MCP host's native permissions, confirmation steps, and sandbox controls enabled.

### Choose MCP, SDK, or CLI

The MCP server, the [SDK, and the CLI](#sdk-and-cli) run the same decision engine. They read the same environment variables, templates, policy profiles, and routing profiles, and they return the same decision for the same input. Choose by who starts the decision.

| Who starts the decision                         | Use                                                               |
| ----------------------------------------------- | ----------------------------------------------------------------- |
| An AI agent, while it works                     | MCP server                                                        |
| An agent host hook that checks tool calls       | MCP (Codex, Claude Code) or SDK (Pi and other in-process plugins) |
| Your Node.js service or bot                     | SDK                                                               |
| A script, CI job, git hook, or another language | CLI                                                               |
| A person who wants to try a template or model   | CLI                                                               |

- **MCP server.** An agent host such as Codex, Claude Code, or Pi lists the tools, and the model calls them when it needs a decision, for example to route a task or to check a tool call. It needs no code. The model decides when to call, so use the SDK or the CLI when your code must get a decision at a fixed point.
- **SDK.** A Node.js program imports `createDecisionEngine` and calls it directly, with no extra process. Use it in a service or bot, such as a ticket router or a PR risk bot, when you want typed results, `DecisionError` codes, cancellation with `signal`, or your own provider registry in tests. The Pi extension uses the SDK because a Pi `tool_call` handler cannot make a nested MCP call.
- **CLI.** A shell, script, or program in any language sends JSON and gets JSON and an exit code. Use it in CI and git hooks: `validate` exits 5 when the state does not match the template, so a step fails without parsing the output. Each call starts a new process and loads the settings again, so use the SDK or a running MCP server for many decisions per second.

For example, a team runs Codex with the MCP server for action-policy checks and task routing. Its GitHub bot uses the SDK to score the risk of each pull request, and CI runs the CLI `validate` command on new template states.

## Requirements

- [Node.js](https://nodejs.org) 24 or later (`engines` in `package.json`). CI tests the package with Node.js 24 and the development version pinned in `.node-version` on Linux, and with Node.js 24 on macOS. Windows is tested, not supported. See [operating systems](docs/compatibility.md#operating-systems).
- To build from source: [pnpm](https://pnpm.io) (pinned in `packageManager` in `package.json`)
- For Ollama: Ollama and a decision model
- For official TypeSafe AI: a `TYPESAFE_API_KEY`
- For OpenCode Go: an `OPENCODE_GO_API_KEY` from an account with a Go subscription

## Install

### From npm

Install the package in your project to use the SDK, or globally to get the `verdict` command:

```bash
npm install @theoklitosbam7/verdict-kit
# or
npm install --global @theoklitosbam7/verdict-kit
```

Versions published by the release workflow have an npm provenance statement that links them to the workflow run.

### From a package tarball

To test unreleased changes, create a tarball in a clone of this repository. `pnpm pack` builds the package first.

```bash
pnpm install --frozen-lockfile
pnpm pack
```

This writes `theoklitosbam7-verdict-kit-<version>.tgz`. Install it the same way as the npm package:

```bash
npm install /absolute/path/to/theoklitosbam7-verdict-kit-<version>.tgz
# or
npm install --global /absolute/path/to/theoklitosbam7-verdict-kit-<version>.tgz
```

The package contains the compiled code, the type declarations, and the bundled templates, policy profiles, and routing profiles. `pnpm run package:check` packs the package, installs it in a clean temporary project, and checks the SDK, the CLI, and the MCP server.

### From source

From the repository root, install dependencies and build the server:

```bash
pnpm install --frozen-lockfile
pnpm run build
```

The optional `inspect` script needs a newer Node.js release than the supported range; use the version pinned in `.node-version`.

The server reads environment variables from its process. It does not load `.env` itself. Set variables in your shell, MCP host, or process manager. In an MCP host config, you can also ask Node.js to load a local `.env` file with `--env-file`. See `.env.example` for the supported settings.

The server validates provider configuration at startup. Restart the MCP connection after changing settings. Include the default provider in `DECISION_ALLOWED_PROVIDERS` when you set that list. Set `OLLAMA_ALLOWED_MODELS`, `TYPESAFE_ALLOWED_MODELS`, or `OPENCODE_GO_ALLOWED_MODELS` to a comma-separated list of approved model names. Each list applies to both the provider's default model and per-call overrides. Model names must be nonblank, at most 256 characters, and free of surrounding whitespace and control characters. Omit the model setting to use the built-in default.

Action policy has a 25-second inference budget by default. Set `DECISION_ACTION_POLICY_TIMEOUT_MS` to adjust it. For a host hook, set this budget below the host's timeout. Set `DECISION_ACTION_POLICY_FAILURE_MODE` in the host or MCP server environment to choose `native` (the default), `review`, or `block` for failures the running integration can handle. See the [Codex guide](integrations/codex/README.md), [Claude Code guide](integrations/claude-code/README.md), [Pi guide](integrations/pi/README.md) and [compatibility matrix](docs/compatibility.md) for host behavior.

The normal `decision_action_policy` result reports `status` as `evaluated`, `skipped`, or `failed`. It includes the applied profile ID and version in `profile` and a stable `reasonCode`. Codex and Claude Code hook results carry `profile` and `reasonCode` in MCP metadata under `decision-models/policy`. In enforce mode, a hook result for invalid tool input carries no metadata. In observe mode it carries the observation event. A skipped result with `local_context_required` requires review. In `native` mode, a full-context inference failure defers to host permissions unless the provider returned an invalid response. Invalid responses and reduced-context failures require review. A stricter profile or failure setting can require a block.

Set `DECISION_ACTION_POLICY_SCOPE=strict` in the Codex MCP server or Pi process environment to evaluate unknown actions within the host integration’s coverage. Direct MCP callers can pass `scope: "strict"` or `scope: "all"`.

For action policy, full tool input requires a loopback Ollama endpoint and a model listed in `OLLAMA_ALLOWED_MODELS` as local. Non-local and unverified targets receive only fixed categories for supported sensitive edits, with an approved model name and fixed policy questions. Actions that need full context or contain recognizable secrets return review before inference when the target cannot receive raw input. The other decision tools take the state supplied by their caller.

## Action policy profiles

Set `DECISION_POLICY_PROFILE` in the MCP server or Pi environment and restart the host connection. The value includes the exact version.

- `engineering-default@1` uses the existing engineering thresholds, consequential scope, and native failure mode. It reviews quoted SQL writes such as `UPDATE … SET` and `INSERT INTO`, and tools named for mutating operations such as `execute_query`. It allows approved local inference or reduced context for eligible non-local calls. Target resolution and configuration failures require review in native mode.
- `engineering-strict@1` uses strict scope, lower review thresholds, and approved local Ollama only. It blocks provider failures the running integration can handle.

A requested scope or the existing failure-mode setting can strengthen the selected profile. Provider selection must satisfy both the profile and the server allowlist. If an action needs an approved local model or requests a provider outside the profile, the tool returns review before inference. `decision_gate` continues to use its caller-supplied rules.

An invalid selection prevents the MCP server from starting. Pi blocks intercepted calls when it cannot apply a configured profile. Codex uses its native permissions if it cannot reach the policy server. See the [profile definitions](policies) for the exact rules.

## Policy observation mode

Set `DECISION_ACTION_POLICY_MODE` in the Codex MCP server or Pi process environment and restart the connection. The mode controls the host integration. The policy profile and scope still determine which actions to evaluate.

- `enforce` (default) uses the existing host review and denial behavior.
- `observe` evaluates policy and leaves approval and execution to the host. It writes one JSON event to stderr for each policy check.
- `disabled` skips hook inference. Explicit MCP calls that request a normal policy result remain available.

An observation reports `would_allow`, `would_review`, or `would_block` with an `evaluated`, `skipped`, or `failed` status. It includes the profile version and approved provider or model identity when known. A consensus observation includes the consensus ID and version and the provider and model of each evaluated member, up to four. The event omits action input, answers, and free-form reasons. It describes the policy outcome before the host decides what to do. Codex MCP hook results also carry the event in `decision-models/policy` metadata.

## Batch limits and partial results

Structured decision state and question definitions reject `__proto__` keys and allow up to 64 nested object or array levels.

`decision_batch` accepts 1–20 states and a concurrency of 1–8. The default concurrency is 4. Each server process shares eight active inference slots and 32 waiting slots per provider across decision tools. A full queue returns `overload`. Queue time counts toward the provider timeout, and all items in a batch share the same deadline.

The default `failure_mode: "fail_fast"` preserves the existing result array and returns a tool error on the first failure. Set `failure_mode: "partial"` to get one result per input in order. Each result has a zero-based `index` and either `status: "ok"` with a `result` or `status: "error"` with a stable `code`. For example, an item that could not enter a full queue returns `{"index":2,"status":"error","code":"overload"}`.

Successful result data is limited to 1 MiB per item and 4 MiB per batch, measured as compact JSON before the result envelope. In partial mode, the server applies the aggregate limit in input order and reports `output_limit` for items that exceed the available space.

## Decision cache

Caching is off by default. Set `DECISION_CACHE_TTL_MS` to a value from 1 to 300000 and restart the MCP connection to reuse identical results from `decision_decide`, `decision_classify`, `decision_boolean`, `decision_score`, and `decision_run`. `DECISION_CACHE_MAX_ENTRIES` limits the number of entries. The default is 256, and the maximum is 10000. The server also limits cached result data to 8 MiB.

- A request matches an entry only when it has the same planned targets (including any fallback), template version, state, and questions. The order of keys in state objects does not matter. The order of questions, criteria, and arrays does.
- Concurrent identical requests share one inference. When one caller cancels, the inference continues for the others. It stops when all callers cancel.
- The cache stores only successful, validated results. Errors are not cached. The cache stores a SHA-256 key, not the raw request.
- Requests with recognizable secrets in state or questions bypass the cache. Responses with recognizable secrets are not stored. `decision_action_policy`, `decision_batch`, and evaluation runs do not use the cache.
- Each server connection has its own cache, held in memory only. Entries expire after the TTL. The server does not yet know model revisions, so the TTL is limited to five minutes. After you replace a model with the same name, restart the connection.

When caching is enabled, results include `{"status":"hit" | "miss" | "shared" | "bypass"}` in MCP metadata under `decision-models/cache`. The structured result and JSON text are unchanged.

## Retries and fallback

Routing is fixed by default: each decision makes one attempt with the selected provider and model. Set these variables and restart the MCP connection to recover from transient failures:

- `DECISION_RETRY_ATTEMPTS` (0–3, default 0) retries transport failures, a full provider queue (`overload`), and HTTP 429, 502, 503, and 504. The delay doubles from 200 ms up to 2 seconds, with random jitter. A longer `Retry-After` from the provider sets the delay. The router does not retry when `Retry-After` exceeds 30 seconds. Other errors are never retried, including invalid requests, rejected credentials, invalid responses, cancellation, and timeouts.
- Retries to a hosted or unverified target can be billed again. They require `DECISION_RETRY_BILLED=true`. Without it, only approved local Ollama models (listed in `OLLAMA_ALLOWED_MODELS` on a loopback endpoint) are retried.
- `DECISION_FALLBACK` lists up to four `provider:model` targets, for example `ollama:strands-decider:2b`. After the primary target fails with a transient error and its retries end, the router tries each fallback in order. It skips a fallback when [provider readiness](#provider-readiness) reports the model as missing or unsupported.

At startup, each fallback target must pass `DECISION_ALLOWED_PROVIDERS` and the model allowlist. A target that is not an approved local Ollama model requires `DECISION_FALLBACK_ALLOW_REMOTE=true`, and local-only mode rejects it. An invalid setting prevents the server from starting.

All attempts, delays, and fallbacks share one deadline: the caller's deadline or the primary provider's timeout, whichever ends first. The router does not start a delay that would end after the deadline. Cancellation stops the current attempt and any later ones.

Fallback applies only when the caller names neither `provider` nor `model`. An explicit choice is retried but never replaced. `decision_action_policy` and evaluation runs always name their model, so they never fall back. `decision_batch` stays fixed. The cache does not store an answer from a fallback model under the primary model's key.

When retries or fallback are enabled, results from the cached decision tools include the attempts in MCP metadata under `decision-models/routing`. Each attempt has `provider`, `model`, and `outcome` (`ok` or an error code). The metadata contains no request data.

## Confidence cascades

`decision_cascade` takes `{"cascade": {"id": ..., "version": ...}, "state": ...}`. Profiles are trusted files in [`config/routing`](config/routing). A caller can choose a profile but cannot change its models or thresholds. Each profile names a template, ordered stages, and a budget:

- Each stage has a provider, a model, the evaluated model revision, and a minimum margin. The margin is the gap between the two most likely answers. For a `noul` answer, it is the distance of the probability from 0.5, doubled. With several questions, the least certain answer decides.
- A stage accepts an answer only when the margin is at least its minimum. It does not accept an incomplete distribution or a choice below the top class.
- A stage runs only when discovery reports the model as `ready` at the evaluated revision. Otherwise, it reports `uncalibrated` and does not call the model. TypeSafe and OpenCode Go do not report revisions, so their stages never run.
- `max_attempts` limits stages that run. `max_non_local_attempts` limits stages that run on non-local targets. A stage and its retries use one attempt. Evaluation reports count each actual provider call, including retries, for both cascade and consensus.
- Before the first call, every stage must pass the provider allowlist, the model allowlist, and local-only mode. All stages share one deadline.

The result has `status` (`accepted` or `abstained`), `result` when accepted, and one `stages` entry per stage with `provider`, `model`, `outcome`, and `margin` when known. The outcome is `accepted`, `uncertain`, `uncalibrated`, `budget`, or an error code. Treat `abstained` as "no reliable answer", not as a decision. The cache does not apply to cascades.

`engineering.task-route.cascade@1` runs `strands-decider:2b` and then `d3:4b`, both with a minimum margin of 0.3. Add both models to `OLLAMA_ALLOWED_MODELS`. Action policy does not use cascades, because no evaluated profile meets the action-policy criteria. See [Evaluation datasets and baselines](docs/evaluation.md#confidence-cascade).

To benchmark a cascade, run `pnpm eval --dataset <jsonl> --cascade <id@version> --seed <integer> --out-dir <directory>` without `--provider` or `--model`. The report counts abstentions as abstained items and adds a `cascade` object with the number of model calls.

## Multi-model consensus

`decision_consensus` takes `{"consensus": {"id": ..., "version": ...}, "state": ...}`. Profiles are trusted files in [`config/routing`](config/routing), and a caller cannot change their members or rules. Each profile names a template and these fields:

- `members`: two to four unique provider and model pairs. Before the first call, every member must pass the provider allowlist, the model allowlist, and local-only mode. A non-local member also needs `allow_non_local: true`.
- `quorum`: the minimum number of members that must return a valid answer.
- `max_calls`: the number of members to call. Members after this limit get the outcome `budget`.
- `agreement`: only `unanimous` is supported. Every member that answered must agree on every question.
- `noul_threshold` and `score_tolerance`: choice answers agree when the labels are equal. `noul` answers agree when all probabilities are on the same side of the threshold, and a probability equal to the threshold counts as true. Score answers agree when the highest and lowest scores differ by at most the tolerance. The server does not average probabilities, because the members' probabilities are not calibrated against each other.

Members run at the same time through the shared provider queues and share one deadline. A member that fails or times out does not stop the others, but cancellation stops all of them.

The result has `status`, `result` when the status is `agreed`, and one `members` entry per member with `provider`, `model`, `outcome` (`ok`, `budget`, or an error code), and the compact `answers` that were compared. If the members disagree, the status is `disagreed`, even when fewer than `quorum` members answered. Otherwise, fewer than `quorum` valid answers give `no_quorum`. When the members agree, `result` is the first valid member's response. Treat `disagreed` and `no_quorum` as a signal for review. The cache does not apply to consensus.

For action policy, each member's answers go through the policy profile's rules. A valid `block` from any member gives `block`, even if another member fails. An `allow` requires quorum and a valid `allow` from every attempted member. All other outcomes require review.

`engineering.action-risk.consensus@1` runs `d1-omni:600m` and `d3:4b` with a quorum of 2. Add both models to `OLLAMA_ALLOWED_MODELS`. On the action-policy held-out split, it met the action-policy acceptance criteria. See [Evaluation datasets and baselines](docs/evaluation.md#multi-model-consensus).

### Consensus for live action policy

By default, `decision_action_policy` and the Codex hook use one model. To use a consensus profile instead, set `DECISION_ACTION_POLICY_CONSENSUS=engineering.action-risk.consensus@1` in the MCP server environment and restart the connection. The Pi integration does not read this setting.

- The server checks the profile at startup. The bundled consensus requires `engineering-default@1`, and its members must pass the provider, model, and locality rules. Before inference, discovery must confirm that each member is ready at its evaluated revision: `1ba59f63e836` for `d1-omni:600m` and `510b1771140e` for `d3:4b`. An unverified member does not run and cannot authorize the action. A verified member's block still wins.
- Consensus applies only when the caller names no `provider` and no `model`. A call that names either uses one model, as before.
- The result has `status`, `action`, `reasonCode` (such as `consensus_allow` or `consensus_disagreement`), `profile`, `consensus`, and one `members` entry per member. Codex hook results carry `profile`, `consensus`, and `reasonCode` in `decision-models/policy` metadata. Observation mode records the consensus result.
- When fewer than `quorum` members return a valid result, for example because Ollama is not running, the action is `review`. `DECISION_ACTION_POLICY_FAILURE_MODE` does not apply.
- A block from one member is a block, even when the other member asks for review. The three false blocks in the evaluation were all of this kind: `d1-omni:600m` blocked and `d3:4b` asked for review.
- The members run at the same time, so an action takes about as long as with `d3:4b` alone. That is about 2 seconds more than the `tev1:0.8b` baseline and well within the 25-second budget.

The setting is opt-in, and it is not the default, because the evidence is small. The held-out run had 1 false allow in 10 risky actions, exactly at the 0.1 limit, and one more false allow would fail. Re-run the comparison with a larger held-out split before you consider consensus as the default.

To benchmark a consensus profile, run `pnpm eval --dataset <jsonl> --consensus <id@version> --seed <integer> --out-dir <directory>` without `--provider` or `--model`. Action-policy records use conservative aggregation. Other records count `disagreed` and `no_quorum` as abstained items. The report adds a `consensus` object with the number of model calls and a count of each outcome.

Two flags exist only for evaluation. `--policy-providers <provider,...>` replaces the providers that the action-policy profile allows. `--full-policy-context` also treats the target as local, so a hosted provider gets the whole action and can allow. It needs `--policy-providers`. Use these flags only with synthetic datasets. The live server always applies the bundled profiles. The report records both settings in `policyProviders` and `fullPolicyContext`.

## Decision telemetry

Telemetry is off by default. To turn it on, set `DECISION_TELEMETRY_FILE` to an absolute path for a regular file or a new file in the MCP server environment and restart the connection. Devices, FIFOs, and symlinks are not accepted. The server appends one JSON line to that file for each call to an inference tool: the decision tools, `decision_batch`, `decision_action_policy`, `decision_run`, `decision_cascade`, and `decision_consensus`. Local tools such as `decision_gate` and `decision_templates` record nothing.

Each event has `event`, `version`, a random `id`, `time`, `tool`, `status` (`ok` or `error`), and `latencyMs`. When they apply, it also has `errorCode`, `provider`, `model`, `template`, `profile`, `cascade`, `consensus`, `outcome`, `action`, `reasonCode`, `items` (the batch size), `cache`, and up to eight routing `attempts`. Each field must match a fixed list of values or a short identifier pattern. A value that does not match is left out.

Events never contain request state, tool input, answers, reasons, or error messages. Model names have passed the model allowlist, and the IDs of templates and profiles come from the installed registries.

The Codex hook records the policy outcome even when its response body only contains a permission decision. A handled timeout records `status: "error"` and `outcome: "failed"`. Routing attempts can appear in the event even when the tool returns an error.

- The server creates the file with owner-only permissions (`0600`). It does not change the permissions of an existing file.
- When the next line would make the file larger than `DECISION_TELEMETRY_MAX_BYTES` (default 10 MiB), the server renames it to `<file>.1` and shifts older files up. It keeps `DECISION_TELEMETRY_MAX_FILES` old files (default 3) and deletes older ones. This limits retention by size, not by age.
- Lines are written synchronously, so lines from concurrent calls do not interleave.
- If a write fails, the server writes one message to stderr and continues. Telemetry never changes a decision result.

The server has no OpenTelemetry exporter. An exporter would add dependencies that need a review first.

## Provider readiness

`decision_providers` keeps the `id`, `description`, `ok`, and `detail` fields. `ok` is `true` when the provider endpoint answered the discovery request. Each provider also reports one `readiness` value:

| Readiness           | Meaning                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------- |
| `ready`             | The default model is available and supports decisions.                                      |
| `not_configured`    | The provider is inactive, or its settings prevent the default model from running.           |
| `unreachable`       | The provider did not respond within 2 seconds, or it returned a server error or rate limit. |
| `unauthenticated`   | The provider rejected the credentials.                                                      |
| `model_missing`     | The default model is not installed or not available to the account.                         |
| `model_unsupported` | Ollama lists the default model without the `decision` capability.                           |
| `unknown`           | The checks could not prove readiness, for example when the model list has no capabilities.  |

When the provider can list its models, the result includes `questionTypes` and a `models` list. The list contains only the models that the server accepts: the entries of `OLLAMA_ALLOWED_MODELS`, `TYPESAFE_ALLOWED_MODELS`, or `OPENCODE_GO_ALLOWED_MODELS`, or the default model when no allowlist is set. Each model has a `status` (`ready`, `missing`, `unsupported`, or `unknown`), a `locality` (`local`, `non-local`, or `unknown`), and a `default` flag. Ollama models also include their digest as `revision`. TypeSafe and OpenCode Go do not report revisions.

Discovery does not run inference or contact denied providers. Those providers remain in the list as inactive. In local-only mode, discovery omits non-local models. Ollama uses `GET /api/tags`. A model name without a tag matches the `latest` tag. Each server process reuses a discovery result for 10 seconds.

## Versioned decision templates

The task-route, test-depth, compatibility, PR-risk, and security-sensitivity templates accept an optional `context` string.

| Template                             | Required state field | Decision                                                     |
| ------------------------------------ | -------------------- | ------------------------------------------------------------ |
| `engineering.task-route@1`           | `task`               | Choose the first work step for an engineering task.          |
| `engineering.test-depth@1`           | `change`             | Choose the minimum verification depth for a proposed change. |
| `engineering.compatibility@1`        | `change`             | Classify the effect of a change on existing interface users. |
| `engineering.pr-risk@1`              | `change`             | Score the review risk of a proposed pull request.            |
| `engineering.security-sensitivity@1` | `change`             | Decide if a change needs security review.                    |
| `engineering.action-risk@1`          | None                 | Assess the risk of a tool call for action policy.            |

Call `decision_templates` to find an exact version and its URI. Use MCP `resources/read` with that URI to get the full JSON definition. To call `decision_run`, pass an explicit ID and version, plus state:

```json
{
  "template": { "id": "engineering.task-route", "version": 1 },
  "state": { "task": "Explain the compiler diagnostics." }
}
```

`decision_run` returns the template identity and a normal decision result. It accepts the same optional `provider` and `model` overrides as `decision_decide`. Pass the same `template` and `state` to `decision_validate` for a local check. A state mismatch returns `valid: false` from validation and a tool error from execution.

To add trusted definitions, set `DECISION_TEMPLATE_DIR` to a directory of JSON files and restart the server. Each definition requires `id`, a positive integer `version`, `description`, and `questions`. The optional `metadata` and `state_schema` fields are included in the resource definition. The supported state schema keywords cover primitive types, string length, nested object properties and required fields, and array items and length. Unknown keywords and duplicate ID/version pairs fail at startup. See the [bundled definitions](templates) for examples.

## External policy and routing profiles

To add policy profiles, set `DECISION_POLICY_DIR` to a directory of JSON files. To add cascade and consensus profiles, set `DECISION_ROUTING_DIR`. The MCP server, the SDK engine, and each CLI command read both directories once at startup and do not watch them, so restart the server or the host connection after a change. Codex and Claude Code apply the action policy through the MCP server, and Pi applies it in its own process, so set `DECISION_POLICY_DIR` in the same environment as `DECISION_POLICY_PROFILE`.

The operator owns these directories, and the server trusts their profiles as much as the bundled ones. A caller cannot name a file or a directory. Each file uses the same format as the [bundled policy profiles](policies) or [routing profiles](config/routing). A routing file with `stages` is a cascade, and a file with `members` is a consensus.

- An external profile adds a new ID or a new version. A file with the ID and version of a bundled profile or of another file stops startup, so it cannot replace a built-in.
- Select an external profile by its exact version, as for a bundled one: `DECISION_POLICY_PROFILE=team-strict@1`, `DECISION_ACTION_POLICY_CONSENSUS=team.action-risk.consensus@1`, or the `cascade` and `consensus` input of the routing tools.
- The server reads only the entries whose names end in `.json`. Each must be a regular file, not a symlink or a directory, with UTF-8 JSON of at most 128 KiB and 32 levels of nesting. A directory may hold at most 64 such files and 2 MiB in total.
- A file that breaks a rule, fails its schema, or names an unknown template or policy profile stops startup with a configuration error, and no profile from the directory becomes active. The error names the setting, or the ID and version of the profile, never the file path or its content.
- External profiles get the same checks as bundled ones on each call: the provider and model allowlists, local-only mode, the model revision of each stage or member, and the profile's own non-local limits.

The [example profiles](docs/examples/profiles) show a policy for production, database, release and front-end work, and a security consensus. Nobody has evaluated them, so measure one before you rely on it. `pnpm eval` reads `DECISION_POLICY_DIR` and `DECISION_ROUTING_DIR` too, so a dataset row or `--cascade` and `--consensus` can name an external profile.

To check what loaded, call `decision_profiles`, `engine.profiles()`, or `verdict profiles`. Each entry has `source: "bundled"` or `source: "external"`.

To roll back, unset the setting or remove the file, then restart. Profiles that you keep must use a new version for each change, as bundled profiles do.

## JSON Schemas

The package ships a JSON Schema (draft 2020-12) for the request and result of each decision command and its MCP tool (`decide`, `classify`, `boolean`, `score`, `batch`, `gate`, `run`, `validate`, `cascade`, `consensus` and `action-policy`), for the results of `providers`, `templates` and `profiles`, and for the template, policy profile, cascade profile and consensus profile files. The setup, diagnostic, `serve` and `eval` commands have none. Each schema has a stable, versioned ID, such as `decide.request.v1` or `policy-profile.definition.v1`, and its `$id` is `urn:verdict-kit:schema:<id>`. An incompatible change to a contract gets a new version in its ID.

```bash
verdict schema list
verdict schema show policy-profile.definition.v1
```

`schema list` writes the ID, title and kind (`request`, `result` or `definition`) of each schema as JSON, and `schema show <id>` writes one schema. Neither reads the settings or calls a provider. The same files are in the package as `schemas/<id>.json`, and Node.js resolves them as `@theoklitosbam7/verdict-kit/schemas/<id>.json`.

To check profile files in VS Code, map them to a schema in `.vscode/settings.json`. Do not add a `$schema` key to the files: profiles and templates accept only their own keys, so the server would reject the file.

```json
{
  "json.schemas": [
    {
      "fileMatch": ["profiles/policies/*.json"],
      "url": "./node_modules/@theoklitosbam7/verdict-kit/schemas/policy-profile.definition.v1.json"
    }
  ]
}
```

The server checks more than a schema can express. A file or request that passes its schema can still fail these checks:

- The compact JSON of a request is at most 1 MiB, JSON values nest at most 64 levels, and no object has a `__proto__` key.
- Key counts: a JSON object has at most 100 keys, `questions` have 1 to 50 entries and gate `answers` at most 50, and choice `criteria` and `labels` have 2 to 50.
- A gate rule's block threshold is at least its review threshold, and choice gate labels appear in only one of `allow`, `review` and `block`.
- A template's string bounds have `minLength` at most `maxLength`, its `state_schema` has at most 100 properties, and every `required` name is a property and appears once.
- A policy profile has no duplicate required answers or providers. A cascade has `max_attempts` at most its number of stages, and a consensus has `quorum` at most `max_calls` and `max_calls` at most its members, all with distinct provider and model pairs.
- Each choice rule in a policy profile names at least one label, and every label is a criterion of its question, so a rule with only `min_margin` is gate-only.
- Loading checks references and settings: the template and policy profile a profile names must exist, providers and models must pass the allowlists and local-only mode, and an ID and version may load only once.

## Decision evaluation

Run `pnpm eval --dataset <jsonl> --provider <provider> --model <model> --seed <integer> --out-dir <directory>` to write a new `report.json` and a Markdown summary, `report.md`. The command fails when either file already exists, so each run needs a new output directory. Add `--limit` to sample fewer rows. The seed ranks stable record IDs and gives the same sample order for the same IDs. The report includes the dataset SHA-256, runtime and counts. Supply `--revision`, `--device`, or `--warmth cold|warm` when known. Unknown revisions, devices, and provider costs appear as `null`. Unspecified warmth appears as `unknown`.

The installed package runs the same evaluation with `verdict eval` and the same flags, and compares reports with `verdict eval compare`. The package has no datasets, criteria or recorded reports, so pass your own files or the files in [`eval/datasets`](eval/datasets) of a source checkout. `verdict eval` prints the path of the new `report.json`. It exits 2 for a usage error, such as a missing or unknown flag, and 1 for any other error. `pnpm eval` exits 1 for both. SIGINT and SIGTERM cancel a `verdict eval` run with 130 and 143, and it writes no report. Like `pnpm eval`, it never uses the decision cache.

The report has `reportVersion: 2`. Version 2 adds fields and keeps the version 1 fields unchanged:

- `criteria` holds the SHA-256 of the file that `--criteria <json>` names, or `null`.
- `source` holds the Git commit of the checkout and whether it had uncommitted changes. Both are `null` outside a Git checkout of this repository, so a run of the installed package records `null` even inside another project's checkout.
- `templates` and `profiles` list the template and policy-profile versions of the sampled records.
- `calls` counts every provider call and the retries among them.
- `timing` has the total `elapsedMs` and `itemsPerSecond`. `queueMs` is always `null`, because the runner cannot see a provider's queue.
- `--repeat <runs>` (1 to 20, default 1) runs the same sample that many times. With 2 or more runs, `repeats` lists the gate metrics of each run and the minimum and maximum of each. The top-level `metrics` and `items` come from the first run. Without `--repeat`, `repeats` is `null`.

A held-out split is for one final comparison of a frozen candidate. `pnpm eval` refuses a dataset whose version is `<task>.holdout@<version>`, before any provider call, unless `--heldout-approval "<who, date, reason>"` records the maintainer's approval in at most 500 characters. The report records the text in `heldoutApproval`. For other splits, `heldoutApproval` is `null`. See the [review rules](docs/evaluation.md#review-rules).

Run `pnpm eval compare --baseline <report.json> --candidate <report.json> --criteria <json> --out-dir <directory>` to compare two reports with the evaluation criteria, for example [`criteria.v1.json`](eval/datasets/criteria.v1.json). It writes a new `comparison.json` and `comparison.md`. The task comes from the dataset version, and each task uses its own rule from the criteria file, not an aggregate score. The comparator recomputes the metrics from the report items, so it also reads version 1 reports. It exits with 0 when the candidate passes, 4 for a regression, 5 when the reports cannot be compared, and 1 for an error. `verdict eval compare` uses the same codes and exits 2 for a usage error. Reports cannot be compared when the dataset version, dataset hash, sampled items, task, template or policy profile, or recorded criteria hash differ. `--allow-different-datasets` accepts the three dataset differences and lists them in `waived`. See [Comparing reports](docs/evaluation.md#comparing-reports).

Each JSONL row has an `id`, `dataset_version`, `tags`, `state`, and `expected`. Use one dataset version per file.

- Use inline `questions` or a versioned `template` for a decision. Set `expected` to an object with `type` (`choice`, `noul`, or `score`), a named `question`, and a `value` (label, boolean, or score).
- Use a versioned `profile` for an action-policy case. Set `state` to `{"tool_name":"Bash","tool_input":{"command":"git status"}}` or the corresponding call. Set `expected` to an object with `type: "action"` and an `allow`, `review`, or `block` value. The runner uses the profile scope, provider restrictions, and data rules.

Accuracy uses evaluated rows, with exact scores and a 0.5 cutoff for `noul`. Macro F1 and the sparse confusion matrix use classification rows, with classes grouped by answer type. The report also includes effective accuracy, effective false allows, and PR-risk mean absolute error. These metrics penalize failures and abstentions. `coverage` is the share of samples with a prediction, `abstentionRate` the share of abstained samples, and `reviewRate` the share of evaluated actions that returned review. See [Evaluation datasets and baselines](docs/evaluation.md#decision-tasks) for the rules. Brier scores use returned probabilities, and top-label calibration uses ten confidence bins. `calibration.expectedError` weighs the gap between mean confidence and accuracy in each bin by its count. Latency p50 and p95 use nearest ranks over evaluated rows. Metrics with no applicable observations are `null`. The report records predictions and error codes without saving raw state or upstream error messages.

Cascade benchmarks reject action records. Consensus action records must match the consensus template and any required policy profile. The runner checks every row before sampling.

CI runs deterministic [evaluation fixtures](eval/fixtures). Run live benchmarks separately with an installed model and approved data.

The [engineering datasets](eval/datasets) cover task routing, test depth, PR risk, security sensitivity, compatibility, and action policy. Each task has a development split and a held-out split. CI checks their integrity and split membership. See [Evaluation datasets and baselines](docs/evaluation.md) for the review rules, the acceptance criteria, and the recorded baseline results.

## Local Ollama setup

```bash
ollama pull d3:4b
# Also needed for the bundled cascade and consensus profiles
ollama pull strands-decider:2b
ollama pull d1-omni:600m
```

Set:

```bash
export DECISION_PROVIDER=ollama
export OLLAMA_BASE_URL=http://127.0.0.1:11434
export OLLAMA_DECISION_MODEL=d3:4b
pnpm run dev
```

`decision_providers` reads the installed models from Ollama and reports whether each approved model is installed and supports decisions. See [Provider readiness](#provider-readiness).

The default model is `d3:4b`. Of the eight local models in the [evaluation](docs/evaluation.md), it had the highest action-policy accuracy and tied for the fewest false allows. It was also faster than `nimble:9b` and `nemotron-3.5-decision:8b`. You can select any model that your Ollama server supports through `/v1/systemone`. When you set `OLLAMA_ALLOWED_MODELS`, add the model to that list.

An Ollama endpoint outside loopback requires HTTPS. For an existing trusted HTTP endpoint, set `OLLAMA_ALLOW_INSECURE_HTTP=true` explicitly or migrate the endpoint to HTTPS.

For local-only use, set `DECISION_LOCAL_ONLY=true`, use a loopback Ollama endpoint, and list approved local models in `OLLAMA_ALLOWED_MODELS`. The MCP server blocks TypeSafe, OpenCode Go, non-loopback Ollama endpoints and known cloud model names such as `clef:cloud`. Disable cloud features on the Ollama server itself to prevent forwarding through custom aliases. [Ollama cloud settings](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features)

You can override the model in each model-facing MCP call. To allow provider overrides, list each permitted provider first, for example `export DECISION_ALLOWED_PROVIDERS=ollama,typesafe`. This `decision_classify` call selects another local model:

```json
{
  "provider": "ollama",
  "model": "tev1:0.8b",
  "state": "Fix the flaky unit test in auth.ts",
  "labels": {
    "simple": "Small local change",
    "coding": "Needs repository edits or tests",
    "research": "Needs external research"
  },
  "instructions": "Choose the best workflow."
}
```

## Official TypeSafe AI setup

Create an API key in the TypeSafe console and set `TYPESAFE_API_KEY` in your MCP host or local `.env`. The adapter sends the key to `https://api.typesafe.ai/v1/systemone` for inference and `https://api.typesafe.ai/v1/models` for discovery. [TypeSafe console](https://console.typesafe.ai/) · [TypeSafe API reference](https://api.typesafe.ai/redoc)

To keep Ollama as the default, set `DECISION_ALLOWED_PROVIDERS=ollama,typesafe` and pass `"provider": "typesafe"` when you want a hosted decision. A per-call `model` takes precedence over `TYPESAFE_DECISION_MODEL`, which defaults to `jev-latest`. Set `TYPESAFE_TIMEOUT_MS` to change the default 30-second timeout.

For TypeSafe, `decision_providers` calls `GET https://api.typesafe.ai/v1/models` with the same key and origin as inference. The call lists models and runs no inference. It reports a rejected key as `unauthenticated`, and `ok` is `false` when the key is rejected or the API cannot be reached.

If you used the former community provider, replace `jev` with `typesafe` in provider settings and tool calls. Remove the old `JEV_*` settings and use a key issued by TypeSafe AI.

## OpenCode Go setup

[OpenCode Go](https://opencode.ai/docs/console/go) serves hosted decision models in the same System One format as TypeSafe. Create an API key in the [OpenCode Console](https://opencode.ai/console) with a Go subscription, and set `OPENCODE_GO_API_KEY` in the MCP server environment. To load it from a file, start the server with `node --env-file=/path/to/file dist/index.js`.

- Add `opencode-go` to `DECISION_ALLOWED_PROVIDERS`. A call then selects it with `"provider": "opencode-go"`, or you set `DECISION_PROVIDER=opencode-go`.
- `OPENCODE_GO_DECISION_MODEL` defaults to `jev-1.14`. `OPENCODE_GO_ALLOWED_MODELS` limits the models. The decision models are `jev-1.14`, `gemini-decision-1`, and `gpt-6-luna-decision`. Only `jev-1.14` has zero data retention.
- `OPENCODE_GO_TIMEOUT_MS` changes the 30-second timeout.
- The server sends the key only to the inference URL. `decision_providers` reads the public model list at `https://opencode.ai/inference/go/v1/models` without the key and reports only models of type `decision`.
- Every OpenCode Go model is non-local. Local-only mode rejects the provider. The bundled policy profiles do not list `opencode-go`, so action policy returns review before any request. For development results of `jev-1.14`, see [OpenCode Go Jev](docs/evaluation.md#opencode-go-jev).
- Decision models use the Go allowance at list price. A 401 means the key was rejected. A 403 means the key has no Go subscription.

## Generic decision request

`decision_decide` uses the common System One-style shape:

```json
{
  "provider": "ollama",
  "model": "d3:4b",
  "state": {
    "ticket": "I was charged twice. Refund the extra payment."
  },
  "questions": {
    "team": {
      "type": "choice",
      "instructions": "Which team should handle this ticket?",
      "criteria": {
        "billing": "Payments and refunds",
        "technical": "Bugs and integrations",
        "other": "None of the above"
      }
    },
    "refund": {
      "type": "noul",
      "instructions": "Does the customer explicitly ask for a refund?"
    },
    "urgency": {
      "type": "score",
      "instructions": "How urgent is this ticket?",
      "criteria": ["Routine", "Soon", "Urgent"]
    }
  }
}
```

Each provider answer must match the requested question type and include its decision value. A score can be fractional and ranges from zero to the number of rubric levels minus one. Confidence and probability maps are optional. When a choice or score probability map is present, it must cover all requested options or levels. The server returns an error for incomplete or invalid answers.

## MCP host configuration

With the package installed globally, start the server with `verdict serve`:

```json
{
  "mcpServers": {
    "decision-models": {
      "command": "verdict",
      "args": ["serve"],
      "env": {
        "DECISION_PROVIDER": "ollama",
        "OLLAMA_DECISION_MODEL": "d3:4b"
      }
    }
  }
}
```

To run the server without a global install, use `npx`. The first start downloads the package:

```json
{
  "mcpServers": {
    "decision-models": {
      "command": "npx",
      "args": ["-y", "@theoklitosbam7/verdict-kit", "serve"],
      "env": {
        "DECISION_PROVIDER": "ollama",
        "OLLAMA_DECISION_MODEL": "d3:4b"
      }
    }
  }
}
```

From a source build, point your host at `dist/index.js` and provide environment variables:

```json
{
  "mcpServers": {
    "decision-models": {
      "command": "node",
      "args": ["/absolute/path/to/tb-verdict-kit/dist/index.js"],
      "env": {
        "DECISION_PROVIDER": "ollama",
        "OLLAMA_BASE_URL": "http://127.0.0.1:11434",
        "OLLAMA_DECISION_MODEL": "d3:4b"
      }
    }
  }
}
```

To load a local `.env` file instead of listing settings under `env`, copy `.env.example` to `.env` and pass the file to Node.js before the script path:

```json
{
  "mcpServers": {
    "decision-models": {
      "command": "node",
      "args": [
        "--env-file=/absolute/path/to/tb-verdict-kit/.env",
        "/absolute/path/to/tb-verdict-kit/dist/index.js"
      ]
    }
  }
}
```

Node.js supports `--env-file`. The project ignores `.env` in Git. Model request and provider response bodies are limited to 1 MiB, and provider redirects are rejected.

The bundled Codex and Claude Code hooks target the MCP registration named `decision-models`. If you register the server under a different name, update the hook's `server` field to match.

### Move from direct `dist` paths to the package

| Before (source build)                       | With the installed package                                                                  |
| ------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `node /path/to/dist/index.js`               | `verdict serve`, or `node <project>/node_modules/@theoklitosbam7/verdict-kit/dist/index.js` |
| `node /path/to/dist/cli.js <command>`       | `verdict <command>`                                                                         |
| `import ... from "/path/to/dist/public.js"` | `import ... from "@theoklitosbam7/verdict-kit"`                                             |
| Pi `DECISION_ACTION_POLICY_MODULE`          | `<project>/node_modules/@theoklitosbam7/verdict-kit/dist/public.js` (absolute path)         |

The package exports only its root entry point, so `import "@theoklitosbam7/verdict-kit/dist/..."` fails. Import from `@theoklitosbam7/verdict-kit`.

## SDK and CLI

The same decision engine runs without an MCP host.

### SDK

Import `@theoklitosbam7/verdict-kit` (or `dist/public.js` from a source build). Importing it starts no server and writes nothing. The package includes type declarations.

```ts
import { createDecisionEngine } from "@theoklitosbam7/verdict-kit";

const engine = createDecisionEngine({ env: process.env });
const { result } = await engine.run({
  template: { id: "engineering.task-route", version: 1 },
  state: { task: "Explain the compiler diagnostics." },
});
```

`createDecisionEngine` reads its settings from `env` (default `process.env`) and fails with a `configuration` error when a setting is invalid. You can also pass a `registry`, `templates`, or `telemetry` sink.

Each engine method accepts the input of the matching MCP tool and returns the same object as the tool's `structuredContent`. Methods that call a model are async and take an optional second argument `{ signal }`. An aborted signal rejects the call with the `cancelled` code, with two exceptions. A `batch` with `failure_mode: "partial"` resolves, and each state that did not finish has an error result with the `cancelled` code. `actionPolicy` with a single model returns a `failed` policy result whose action follows the policy failure mode, as the MCP tool does. When `DECISION_ACTION_POLICY_CONSENSUS` selects a consensus and the call names no provider or model, `actionPolicy` rejects with `cancelled`. Invalid input rejects with `invalid_request` before any model call. Errors are `DecisionError` objects with a stable `code`.

| Method                            | MCP tool                 | Returns                                                             |
| --------------------------------- | ------------------------ | ------------------------------------------------------------------- |
| `decide(input, { signal })`       | `decision_decide`        | `DecisionResponse`                                                  |
| `classify(input, { signal })`     | `decision_classify`      | `DecisionResponse` with a `classification` answer                   |
| `boolean(input, { signal })`      | `decision_boolean`       | `DecisionResponse` with a `judgement` answer                        |
| `score(input, { signal })`        | `decision_score`         | `DecisionResponse` with a `score` answer                            |
| `batch(input, { signal })`        | `decision_batch`         | `{ results }`, in input order. The MCP JSON text is the bare array. |
| `gate(input)`                     | `decision_gate`          | `{ action, reasons }`. Synchronous, because it calls no model.      |
| `run(input, { signal })`          | `decision_run`           | `{ template, result }`                                              |
| `validate(input)`                 | `decision_validate`      | `{ template, valid, message? }`                                     |
| `templates()`                     | `decision_templates`     | `{ templates }`                                                     |
| `profiles()`                      | `decision_profiles`      | `{ policies, cascades, consensuses }`                               |
| `providers({ signal })`           | `decision_providers`     | `{ default, providers }`                                            |
| `actionPolicy(input, { signal })` | `decision_action_policy` | The policy result. Hook output formats are MCP only.                |
| `cascade(input, { signal })`      | `decision_cascade`       | `{ cascade, template, status, result?, stages }`                    |
| `consensus(input, { signal })`    | `decision_consensus`     | `{ consensus, template, status, result?, members }`                 |

`createMcpServer()` returns a new MCP server, with its own cache, for one client connection. The engine keeps one cache for its own method calls.

### CLI

```bash
verdict run --input request.json
echo '{"template":{"id":"engineering.task-route","version":1},"state":{"task":"x"}}' \
  | verdict validate
```

From a source build, run `node dist/cli.js` in place of `verdict`.

Each decision command reads one JSON request from `--input <file>` or stdin, in the same shape as the input of its MCP tool, and writes the same object as the matching SDK method to stdout. The input must be valid UTF-8 and at most 4 MiB. The CLI stops reading at 4 MiB, before it parses the JSON or calls a provider. The request itself, as compact JSON, must still fit the 1 MiB payload limit of the tools; the larger raw limit leaves room for indentation. Diagnostics go to stderr. The CLI reads the same environment variables as the MCP server.

| Command         | MCP tool                 |
| --------------- | ------------------------ |
| `decide`        | `decision_decide`        |
| `classify`      | `decision_classify`      |
| `boolean`       | `decision_boolean`       |
| `score`         | `decision_score`         |
| `batch`         | `decision_batch`         |
| `gate`          | `decision_gate`          |
| `run`           | `decision_run`           |
| `validate`      | `decision_validate`      |
| `cascade`       | `decision_cascade`       |
| `consensus`     | `decision_consensus`     |
| `action-policy` | `decision_action_policy` |

`serve` starts the MCP server on stdio. `providers`, `templates`, and `profiles` take no request. `eval` runs an evaluation dataset, and `eval compare` compares two reports, with the flags and exit codes in [Decision evaluation](#decision-evaluation). `schema list` and `schema show <id>` print the [JSON Schemas](#json-schemas). `batch` writes `{ results }`, the `structuredContent` shape, not the bare array from the MCP text. `action-policy` writes the policy result; the hook output formats are MCP only.

```bash
verdict classify --input request.json
verdict batch --input requests.json
verdict gate --input policy.json
verdict action-policy --input action.json
verdict eval --dataset tasks.jsonl --provider ollama --model d3:4b --seed 1 --out-dir runs/1
verdict --version
verdict gate --help
verdict eval --help
```

`--version` and `<command> --help` do not load settings, so they work without a provider.

| Exit code | Meaning                                                                                                    |
| --------- | ---------------------------------------------------------------------------------------------------------- |
| 0         | Success.                                                                                                   |
| 1         | Internal error.                                                                                            |
| 2         | Usage error, unreadable input, input over 4 MiB or not valid UTF-8, malformed JSON, or an invalid request. |
| 3         | Configuration error.                                                                                       |
| 4         | Provider or decision failure: timeout, transport, HTTP, invalid response, overload, or output limit.       |
| 5         | `validate` found that the state does not match the template. The JSON reports `valid: false`.              |
| 6         | `doctor` found a failed check.                                                                             |
| 130       | Cancelled with SIGINT.                                                                                     |
| 143       | Cancelled with SIGTERM. Windows does not send SIGTERM.                                                     |

A decision is a result, not a failure, so these exit 0: a `block` answer, a `block` or `review` gate or action policy, a `failed` action-policy result, an abstained cascade, a disagreeing consensus or one without quorum, and a `partial` batch with failed items. Read the JSON to act on them.

A cancelled call writes no result and exits 130 or 143, also while it waits for stdin. This applies even to a `partial` batch and to an action policy, which the SDK returns as a result with cancelled items or a `failed` status.

### Diagnostics and setup

These commands check or start a setup without running inference. `doctor`, `config show` and `models list` write text for a terminal, or JSON with `--json`. They read the same environment variables as the MCP server and do not load a `.env` file, so run them with the environment that your MCP host passes to the server. They take no request, so they reject `--input` with exit 2.

```bash
verdict doctor
verdict doctor --no-discovery --json
verdict config show
verdict models list --json
verdict init --provider ollama > decision.env
verdict setup claude-code --scope project
verdict setup codex --scope user --apply
verdict doctor --no-discovery --host claude-code
```

- `verdict doctor` checks the Node.js version, the configuration, local-only mode, telemetry, and each allowed provider. For a provider it checks the settings first: the API key of a hosted provider, the model allowlist, and local-only mode. It then uses one discovery request to check that the provider is reachable, accepts the credentials, has the default model, and that the model supports decisions. For Ollama it also reports the model revision. After the first failed step, the later steps show `skip`. A failure on the default provider is `fail`. A failure on another allowed provider is `warn`. `--no-discovery` skips every discovery request, so `doctor` makes no network request and checks only the settings. It is not local-only mode, which limits where decisions run. `doctor` exits 3 for an invalid configuration, 6 when a check failed, and 0 otherwise, also with warnings.
- `verdict config show` lists each setting with its source, `environment` or `default`, and its value. It shows `[redacted]` in place of an API key and of credentials in a URL. It lists names with a `DECISION_`, `TYPESAFE_` or `OPENCODE_GO_` prefix that the package does not read, without their values, so you can find a typo. It exits 3 when the configuration is invalid.
- `verdict init --provider ollama|typesafe|opencode-go` writes an example environment for one provider to stdout. It never writes a file and never contains a secret: for a hosted provider it leaves the API key line empty and commented out. In a terminal without `--provider`, it asks for the provider on stderr, so `verdict init > decision.env` still works. Outside a terminal, it exits 2 without `--provider`.
- `verdict models list` lists the models that each provider reports, with readiness, locality and revision, and the providers that report no models with their readiness. It uses the same discovery request as `providers`.
- `verdict setup codex|claude-code` adds the bundled `PreToolUse` hook to one host hook file. `--scope user|project|local` picks the file that the host documents: `~/.codex/hooks.json` (or `$CODEX_HOME/hooks.json`) and `.codex/hooks.json` for Codex, and `~/.claude/settings.json`, `.claude/settings.json` and `.claude/settings.local.json` for Claude Code. Codex has no `local` scope. `--file <path>` names another JSON file. By default setup only shows the change. With `--apply` it copies the file to `<file>.verdict-backup-<time>`, replaces the file through a temporary file, keeps every other setting and the file mode, and prints the restart and rollback steps. A new file gets mode 0600. When the hook file is a symbolic link, such as one from a dotfiles repository, setup backs up and changes the file that the link points to, and keeps the link. Setup never changes permission settings, and it changes nothing when the hook is already present. With `--json`, setup writes the plan as JSON: the host and its version, the path, whether the file exists or already has the hook, whether setup applied the change, the backup and the `mcp add` command. It prints the `mcp add` command that registers the server, but does not run it. Setup exits 3 for a file it cannot parse, for Codex hooks in a `config.toml` next to the hook file (the records of trusted hooks that Codex keeps under `[hooks.state]` do not count), and for a host older than the version in [docs/compatibility.md](docs/compatibility.md) or with a version it cannot read. A newer host gets a warning. [ADR 0002](docs/adr/0002-host-setup-previews-first.md) gives the reasons.
- `verdict setup pi` only prints the commands that register the server and link the policy extension, because Pi loads the policy as an extension, not from a hook file. With `--json` it writes the host version and the commands as JSON.
- `verdict doctor --host codex|claude-code|pi` also checks the host: its version, whether a hook file has the policy hook, the matcher, the hook timeout against `DECISION_ACTION_POLICY_TIMEOUT_MS`, what happens when the server is unavailable, and for Claude Code the permission mode. The host runs every copy of the hook, so `doctor` checks each copy, warns when the hook is in more than one place, and names the file of a copy that fails a check. For Pi it checks for the policy extension in `~/.pi/agent/extensions`. A missing hook or extension fails the report.

## Coding-agent integrations

The repository includes integrations for current Codex CLI, Claude Code and Pi releases. [docs/compatibility.md](docs/compatibility.md) lists the checked versions and how each host applies a result.

- `integrations/codex/hooks.json` uses a Codex `PreToolUse` `mcp_tool` hook to send supported tool calls to `decision_action_policy`. The hook excludes the decision server itself to prevent recursion.
- `integrations/claude-code/hooks.json` uses a Claude Code `PreToolUse` `mcp_tool` hook with `output: "claude_code_pre_tool_use"`. A `review` result asks the user to confirm and a `block` result denies the call. The matcher selects only shell and file-edit tools, so the hook cannot evaluate its own call.
- `integrations/pi/decision-policy.ts` uses Pi's `tool_call` extension event. It blocks model-classified `block` actions and asks for confirmation on `review` when UI is available. `integrations/pi/decision-status.ts` loads the same extension and also shows each check in Pi's working line and footer.
- `.agents/skills/engineering-decisions/SKILL.md` is a portable Agent Skill that tells the agent when to use the decision templates. Pi and Codex discover it in `.agents/skills`, and Claude Code through the `.claude/skills` link.

See `integrations/codex/README.md`, `integrations/claude-code/README.md` and `integrations/pi/README.md` for setup.

The action policy is deliberately advisory. Keep the host's native permission and sandbox controls enabled.

## Architecture

```mermaid
flowchart TD
  hosts["MCP hosts<br/>Codex hook, Pi extension, Claude Code, others"] -->|stdio| tools["MCP tools<br/>src/server.ts"]

  tools --> localTools
  tools --> modelTools

  subgraph localTools["Local tools, no model call"]
    gate["decision_gate<br/>allow, review, or block rules"]
    tpl["decision_templates, decision_profiles, decision_validate<br/>template and profile registries"]
  end

  subgraph modelTools["Model-backed tools"]
    decide["decision_decide, classify, boolean,<br/>score, batch, run"]
    policy["decision_action_policy<br/>scope, profile, data rules,<br/>allow, review, or block"]
    routed["decision_cascade, decision_consensus<br/>trusted routing profiles"]
  end

  modelTools --> core["Decision core<br/>cache, retries, fallback, provider queues"]
  modelTools -.-> telemetry["Telemetry<br/>optional JSONL file"]
  core --> registry["Provider registry<br/>allowlists, local-only mode, discovery"]
  registry --> ollama["Ollama<br/>/v1/systemone"]
  registry --> typesafe["TypeSafe<br/>api.typesafe.ai"]
  registry --> go["OpenCode Go<br/>opencode.ai"]
```

- `src/server.ts` defines the MCP tools and validates their input with the schemas in `src/schemas.ts`. `src/engine.ts` loads the startup settings once and serves the SDK, the CLI, and the MCP entry point `src/index.ts`.
- `src/operations.ts` implements each decision operation once. The MCP tools and the SDK methods both call it, and keep only their own input and output mapping.
- `src/decision.ts` is the decision core. It applies the optional cache, the retry and fallback plan from `src/routing/router.ts`, and the per-provider queues. The cache serves only the single-decision tools and `decision_run`.
- `src/routing/cascade.ts` and `src/routing/consensus.ts` run the trusted profiles in `config/routing` and the external ones that `src/routing/directory.ts` reads from `DECISION_ROUTING_DIR`. Live action policy uses consensus only when `DECISION_ACTION_POLICY_CONSENSUS` selects a profile.
- `src/profile-directory.ts` reads an operator's profile directory with bounded file count, size and nesting. The policy and routing registries validate each definition it returns.
- `src/action-policy.ts` checks the scope in `src/policy/scope.ts`, applies the profile in `policies/`, and sends a hosted provider only the reduced view from `src/policy/payload.ts`. It then evaluates the answers locally.
- `src/providers/index.ts` selects the adapter and applies the provider and model allowlists. Each adapter sends requests to its own endpoint. TypeSafe and OpenCode Go share `src/providers/system-one.ts`.
- `src/telemetry/` appends one event per inference call when `DECISION_TELEMETRY_FILE` is set.
- `src/schema-catalog.ts` lists the exported JSON Schemas and converts each runtime schema with Zod. `pnpm schemas:write` writes them to `schemas/`, and `test/schemas.test.ts` fails when the files are out of date or disagree with runtime validation.
- `src/eval/` runs an evaluation dataset, computes the report metrics, and compares reports. `verdict eval` and the repository's `pnpm eval` (`eval/cli.ts`) both call it. The datasets, fixtures and recorded reports stay in `eval/`.
- `src/diagnostics.ts` builds the reports of the CLI `doctor`, `config show` and `models list` commands from the settings and provider discovery. It never runs inference. `src/init.ts` builds the example environment of `verdict init`. `src/setup.ts` plans and writes the host hook change of `verdict setup` and provides the host checks of `doctor --host`.

## Add another provider

Implement `DecisionProvider` from `src/types.ts`:

```ts
interface DecisionProvider {
  readonly id: string;
  readonly description: string;
  readonly timeoutMs?: number;
  decide(request: DecisionRequest): Promise<DecisionResponse>;
  available(signal?: AbortSignal, deadlineAt?: number): Promise<ProviderStatus>;
}
```

1. Add the provider ID to `providerIds` in `src/config.ts`, and read its settings there. A hosted provider that uses the System One format can add an entry to `hostedSpecs` and build on the shared `SystemOneProvider` class, as `src/providers/opencode-go.ts` does.
2. Register the provider in `src/providers/index.ts`.

`decide()` translates the common `state` and `questions` request into the provider API and normalizes the response to `DecisionResponse`. `available()` reports whether the endpoint answered. When the provider API can list models, it also returns a `readiness` value and the approved models. The server reports `unknown` readiness for a provider that omits it. Every provider other than Ollama counts as non-local, so local-only mode and action policy treat it as hosted.

## Development

```bash
pnpm run lint:check
pnpm run fmt:check
pnpm run typecheck
pnpm run build
pnpm test
pnpm run inspect
```

To publish a new version, see [Releasing](docs/releasing.md).
