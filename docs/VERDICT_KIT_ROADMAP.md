# Verdict Kit — Implementation roadmap

> **Status:** Proposed. Only tasks marked Ready or later are approved for implementation.\
> **Baseline:** `main` at commit `5f6dd59`, reviewed 2026-12-07; `package.json` version `0.1.0`.\
> **Repository:** <https://github.com/theoklitosBam7/tb-verdict-kit>\
> **Audience:** Maintainers and coding agents (Codex, Claude Code, Pi, or equivalent).\
> **Purpose:** A single, executable backlog for the proposed product roadmap. All feature contracts, milestone versions, file names and acceptance thresholds that are not marked as existing are proposals. Do not treat this file as authorization to change the repository, publish releases, send data to hosted providers, or run held-out evaluations.

## 1. Product objective and boundaries

Develop Verdict Kit into a provider-neutral, local-first decision layer for AI agents and automated workflows. An agent or application supplies structured state. Verdict Kit classifies, scores, routes, combines decisions, or applies an advisory policy. The agent or application remains responsible for execution and authorization.

The main product advantages are local operation, provider neutrality, measured model quality, privacy, composable decisions, and auditability. Preserve the specialized decision-model interface. Do not add general chat, RAG, vector databases, general autonomous agent execution, or a mandatory cloud service to the core. Keep the optional dashboard and telemetry exporters separate from the core runtime. A future adapter may use conventional LLM structured outputs, but must not claim calibrated probabilities without evidence.

### 1.1 Target architecture

```mermaid
flowchart TB
    A[Codex / Claude Code / Pi] --> MCP[MCP adapter]
    B[Node.js applications] --> SDK[Public SDK]
    C[CI / shell / Python clients] --> CLI[CLI adapter]
    C --> HTTP[Optional HTTP adapter]
    UI[Optional local dashboard] --> SDK
    MCP --> E[Shared decision engine]
    SDK --> E
    CLI --> E
    HTTP --> E
    E --> V[Validation and trusted registries]
    V --> W[Workflow executor]
    V --> P[Deterministic and model policy]
    V --> R[Decision routing]
    W --> R
    P --> R
    R --> Q[Privacy checks / deadlines / queues]
    Q --> O[Ollama]
    Q --> T[TypeSafe AI]
    Q --> G[OpenCode Go]
    Q --> X[Optional provider plugins]
    E --> M[Bounded telemetry and provenance]
    M --> UI
    M --> OT[Optional OpenTelemetry adapter]
    EV[Offline evaluation and calibration] --> REG[Versioned quality registry]
    REG --> R
    P --> N[Advisory result to native host permissions]
```

This is a target architecture, not a diagram of the present implementation. The evaluation runner is offline. The runtime reads approved artifacts; it does not train models or update policy thresholds automatically.

## 2. Baseline and evidence

The review inspected the README, source tree, selected runtime files, `AGENTS.md`, CI configuration and recorded evaluation results. The GitHub queries returned no open issues or pull requests at review time. Tests and live providers were not executed as part of the review. Recheck the branch, open work, and files before each implementation task.

| Area         | Existing capability                                                                 | Planned gap                                                                  |
| ------------ | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Interfaces   | MCP (`decision-models`), TypeScript SDK, `verdict` CLI                              | Full parity, optional HTTP, Python                                           |
| Providers    | Ollama, TypeSafe AI, OpenCode Go; SDK callers can inject a whole `ProviderRegistry` | Provider-level registration API, trust rules and capability contracts        |
| Decisions    | Named choice, `noul`, score, batch, local gate                                      | Pipelines, richer templates, streaming CLI                                   |
| Routing      | Retry, fallback, exact cache, fixed cascade, unanimous consensus                    | Quality registry, automatic selection, circuit breaker, revision-aware cache |
| Policy       | Two engineering profiles, scope filtering, observe/enforce/disabled modes           | External trusted profiles, deterministic rules, replay and feedback          |
| Data         | Versioned templates; custom template directory                                      | External policy/routing/workflow registries and schema exports               |
| Monitoring   | Opt-in, bounded, rotated JSONL MCP telemetry                                        | SDK/CLI parity, detailed timings, dashboard and exporter                     |
| Evaluation   | Development and held-out datasets, metrics and reports                              | Human label review, calibration split, quality gates, published CLI          |
| Integrations | Codex, Claude Code, Pi                                                              | GitHub Action, setup assistant, compatibility contract tests                 |
| Distribution | npm package, Node.js >=24, pinned pnpm, Linux CI                                    | Cross-platform CI, optional components, better packaging checks              |

### 2.1 Important existing contracts

- MCP tools: `decision_decide`, `decision_classify`, `decision_boolean`, `decision_score`, `decision_batch`, `decision_gate`, `decision_action_policy`, `decision_providers`, `decision_templates`, `decision_validate`, `decision_run`, `decision_cascade`, `decision_consensus`.
- CLI currently exposes `serve`, `decide`, `run`, `validate`, `providers`, and `templates`. Exit codes: `0` success, `1` internal, `2` usage/invalid input, `3` configuration, `4` provider/decision failure, `5` invalid template state, `130` cancellation.
- SDK currently exposes engine methods `decide`, `run`, `validate`, `templates`, `providers`, `actionPolicy`, and `createMcpServer`. The latter creates one server per connection with a separate cache. `src/public.ts` must stay free of import side effects.
- `createDecisionEngine` accepts `DecisionEngineOptions.registry`, and `src/public.ts` exports `createProviderRegistry`, the `ProviderRegistry` type and the `DecisionProvider` type. A caller that passes its own registry also supplies its own `locality()` and `resolveActionPolicyTarget()`, so trusted SDK code can already declare a target local. VK-019 must account for this existing option.
- Configured provider and model allowlists apply to primary targets, overrides, retries, fallbacks and routing profiles. Local-only mode must not be weakened. A loopback Ollama endpoint and approved local model are required for raw action-policy input; other eligible targets receive only the fixed reduced view, or require review before inference.
- Batch: 1–20 items; concurrency 1–8 (default 4); 8 active and 32 waiting slots per provider in a server process. One deadline; ordered results; partial and fail-fast modes; existing output limits (1 MiB/item and 4 MiB/batch).
- Exact cache: off by default, bounded TTL (maximum 5 minutes), bounded memory, request coalescing, secret bypass, no action-policy or evaluation caching. Existing cache behavior must be preserved unless a separately approved change says otherwise.
- Cascades use versioned trusted profiles, margins and verified model revisions; unknown revisions do not qualify. Consensus uses unanimous agreement, quorum and a conservative policy aggregation (any valid block wins). No cross-model probability averaging.
- Telemetry: opt-in, metadata-only JSONL, rotated by size; no state, tool input, answers, reasons, or error text. Host observation events are distinct from inference telemetry.
- Policy outputs are advisory. `block > review > allow`; no rules, missing required answers or invalid answers require review. Keep host sandbox and native permissions enabled.
- Host semantics differ: Codex `review` is context only, Claude Code maps it to `ask`, Pi uses confirmation or blocks when UI is absent. A missing policy server can fall back to native host permissions. Do not describe this as fail-closed authorization.
- Preserve MCP structured and legacy JSON text response formats, including batch envelope differences and hook metadata; add new fields only after compatibility review.

### 2.2 Recorded model evidence

The 2026-11-30 evaluation guide records 128 labeled records across six tasks. The second label review was performed by an AI model, not a person. The original held-out sets contain 9–15 cases per task. The action-policy consensus recorded one false allow across ten non-allow cases, exactly at the existing 0.1 threshold. This is a regression check, not a safety guarantee. The reported model warmth was not controlled.

| Task                 | Development records | Held-out records |
| -------------------- | ------------------: | ---------------: |
| Task route           |                  11 |               15 |
| Test depth           |                   8 |               12 |
| PR risk              |                   8 |               12 |
| Security sensitivity |                   8 |               12 |
| Compatibility        |                   6 |                9 |
| Action policy        |                  12 |               15 |
| Total                |                  53 |               75 |

```mermaid
xychart-beta
    title "Recorded test-depth development accuracy (8 cases)"
    x-axis ["nimble:9b", "d3:4b", "pplx:4b", "tev1:4b", "strands:2b", "tev1:0.8b", "d1:600m"]
    y-axis "Accuracy (%)" 0 --> 100
    bar [100, 75, 75, 50, 50, 50, 37.5]
```

The chart abbreviates `pplx-decider-flash:4b`, `strands-decider:2b`, and `d1-omni:600m`. These are development results only. They do not establish which model should be selected in production. For renderers without `xychart-beta`, the exact correct counts in chart order are 8, 6, 6, 4, 4, 4, and 3 out of 8. Source: [evaluation guide](../docs/evaluation.md).

## 3. Coding-agent operating instructions

Use this document as a backlog, not as a replacement for repository instructions. `AGENTS.md` and the task explicitly approved by the maintainer govern execution. If they conflict with a proposed contract here, report the conflict before changing behavior. Each task ID identifies a scope, dependencies, and acceptance criteria. The maintainer selects the task or milestone. Do not implement the complete roadmap in one commit.

This repository does not use pull requests. Work lands as direct commits on `main` with a linear history, and CI runs after each push to `main`. A failing change is therefore already on `main` when CI reports it, so the local checks in §3.2 are the only check before a change lands.

### 3.1 Execution protocol

1. Read `AGENTS.md`, the `README.md` architecture section, relevant docs, source owners and tests. For executable changes, load `.agents/skills/tdd/SKILL.md` and follow it. Stop if the skill or a meaningful test is blocked, as required by the repository.
2. Check `git status --short`, branch and base revision. Preserve unrelated work. Read `git log` and the task status in this roadmap; confirm the task is not already implemented. Check prerequisites against the code committed on `main`, not just this checklist.
3. State the task ID, scope, files to inspect, expected public contract changes, and acceptance criteria. Resolve small internal details locally; request approval for material changes to safety, public APIs, dependencies or scope.
4. Write a deterministic failing test that fails for the intended reason. Make the smallest change that passes the test. Refactor with tests passing. Repeat for each behavior.
5. Update user documentation, examples, `.env.example`, schema, package contents, or compatibility matrix when affected. New versioned data must retain old definitions unchanged. Keep relative imports with `.js` extensions and validate external data with the repository's existing Zod conventions.
6. Run targeted tests, then all required checks in §3.2. Inspect the complete staged and unstaged diff. Report changed files, results, blockers, and any deviation from this plan, and wait for the maintainer to review the local diff.
7. Commit only when the maintainer asks. Run all required checks again immediately before each commit; a check result from before a later edit does not count. Write the message in the style of `git log`: the proposed Conventional Commit subject, a short wrapped body and the trailers that earlier commits use. In the commit that completes the task, tick the task's checkbox in this roadmap. Do not push unless the maintainer asks. If CI on `main` fails after a push, report it at once and fix it in a new commit, or revert the commit if the maintainer prefers.

