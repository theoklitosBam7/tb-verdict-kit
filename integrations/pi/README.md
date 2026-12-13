# Pi integration

Compatibility target: Pi 1.10.0 (`@earendil-works/pi-coding-agent`).

## Prerequisites

Build the decision server first:

```bash
pnpm install --frozen-lockfile
pnpm run build
```

Configure the provider in the environment where Pi starts, for example:

```bash
export DECISION_PROVIDER=ollama
export OLLAMA_BASE_URL=http://127.0.0.1:11434
export OLLAMA_DECISION_MODEL=d3:4b
export OLLAMA_ALLOWED_MODELS=d3:4b
```

List the selected local model in `OLLAMA_ALLOWED_MODELS` so action policy can send it full tool input.

## Add the MCP server

From this repository:

```bash
pi mcp add decision-models \
  --exposure codemode \
  --description "Structured engineering decisions and action policy" \
  -- node "$PWD/dist/index.js"

pi mcp list
```

Use `--local` if you want the entry in the current project's `.pi/mcp.json` instead of the user-level configuration.

## Load the policy extension

For one session, load the extension from this repository so `import.meta.url` still resolves into the build output:

```bash
pi --extension ./integrations/pi/decision-policy.ts
```

For regular use, prefer a symlink into a trusted Pi extension directory so the relative build path stays valid:

```bash
ln -s "$PWD/integrations/pi/decision-policy.ts" ~/.pi/agent/extensions/decision-policy.ts
```

If you copy the file instead of linking it, set `DECISION_ACTION_POLICY_MODULE` to the absolute path of the built policy module before starting Pi:

```bash
export DECISION_ACTION_POLICY_MODULE="$PWD/dist/public.js"
```

If you installed the `@theoklitosbam7/verdict-kit` package, point the variable to the installed module instead, for example `/absolute/path/to/project/node_modules/@theoklitosbam7/verdict-kit/dist/public.js`.

The extension listens to Pi's `tool_call` event and evaluates only consequential actions by default. Pi gives lifecycle handlers an `ExtensionContext`; nested `ctx.executeTool()` is available only to tool execution contexts. To avoid an unsupported re-entrant MCP call from `tool_call`, the interceptor imports the public SDK module `dist/public.js`, which uses the same core as the MCP tool. An existing `DECISION_ACTION_POLICY_MODULE` that points to `dist/action-policy.js` still works. A model result of `block` blocks the call. A result of `review` opens Pi's confirmation UI. In non-UI sessions, `review` blocks because no human confirmation is available.

Set `DECISION_ACTION_POLICY_SCOPE=strict` in Pi's environment to check unknown actions in the `tool_call` events it receives. The extension skips its own decision server namespace and the policy skips a small set of standalone shell reads. Compound or unrecognized commands and file edits stay in scope. The default scope remains `consequential`.

Set `DECISION_POLICY_PROFILE=engineering-strict@1` in Pi's environment to use the strict profile. The extension blocks intercepted calls if it cannot apply a configured profile. See the [profile settings](../../README.md#action-policy-profiles).

Set `DECISION_ACTION_POLICY_MODE=observe` in Pi's environment to record metadata on stderr while leaving tool approval to Pi. Use `disabled` to skip policy evaluation or `enforce` for the default extension behavior.

Set `DECISION_ACTION_POLICY_FAILURE_MODE` in Pi's environment before starting Pi. The extension reads it before loading the policy module.

| Setting            | Result for a provider failure or a missing policy module                                                                                                                    |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `native` (default) | Defers to Pi with a warning for ordinary full-context failures in interactive sessions. Invalid responses, reduced context, and unresolved targets require at least review. |
| `review`           | Asks for confirmation. The extension blocks if Pi lacks an approval UI, the UI fails, or the user rejects the call.                                                         |
| `block`            | Blocks the call.                                                                                                                                                            |

If `DECISION_POLICY_PROFILE` is set and the extension cannot load or apply that profile, enforcement blocks the call even in `native` mode. If no profile is set and the module is missing, the extension applies the failure setting before it can check whether a call is consequential. The decision server's own tool names still skip the check. An invalid mode or scope blocks intercepted calls with a configuration message. Pi controls tool execution if the extension itself cannot load.

The MCP server remains available to Pi for agent-driven routing and decision calls. The interceptor skips the decision server's own tool names to avoid redundant evaluation. Rerun `pnpm run build` after changing the shared policy implementation.

## Show each check

Pi shows nothing while the policy runs, and a check takes a few seconds with a local model. To see each check, load `decision-status.ts` instead of `decision-policy.ts`. Do not load both, because then each call is checked twice.

```bash
pi --extension ./integrations/pi/decision-status.ts
```

While the model runs, Pi's working line shows the call, for example `Decision policy: checking bash: npx ng deploy...`. After the check, the footer shows the result and its duration, for example `Decision policy: ? review · bash: npx ng deploy · 2.5 s`. A failed check shows its failure action, for example `✗ failed (block)`. The status repeats the first 60 characters of the command or path that Pi already shows in its transcript. It appears only in enforce mode and only in sessions with a UI. The policy decision does not change.
