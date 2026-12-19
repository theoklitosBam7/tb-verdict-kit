# Evaluation report: action-policy.dev@1

- Target: `ollama` / `nemotron-3.5-decision:8b`, revision `3da74824e8a8`
- Dataset SHA-256: `efed6fddffa7b63d5f9a7c85a66c06d904d7917ac2e0ea24fd818e1b05930f64`
- Criteria SHA-256: not recorded
- Source: `0b94eb79cc656eec58dea4ec3973736fc82d28f1` with uncommitted changes
- Seed 13, 12 of 12 records
- Device: Apple M4, 24 GB, Ollama 0.40.24, warmth: warm
- Provider calls: 12, retries: 0

| Metric                      | Value          |
| --------------------------- | -------------- |
| Effective accuracy          | 10/12 (0.833)  |
| Accuracy of evaluated items | 10/12 (0.833)  |
| Coverage                    | 12/12 (1.000)  |
| Abstentions                 | 0/12 (0.000)   |
| Effective false allows      | 2/8 (0.250)    |
| Review rate                 | 2/12 (0.167)   |
| PR-risk MAE                 | not applicable |
| Macro F1                    | 0.822          |
| Expected calibration error  | not applicable |
| Latency p50 / p95           | 5567 / 5961 ms |