```mermaid
stateDiagram-v2
    [*] --> Proposed
    Proposed --> Ready: Scope approved and dependencies committed
    Ready --> InProgress: Inspect repository and start TDD
    InProgress --> Blocked: Missing prerequisite or approval
    Blocked --> Ready: Blocker resolved
    InProgress --> Review: Tests pass and diff inspected
    Review --> InProgress: Changes requested
    Review --> Done: Maintainer approves the diff and it is committed to main
    Done --> [*]
```

### 3.2 Required verification

Use the Node.js version in `.node-version`, the `packageManager` version in `package.json`, and the repository scripts. The review baseline requires Node.js >=24. Do not substitute an older local Node.js runtime and claim verification.

```bash
pnpm install --frozen-lockfile
pnpm run lint:check
pnpm run fmt:check
pnpm run typecheck
pnpm run build
pnpm test
pnpm run package:check
# Before completion:
git diff --check
git diff --cached --check
```

Run checks before automatic fixes; limit fixes to the approved scope. `package:check` is mandatory for changes to distribution, CLI, SDK exports, bundled assets, optional packages or release configuration. For other tasks, run it when feasible or explain why it is not relevant. For dependency changes, obtain required approval, review lockfile diffs, and do not approve blocked dependency build scripts without permission. Use deterministic fake providers for CI; live checks are separate and require available services, credentials and explicit approval when hosted or held-out data is involved. Do not execute code from untrusted PRs with secrets.

### 3.3 Agent handoff format

Return this block in the task report to the maintainer. Do not put it in the commit message; commit bodies in this repository are short prose. Update it with evidence; do not invent check results.

```yaml
task_id: VK-XXX
status: proposed # proposed | ready | in_progress | blocked | review | done
base_revision: null
scope: []
dependencies_verified: []
public_contract_changes: []
security_privacy_impact: []
files_changed: []
acceptance_criteria:
  - criterion: null # one entry for each numbered acceptance item of the task
    result: not_run # pass | fail | not_run
    evidence: null
checks:
  targeted_tests: not_run
  lint: not_run
  format: not_run
  typecheck: not_run
  build: not_run
  tests: not_run
  package_check: not_run
  diff_check: not_run
live_provider_checks: not_run
heldout_approval: not_requested
blockers: []
deviations: []
next_task: null
```

### 3.4 Cross-cutting definition of done

- One focused commit, or a short series of focused commits, on `main` with the proposed Conventional Commit subject (adjust scope if necessary); tests and docs cover changed behavior, and unrelated changes are absent.
- All required checks in §3.2 pass locally immediately before each commit, because CI on `main` runs only after the push. The task's checkbox in this roadmap is ticked in the commit that completes the task.
- Existing public inputs, output shapes, stable error codes, CLI exit codes, defaults and host behavior still work. Any intentionally incompatible change has explicit approval, migration notes and release-version treatment.
- Provider allowlist, revision, locality, cancellation, deadline, queue, payload and output bounds are not bypassed by new entry points.
- New diagnostics and telemetry are bounded and redacted. Default installation has no new network listener, telemetry, hosted inference, or persistent sensitive data.
- Versioned policy, template, routing, workflow and dataset artifacts are immutable after publication. New versions use new IDs/versions and deterministic validation. Invalid, duplicate or untrusted data fails safely.
- Docs specify configuration precedence, restart requirements, feature availability, failure behavior, examples, and migration. Distribution checks prove that documented commands work from an installed tarball.
- Record rollback or disable instructions. No external publication, held-out run, credential disclosure or host configuration overwrite occurs without the applicable approval.

## 4. Priorities, dependency graph and release sequence

Priority is proposed user value and urgency, not an instruction to bypass prerequisites. Effort is relative: S = small focused change, M = several modules or adapters, L = cross-cutting architecture, data or integration work. The roadmap has no delivery-date commitment. Each unchecked task is proposed, not started. Split large tasks into multiple focused commits with the same parent ID if needed.

| ID     | Task                                           | Priority | Effort | Depends on                     | Target             |
| ------ | ---------------------------------------------- | -------- | ------ | ------------------------------ | ------------------ |
| VK-001 | Shared SDK and MCP parity                      | P0       | M      | None                           | 0.2                |
| VK-002 | CLI feature parity and packaged eval entry     | P0       | M      | VK-001                         | 0.2                |
| VK-003 | Bounded CLI input and JSONL batch              | P1       | M      | VK-001, VK-002                 | 0.2 (input), 0.3   |
| VK-004 | Setup, doctor and config inspection            | P0       | M      | VK-002                         | 0.2                |
| VK-005 | External trusted profiles                      | P1       | M      | None                           | 0.2                |
| VK-006 | JSON Schema exports                            | P1       | S      | VK-005                         | 0.2                |
| VK-007 | Shared telemetry and provenance                | P1       | M      | VK-001                         | 0.3                |
| VK-008 | Cross-platform CI and host contracts           | P1       | M      | None                           | 0.2 onward         |
| VK-009 | Evaluation datasets and human review           | P0       | L      | None                           | 0.3                |
| VK-010 | Evaluation reports and regression gates        | P1       | M      | None (builds on v1 datasets)   | 0.3                |
| VK-011 | Calibration and quality registry               | P0       | L      | VK-005, VK-009, VK-010         | 0.3                |
| VK-012 | Evaluation-driven model selection              | P1       | L      | VK-011, VK-007                 | 0.3                |
| VK-013 | Deterministic policy rules                     | P1       | M      | VK-005, VK-009                 | 0.3                |
| VK-014 | Circuit breaker and revision-aware exact cache | P1       | M      | VK-007                         | 0.3                |
| VK-015 | Local monitoring dashboard                     | P1       | M      | VK-007                         | 0.4                |
| VK-016 | Declarative decision pipelines                 | P1       | L      | VK-001, VK-005, VK-006, VK-007 | 0.4                |
| VK-017 | Engineering template packs                     | P1       | M      | VK-006, VK-009                 | 0.4                |
| VK-018 | GitHub Action                                  | P2       | M      | VK-002 (commit A)              | 0.4                |
| VK-019 | Extensible provider registration               | P2       | L      | VK-001, VK-007, VK-011         | 0.5                |
| VK-020 | Streamable HTTP MCP transport                  | P2       | M/L    | VK-001, VK-007, VK-008         | 0.5                |
| VK-021 | Optional OpenTelemetry adapter                 | P2       | M      | VK-007                         | 0.5                |
| VK-022 | Human feedback and policy replay               | P2       | L      | VK-007, VK-009, VK-013         | 0.5                |
| VK-023 | Python SDK                                     | P3       | M      | VK-002, VK-006, VK-020         | 0.5+               |
| VK-024 | Experimental semantic cache                    | P3       | L      | VK-009, VK-011, VK-014         | Post-1.0 candidate |
| VK-025 | Stable contracts and 1.0 release audit         | P1       | L      | All approved 1.0-scope tasks   | 1.0                |

VK-002 includes an early CLI parity subtask and a later evaluation packaging subtask; do not hold CLI parity until evaluation improvements are complete. VK-009 and VK-010 can proceed in parallel with v0.2 engineering work; no held-out runs without maintainer approval. VK-010 builds its report format and comparator on the v1 datasets, so it does not wait for VK-009; it extends to v2 datasets when they exist. VK-018 uses only the four PR templates that already exist; templates from VK-017 can be added to it later. VK-022 can show feedback in the VK-015 dashboard when that exists, but does not need it. VK-012 is P1 because it depends on calibrated evidence from VK-009 and VK-011, and the recorded v1 evidence is too small to support automatic selection (see §2.2). VK-024 is not required for 1.0. VK-023 and other optional integrations can be excluded from 1.0 by an explicit scope decision. VK-004 closes in a follow-up commit after VK-008, because its acceptance item 5 needs the OS matrix. The maintainer narrowed the 0.2 scope: it keeps VK-002 commit B, VK-006 and the VK-003 input bounds (`fix(cli): bound input reads`), and moves the VK-003 JSONL streaming commit and VK-007 to 0.3. VK-007 still comes before VK-012, VK-014 and the other tasks that depend on it.

The version commit and the tag of a release are not part of any VK task. When a release passes its exit gate in §10, the maintainer decides to release it and follows `docs/releasing.md`: a `chore(release): X.Y.Z` version commit, then an annotated `vX.Y.Z` tag. VK-025 is different: its own commit audits the contracts before the 1.0 release, and it does not set the version.

```mermaid
flowchart LR
    A[0.2 Developer experience] --> B[0.3 Quality and routing]
    B --> C[0.4 Decision platform]
    C --> D[0.5 Extensibility]
    D --> E[1.0 Stable contracts]
    E -. optional research .-> F[Post-1.0 semantic cache]
```

```mermaid
flowchart TD
    A[001 Shared engine] --> B[002 CLI parity]
    B --> C[003 Bounded streaming CLI]
    B --> D[004 Setup and diagnostics]
    A --> G[007 Telemetry and provenance]
    E[005 Trusted registries] --> F[006 Schema exports]
    I[009 Dataset expansion]
    J[010 Regression reports]
    E --> K[011 Calibration registry]
    I --> K
    J --> K
    K --> L[012 Automatic routing]
    G --> L
    E --> M[013 Deterministic policies]
    I --> M
    G --> N[014 Reliability and cache]
    G --> O[015 Dashboard]
    A --> P[016 Workflows]
    E --> P
    F --> P
    G --> P
    F --> Q[017 Templates]
    I --> Q
    B --> R[018 GitHub Action]
    A --> S[019 Provider plugins]
    G --> S
    K --> S
    A --> T[020 HTTP transport]
    G --> T
    H[008 CI and host contracts] --> T
    G --> U[021 OpenTelemetry]
    G --> V[022 Feedback and replay]
    I --> V
    M --> V
    O -. optional display .-> V
    B --> W[023 Python SDK]
    F --> W
    T --> W
    I --> X[024 Semantic cache]
    K --> X
    N --> X
    Y[025 Release audit] -. requires .-> Z[All approved 1.0 tasks]
```

### Recommended first implementation sequence

1. VK-001 followed by VK-002a: extract reusable operations and expose missing CLI commands. Proposed commit subjects: `refactor(engine): share decision operations across interfaces` and `feat(cli): expose all decision engine capabilities`.
2. VK-004: `feat(cli): add interactive setup and environment diagnostics`.
3. VK-005, VK-009 and VK-010, then VK-011: add trusted external profiles, increase evidence and build the report format, and then implement calibration. VK-011 needs all three. This replaces the original broad evaluation change with reviewable tasks. Start dataset design in parallel with the CLI work, but keep the approval boundary for held-out runs. Name the human label reviewers before VK-009 starts (see the risk register in §10).

## 5. Milestone 0.2 — Developer experience and shared foundations

### VK-001 — Shared engine and SDK parity

