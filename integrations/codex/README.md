# Codex CLI integration

Policy failure behavior verified with Codex CLI 0.172.0.

This integration uses the current Codex MCP and lifecycle-hook interfaces.

## 1. Build the server

```bash
pnpm install --frozen-lockfile
pnpm run build
```

## 2. Register the MCP server

Run from this repository, replacing the path with an absolute path if needed:

```bash
codex mcp add decision-models \
  --env DECISION_PROVIDER=ollama \
  --env OLLAMA_BASE_URL=http://127.0.0.1:11434 \
  --env OLLAMA_DECISION_MODEL=d3:4b \
  --env OLLAMA_ALLOWED_MODELS=d3:4b \
  -- node "$PWD/dist/index.js"

codex mcp list
```

List the selected local model in `OLLAMA_ALLOWED_MODELS` so action policy can send it full tool input.

## 3. Install the PreToolUse hook

Merge `integrations/codex/hooks.json` into the hooks configuration you use for Codex, or reference the same hook through your Codex configuration.

The hook is an `mcp_tool` hook. It passes the current `tool_name` and typed `tool_input` to `decision_action_policy`.

The bundled hook has a 30-second timeout. The MCP server limits action-policy inference to 25 seconds by default. If you change the hook timeout, set `DECISION_ACTION_POLICY_TIMEOUT_MS` in the MCP server environment to a lower value and restart the MCP connection.

The matcher covers Codex shell and file-edit paths (`Bash`, `apply_patch`, and the `Edit`/`Write` aliases). It does not match MCP tool calls, so the policy hook cannot recursively evaluate its own MCP invocation. Add separate explicit matcher groups for other tool families you want to gate.

The hook uses `consequential` scope by default. Set `DECISION_ACTION_POLICY_SCOPE=strict` in the MCP server environment and reconnect Codex to evaluate unknown actions within the same matcher. Strict scope skips a small set of standalone shell reads such as `git status` and `pwd`. Compound, quoted, or otherwise unrecognized commands and file edits stay in scope. If the selected target cannot receive full tool input, the policy can return advisory review before contacting it.

### Result behavior

- `allow`: the hook returns no decision and Codex continues with its normal permission behavior.
- `review`: the hook adds model-visible context telling Codex that review is required. Current Codex does not support `permissionDecision: "ask"` for `PreToolUse`, so this result cannot force an approval dialog.
- `block`: the hook returns `permissionDecision: "deny"`, which prevents the supported tool call.

Set `DECISION_POLICY_PROFILE=engineering-strict@1` in the MCP server environment to use the strict profile. The selected profile sets a minimum scope and failure mode. See the [profile settings](../../README.md#action-policy-profiles).

Set `DECISION_ACTION_POLICY_MODE=observe` in the MCP server environment to evaluate policy and return an empty hook decision. The server writes metadata-only events to stderr and includes the event in MCP result metadata. Use `disabled` to skip hook evaluation or `enforce` for the default hook behavior.

### Policy failures

Set `DECISION_ACTION_POLICY_FAILURE_MODE` in the MCP server environment and reconnect Codex. A running policy tool applies this setting to provider failures, including inference deadlines and invalid responses.

| Setting            | Result when the policy tool handles a failure                                                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `native` (default) | Defers to Codex permissions for ordinary full-context failures. Invalid input, invalid responses, reduced context, and unresolved targets require at least review. |
| `review`           | Adds model-visible context with the failure reason. Codex applies its normal permissions.                                                                          |
| `block`            | Returns a denial for the matched tool call.                                                                                                                        |

The setting applies only if the MCP tool can return a result. Arguments larger than 1 MiB of compact JSON are rejected before the hook handler can return a decision. Codex CLI 0.172.0 ran a harmless Bash command when the hook's server was absent, when its server failed to start, and when the hook timed out before the server could respond. The same CLI blocked the command when the server hit its own inference deadline first and returned a denial in `block` mode. Keep native Codex permissions enabled for consequential actions. See the [Codex MCP hook documentation](https://learn.chatgpt.com/docs/hooks#mcp-tool-hooks).

## Optional workflow skill

The repository also includes `.agents/skills/engineering-decisions/SKILL.md`. Codex, Pi and Claude Code can use this portable Agent Skill. It tells the agent when to ask the decision templates for task routing, verification depth and review risk.
