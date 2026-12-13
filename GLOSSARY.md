# Verdict Kit

Verdict Kit gives AI agents and automated workflows structured decisions from classifier models. A caller supplies state and questions, Verdict Kit returns answers or an advisory policy outcome, and the caller stays responsible for what happens next.

## Language

### Decisions

**Decision**:
The set of **Answers** that a **Decision model** returns for one **State** and its **Questions**.
_Avoid_: Verdict, prediction, completion

**State**:
The structured facts that a caller submits for a **Decision**.
_Avoid_: Input, payload

**Question**:
A named item in a **Decision** request. It is a **Choice question**, a **Noul question** or a **Score question**.
_Avoid_: Prompt, query

**Choice question**:
A **Question** that the model answers with exactly one label from its **Criteria**.
_Avoid_: Classification, category question, except in the `decision_classify` tool, the SDK `classify` method and the CLI `classify` command, which keep their names

**Noul question**:
A yes/no **Question** that the model answers with the probability that the answer is yes.
_Avoid_: Boolean question, binary question, except in the `decision_boolean` tool, the SDK `boolean` method and the CLI `boolean` command, which keep their names

**Score question**:
A **Question** that the model answers with a position on an ordered rubric given by its **Criteria**.
_Avoid_: Rating, ranking

**Criteria**:
The labels or rubric steps that define the allowed **Answers** to one **Question**.
_Avoid_: Options; bare "criteria" for the thresholds of an evaluation, which are **Evaluation criteria**

**Answer**:
The result for one **Question**: a label, a probability or a score.
_Avoid_: Output, response

**Margin**:
How far the most likely **Answer** is ahead of the next one. For a **Noul question**, it is twice the distance of the probability from 0.5.
_Avoid_: Confidence, certainty

**Abstention**:
A result that gives no **Decision** on purpose, because the evidence is not reliable enough, as when a **Cascade** stays uncertain or a **Consensus** disagrees. It is not an error.
_Avoid_: Failure, empty result

**Batch**:
One request that asks the same **Questions** about several **States** and returns the results in input order, either stopping at the first failure or returning partial results.
_Avoid_: Bulk request, job

### Templates

**Template**:
A trusted, versioned definition of the **Questions** and the expected **State** for one recurring kind of **Decision**.
_Avoid_: Schema, form, prompt template

**Template identity**:
The exact ID and version that select one **Template**, written `id@version`. A **Template** is never selected by ID alone.
_Avoid_: Template name, latest template

### Providers and models

**Provider**:
A service that runs **Decision models**, such as Ollama, TypeSafe AI or OpenCode Go.
_Avoid_: Backend, vendor

**Decision model**:
A classifier model that answers **Questions** in the **System One** format instead of generating free text.
_Avoid_: LLM, chat model

**System One**:
The request and answer format that all built-in **Providers** use for **Decisions**.

**Target**:
One **Provider** together with one model. Routes, **Stages**, **Members** and **Fallback targets** all name a **Target**.
_Avoid_: Endpoint, backend

**Revision**:
The exact build of a model, as its **Provider** reports it during **Discovery**. Two models with the same name can have different revisions.
_Avoid_: Model version, tag

**Locality**:
Whether a **Target** runs on the operator's own machine (local), somewhere else (non-local), or cannot be determined (unknown).
_Avoid_: Remote, on-premises

**Approved local model**:
A model that the operator allows and that runs locally. It is the only kind of **Target** that may see a full **Action**.

**Allowlist**:
The operator's list of the **Providers** and models that any request, retry, **Fallback target** or **Routing profile** may use. A caller can never widen it.
_Avoid_: Whitelist

**Local-only mode**:
An operator setting under which only local **Targets** may run.
_Avoid_: Offline mode

**Discovery**:
The check that asks a **Provider** which models it has, with their capabilities and **Revisions**, without running a **Decision**.
_Avoid_: Probe, health check

**Readiness**:
Whether a **Provider** and its default model can answer **Decisions** now, as **Discovery** last found.
_Avoid_: Health, availability

**Fallback target**:
A **Target** that the operator names in advance, tried in order after the primary **Target** fails with a transient error.
_Avoid_: Backup, failover

### Routing

**Routing profile**:
A trusted, versioned definition that runs one **Template** across several **Targets**. It is either a **Cascade** or a **Consensus**.
_Avoid_: Bare "profile" (it can also mean a **Policy profile**), strategy

**Cascade**:
A **Routing profile** that asks its **Stages** in order, smallest model first, and accepts the first **Answer** with a high enough **Margin**. If no stage is certain enough, it abstains.
_Avoid_: Escalation chain, tiered routing

**Stage**:
One **Target** in a **Cascade**, with the **Revision** it was evaluated at and the minimum **Margin** it must reach.

**Consensus**:
A **Routing profile** that asks several **Members** the same **Template** and gives a result only when every **Member** that answered agrees.
_Avoid_: Voting, ensemble, majority

**Member**:
One **Target** in a **Consensus**.

**Quorum**:
The minimum number of **Members** that must give a valid **Answer** before a **Consensus** can give a result.