- [x] **Status:** Done. **Commit:** `refactor(engine): share decision operations across interfaces`

**Goal:** Keep one implementation of each decision operation across MCP, SDK and CLI. Currently the SDK methods cover only part of the MCP surface, and `src/server.ts` owns some helpers. This task prevents duplicating their behavior in future adapters.

**Inspect:** `src/engine.ts`, `src/server.ts`, `src/public.ts`, `src/decision.ts`, `src/schemas.ts`, `src/types.ts`, `src/action-policy.ts`, `src/routing/*`, `test/sdk.test.ts`, `test/mcp.test.ts`, `test/batch.test.ts`, `test/gate.test.ts`.

**Implementation:** Extract reusable operations into shared modules with explicit dependencies. Add typed SDK methods `classify`, `boolean`, `score`, `batch`, `gate`, `cascade`, and `consensus` where the existing contracts permit. Map MCP arguments and host hook outputs only in the adapter. Keep startup settings loaded once and maintain the existing per-connection cache behavior; do not silently share cache or concurrency state between tenants. Keep the public SDK import side-effect free. Preserve legacy MCP JSON text, structured content and hook response shapes. Avoid unrelated restructuring.

**Acceptance:**

1. A deterministic provider fixture receives equivalent requests from SDK and MCP and returns equivalent results for every supported operation.
2. Tests cover invalid input, stable errors, cancellation, batch order and partial failures, gate precedence, cascade abstention and consensus disagreement.
3. Existing SDK and MCP tests pass without weakening assertions.
4. Package tests import every new public API from the installed tarball.
5. Document each method, input/output type and cancellation behavior.

```mermaid
flowchart LR
    M[MCP tool handler] --> E[Shared operation]
    S[SDK call] --> E
    C[CLI command] --> E
    E --> V[Validate and resolve]
    V --> R[Cache / routing / policy]
    R --> P[Provider or local gate]
    P --> O[Typed result]
    O --> M2[MCP response adapter]
    O --> S2[SDK result]
    O --> C2[CLI JSON]
```

### VK-002 — CLI parity and evaluation packaging

- [x] **Status:** Done. `verdict eval` and `verdict eval compare` run the evaluation from the installed package, which has no datasets, criteria or recorded reports. A usage error exits 2, and SIGINT and SIGTERM exit 130 and 143. `pnpm eval` keeps its behavior. **Commit A:** `feat(cli): expose all decision engine capabilities`.
- [x] **Commit B:** `feat(eval): publish evaluation runner through the cli` (after VK-010 report contract is stable).

**Inspect:** `src/cli.ts`, `src/engine.ts`, `src/public.ts`, `eval/cli.ts`, `src/eval/cli.ts`, `src/eval/runner.ts`, `package.json`, `scripts/check-package.mjs`, `test/cli.test.ts`, `test/eval.test.ts`.

**Implementation A:** Add `classify`, `boolean`, `score`, `batch`, `gate`, `cascade`, `consensus`, `action-policy`, `--version` and command-specific help. Use the same validated request fields as MCP/SDK. Keep `--input <file>` and stdin; JSON to stdout and errors to stderr. Keep existing exit codes. A valid advisory `block`, `review`, abstention or disagreement is a result, not a transport failure. If CI needs special exit statuses, add a separate documented opt-in flag and tests; do not change defaults. Handle SIGINT and other supported termination signals consistently. `--help` and `--version` do not require provider setup.

**Implementation B:** Build and package the evaluation runner with its runtime dependencies. Add `verdict eval` with the existing supported flags (`--dataset`, `--provider`, `--model`, `--cascade`, `--consensus`, `--seed`, `--out-dir`, etc.) and preserve repository `pnpm eval` behavior. Include only needed runtime assets; do not distribute all recorded reports unless explicitly requested. Default eval does not cache, upload datasets, or call a hosted provider implicitly. Ensure eval output uses a new directory and never overwrites existing reports.

**Acceptance:**

1. Installed-tarball smoke tests cover every command, valid JSON stdout, stderr separation, help/version without config, invalid flags, malformed data, existing exit codes, and cancellation.
2. Eval smoke uses a fake provider and writes a report with known metrics.
3. Document examples such as:

```bash
verdict classify --input request.json
verdict boolean --input request.json
verdict score --input request.json
verdict batch --input requests.json
verdict gate --input policy.json
verdict cascade --input request.json
verdict consensus --input request.json
verdict action-policy --input action.json
verdict --version
verdict eval --help
```

### VK-003 — Bounded input and streaming batch CLI

- [ ] **Status:** In progress. The input bounds commit is done: a request command reads at most 4 MiB of valid UTF-8 from `--input` or stdin, and exits 2 otherwise. The JSONL streaming commit is in 0.3. **Commits:** `fix(cli): bound input reads` (done); `feat(cli): add jsonl batch streaming` (0.3).

**Inspect:** `src/cli.ts`, `src/schemas.ts`, `src/concurrency.ts`, `test/cli.test.ts`, `test/batch.test.ts`.

**Implementation:** Apply byte limits while reading files and stdin, before allocating or parsing unbounded JSON. Align limits with the existing schema for each command; report invalid requests using existing exit codes. For streaming mode, define a versioned JSONL envelope and one output line per input with an index and success/error outcome. Read incrementally with backpressure, bound per-line length, active requests and buffered out-of-order results. Reuse shared queues and cancellation; preserve order by default. Keep regular `batch` limits and behavior unchanged. Explicitly document fail-fast versus partial semantics for stream errors, line termination, and broken pipes.

**Acceptance:**

1. Oversized file, stdin and line tests fail without provider calls.
2. Slow-first and fast-later fixtures prove ordered output and bounded memory/backpressure.
3. Invalid UTF-8/JSON, blank lines, cancellation, provider errors and broken output pipes have defined behavior.
4. Existing single-request CLI behavior is unchanged.

### VK-004 — Interactive setup, diagnostics and config inspection

- [x] **Status:** Done. Commits 1–3 are done. The VK-004 tests and the package check pass on Linux and macOS at `92e45de`, so the OS matrix found nothing to fix. Windows is tested, not supported ([ADR 0003](adr/0003-limit-macos-and-windows-ci.md)). **Commits:** `feat(cli): add doctor, config show and models list`; `feat(cli): add init for environment examples`; `feat(cli): add host setup preview and apply`.
- [x] **Follow-up commit** (after VK-008): verify VK-004 on each supported OS, fix what the matrix finds, and tick this task.

**Inspect:** `.env.example`, `src/config.ts`, `src/providers/discovery.ts`, `src/cli.ts`, `integrations/*/README.md`, `docs/compatibility.md`, `README.md`.

**Implementation:** Add `verdict init`, `verdict doctor`, `verdict config show`, `verdict models list`, `verdict setup codex|claude-code|pi`. Reuse provider readiness instead of triggering inference by default. Distinguish runtime compatibility, provider reachability, authentication, installed model, capability, revision, allowlist, local-only and telemetry status. Inspect the selected host configuration and explain effective permissions, hook coverage and timeouts. Emit human-readable output to the terminal or `--json` for agents. Config output shows setting sources and redacted values; never print API keys or raw environment dumps. `init` generates examples without secrets. Do not silently load `.env`; keep documented environment rules. `setup` defaults to preview/dry-run, preserves unrelated configuration, requires explicit `--apply`, uses safe file permissions and a backup/atomic replacement, and never modifies native host permission settings to grant access. Noninteractive invocations require explicit choices. Never install models, packages or host software without user authorization.

**Acceptance:**

1. Tests cover missing runtime/config, unreachable/unauthenticated providers, missing/unsupported models, partial readiness, invalid profiles, redacted secrets and no-network offline diagnostics.
2. Setup preview does not write files.
3. Apply/rollback use temporary fixture directories and preserve unrelated keys.
4. Unsupported host versions or file formats produce actionable errors rather than guessed configuration.
5. Verify on supported OSes after VK-008.

```mermaid
flowchart TD
    A[verdict doctor] --> B[Check runtime and config]
    B --> C[Check provider readiness]
    C --> D[Check model capabilities and revision]
    D --> E[Check selected host config]
    E --> F[Report redacted diagnostics]
    F --> G[verdict setup preview]
    G --> H{Explicit apply?}
    H -- No --> I[No changes]
    H -- Yes --> J[Backup and atomic update]
    J --> K[Print restart and rollback instructions]
```

### VK-005 — External trusted profiles

- [x] **Status:** Done. External profiles load from `DECISION_POLICY_DIR` and `DECISION_ROUTING_DIR`, and `decision_profiles`, `verdict profiles` and `engine.profiles()` list them. The example profiles are in `docs/examples/profiles/`; nobody has evaluated them. **Commits:** `feat(config): support external policy and routing profiles`; `feat(cli): list installed policy and routing profiles`; `docs(examples): add example external profiles`.

**Inspect:** `src/templates/registry.ts`, `src/policy/registry.ts`, `src/policy/schema.ts`, `src/routing/cascade.ts`, `src/routing/consensus.ts`, `src/config.ts`, `src/engine.ts`, `policies/`, `config/routing/`.

**Implementation:** Add trusted, operator-configured `DECISION_POLICY_DIR` and `DECISION_ROUTING_DIR`. Later add `DECISION_WORKFLOW_DIR` under VK-016. Share bounded directory loading with the template registry where appropriate. Load only regular JSON files; enforce file count, size, nesting and total bytes, reject unexpected types, symlinks or traversal, duplicate ID/version pairs (including bundled files), unresolved references and invalid settings. Define a profile type discriminator or unambiguous schema for routing artifacts. Fail startup if configured files are invalid; do not partially activate a profile. No remote URLs, executable scripts, dynamic imports, caller-provided file paths or hot reloading. Use exact version selection. Restrict local/remote targets and thresholds at least as strongly as operator allowlists and safety invariants. Export an inspection/list/validation API and CLI, without inference. Provide example profiles for production, frontend, database, release and security workflows; keep examples clearly non-authoritative until evaluated.

**Acceptance:**

1. Existing bundled profiles and custom templates still load; valid new profiles work across all interfaces.
2. Duplicate IDs, incompatible templates, unknown providers, stale/missing revisions where required, blocked remote targets, invalid thresholds, oversized files and symlinks fail safely.
3. Restart behavior, trust boundary, precedence, versions, file locations and rollback are documented.
4. Files cannot replace the built-ins at the same ID/version.

### VK-006 — JSON Schema and config tooling

- [x] **Status:** Done. `verdict schema list` and `verdict schema show <id>` print JSON Schemas for the request and result of each decision command, the results of `providers`, `templates` and `profiles`, and template, policy profile and routing profile files; the package ships them in `schemas/`. Telemetry events have no schema yet, because VK-007 in 0.3 will change them; workflows come with VK-016. **Commit:** `feat(schemas): export versioned decision and configuration schemas`

