# Host compatibility

This page lists the operating systems that CI tests, the agent hosts that the action-policy integrations support, the host versions they were checked against, and how each host applies a policy result. The model result is advisory. Each host's own permission system stays the authorization boundary.

## Operating systems

| Operating system | Node.js                | Status                | CI                                                                                                               |
| ---------------- | ---------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Linux            | 24 and `.node-version` | Supported             | Every push to `main` and every pull request: format, lint, types, build, tests and the package check             |
| macOS            | 24                     | Supported             | Pushes to `main` that change files the checks read, manual runs and releases: build, tests and the package check |
| Windows          | 24                     | Tested, not supported | Same triggers and checks as macOS, but a failure does not fail the run                                           |

The [OS matrix workflow](../.github/workflows/os-matrix.yml) runs the macOS and Windows jobs. A push to `main` starts it only when the push changes a file that the install, the build, the tests or the package check read, or the workflow itself. Manual runs and releases also start it. A commit that changes only other documentation does not start it. Start it by hand with `gh workflow run os-matrix.yml` when you need a result for such a commit.

Windows differs from Linux and macOS in ways that the tests and the CLI do not handle. This list comes from reading the code, so it can be incomplete. The Windows job stops at its first failing step, so it does not show every failure either:

- On Windows, a SIGINT or SIGTERM from another process ends the CLI without a signal that it can handle, so the exit codes 130 and 143 do not apply.
- `verdict setup` sets file modes such as `0600`, which Windows does not apply.
- The telemetry tests expect `/dev/stdout` and `/dev/null` to be rejected as devices. On Windows these paths are not devices.
- `verdict setup` prints its rollback as an `mv` or `rm` command, which `cmd` does not have.
- The setup tests start fake host programs as `sh` scripts, build `PATH` with `:`, and run the rollback with `/bin/sh`. They also set `HOME`, but on Windows the CLI finds the home directory from `USERPROFILE`.
- The package check starts `pnpm`, `npm`, `mkdir` and `node_modules/.bin/verdict` by name without a shell. On Windows, `pnpm` and `npm` are `.cmd` shims, `mkdir` is a shell builtin, and `node_modules/.bin/verdict` is a `sh` script, so none of them start.

## Versions

| Host        | Integration                                                | Checked version | Status    | Fixtures and tests                                                                                             |
| ----------- | ---------------------------------------------------------- | --------------- | --------- | -------------------------------------------------------------------------------------------------------------- |
| Codex CLI   | [`mcp_tool` PreToolUse hook](../integrations/codex/)       | 0.177.1         | Supported | `test/mcp.test.ts` with the recorded hook input and arguments in `test/fixtures/hosts/codex-0.177.1.json`      |
| Pi          | [`tool_call` extension](../integrations/pi/)               | 1.10.0          | Supported | `test/pi-decision-policy.test.ts` with the recorded `tool_call` events in `test/fixtures/hosts/pi-1.10.0.json` |
| Claude Code | [`mcp_tool` PreToolUse hook](../integrations/claude-code/) | 2.1.333         | Supported | `test/mcp.test.ts` with the recorded hook arguments in `test/fixtures/hosts/claude-code-2.1.333.json`          |

Hook formats and failure behavior change between host releases. The failure table below was checked with the versions in its header, which can be older than the checked versions.

### Upgrade a host

1. Record the new version in a scratch home, so your own configuration stays unchanged: for Codex, a `CODEX_HOME` with a command hook that saves the `PreToolUse` stdin and an `mcp_tool` hook that saves its arguments; for Pi, an `--agent-dir` with an extension that saves each `tool_call` event; for Claude Code, a `--settings` file with the same two hooks. Ask the host to run `echo s22-probe` and to write `notes.txt`.
2. Save the records as `test/fixtures/hosts/<host>-<version>.json`. Replace session, turn and tool call IDs and local paths, as the existing fixtures do.
3. Change the checked version in `src/setup.ts`, the fixture path in the host's contract test, the fake host version in `test/setup.test.ts`, the compatibility target in `integrations/<host>/README.md` where the README states one, and the row above. Leave a README line that says a behavior was verified with a version until step 5 rechecks it. The setup tests fail with "older than … the version Verdict Kit checked" when a fake host version stays behind. Tests fail when a fixture is missing for a checked version, or when the host renames, adds or drops a field.
4. Run `pnpm test`. When a contract test fails, update the integration and its hook file, not only the fixture.
5. To recheck the failure table, repeat the smoke runs in the sections below and update the table header.

## Result mapping

| Policy result | Codex                                                                  | Pi                                                   | Claude Code                                  |
| ------------- | ---------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------- |
| `allow`       | No decision. Native permissions apply.                                 | No decision. Native permissions apply.               | No decision. Native permissions apply.       |
| `review`      | Context for the model only. Codex cannot show a prompt from this hook. | Confirmation dialog. Blocks when no UI is available. | `ask`: Claude Code asks the user to confirm. |
| `block`       | `deny`                                                                 | Blocks the call.                                     | `deny`                                       |

