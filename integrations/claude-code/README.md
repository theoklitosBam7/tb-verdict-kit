# Claude Code integration

Policy behavior verified with Claude Code 2.1.333 in non-interactive (`claude -p`) and interactive sessions. See the [compatibility matrix](../../docs/compatibility.md).

This integration uses a Claude Code `PreToolUse` hook of type `mcp_tool`. Claude Code calls `decision_action_policy` on the `decision-models` MCP server before the tool runs.

## 1. Build the server

```bash
pnpm install --frozen-lockfile
pnpm run build
```

## 2. Register the MCP server

Run from this repository, replacing the path with an absolute path if needed:

```bash
claude mcp add decision-models --scope user \
  -e DECISION_PROVIDER=ollama \
  -e OLLAMA_BASE_URL=http://127.0.0.1:11434 \
  -e OLLAMA_DECISION_MODEL=d3:4b \
  -e OLLAMA_ALLOWED_MODELS=d3:4b \
  -- node "$PWD/dist/index.js"

claude mcp list
```

List the selected local model in `OLLAMA_ALLOWED_MODELS` so action policy can send it full tool input. The hook names the server `decision-models`. If you register the server under a different name, change the hook's `server` field to match.

## 3. Install the PreToolUse hook

Merge the `hooks` object from `integrations/claude-code/hooks.json` into a Claude Code settings file:

- `~/.claude/settings.json` for all your projects
- `.claude/settings.json` for one project, shared through the repository
- `.claude/settings.local.json` for one project, only on your machine

To try the hook for one run without changing a settings file, pass the file directly:

```bash
claude --settings integrations/claude-code/hooks.json
```

Open `/hooks` in Claude Code to confirm that the `PreToolUse` hook is registered.

The matcher `Bash|PowerShell|Edit|Write` is a list of exact tool names. A `Bash` matcher also runs for shell commands that the Monitor tool starts. MCP tools have names such as `mcp__decision-models__decision_action_policy`, so the matcher never selects the policy tool and the hook cannot evaluate its own call. Add separate matcher groups for other tools you want to check. The policy scope does not recognize `NotebookEdit`. In the default scope, PowerShell commands are evaluated when they use common destructive cmdlets, such as `Remove-Item`, `Clear-Content`, `Stop-Process` or `Format-Volume`, or call `Invoke-WebRequest` or `Invoke-RestMethod` with a mutating `-Method`. Set `strict` scope to evaluate other PowerShell commands.

Claude Code sends `${tool_input}` to the MCP tool as JSON text. With `output: "claude_code_pre_tool_use"`, the server parses that text before it applies the scope rules. If the text is not a JSON object, the server treats the input as invalid.

The bundled hook has a 30-second timeout. The MCP server limits action-policy inference to 25 seconds by default. If you change the hook timeout, set `DECISION_ACTION_POLICY_TIMEOUT_MS` in the MCP server environment to a lower value and restart Claude Code.

The hook uses `consequential` scope by default. Set `DECISION_ACTION_POLICY_SCOPE=strict` in the MCP server environment to evaluate unknown actions within the same matcher. Set `DECISION_POLICY_PROFILE=engineering-strict@1` to use the strict profile. The selected profile sets a minimum scope and failure mode: the strict profile uses `strict` scope and `block`, so its failures return `deny` even when `DECISION_ACTION_POLICY_FAILURE_MODE` is `native` or `review`. See the [profile settings](../../README.md#action-policy-profiles).

### Result behavior

| Policy result | Hook output                  | Claude Code behavior                                                                                                                                          |
| ------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allow`       | No decision (`{}`)           | Normal permission rules and prompts apply. The hook never returns `"allow"`, because that would skip the Claude Code permission prompt.                       |
| `review`      | `permissionDecision: "ask"`  | Claude Code asks the user to confirm and shows the policy reason. In `claude -p` with no permission host, nobody can answer, so Claude Code refuses the call. |
| `block`       | `permissionDecision: "deny"` | Claude Code refuses the call and shows the policy reason to Claude.                                                                                           |

Deny and ask rules in your Claude Code permissions still apply after the hook returns.

Set `DECISION_ACTION_POLICY_MODE=observe` in the MCP server environment to evaluate policy and return no decision. The server writes a metadata-only event with adapter `claude-code` to stderr and to the `decision-models/policy` MCP result metadata. Set `DECISION_TELEMETRY_FILE` to also record the outcome in the audit file. Use `disabled` to skip evaluation or `enforce` for the default behavior.

### Policy failures

Set `DECISION_ACTION_POLICY_FAILURE_MODE` in the MCP server environment and restart Claude Code. The setting applies to failures that the policy tool handles, such as an unreachable provider, an inference deadline, or an invalid response.

| Setting            | Result when the policy tool handles a failure                                                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `native` (default) | No decision for ordinary full-context failures, so Claude Code permissions decide. Invalid input, invalid responses, reduced context and unresolved targets return `ask`. |
| `review`           | Returns `ask` with the failure reason.                                                                                                                                    |
| `block`            | Returns `deny` with the failure reason.                                                                                                                                   |

The setting applies only when the MCP tool returns a result. Tool arguments larger than 1 MiB of compact JSON fail input validation with an MCP error, so the failure mode does not apply to them. If the server is not connected, fails to start, returns an error or the hook times out, Claude Code treats the hook as a non-blocking error and the tool call continues through normal permissions. Claude Code 2.1.333 ran a Bash command when the server failed to start.

To block the tool call in those cases, add `"onFailure": "block"` to the hook in your settings file. This needs Claude Code 2.1.328 or later for `mcp_tool` hooks. With this setting, every matched Bash, PowerShell, Edit and Write call is blocked while the server is unavailable. The bundled hook does not set it. See [Block the action when a hook fails](https://code.claude.com/docs/en/hooks#block-the-action-when-a-hook-fails).

Keep the Claude Code permission rules enabled for consequential actions. The decision model is advisory.

## Uninstall

1. Remove the `PreToolUse` matcher group with `"server": "decision-models"` from each settings file where you added it. Open `/hooks` to confirm that it is gone.
2. Remove the server registration:

   ```bash
   claude mcp remove decision-models --scope user
   ```

## Optional workflow skill

The repository also includes `.agents/skills/engineering-decisions/SKILL.md`, a portable Agent Skill that tells the agent when to ask the decision templates for task routing, verification depth and review risk. Claude Code loads it in this repository through the `.claude/skills/engineering-decisions` link. To use it in another project, copy or link the skill directory into that project's `.claude/skills` or into `~/.claude/skills`.