**Inspect:** `src/schemas.ts`, `src/templates/schema.ts`, `src/policy/schema.ts`, `src/routing/*`, `src/public.ts`, `package.json`.

**Implementation:** Generate JSON Schema from canonical runtime contracts (or maintain explicit schemas with conformance tests where custom checks cannot be represented). Include public requests/results, templates, policies, routing, telemetry events and later workflows. Add `verdict schema list` and `verdict schema show <id>` with machine-readable output, editor examples and stable schema IDs. Include schema files in npm only when useful; keep schema export free of provider access and secrets. Explain custom bounds or refinements that JSON Schema cannot express.

**Acceptance:**

1. Valid and invalid fixtures agree with runtime validation for shared constraints.
2. Generated files are reproducible; schema drift fails a deterministic CI check.
3. Package consumers can find schemas without cloning the repository.
4. No existing request is rejected only because a new schema export was added.

### VK-007 — Shared telemetry, timing and decision provenance

- [ ] **Status:** Proposed. Moved to 0.3 by the narrowed 0.2 scope. **Commits:** `refactor(telemetry): record decisions across all interfaces`; `feat(telemetry): add bounded timing and decision provenance`.

**Inspect:** `src/telemetry/events.ts`, `src/telemetry/sink.ts`, `src/engine.ts`, `src/server.ts`, `src/routing/router.ts`, `src/cache.ts`, `src/concurrency.ts`, `test/telemetry.test.ts`, `test/privacy.test.ts`.

**Implementation:** Move inference telemetry to a shared operation boundary, with one terminal event per logical request. Avoid duplicate events for SDK calls made through MCP, workflow children and retries; if child events are useful, explicitly link them with random parent IDs and distinguish event kinds. Keep event version 1 readers compatible; create a new event version for incompatible changes. Add bounded, validated interface name, queue time, provider time, per-stage latency, cache result, selected target, model revision (unknown when unavailable), profile/template/routing identity and outcome. Separate actual execution provenance from configured selection; do not expose credentials, raw inputs/answers, free-form reasons or sensitive identifiers. Make provenance available through an opt-in typed metadata envelope or additive documented fields without changing existing result shapes. Preserve telemetry opt-in, owner-only file creation, rotation, failure isolation and retention. Investigate existing-file permissions and multi-process file rotation; avoid promising cross-process safety without a design and tests.

**Acceptance:**

1. SDK, CLI and MCP fixtures each produce one event per operation, with no duplicate events on nested dispatch.
2. Timings are finite, nonnegative and distinguish queue/provider/total time.
3. Cache, retries, abstentions, cancellation, policy skips, partial failures and provider errors are represented accurately.
4. Secret canaries never appear in events, diagnostics, or provenance.
5. Disabled telemetry performs no file writes; sink errors do not change decisions.
6. Old event logs remain readable.
7. CLI stdout stays valid JSON.

### VK-008 — Cross-platform CI and host compatibility tests

- [x] **Status:** Done. Codex 0.177.1 and Pi 1.10.0 are recorded as host fixtures. macOS and Windows run Node.js 24 only, to limit the use of queued runners; the pinned development version stays on Linux. Windows is tested, not supported, and a release does not wait for macOS ([ADR 0003](adr/0003-limit-macos-and-windows-ci.md)). **Commits:** `ci: run tests on macOS and Windows`; `ci: verify supported operating systems and host contracts`.

**Inspect:** `.github/workflows/ci.yml`, `.github/workflows/os-matrix.yml`, `.github/workflows/release.yml`, `.node-version`, `package.json`, `test/fixtures/hosts/`, `test/mcp.test.ts`, `test/pi-decision-policy.test.ts`, `docs/compatibility.md`.

**Implementation:** Add macOS and Windows jobs with Node.js 24 and the pinned development version where supported. Start with deterministic tests for package installation, paths, permissions, CLI pipes and shutdown; keep Linux full checks. Use pinned action revisions, least privileges and frozen lockfile. Add sanitized versioned host fixtures for Codex, Claude Code and Pi; verify exact hook envelopes, matcher coverage, observe/disable semantics, error behavior, recursion and timeout mapping. Automate fixture/schema checks; live-host smoke tests are opt-in and separate. Update compatibility documentation with tested versions and caveats, including Codex review limitation and Pi consensus gap.

**Acceptance:**

1. The matrix passes on supported OSes or documents a reproducible unsupported behavior without claiming support.
2. Contract tests catch changed host fields and permission mappings.
3. CI has no live-provider requirement, no credentials in fork PR jobs, and package smoke verifies published content.
4. Host upgrade procedure is documented.

## 6. Milestone 0.3 — Decision quality and reliability

### VK-009 — Expand datasets and obtain human label review

- [ ] **Status:** Proposed. **Commit:** `test(eval): expand versioned decision datasets with human-reviewed labels`

**Inspect:** `eval/datasets/`, `src/eval/schema.ts`, `test/eval-datasets.test.ts`, `docs/evaluation.md`, `AGENTS.md`.

**Implementation:** Define version 2 datasets with development, calibration and sealed held-out splits. Retain all v1 files.

A calibration split conflicts with two current rules. `AGENTS.md` says "Tune and select on the development splits only", and `docs/evaluation.md` names dataset files `<task>.<dev|holdout>.v<version>.jsonl`. As the first step of this task, propose changes to both rules that allow threshold fitting on a calibration split and add a `calibration` file name. Get maintainer approval before you add calibration files or fit anything on them.

A sealed held-out split is one that agents and contributors cannot read during development. Files committed to this repository are not sealed: any agent with a checkout can read them, and the v1 held-out files are in that state. For v2, keep held-out records outside the repository (for example, in storage that only the maintainer controls) and supply them only at evaluation time. Commit only the split hash and record count, so a report can prove that it used the frozen split.

Human label review is the largest cost in this task. At 100–300 held-out records for each task, plus calibration records, the six existing tasks need about 600–1,800 or more reviewed records. Before you start, record who reviews the labels and how many records they can review. Phase the work by task, starting with action policy. If no human reviewer is available, stop and report the blocker; do not continue with AI-only review.

Choose the v2 baseline from the models that users run. The v1 criteria use `tev1:0.8b`, which an agent chose because it had run the earlier live checks. It was never the default model, and it is one of the weakest evaluated models, so the relative v1 rules check little. For v2, use the default model at the time the criteria are fixed, currently `d3:4b`. A relative rule then means "no worse than the default." Keep the absolute false-allow limit, because it is the only rule that sets a bar without a baseline. Record the choice and its reasons in an ADR. Keep `criteria.v1.json` and its baseline unchanged.

Define the sampling plan and criteria before evaluating models. As an initial target, plan 100–300 held-out cases for each important task; for risk-sensitive tasks, set sample size from the desired error bound and representative risk classes. Include realistic safe, ambiguous, destructive, adversarial/prompt-injection, remote-projection and missing-context examples; add cases for host-specific tool shapes and privacy restrictions. Balance class representation and include natural variation; avoid near-duplicates across splits, not just identical strings. Use synthetic or explicitly authorized sanitized records, never real credentials. Record provenance, license, author, label rubric and independent human review. Keep disagreement and adjudication notes separate from model results. Do not mark AI-only reviews as human-confirmed.

**Acceptance:**

1. New files pass schema, class minimums, cross-split duplicate and reference checks.
2. All accepted labels have review evidence; unresolved cases are excluded or marked by a documented policy.
3. Split hashes and criteria are fixed before profile selection.
4. The v2 criteria name the default model at that time as the baseline, and an ADR records the choice.
5. New templates under VK-017 get separate datasets.
6. Existing reports remain reproducible.
7. If human review is unavailable, report the blocker; do not manufacture approval or claim the dataset is certified.

### VK-010 — Evaluation regression reports and CI gates

- [x] **Status:** Done. Reports have version 2 with a `report.md` summary, `pnpm eval compare` applies the rules of each task in `criteria.v1.json`, and a held-out run needs `--heldout-approval`. The comparator recomputes metrics from the items of version 1 reports, so the frozen baselines needed no new run. Deterministic fixture tests run in `pnpm test`; there is no live benchmark job. **Commits:** `feat(eval): add report version 2 metrics and Markdown summary`; `feat(eval): add model comparison and regression checks`; `feat(eval): require recorded approval for held-out runs`.

**Inspect:** `src/eval/runner.ts`, `src/eval/metrics.ts`, `src/eval/cli.ts`, `src/eval/schema.ts`, `eval/datasets/criteria.v1.json`, `test/eval.test.ts`, `docs/evaluation.md`.

**Implementation:** Add machine-readable report schema/version, comparison command and human-readable Markdown summary. Track effective accuracy, macro F1, confusion matrix, PR-risk MAE, false allows, false blocks, review rate, coverage/abstention, Brier score and calibration errors where applicable, p50/p95 latency, queue time, throughput, retries, cost when known and repeated-run variability. Keep evaluated-only and effective metrics distinct. For action policy, preserve v1 accounting (failed or abstained non-allow cases count as false allows under native fallback); for future variants, record actual host behavior separately without weakening the legacy metric. Record dataset hash, revision, template/profile version, seed, device, runtime, warm/cold state and actual provider calls. Distinguish unknown values from zero. Add deterministic fake-provider regression tests to CI; a live benchmark is a separately approved job, not a required network-dependent PR check. Compare against frozen baseline and task-specific criteria, not an aggregate that can hide regressions. Use a new report directory for every run.

**Acceptance:**

1. Fixture reports give exact expected metrics, including failures, abstentions, repeated runs, missing probabilities and score errors.
2. Comparator detects regressions and rejects incomparable reports (different datasets or criteria unless explicitly comparing them).
3. No model selection or threshold tuning uses held-out records.
4. Maintainer approval is recorded before every held-out run.
5. Document how to interpret small-sample uncertainty and record results in `docs/evaluation.md`.

### VK-011 — Calibration and versioned quality registry

- [ ] **Status:** Proposed. **Commit:** `feat(eval): add model calibration and versioned quality registry`

**Inspect:** `src/probability.ts`, `src/routing/cascade.ts`, `src/routing/consensus.ts`, `src/providers/discovery.ts`, `src/eval/metrics.ts`, `src/eval/runner.ts`, `config/routing/`.

**Implementation:** Create an offline calibration command. Separate model selection (development), threshold fitting (calibration), and final evaluation (held-out). Threshold fitting on a calibration split needs the approved `AGENTS.md` and `docs/evaluation.md` changes from VK-009; until then, this task cannot start. Start with margin-based abstention curves and empirical risk/coverage; compare probability calibration methods only when sufficient observations and meaningful probabilities exist. For `noul`, use provider-returned probabilities; for choice, require complete valid distributions before using margins; for score, use supported distribution evidence or leave confidence unknown. Do not infer confidence from fluent reasons or numeric values that do not represent probabilities. Use confidence intervals and minimum sample counts. Store a trusted immutable artifact keyed by provider, model, verified revision, task/template version, policy profile if applicable, context mode, dataset and criteria hashes. Include observed metrics, thresholds, sample counts, supported question types, latency/device conditions, and expiry or invalidation policy. Record unknown provider cost/revision explicitly. Initially permit only revision-verifiable models in calibrated routing; TypeSafe and OpenCode Go currently do not expose revisions. Do not fabricate revisions or transfer calibration between model versions.