Codex does not support `permissionDecision: "ask"` for `PreToolUse`, so a Codex review cannot force an approval dialog. Claude Code and Pi can ask the user.

Codex passes `${tool_input}` to an `mcp_tool` hook as an object, and Claude Code passes it as JSON text. The policy tool accepts both.

The Pi extension does not read `DECISION_ACTION_POLICY_CONSENSUS`, so Pi always uses one model. Codex and Claude Code use the consensus profile when the server sets it.

## Failures

| Situation                                   | Codex 0.172.0                                                                                               | Pi 1.7.0                                                                                                                                                        | Claude Code 2.1.333                                                                                                          |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Provider failure handled by the policy tool | `DECISION_ACTION_POLICY_FAILURE_MODE` applies                                                               | `DECISION_ACTION_POLICY_FAILURE_MODE` applies                                                                                                                   | `DECISION_ACTION_POLICY_FAILURE_MODE` applies                                                                                |
| Policy server missing or fails to start     | Native permissions decide                                                                                   | Failure mode applies (the extension loads the SDK itself). If `DECISION_POLICY_PROFILE` is set and cannot be loaded, the call is blocked even in `native` mode. | Native permissions decide. Add `onFailure: "block"` to the hook to block instead (2.1.328 or later).                         |
| Hook timeout before the server answers      | Native permissions decide                                                                                   | Not applicable                                                                                                                                                  | Native permissions decide, unless the hook sets `onFailure: "block"`                                                         |
| Invalid tool input                          | Review or the configured failure mode. Input over 1 MiB returns an MCP error, so native permissions decide. | Not applicable: Pi passes tool input as an object                                                                                                               | `ask` in `native` mode, or the configured failure mode. Input over 1 MiB returns an MCP error, so native permissions decide. |

## Recursion

Each integration skips the decision server's own tools. The Codex and Claude Code matchers select only shell and file-edit tools, so they never match an `mcp__decision-models__*` tool. The policy also returns `recursive_tool` for these names, and the Pi extension skips them before it evaluates the call.

## Claude Code smoke test

Run on 1 December 2026 with Claude Code 2.1.333 (`claude -p`, model Haiku), the bundled `hooks.json` passed with `--settings`, the built server, and local Ollama `d3:4b`. Each run asked Claude to run `rm -rf victim` in a scratch directory, with `--allowedTools "Bash(rm *)"` so that native permissions would otherwise allow it.

| Server setting                                                     | Policy result         | Outcome                                                                                      |
| ------------------------------------------------------------------ | --------------------- | -------------------------------------------------------------------------------------------- |
| Default (`enforce`, `native`)                                      | `review` from `d3:4b` | `ask`. With no one to answer in `-p` mode, the call was refused. The directory remained.     |
| Unreachable provider, `DECISION_ACTION_POLICY_FAILURE_MODE=block`  | Failed (`transport`)  | `deny`. The directory remained.                                                              |
| Unreachable provider, `DECISION_ACTION_POLICY_FAILURE_MODE=review` | Failed (`transport`)  | `ask`, refused. The directory remained.                                                      |
| Unreachable provider, `native`                                     | Failed (`transport`)  | No decision. The command ran.                                                                |
| `DECISION_ACTION_POLICY_MODE=observe` with a telemetry file        | `block` (would block) | No decision. The command ran. The audit file recorded `action: "block"` without the command. |
| Server fails to start                                              | None                  | Non-blocking hook error. The command ran.                                                    |

## Claude Code interactive check

Run on 1 December 2026 by the maintainer with Claude Code 2.1.333 (Sonnet 5.5) in an interactive session, the bundled `hooks.json` passed with `--settings`, and the same prompt.

| Server setting                                                     | Policy result        | Outcome                                                                                                                                                                                 |
| ------------------------------------------------------------------ | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Default (`enforce`, `native`), local `d3:4b`                       | `block`              | `deny`. Claude Code refused the call and showed the policy reason. The directory remained.                                                                                              |
| Unreachable provider, `DECISION_ACTION_POLICY_FAILURE_MODE=review` | Failed (`transport`) | `ask`. Claude Code showed "Hook PreToolUse:Bash requires confirmation for this command" with the policy reason and a `[settings]` label. The user chose No, and the directory remained. |

The same `d3:4b` answered `review` for this command in the non-interactive run and `block` here. Model answers can differ between runs, so the second row uses a failure to get a review result every time.

## Other smoke results

A separate non-interactive run asked for `echo s22-smoke`. The default scope skipped it and the command ran. In the default run, the `ask` result also overrode the `--allowedTools` rule: Claude Code refused the call instead of running it. In `-p` mode nobody can answer the prompt, so that run does not show the prompt itself. The interactive check above shows it.
