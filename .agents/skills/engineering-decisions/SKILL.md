---
name: engineering-decisions
description: Ask the decision-models MCP server for small engineering judgements. Use when the first step of a task is open (explain, implement, diagnose, research or design), when sizing verification or review for a change (test depth, security review, compatibility impact, PR risk), or when checking a consequential tool call that no host policy hook covers.
---

# Engineering decisions

The `decision-models` MCP server answers structured questions with a small decision model. Treat each answer as one piece of evidence for a choice you still own. The repository's rules and required checks outrank it.

## Ask through a template

Call `decision_run` with an exact template version and a `state` object. The templates carry evaluated questions, so use them before writing your own with `decision_decide`.

| Open choice                   | Template                             | Answer                                                  |
| ----------------------------- | ------------------------------------ | ------------------------------------------------------- |
| First step for a task         | `engineering.task-route@1`           | choice: `explain`, `implement`, `diagnose`, `research`, `design` |
| Verification depth            | `engineering.test-depth@1`           | choice: `checks`, `focused`, `integration`, `end_to_end` |
| Security review needed        | `engineering.security-sensitivity@1` | noul (probability of yes)                               |
| Public interface impact       | `engineering.compatibility@1`        | choice: `none`, `additive`, `breaking`                  |
| Review risk of a pull request | `engineering.pr-risk@1`              | score from 0 to 1 on the template's rubric              |

Task routing takes `{ "task": ..., "context": ... }`. The other templates take `{ "change": ..., "context": ... }`. `context` is optional. Write `task` or `change` as two or three concrete sentences: the files or modules, the behavior that changes, and who depends on it. The answer is only as good as this description.

For task routing, prefer `decision_cascade` with `engineering.task-route.cascade@1`. A small model answers first and a larger one takes over when the margin is low. An `abstained` result means the models could not separate the options, so choose yourself.

Ask once per open choice, at the moment you make it. `decision_templates` lists the installed versions. `decision_validate` checks a state locally, without inference.

## Use the answer

- **Cite it.** When an answer shapes your plan, name the provider and model from the result. Include a probability only when the result has one.
- **One shot.** The same input can get a different answer on another run. Take the first answer.
- **Floor, not ceiling.** A test-depth answer sets the least verification to run. The repository's required checks always run in full.
- **Low confidence is an open choice.** When the confidence or margin is low, decide from your own evidence and say that the model was unsure.
- **Errors are not answers.** When a call fails, continue on your own judgement and say that the decision call failed. `decision_providers` shows whether the provider and model are ready.

## Consequential tool calls

When the host runs the bundled policy hook (Codex and Claude Code through `PreToolUse`, Pi through its extension), the host calls `decision_action_policy` before each matched tool runs. Those calls need nothing from you.

Call `decision_action_policy` yourself with `tool_name` and `tool_input` for a consequential action that no hook covers, such as an MCP tool that deploys, sends, merges or deletes. Act on the result:

- `allow`: proceed through the host's normal permissions.
- `review`: ask the user before you run the action, and pass on the reasons.
- `block`: leave the action unrun and tell the user the reasons.

The host's own permissions remain the enforcement boundary. The policy result is advice on top of them.