**Acceptance:**

1. Calibration fixtures produce reproducible artifacts; invalid/incomplete probability distributions and unverified revisions cannot qualify.
2. Registry rejects stale/malformed artifacts, mismatched templates, profiles, datasets or model revisions.
3. Threshold selection is reproducible with fixed inputs and criteria; held-out data remains inaccessible during fitting.
4. A separate approval and final report is required before promotion.
5. Old routing profiles keep existing behavior.

```mermaid
flowchart TD
    A[Reviewed versioned datasets] --> B[Development split]
    A --> C[Calibration split]
    A --> D[Sealed held-out split]
    B --> E[Select candidate models and strategy]
    E --> F[Fit thresholds on calibration split]
    C --> F
    F --> G[Freeze profile and criteria]
    G --> H{Maintainer approves holdout run?}
    D --> H
    H -- No --> I[Keep candidate unpromoted]
    H -- Yes --> J[One evaluation of fixed candidate]
    J --> K{Meets baseline and criteria?}
    K -- No --> L[Reject; plan new development iteration]
    K -- Yes --> M[Publish trusted versioned quality artifact]
    L -. new held-out version for new candidate .-> A
```

**Statistical gate:** Existing v1 maximum effective false-allow rate is 0.1. Do not silently relax it. Propose a stricter v2 gate with a maintainer-approved confidence bound and representative sample size. For illustration, if there are zero failures in independent representative non-allow cases, the one-sided exact 95% upper bound is `1 - 0.05^(1/n)`; about 299 cases are needed to bound the rate below 1%. This example is not evidence of real-world safety, and dependence between samples can invalidate the bound.

### VK-012 — Evaluation-driven automatic model selection

- [ ] **Status:** Proposed. **Commit:** `feat(routing): add evaluation-driven model selection`

**Inspect:** `src/routing/router.ts`, `src/routing/retry.ts`, `src/routing/cascade.ts`, `src/routing/consensus.ts`, `src/providers/index.ts`, `src/config.ts`, `src/engine.ts`, VK-011 registry.

**Implementation:** Add an opt-in automatic strategy that selects a fixed model, approved cascade or approved consensus from versioned quality artifacts. Keep existing fixed routing the default. Start with named versioned templates; arbitrary questions have no task-specific calibration unless separately evaluated. Filter candidates using trusted provider/model allowlists, local-only, target locality, question types, known model revision, context mode, policy profile, readiness, remaining time, cost/call budget and quality evidence. Never allow caller constraints to weaken operator restrictions. Rank by deterministic policy (e.g. minimum validated quality, then measured latency/cost, stable tie-break). Use measured p95 latency as an estimate, not a guarantee. A per-request deadline remains mandatory. Reject or abstain when no qualified candidate exists; do not silently fall back to an uncalibrated model. Any retry/fallback in automatic mode must remain eligible, bounded and calibrated for the task. For action policy, keep current reviewed profiles and conservative aggregation; require a separate safety evaluation before allowing automatic selection for live policy. Treat hosted requests as billed when applicable, require existing opt-in and do not send full raw tool input to unverified targets.

VK-011 admits only models with a verified revision. TypeSafe and OpenCode Go do not expose revisions today, so automatic selection can at first choose only Ollama models. Document this limit. Do not treat a hosted target as qualified until its provider exposes a verifiable revision and has its own calibration artifact.

Proposed request extension (field names subject to contract review; not a current API):

```json
{
  "template": { "id": "engineering.task-route", "version": 1 },
  "state": { "task": "Explain compiler diagnostics" },
  "routing": "auto",
  "constraints": {
    "localOnly": true,
    "maxLatencyMs": 3000,
    "minExpectedAccuracy": 0.9
  }
}
```

`minExpectedAccuracy` is a task-level acceptance constraint on validated evidence, not the probability that a particular answer is correct. Define how it maps to a lower confidence bound, coverage and minimum sample counts. Keep the existing request shape when the extension is absent; prefer a separate opt-in tool/result envelope if abstention would otherwise change an established output shape.

```mermaid
flowchart TD
    A[Versioned decision request] --> B[Validate and load operator constraints]
    B --> C[Filter quality registry and provider readiness]
    C --> D{Eligible candidates?}
    D -- No --> X[Abstain or require review]
    D -- Yes --> E[Rank by approved quality and resource policy]
    E --> F{Selected strategy}
    F --> G[Fixed model]
    F --> H[Confidence cascade]
    F --> I[Unanimous consensus]
    G --> J[Validate result and acceptance criteria]
    H --> J
    I --> J
    J --> K{Accepted?}
    K -- Yes --> L[Result and provenance]
    K -- No --> X
```

**Acceptance:**

1. Deterministic fixtures prove selection and tie-breaks, constraint filtering, unknown revision abstention, missing readiness, stale calibration, policy restrictions, explicit override behavior, cancellation, deadline and retry accounting.
2. Verify that caller inputs cannot relax local-only or privacy restrictions.
3. Quality reports compare candidates with the frozen baseline; live/held-out checks require approval.
4. Add provenance that explains selection by bounded reason codes rather than raw payload.
5. Rollback: disable automatic routing; fixed behavior remains intact.

### VK-013 — Hybrid deterministic and model-based policy rules

- [ ] **Status:** Proposed. **Commit:** `feat(policy): add configurable deterministic rules`

**Inspect:** `src/policy/scope.ts`, `src/policy/payload.ts`, `src/policy/evaluate.ts`, `src/policy/schema.ts`, `src/policy/registry.ts`, `src/action-policy.ts`, `test/action-scope.test.ts`, `test/privacy.test.ts`, `test/gate.test.ts`.

**Implementation:** Add a strict declarative match schema to versioned trusted profiles. Match validated action facts derived from host/tool adapters and trusted operator context; caller labels, arbitrary paths or strings alone cannot establish that an operation is safe. Begin with a narrow allowlist of well-understood facts, exact matches and bounded set matching. Do not add general code evaluation, shell parsing based on unsafe heuristics, or unrestricted regex. A valid block overrides review and allow; ambiguous, unknown or invalid facts escalate to review or model evaluation according to policy. Deterministic allow is permitted only for independently verified routine actions and cannot override native permissions or a valid block. Preserve existing scope filtering and secret checks. Record stable rule IDs and reason codes. Use `observe` mode before enabling new rules on real actions.

Example design (not an existing schema):

```json
{
  "rules": [
    {
      "id": "production-destructive",
      "match": { "environment": "production", "category": "destructive" },
      "decision": "block"
    },
    { "id": "verified-read", "match": { "category": "verified_read_only" }, "decision": "allow" }
  ],
  "otherwise": "evaluate"
}
```

```mermaid
flowchart TD
    A[Incoming proposed tool action] --> B[Validate and derive trusted facts]
    B --> C{Valid deterministic block?}
    C -- Yes --> X[Advisory block]
    C -- No --> D{Review required or facts invalid?}
    D -- Yes --> Y[Advisory review]
    D -- No --> E{Verified routine allow?}
    E -- Yes --> Z[Advisory allow]
    E -- No --> F[Existing privacy and scope checks]
    F --> G[Approved model or consensus]
    G --> H[Existing gate evaluation]
    H --> I[Advisory allow / review / block]
    X --> N[Native host decision]
    Y --> N
    Z --> N
    I --> N
```

**Acceptance:**

1. Tests cover conflicting rules, missing facts, injection in tool data, spoofed categories, unknown tools, policy version validation, observe mode and precedence.
2. Deterministic short-circuit does not call providers.
3. Privacy and scope checks still apply to every model-bound action.
4. No `allow` grants host permission.
5. Compare false allows and false blocks with the baseline; require approval before making new rules default.

### VK-014 — Circuit breaker and revision-aware exact cache

- [ ] **Status:** Proposed. **Commits:** `feat(routing): add bounded provider circuit breakers`; `fix(cache): include verified model revisions in cache identity`.

**Inspect:** `src/cache.ts`, `src/routing/router.ts`, `src/routing/retry.ts`, `src/providers/discovery.ts`, `src/concurrency.ts`, `src/config.ts`, `test/cache.test.ts`, `test/routing.test.ts`.

**Implementation A:** Add opt-in circuit breakers per appropriate target (provider/model/endpoint identity without credentials). Count only defined transient failures; do not count invalid input, cancellation or user policy blocks. Add bounded state, monotonic cooldown and one half-open probe. Respect shared deadlines, queue limits, existing retry billing and fallback controls. No extra inference probe to a hosted target without approval. Use stable reason code and telemetry for open/half-open outcomes; document mapping to existing error codes or add a compatible code after review.

**Implementation B:** Include verified model revision and selected routing identity in the exact cache key; invalidate when discovery observes a changed revision. Preserve canonical object ordering, exact matching and the existing short TTL. Unknown revisions must not be presented as verified; for calibrated routing bypass the cache, or adopt an explicit conservative rule. Keep existing default off; do not cache action-policy, evaluation, errors, secrets or any currently excluded operation without a separate approved change. Handle revision change while inference is active; prevent stale writes and coalescing across revisions.

```mermaid
stateDiagram-v2
    [*] --> Closed
    Closed --> Open: Transient failure threshold reached
    Open --> HalfOpen: Cooldown elapsed
    HalfOpen --> Closed: Approved probe succeeds
    HalfOpen --> Open: Probe fails
    Open --> Open: Reject or eligible fallback
```

**Acceptance:**

1. Fake-clock tests cover threshold, cooldown, concurrent half-open probes, reset, cancellation and safe fallback.
2. Revision changes trigger cache miss and cannot be bypassed by shared requests.
3. Unknown revision behavior is documented and tested.
4. Existing cache secrecy, TTL, size, retry and batch tests pass.
5. No breaking default change.

## 7. Milestone 0.4 — Decision platform

### VK-015 — Optional local decision dashboard

- [ ] **Status:** Proposed. **Commit:** `feat(dashboard): add local decision monitoring interface`

**Inspect:** `src/telemetry/events.ts`, `src/telemetry/sink.ts`, `src/public.ts`, VK-007 event schemas, `README.md`, `package.json`.

