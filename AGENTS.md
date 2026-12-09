# Project instructions

## Scope and workflow

- Keep changes within the requested scope. Preserve unrelated staged and unstaged work.
- Use pnpm at the version in `package.json` (`packageManager`). Its `scripts` are the source of truth for commands.
- When changing setup, MCP host configuration, provider integration, or public SDK and CLI behavior, read `README.md`. Verify its claims against the implementation before editing the documentation.
- Work lands as direct commits on `main`, without pull requests, so CI reports a failure only after the push. Run the checks in "Verification and completion" again immediately before each commit.
- Write commit messages in the style of `git log`: a Conventional Commit subject, a short wrapped body, and the trailers that earlier commits use.
- `docs/VERDICT_KIT_ROADMAP.md` is the backlog of planned tasks, VK-001 to VK-025. When a request names a VK task, follow the roadmap's §3 operating instructions and read that task's section.

## Domain language and decisions

- `GLOSSARY.md` is the project vocabulary. Name domain concepts in code, docs, and commit messages with its terms. When a change adds a domain concept or gives a term a new meaning, update `GLOSSARY.md` in the same change.
- `docs/adr/` records decisions that are hard to reverse, with their reasons. Before you change behavior, scan the ADR titles and read each one that covers it. Reverse an ADR only when the request asks for it: write a new numbered ADR that lists the old approach under "Considered options", and delete the old file.
- Write a new ADR when a change makes a decision that is hard to reverse, surprising without context, and the result of a real trade-off.

## Module ownership

Before changing runtime behavior, read the modules that own it. The [Architecture section of the README](README.md#architecture) maps each module. These ownership rules apply:

- `src/engine.ts` loads startup settings once. The MCP server (`src/index.ts`, `src/server.ts`), the CLI (`src/cli.ts`), and the SDK (`src/public.ts`) all go through it. Put behavior that MCP and the CLI share in the shared helpers, so both paths return the same results.
- `src/public.ts` is the public SDK surface. Keep it free of side effects on import, and export only what callers need.
- Keep provider endpoints, authentication, and payload translation in the provider implementations under `src/providers/`. Register a provider through the `DecisionProvider` contract and the registry. Every MCP tool works with every registered provider.

## Invariants

- Preserve tool names, input defaults, validation bounds, response shapes, CLI exit codes, and SDK exports unless the request explicitly changes them. Keep the Zod schemas and TypeScript contracts consistent.
- Preserve per-call provider and model overrides. Check fallback behavior when changing environment configuration.
- Preserve batch result order regardless of completion order, and honor the requested concurrency limit.
- Keep gate evaluation local. Preserve the priority of `block` over `review` over `allow`.
- Keep action-policy outcomes advisory. `allow` grants no permission, and the host's native permissions stay the authorization boundary. [ADR 0001](docs/adr/0001-advisory-action-policy.md) gives the reasons.
- Send raw action-policy input only to approved local models. A hosted or unverified target receives only the reduced view from `src/policy/payload.ts`.
- Reserve stdout for MCP protocol traffic in the server and for the result in the CLI: JSON for request commands and for diagnostic commands with `--json`, otherwise the text report or `verdict init` example. Send diagnostics to stderr and redact credentials and sensitive payloads.
- Use `.js` extensions for relative imports, consistent with the NodeNext configuration.
- Validate external data before relying on its structure. Use the existing Zod schemas and explicit narrowing.
- Treat `dist/` as generated output. Make implementation changes in `src/` and run the build.

## Versioned data and evaluation

- Policy profiles (`policies/`), routing profiles (`config/routing/`), templates (`templates/`), and evaluation datasets (`eval/datasets/`) are versioned. To change one, add a new version and keep the old version unchanged.
- Use each held-out split (`*.holdout.*.jsonl`) once, to compare a fixed routing profile with the baseline. Tune and select on the development splits only. Ask before any held-out run.
- Write each evaluation run to a new output directory, and record its results in `docs/evaluation.md`.

## Environment and dependency safety

The server reads `process.env` and does not load `.env` itself. When diagnosing runtime configuration, inspect the actual launch command and process environment.

- `.env.example` lists the supported environment variables. Keep real credentials in local configuration, load them with an explicit Node.js `--env-file` argument or the MCP host environment, and redact them from output.
- Restart the MCP server connection after launch arguments or environment variables change. A successful build does not update a running process.
- Distinguish provider availability from model availability. A reachable Ollama server does not prove that the selected model is installed.
- Use `pnpm install --frozen-lockfile` to verify an existing lockfile. When a dependency change needs a lockfile update, run `pnpm install` and review the lockfile diff.
- Review dependency build-script approvals individually. Obtain approval before allowing a newly blocked script, and keep the existing settings in `pnpm-workspace.yaml`.

## Test-driven development

For every task that adds or changes executable behavior, load the `tdd` skill (`.agents/skills/tdd/SKILL.md`) and follow it before implementation. Each change starts with a test that goes red for the right reason. If the skill is unavailable or a meaningful executable test is blocked, stop and report the blocker.

A test that pins behavior the code already has, such as a characterization test for a refactor or a documented contract, passes on its first run. Make it go red with a hand-made mutant: change the covered code so that the behavior breaks, confirm that the test fails, then restore the file from a copy and confirm that `git diff` shows no leftover change. Report each mutant and the test that killed it.

Discovery, documentation, compatibility audits, and repository maintenance that do not change executable behavior skip TDD and run the checks that fit the work.

## Verification and completion

For source, dependency, or tool-configuration changes, run the same checks as CI:

```bash
pnpm run lint:check
pnpm run fmt:check
pnpm run typecheck
pnpm run build
pnpm test
```

- Run the checks before applying automatic fixes. Limit formatting and automatic fixes to files in the requested scope, then run the checks again.
- Cover changes to routing, batch ordering, gate policy, error handling, or CLI exit codes with deterministic regression tests. Run live provider checks only when the service and credentials are available, and report them separately.
- When reporting a classification result, identify the provider and model, and include a probability only if the provider returned it. Report service failures as errors, not as results.
- Before completion, inspect the full staged and unstaged diff for out-of-scope changes. Run `git diff --check`, and `git diff --cached --check` when changes are staged.
- Report the changed files and each check result. Explain why any required check or regression test did not run.