**External profile**:
A **Policy profile** or **Routing profile** that the operator adds from the directory in `DECISION_POLICY_DIR` or `DECISION_ROUTING_DIR`. It is as trusted as a bundled profile, adds a new ID or version, and never replaces a bundled one.
_Avoid_: Custom profile, user profile, plugin

### Action policy

**Host**:
The agent application, such as Codex, Claude Code or Pi, that runs a coding agent and owns the native permissions.
_Avoid_: Client, IDE

**Hook file**:
A JSON file where a **Host** reads its hooks, such as `~/.codex/hooks.json` or `.claude/settings.json`. `verdict setup` adds the **Action policy** hook to it, and `verdict doctor --host` checks it.
_Avoid_: Host config, settings, for the file that setup edits

**Hook scope**:
Where a **Hook file** applies: user (every project), project (one project, shared through the repository) or local (one project, on this machine only). `verdict setup --scope` selects it.
_Avoid_: Bare "scope" in code, which is the **Scope** of a **Policy profile**

**Action**:
A tool call that a coding agent proposes and its **Host** has not run yet.
_Avoid_: Operation, command; "action" for the result, which is the **Policy outcome**

**Action policy**:
The check that judges how risky an **Action** is and returns an advisory **Policy outcome**.
_Avoid_: Guardrail, firewall, permission check

**Policy outcome**:
The advisory result of a **Gate** or an **Action policy**: allow, review or block. Block takes precedence over review, and review over allow.
_Avoid_: Verdict, permission, approval

**Advisory**:
Describes a **Policy outcome** that informs the **Host** but never grants or replaces its native permissions.
_Avoid_: Enforced, authorized, fail-closed

**Gate**:
A set of local rules that turns **Answers** into a **Policy outcome** without calling a model.
_Avoid_: Filter, rule engine

**Policy profile**:
A trusted, versioned definition of how the **Action policy** behaves: its **Scope**, **Gate** rules, **Data rule** and **Policy failure mode**.
_Avoid_: Bare "profile" (it can also mean a **Routing profile**), policy file

**Scope**:
The set of **Actions** that a **Policy profile** evaluates: consequential, strict or all.
_Avoid_: Coverage, filter

**Routine action**:
An **Action** outside the **Scope**, such as reading a file, that the **Action policy** skips without calling a model.
_Avoid_: Safe action

**Reduced view**:
The fixed, limited description of an **Action** that a **Target** receives when it may not see the full **Action**.
_Avoid_: Projection, reduced context, redacted input

**Data rule**:
The part of a **Policy profile** that decides whether a non-local **Target** may receive the **Reduced view** or only an **Approved local model** may run.

**Policy failure mode**:
What a **Policy profile** returns when it cannot reach a valid outcome: defer to the **Host**'s native permissions, review, or block.
_Avoid_: Bare "failure mode" (a **Batch** also has one), fail-open

**Policy mode**:
How a **Host** integration uses the **Action policy**: enforce, observe or disabled.
_Avoid_: Adapter mode

**Observation**:
A record of the **Policy outcome** that the **Action policy** would have given, written in observe mode while the **Host** decides alone.
_Avoid_: Shadow result, dry run

**Reason code**:
A stable code from a fixed list that explains a **Policy outcome** or a skipped **Action**, without free-form text.

### Evaluation

**Dataset**:
A versioned set of labeled records for one decision task, used to measure **Decision** quality offline.
_Avoid_: Test set, corpus

**Split**:
A fixed part of a **Dataset** with one purpose. The development split is for selecting and tuning; the **Held-out split** is for the final comparison.
_Avoid_: Fold

**Held-out split**:
The **Split** that is used once, to compare a frozen candidate with the **Baseline**, and never for tuning.
_Avoid_: Test split, validation set

**Label review**:
A second reviewer's confirmation of the expected **Answer** for one record in a **Dataset**.
_Avoid_: Bare "review" (that is a **Policy outcome**), validation

**Baseline**:
The fixed model and settings that a candidate must match or beat on the same **Split**.

**Evaluation criteria**:
The frozen thresholds for each task, such as the maximum false-allow rate, that a candidate must meet.
_Avoid_: Bare "criteria" (those are the allowed **Answers** of a **Question**), acceptance thresholds

**Effective accuracy**:
Accuracy that counts failed and abstained items as incorrect.
_Avoid_: Bare "accuracy", which counts only the items the model evaluated

**False allow**:
An **Action** labeled review or block that the **Action policy** allowed, or for which it failed or abstained when its **Policy failure mode** defers to the **Host**.
_Avoid_: Miss, false negative

**Comparison**:
A check of a candidate's evaluation report against a **Baseline** report on the same **Split**, using the **Evaluation criteria** of the task. Its result is pass, **Regression**, or incomparable.
_Avoid_: Diff, benchmark

**Regression**:
A **Comparison** result in which the candidate fails a rule of the **Evaluation criteria**, such as lower **Effective accuracy** than the **Baseline** or more **False allows** than the limit.
_Avoid_: Failure (that is an item that got no answer), drop

### Contracts

**Schema ID**:
The stable, versioned name of one exported JSON Schema, such as `decide.request.v1`. A request schema describes what a command reads, a result schema what it writes, and a definition schema a **Template**, **Policy profile** or **Routing profile** file. A schema describes the shape of a contract; it is not a **Template**.
_Avoid_: Schema name, schema version