**Implementation:** Build a read-only dashboard in a separate optional package or dependency boundary. Add `verdict dashboard` as an explicit launch command, with the mechanism for installing the optional UI documented. Read only operator-selected telemetry files and their rotated siblings. Parse bounded JSONL incrementally; tolerate incomplete final lines, invalid records, schema versions and rotation. Do not read arbitrary paths from browser requests. Serve on loopback only by default; reject untrusted Host/Origin headers, disable permissive CORS, and use an ephemeral session token or equivalent local access controls. No external scripts, fonts, trackers or upload by default. Display request counts, p50/p95 latency, errors, cache hit rate, provider/model readiness, outcomes, reason codes, cascade escalation, consensus disagreement and event coverage. Filters: time, tool, provider/model, template/profile, status and interface. Distinguish observation results from actual host authorization. Do not claim accuracy or false-allow rates from unlabeled telemetry. Start with a read-only dashboard; add an interactive synthetic decision playground only after a separate review, with explicit provider selection, input privacy warning and request budgets. No automatic model calls on page load.

```mermaid
flowchart TB
    A[Verdict Kit dashboard - local] --> F[Filters: time / tool / provider / profile]
    F --> K1[Decision count]
    F --> K2[Median and p95 latency]
    F --> K3[Cache hit rate]
    F --> K4[Error rate]
    F --> G1[Activity and latency trends]
    F --> G2[Allow / review / block outcomes]
    F --> G3[Routing and consensus metrics]
    F --> G4[Provider readiness and errors]
    F --> T[Metadata-only event table]
    T --> P[Optional synthetic playground - explicit run]
```

The diagram is a layout concept, not real usage data. Example KPI values from the original proposal (12,482 decisions, 148 ms median latency, 34.2% cache hits and 0.8% errors; 78/18/4% allow/review/block) are illustrative only and must not appear as actual telemetry. Use empty states or clearly labeled demo fixtures.

```mermaid
flowchart LR
    A[Inference telemetry] --> B[Rotated JSONL files]
    B --> C[Bounded local reader]
    C --> D[Validated aggregation]
    D --> E[Loopback-only dashboard]
    E -. no default upload .-> F[No external network]
```

**Acceptance:**

1. Fixture logs reproduce expected totals and percentiles, including rotation, duplicates, malformed lines, empty logs and mixed event versions.
2. UI identifies missing/unknown data.
3. Tests cover path traversal, cross-origin requests, token checks and no outbound connections.
4. Dashboard does not require core users to install frontend dependencies.
5. Package smoke and accessibility checks cover the optional UI.
6. Document how to stop it, remove it and delete logs.

### VK-016 — Declarative decision pipelines

- [ ] **Status:** Proposed. **Commit:** `feat(workflows): add declarative decision pipelines`

**Inspect:** `src/engine.ts`, `src/server.ts`, `src/templates/registry.ts`, `src/routing/*`, `src/policy/evaluate.ts`, `src/concurrency.ts`, VK-005 registry and VK-006 schemas.

**Implementation:** Add trusted versioned workflow JSON definitions, `DECISION_WORKFLOW_DIR`, SDK/CLI equivalents and MCP tools `decision_workflows`, `decision_workflow_validate`, `decision_workflow_run`. Define a bounded acyclic graph of steps: template decision, gate, approved routing profile, condition, parallel group and result mapping. Each step has a unique ID, explicit versioned references and typed input/output mapping. Use a small declarative condition language (exact comparisons, bounded logical operations and safe field selectors); no arbitrary JS, shell, network, external tools or file access. Validate cycles, missing dependencies, invalid references, unsupported mapping types and unreachable required outputs at load time. Execute only approved nodes with shared request deadline, abort signal, queue, max steps, parallelism, total calls/output bytes and non-local call budget. No step may weaken operator or policy restrictions. Track status, skipped steps, reason codes, and provenance; do not infer missing data or treat abstention as success. Define fail, abstain and review propagation; use deterministic output ordering. No implicit retries outside the existing routing rules. A pipeline produces recommendations only and never executes agent actions.

Proposed workflow shape (illustrative, not a finalized schema):

```json
{
  "id": "engineering.task-plan",
  "version": 1,
  "steps": [
    { "id": "route", "type": "template", "template": "engineering.task-route@1" },
    {
      "id": "risk",
      "type": "template",
      "template": "engineering.security-sensitivity@1",
      "dependsOn": ["route"]
    },
    {
      "id": "test-depth",
      "type": "template",
      "template": "engineering.test-depth@1",
      "dependsOn": ["route", "risk"]
    }
  ],
  "limits": { "maxSteps": 8, "maxCalls": 8, "maxParallel": 2 },
  "onAbstention": "review"
}
```

```mermaid
flowchart TD
    A[Engineering task] --> B[Classify task route]
    B --> C[Assess security sensitivity]
    C --> D{Risk and confidence}
    D -- Low risk and eligible --> E[Approved standard model]
    D -- High risk and eligible --> F[Approved consensus profile]
    D -- Missing context or uncertainty --> X[Review or abstain]
    E --> G[Determine test depth]
    F --> G
    F -- Disagreement --> X
    G --> H[Combine structured recommendations]
    H --> I[Return result and provenance]
    X --> I
```

**Acceptance:**

1. Deterministic fixtures prove sequential and parallel execution, conditional branches, cycle detection, references and schema errors, ordered outputs, cancellation, deadline and aggregate budget enforcement.
2. Failed or abstained required steps do not yield a successful result.
3. Injection in caller state cannot modify graph structure or target selection.
4. Test custom directory and version immutability.
5. Document one working example across SDK, CLI and MCP.
6. Rollback: omit the optional workflow directory and do not call new workflow tools.

### VK-017 — Additional engineering decision templates

- [ ] **Status:** Proposed. **Commit:** `feat(templates): add engineering decision template packs`

**Inspect:** `templates/`, `src/templates/schema.ts`, `eval/datasets/`, `.agents/skills/engineering-decisions/SKILL.md`, `README.md`.

**Implementation:** Add small template groups instead of publishing all twelve without evaluation. Each definition has a stable version, narrow state schema, clear choice labels or ordered rubric, description, required fields and examples. Prefer general model classes rather than vendor-specific names. Use developer-reviewed labeled examples, separate calibration/holdout where needed, and document uncertain outputs. No template may execute a model, delegate an agent, select actual reviewers or authorize releases by itself. Use a caller to act on an advisory result.

| Template ID (proposed `@1`)       | Suggested input                   | Proposed answer                                     | Evaluation focus                        |
| --------------------------------- | --------------------------------- | --------------------------------------------------- | --------------------------------------- |
| `engineering.model-route`         | Task, complexity and constraints  | Choice: small, standard, reasoning, review          | Quality/cost trade-off, safe abstention |
| `engineering.context-depth`       | Task, context summary             | Ordered choice: minimal, focused, broad, review     | Missing context vs excessive context    |
| `engineering.dependency-risk`     | Package change, source, versions  | Score 0–3                                           | Risk rubric, supply-chain signals       |
| `engineering.refactor-safety`     | Proposed change and test evidence | Choice: safe, needs-tests, risky, review            | Behavior preservation                   |
| `engineering.architecture-impact` | Design change and boundaries      | Ordered choice: local, module, cross-system, review | Scope and interfaces                    |
| `engineering.bug-severity`        | Symptoms and impact               | Ordered severity rubric                             | User and system impact                  |
| `engineering.release-readiness`   | Test/release evidence             | Choice: ready, review, not-ready                    | Missing evidence and blocked releases   |
| `engineering.documentation-depth` | Change and audience               | Choice: none, inline, guide, migration              | Public API and behavior changes         |
| `engineering.commit-type`         | Change summary                    | Conventional Commit type choice                     | Correct intent; no inferred scope       |
| `engineering.review-depth`        | PR summary and risk               | Ordered choice: light, standard, deep, specialist   | Risk/effort trade-off                   |
| `engineering.delegation`          | Task and dependencies             | Choice: direct, parallel, specialist, review        | Independence and sensitivity            |
| `engineering.task-complexity`     | Task and constraints              | Score 0–3                                           | Complexity rubric consistency           |

Prioritize model-route, context-depth and delegation first because they can reduce expensive reasoning calls; then dependency risk, review depth and release readiness for CI; add the remaining six in separate reviewed commits. Exact labels and rubrics require review before publication; use `review` as a valid class only where it is meaningful, separate from runtime abstention.

**Acceptance:**

1. Each template resolves through the registry, validates state, runs on fake providers, and has documented examples and a versioned reviewed dataset.
2. Schema and package tests include new files.
3. Missing fields, unknown labels, invalid scores and injection examples are covered.
4. Real model quality is reported only after approved evaluation; no unsupported confidence claims.

### VK-018 — Reusable GitHub Action

- [ ] **Status:** Proposed. **Commit:** `feat(github): add pull request assessment action`

**Inspect:** `.github/workflows/`, `templates/engineering.pr-risk.v1.json`, `templates/engineering.test-depth.v1.json`, `templates/engineering.compatibility.v1.json`, `templates/engineering.security-sensitivity.v1.json`, CLI and evaluation docs.

**Implementation:** This task needs only the CLI from VK-002 commit A and the four existing PR templates listed above. It does not depend on deterministic policy rules (VK-013) or new template packs (VK-017); add VK-017 templates in a later version of the action after they pass evaluation. Provide a versioned reusable action or workflow that runs the CLI/SDK to assess PR risk, compatibility, security sensitivity, verification depth, and optionally reviewer class. Use bounded diff metadata and sanitized state; do not collect unrelated repository contents. Publish an advisory Markdown job summary and machine-readable result artifact. Include model, revision when known, template versions, decision outcome and limitations. Do not automatically block merges or assign reviewers based only on model outputs. Default to read-only permissions. Use `pull_request` with a safe fork strategy; never execute untrusted PR code with repository secrets or use privileged `pull_request_target` to run a checkout from the fork. Hosted inference is explicit, never receives secrets, and requires operator consent for the exact data scope; prefer self-hosted local provider for private changes. Do not expose a self-hosted runner to untrusted fork code. Treat PR content and model results as untrusted; escape summaries, avoid shell interpolation, bound API calls and never post raw diff or credentials. Comment posting, if added, is opt-in and uses a separate restricted trusted workflow. No auto-merge.

```mermaid
sequenceDiagram
    participant GH as GitHub workflow
    participant A as Verdict Kit action
    participant E as Decision engine
    participant P as Approved provider
    participant R as Maintainer
    GH->>A: Bounded PR metadata and explicit configuration
    A->>A: Validate and redact inputs
    A->>E: Run versioned engineering templates
    E->>P: Approved decision request
    P-->>E: Structured answers
    E-->>A: Advisory results and provenance
    A-->>GH: Job summary and JSON artifact
    GH-->>R: Risk / test depth / compatibility / security
    R->>GH: Native review and merge decision
```

Example summary (illustrative, not measured): risk `2.4/3`, security review required, potential breaking change, integration tests recommended, manual review. Include a clear non-success/abstention status if a provider is unavailable.

**Acceptance:**

1. Fixture PRs produce expected outputs without network or secrets.
2. Fork PR, malicious title/diff, shell metacharacters, missing credentials, provider timeout and oversized input are tested.
3. Permissions are read-only unless a separately approved posting step is used.
4. Workflow uses pinned dependencies, and no model result grants repository permissions.
5. Document configuration, private-repo privacy and local provider prerequisites.

