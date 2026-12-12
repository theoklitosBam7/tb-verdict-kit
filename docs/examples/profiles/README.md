# Example external profiles

These files show how to write external profiles for some common engineering work. **Nobody has evaluated them.** Their thresholds come from the bundled profiles and are adjusted by hand. No dataset or held-out run supports them. Before you use one, copy it, give it your own ID, and measure it on your own data. See [Evaluation datasets and baselines](../../evaluation.md).

| File                                                                               | Kind      | Use                                                                                                                             |
| ---------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------- |
| [`example.production.v1.json`](policies/example.production.v1.json)                | Policy    | Work near production. Strict scope, local models only. It blocks a provider failure and a call that clearly targets production. |
| [`example.database.v1.json`](policies/example.database.v1.json)                    | Policy    | Database migrations and data changes. Strict scope, local models only, lower thresholds for destructive calls.                  |
| [`example.release.v1.json`](policies/example.release.v1.json)                      | Policy    | Release steps such as tags and publishing. Lower thresholds for production and irreversible calls.                              |
| [`example.frontend.v1.json`](policies/example.frontend.v1.json)                    | Policy    | Front-end work. Thresholds near the default profile. A hosted provider gets only the reduced view.                              |
| [`example.security.consensus.v1.json`](routing/example.security.consensus.v1.json) | Consensus | Security review of a change. Two local models must agree. The noul threshold is lower, so a change counts as sensitive sooner.  |

The package does not include these files. To try them, point the settings at this directory and restart the server:

```bash
DECISION_POLICY_DIR=/path/to/docs/examples/profiles/policies
DECISION_ROUTING_DIR=/path/to/docs/examples/profiles/routing
DECISION_POLICY_PROFILE=example.production@1
```

There is no cascade example. Each cascade stage needs the model revision that was evaluated and the hash of its calibration dataset, and an example cannot supply real values for them.

The tests load each file here, so a schema change that breaks an example fails CI.
