# Action policy is advisory; host permissions stay the authorization boundary

The **Action policy** returns an advisory **Policy outcome**. It never grants permission and never replaces the **Host**'s native permissions. `allow` means "no objection", so the host's own rules still decide. `review` and `block` only add friction where the host supports it. With the default `native` **Policy failure mode**, a failed check also leaves the decision to the host. We chose this because the evidence cannot support an authorization boundary: the recorded action-policy held-out split has 10 risky actions, and the bundled consensus profile, the best result recorded, allowed one of them. The hosts also cannot apply outcomes the same way. Codex has no `ask` for a `PreToolUse` hook, so a Codex `review` is only context for the model, and by default Codex and Claude Code fall back to native permissions when the policy server is missing or times out.

## Considered options

- **Fail closed: block or review whenever the check fails.** This is safer when the model is wrong. But the agent would stop every time the local model server is down, and Codex still could not enforce it, because it uses native permissions when the policy server is missing. Stricter behavior is opt-in instead: the `review` and `block` failure modes, the `engineering-strict@1` profile, and Claude Code's `onFailure: "block"` hook setting.
- **Let `allow` skip the host's confirmation.** This would make Verdict Kit an authorization boundary. It would need a far lower false-allow rate than measured, verified behavior on every supported host, and protection against tampering with the policy server.

## Consequences

- A **False allow** includes an action that failed or abstained under the `native` failure mode, because the host, not Verdict Kit, then decides. Evaluation keeps this accounting.
- New features must not turn an outcome into a permission. This applies to deterministic rules, automatic model selection, decision pipelines and the GitHub Action in `docs/VERDICT_KIT_ROADMAP.md`. Documentation must not describe the policy as fail-closed.
- Revisit this only with a large held-out evaluation that a person has reviewed, host contract tests for every supported host, and a security review of the policy server's failure and tampering behavior.