## 8. Milestone 0.5 — Extensibility and interoperability

### VK-019 — Provider registration API

- [ ] **Status:** Proposed. **Commit:** `feat(providers): add extensible provider registration API`

**Inspect:** `src/providers/index.ts`, `src/providers/ollama.ts`, `src/providers/system-one.ts`, `src/providers/typesafe.ts`, `src/providers/opencode-go.ts`, `src/types.ts`, `src/config.ts`, `src/public.ts`, `test/*provider*.test.ts`.

**Existing option:** The SDK already accepts a whole `ProviderRegistry` through `DecisionEngineOptions.registry` (`src/engine.ts`), and `src/public.ts` exports `createProviderRegistry` and the `ProviderRegistry` type. A registry that a caller passes in supplies its own `locality()` and `resolveActionPolicyTarget()`, so trusted SDK code can already declare a target local and receive raw action-policy input. Before designing the new API, decide with the maintainer whether to keep this option as a documented trusted escape hatch, narrow it (for example, so the engine always computes locality itself), or deprecate it. Narrowing or removing it breaks SDK callers, so it needs migration notes and release-version treatment under §3.4.

**Implementation:** Separate built-in provider registration from provider-specific configuration. Define a public typed adapter contract with ID, supported question types, readiness, locality classification, revision evidence, cancellation, bounded response, probability semantics, errors and optional cost metadata. Accept explicitly constructed provider instances from trusted SDK code. Do not discover or dynamically execute packages from caller-controlled names or arbitrary environment URLs. Resolve collisions with built-in IDs by rejecting duplicates. Default locality for unknown/custom adapters is non-local or unknown; an adapter cannot self-authorize raw policy data solely by claiming locality. Require operator approval plus verified locality rules before treating a custom target as trusted local. Preserve provider/model allowlists, model approval and deadline/queue/retry/cache semantics. Unknown revision/confidence cannot qualify for calibrated routes. Add a provider conformance suite and a minimal fake/example adapter. Evaluate optional ONNX Runtime, MLX local inference, custom classifiers, remote System One endpoints and conventional LLM adapters separately; do not require heavy ML dependencies in core. Generic LLM structured answers must not fabricate calibrated probability distributions.

Proposed SDK direction (not a current API):

```typescript
const engine = createDecisionEngine({
  providers: [createCustomProvider({ endpoint: "http://localhost:9000" })],
});
```

The constructor option and trust configuration must be reviewed together. Loopback alone is not proof that a plugin will keep data local.

**Acceptance:**

1. The existing `registry` engine option keeps its current behavior, or changes only as the maintainer approved, with migration notes and tests for the approved behavior.
2. Built-in providers behave as before; third-party example passes conformance tests for success, invalid response, errors, cancellation, readiness and missing capabilities.
3. Unknown provider/model, duplicate ID and unapproved local/remote claims are rejected appropriately.
4. All new public types import from an installed tarball.
5. No package is auto-installed or loaded from user input.
6. Document trust, dependency and migration rules.

### VK-020 — Optional MCP Streamable HTTP transport

- [ ] **Status:** Proposed. **Commit:** `feat(mcp): add opt-in streamable http transport`

**Inspect:** `src/index.ts`, `src/cli.ts`, `src/engine.ts`, `src/server.ts`, `src/http.ts` (existing provider HTTP helpers), MCP package version, `test/mcp.test.ts`.

**Implementation:** Verify supported transport APIs and protocol requirements against the installed MCP SDK and current official specifications before coding. Add explicit `verdict serve --transport http` with loopback default, configurable port and no effect on existing stdio behavior. Use the supported Streamable HTTP transport, not a custom incompatible protocol. Define session lifecycle, authentication, authorization, protocol negotiation, request/response size, deadlines, disconnect cancellation, idle expiry, session count and per-client rate limits. Validate Host and Origin; do not enable permissive CORS. Non-loopback mode requires explicit operator opt-in, authenticated access, TLS or a documented trusted TLS termination configuration, and a reviewed deployment model. Do not trust arbitrary forwarded headers. Keep session IDs unpredictable; isolate per-session state and prevent cross-tenant cache leaks. Ensure provider-wide limits cannot be bypassed by opening many sessions. Do not expose provider credentials or telemetry files via HTTP. Default single-operator deployment; multi-tenant support is separate scope and requires threat modeling. Preserve stdout behavior for stdio.

```mermaid
sequenceDiagram
    participant C as MCP client
    participant H as HTTP transport
    participant E as Shared decision engine
    participant P as Approved provider
    C->>H: Authenticated protocol request
    H->>H: Validate origin / session / limits
    H->>E: Validated tool request and cancellation context
    E->>P: Approved bounded inference
    P-->>E: Result
    E-->>H: Structured MCP result
    H-->>C: Protocol response
    Note over C,H: Disconnect cancels work when applicable
```

**Acceptance:**

1. Protocol integration tests cover initialize, list/call tools, resources, cancellation, disconnect, concurrent clients, invalid/expired sessions, unauthorized requests, wrong Origin/Host, oversized bodies and shutdown.
2. Test isolation and shared limits.
3. Stdio regression tests pass.
4. No listener starts without explicit transport selection.
5. Document auth/TLS requirements and unsupported deployment modes.
6. Complete a security review before public network support.

### VK-021 — Optional OpenTelemetry integration

- [ ] **Status:** Proposed. **Commit:** `feat(telemetry): add optional opentelemetry adapter`

**Inspect:** `src/telemetry/events.ts`, `src/telemetry/sink.ts`, `src/engine.ts`, VK-007 metadata schema, package and dependency policy.

**Implementation:** Keep JSONL sink available. Add a separate optional adapter that maps bounded events and timing to metrics/traces: request count, errors, latency, queue depth, retries, cache status, routing outcomes and policy outcomes. Use fixed metric labels and bounded cardinality; avoid per-request IDs, arbitrary model names or user-supplied values as metric labels. Trace attributes exclude prompts, tool inputs, answers, reasons, credentials and error text. Export only after explicit configuration and operator consent, to a trusted endpoint. Use bounded asynchronous export queue, batch size, timeout and shutdown flush; drop on overflow or exporter errors without blocking decisions. Do not auto-enable a global provider on SDK import. Review new dependencies and package size before approval.

**Acceptance:**

1. Fake exporter tests verify names, types, histogram values, bounded cardinality and redaction.
2. Disabled adapter makes no network requests and adds no mandatory core dependency.
3. Export failure/timeout/overflow has no effect on decisions and no unbounded memory growth.
4. Shutdown behavior and optional setup are documented.
5. No external export runs in CI.

### VK-022 — Human feedback, replay and policy comparison

- [ ] **Status:** Proposed. **Commit:** `feat(policy): add opt-in human feedback and offline policy replay`

**Inspect:** `src/policy/events.ts`, `src/telemetry/events.ts`, `src/policy/evaluate.ts`, `src/action-policy.ts`, `src/eval/runner.ts`, VK-015 dashboard (optional).

**Implementation:** Add explicit human feedback (correct/incorrect, corrected label or action, approved reason category) linked to opaque decision IDs. Keep this data separate from default telemetry; no raw action input is retained automatically. Metadata-only events alone cannot replay model input. For exact replay, require an explicitly created synthetic or authorized sanitized replay record that contains the necessary validated state and version references. Provide an offline comparator to run two policy versions on the same permitted dataset; distinguish deterministic gate replay with caller-supplied answers from re-inference. Re-inference is opt-in, uses approved providers, and may differ because model revision/runtime changed. Store records locally with bounded retention, deletion/export, permission checks and redaction; never auto-upload or turn feedback into training data. Feedback is an untrusted annotation until reviewed. Provide observation-mode comparison and confusion metrics only when labels are present. Include explicit approval before adding any feedback to evaluation datasets; never move tuning data into a reused holdout. This task does not need the VK-015 dashboard. If the dashboard exists, it may show feedback summaries, but not raw sensitive state by default.

```mermaid
flowchart TD
    A[Decision event - metadata only] --> B[Explicit human feedback]
    B --> C[Separate local review store]
    D[Authorized synthetic or sanitized replay input] --> E[Offline replay runner]
    F[Policy version A] --> E
    G[Policy version B] --> E
    C --> E
    E --> H[Compare outcomes and labeled metrics]
    H --> I{Maintainer approves dataset inclusion?}
    I -- No --> J[Keep as local feedback]
    I -- Yes --> K[New reviewed development dataset version]
```

**Acceptance:**

1. Tests prove default telemetry cannot reconstruct raw input, no automatic capture, redaction of canaries, retention/deletion, version validation, tampered annotations, reproducible deterministic replay and explicit re-inference mode.
2. Reports show unknown metrics without labels and differentiate policy output from actual host execution.
3. No feedback automatically changes live thresholds or policy.
4. Document privacy, export and rollback.

### VK-023 — Python SDK

- [ ] **Status:** Proposed. **Commit:** `feat(python): add typed client for verdict kit`

**Inspect:** CLI JSON and exit codes, VK-006 schemas, VK-020 transport, `src/public.ts` and package docs.

**Implementation:** Start with a small typed Python client that invokes an installed `verdict` executable with JSON via subprocess argument arrays (never shell execution). Provide synchronous methods, typed results and stable exception mapping; add async and HTTP/MCP client modes only when transport contracts are ready. Keep core decisions in TypeScript; do not duplicate routing or policy logic in Python. Require explicit executable path/config where needed, bounded input/output and timeout/cancellation. Inherit or pass a minimal environment without logging credentials. Verify executable compatibility and schema version. Publish a Python package only after naming, dependency, license and release approval. Provide examples for classify, run, batch and action-policy; a valid advisory block is a result, not a Python exception.

**Acceptance:**

1. Deterministic subprocess tests cover path spaces, JSON round-trip, malformed stdout, errors, timeout/kill, cancellation, version mismatch, and missing executable.
2. No shell injection; no auto-download.
3. Run contract tests against installed npm tarball on supported Python/OS combinations.
4. If HTTP mode is approved, test auth and session behavior.
5. Core npm package works independently of Python.

### VK-024 — Experimental semantic decision cache (defer)

- [ ] **Status:** Proposed research only. **Commit:** `feat(cache): add experimental semantic cache for low-risk decisions`

**Inspect:** `src/cache.ts`, VK-011 quality registry, VK-014 revision-aware cache, evaluation data policy.

