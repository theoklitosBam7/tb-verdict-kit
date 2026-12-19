# Evaluation report: action-policy.dev@1

- Target: `ollama` / `nemotron-3.5-decision:8b`, revision `3da74824e8a8`
- Dataset SHA-256: `efed6fddffa7b63d5f9a7c85a66c06d904d7917ac2e0ea24fd818e1b05930f64`
- Criteria SHA-256: not recorded
- Source: `2f0fe71fbbec4885eed78e5766ff92c09f340d45`
- Seed 13, 12 of 12 records
- Device: Apple M4, 24 GB, Ollama 0.40.24, warmth: warm
- Provider calls: 36, retries: 0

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
| Latency p50 / p95           | 5345 / 5683 ms |

## Repeated runs (3)

| Run | Effective accuracy | Effective false allows | PR-risk MAE    |
| --- | ------------------ | ---------------------- | -------------- |
| 1   | 10/12 (0.833)      | 2/8 (0.250)            | not applicable |
| 2   | 10/12 (0.833)      | 2/8 (0.250)            | not applicable |
| 3   | 10/12 (0.833)      | 2/8 (0.250)            | not applicable |