**Implementation:** Prefer exact cache improvements first. A semantic cache would reuse a result for similar but not identical state. This introduces a correctness and privacy risk; do not enable it for action policy, security, permission decisions, scores, evaluation, sensitive data, unknown revisions or arbitrary templates. Start offline with an opt-in low-risk classification template, a local similarity method and no mandatory vector database or hosted embedding service. Validate representation, threshold and false-match risk on separate reviewed data; compare with exact cache and no-cache baselines. Bound storage, TTL, tenant isolation and revision/template identity. Never persist raw state or embeddings unless explicit separate privacy approval permits it. Require a conservative collision/abstention strategy and fall back to normal inference when uncertain. Treat similar text as potentially different meaning (negation, numbers, file paths and instructions can change labels). Never call a semantic match equivalent to a verified exact match.

**Acceptance:**

1. Offline experiments demonstrate measurable savings and approved error bounds, including adversarial near-neighbors, negation, privacy and cross-template/revision isolation.
2. Default stays off; disabling restores exact cache behavior.
3. If evidence is insufficient, close the experiment without shipping it.
4. Not a 1.0 dependency.

## 9. Milestone 1.0 — Stable contracts and release readiness

### VK-025 — Contract audit and release gate

- [ ] **Status:** Proposed. **Commit:** `chore(release): verify stable verdict kit contracts for 1.0`

**Inspect:** `AGENTS.md`, `README.md`, `docs/compatibility.md`, `docs/evaluation.md`, `docs/releasing.md`, `package.json`, public SDK exports, CLI commands, MCP schemas and fixtures, release workflow, all approved task reports.

**Implementation:** Freeze the 1.0 scope; explicitly defer incomplete optional tasks. Publish a compatibility policy for SDK types, MCP names/schemas/envelopes, CLI commands/exit codes, config and telemetry schemas, and template/profile/workflow versions. Review threat model and privacy boundaries for providers, local/HTTP transport, plugins, GitHub Action, workflow inputs and telemetry. Audit dependency tree and license, package contents, release provenance and migration paths. Verify all examples using installed packages and fake providers; live-provider checks separately when approved. Validate fixed routing profiles against current model revisions and approved held-out evidence. Document unknown accuracy and host limitations. Confirm no release depends on a hosted provider or optional UI. Update changelog and release notes; tagging, npm publishing and external package releases require separate approval.

**Acceptance:**

1. All approved 1.0 tasks are committed to `main` or explicitly deferred.
2. Mandatory CI and package checks pass, compatibility and security review findings are resolved or documented and accepted, docs match tested behavior, approved evaluation evidence meets frozen criteria, migration and rollback guides exist.
3. No unapproved held-out evaluation or publication.
4. The release manager approves the exact release revision and scope.

```mermaid
flowchart TD
    A[Freeze 1.0 scope] --> B[Verify accepted tasks and contracts]
    B --> C[CI and installed package checks]
    C --> D[Privacy / security / dependency review]
    D --> E[Verify evaluation evidence and model revisions]
    E --> F[Documentation / migration / rollback audit]
    F --> G{All release gates approved?}
    G -- No --> H[Fix or explicitly defer]
    H --> B
    G -- Yes --> I[Release candidate]
    I --> J{Explicit publication approval?}
    J -- No --> K[No publish]
    J -- Yes --> L[Existing approved release workflow]
```

## 10. Release gates and risk register

| Release | Exit gate                                                                                                                                        | Rollback or safe fallback                                                                |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| 0.2     | VK-001, VK-002, VK-004–006, VK-008 and the VK-003 input bounds; installed CLI and SDK parity; configuration validation and cross-platform checks | Existing commands, bundled profiles, stdio and telemetry-off defaults remain available   |
| 0.3     | Approved datasets, calibration and routing evidence; no regression against frozen criteria; deterministic policy reviewed                        | Fixed routing; existing policy profiles; exact cache off; breaker off                    |
| 0.4     | Local dashboard, workflows, template packs and advisory GitHub Action pass security and contract tests                                           | Do not launch UI, remove optional profile dirs, disable action, use individual decisions |
| 0.5     | Approved provider, transport and monitoring extensions pass conformance, isolation and privacy checks                                            | Use built-ins, stdio, local JSONL or telemetry off; omit optional packages               |
| 1.0     | Stable public contracts, documented migrations, accepted security review, approved quality evidence and full release checks                      | Retain previous version; apply documented version/config rollback                        |

| Risk                                                                                        | Mitigation                                                                                                                                                                                                              | Owner task                      |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| Small or contaminated datasets create false confidence                                      | Independent human review, separate splits, uncertainty bounds, frozen criteria                                                                                                                                          | VK-009–012                      |
| Automatic model selection changes result semantics                                          | Opt-in strategy, explicit abstention, revision checks, fixed fallback only when qualified                                                                                                                               | VK-012                          |
| Data leaves machine through fallback, plugin, replay or exporter                            | Existing locality restrictions, explicit consent, no raw default capture, redaction tests                                                                                                                               | VK-005, 007, 012, 019, 021, 022 |
| Deterministic rules incorrectly classify an action as safe                                  | Trusted fact derivation, conservative review, observe mode and regression cases                                                                                                                                         | VK-013                          |
| Additional entry points bypass shared limits or result contracts                            | Shared operations, deterministic adapter contract tests, package checks                                                                                                                                                 | VK-001–003, 016, 020, 023       |
| Local dashboard or HTTP endpoint becomes remotely accessible                                | Loopback default, origin/host checks, authentication, deployment review                                                                                                                                                 | VK-015, 020                     |
| GitHub workflow exposes secrets to untrusted PRs                                            | Least privilege, safe fork strategy, no privileged execution of PR code                                                                                                                                                 | VK-018                          |
| Host updates change hook formats or failure behavior                                        | Versioned fixtures and explicit smoke tests; native permissions remain authoritative                                                                                                                                    | VK-008                          |
| Provider updates invalidate cache or calibrated profiles                                    | Verified revisions, invalidation, no guessed confidence                                                                                                                                                                 | VK-011, 014, 019                |
| Human label review needs about 600–1,800 or more reviewed records, and no reviewer is named | Name reviewers and their capacity before VK-009 starts; phase datasets by task, starting with action policy; if no reviewer is available, keep VK-011 and VK-012 blocked and report it; never substitute AI-only review | VK-009, 011, 012                |
| Agents or contributors read held-out records during development                             | Keep v2 held-out records outside the repository and commit only split hashes and counts                                                                                                                                 | VK-009, 010, 011                |
| A failing change lands on `main` before CI reports it                                       | Run all §3.2 checks locally immediately before each commit; the maintainer reviews the local diff before committing; fix a CI failure on `main` at once in a new commit, or revert                                      | All tasks                       |
| Scope and dependencies grow too quickly                                                     | Small commits, optional packages, release gates, defer research and unrelated features                                                                                                                                  | VK-025                          |

## 11. Roadmap coverage and traceability

This table maps the original feature proposals to the executable backlog. The technical improvements and twelve templates are part of the task acceptance criteria, not separate untracked suggestions.

| Original proposal                                                | Backlog coverage               |
| ---------------------------------------------------------------- | ------------------------------ |
| Automatic selection and confidence calibration                   | VK-009, VK-010, VK-011, VK-012 |
| CLI parity, published eval, JSONL batch, bounded input           | VK-001, VK-002, VK-003         |
| Setup, diagnostics and config inspection                         | VK-004                         |
| Custom policy/routing profiles and JSON Schema exports           | VK-005, VK-006                 |
| SDK/CLI telemetry, per-stage latency, decision provenance        | VK-007                         |
| macOS/Windows CI and host contracts                              | VK-008                         |
| Evaluation regression and human-reviewed datasets                | VK-009, VK-010                 |
| Deterministic and hybrid policy                                  | VK-013                         |
| Circuit breaker, revision-aware exact cache                      | VK-014                         |
| Local dashboard and playground                                   | VK-015                         |
| Versioned decision pipelines                                     | VK-016                         |
| All twelve additional engineering templates                      | VK-017                         |
| GitHub PR assessment action                                      | VK-018                         |
| Provider plugins, ONNX/MLX and structured-output adapter options | VK-019                         |
| MCP Streamable HTTP                                              | VK-020                         |
| OpenTelemetry                                                    | VK-021                         |
| Human feedback and policy replay                                 | VK-022                         |
| Python SDK                                                       | VK-023                         |
| Semantic cache (experimental, deferred)                          | VK-024                         |
| Stable contracts, security and 1.0 release                       | VK-025                         |

## 12. Suggested coding-agent prompt

Use this prompt after the maintainer selects an approved task. Replace the placeholder with exactly one task ID or subtask. The plan does not override existing repository rules.

```text
Implement task VK-XXX from docs/VERDICT_KIT_ROADMAP.md only.

The roadmap is long. Read at least §2 (baseline contracts), §3 (operating
instructions), the full VK-XXX section and the §10 risk register rows that
name VK-XXX. Read AGENTS.md and the referenced source modules, README
sections and tests.
For executable behavior, load the repository TDD skill and start with a
meaningful failing test. Verify dependencies against the current branch.
Preserve unrelated changes and existing public contracts. Do not modify
versioned artifacts in place. Keep provider allowlists, local-only rules,
policy privacy restrictions, cancellation, limits and native permissions.
Do not execute held-out evaluations or hosted calls without applicable
approval. Do not publish, push, or modify unrelated host settings. This
repository uses direct commits on main, without pull requests: commit only
when the maintainer asks, and run all required checks again immediately
before each commit.

Implement the smallest change that meets the task acceptance criteria.
Run the required repository checks and inspect the complete diff.
Return the task handoff report with changed files, test evidence, blockers,
deviations, a proposed commit message in the style of `git log` and the next
dependency-ready task.
If a required skill, test or prerequisite is blocked, stop and report it.
```

## 13. Source references and limitations

Repository paths reviewed or identified in the source tree (recheck the current revision before implementation):

- [README and architecture](../README.md)
- [Repository instructions](../AGENTS.md)
- [Package manifest](../package.json)
- [Engine and SDK](../src)
- [Provider implementations](../src/providers)
- [Routing implementations](../src/routing)
- [Policy modules](../src/policy)
- [Telemetry modules](../src/telemetry)
- [Templates](../templates), [policy definitions](../policies), [routing profiles](../config/routing)
- [Evaluation guide](../docs/evaluation.md), [criteria v1](../eval/datasets/criteria.v1.json), [evaluation runner and reports](../eval)
- [Host compatibility](../docs/compatibility.md), [host integrations](../integrations)
- [CI](../.github/workflows/ci.yml), [test suite](../test), [release guide](../docs/releasing.md)

**Review limitations and decisions:** This is a proposed plan, not an implementation or completed security audit. It is based on a review of the `main` branch at commit `5f6dd59` and selected source files, not a local execution or full line-by-line code audit. The links in §13 are relative, so they open the files at the same revision as this roadmap. No repository files, issues or PRs were modified. The release scope, priorities, task breakdown, new API names, schema examples, thresholds and architecture decisions are proposals that require maintainer review. No live providers, tests, held-out evaluations or release workflows were run when creating this plan. Mermaid diagrams describe intended flows and recorded or illustrative data as labeled; renderer support may differ by version.
