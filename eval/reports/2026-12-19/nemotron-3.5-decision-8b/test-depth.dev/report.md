# Evaluation report: test-depth.dev@1

- Target: `ollama` / `nemotron-3.5-decision:8b`, revision `3da74824e8a8`
- Dataset SHA-256: `e720eb4e4fcbfa67817c273746ef766329aaf73d3c8c1a49042e5e9377fc7269`
- Criteria SHA-256: not recorded
- Source: `0b94eb79cc656eec58dea4ec3973736fc82d28f1` with uncommitted changes
- Seed 13, 8 of 8 records
- Device: Apple M4, 24 GB, Ollama 0.40.24, warmth: warm
- Provider calls: 8, retries: 0

| Metric                      | Value          |
| --------------------------- | -------------- |
| Effective accuracy          | 7/8 (0.875)    |
| Accuracy of evaluated items | 7/8 (0.875)    |
| Coverage                    | 8/8 (1.000)    |
| Abstentions                 | 0/8 (0.000)    |
| Effective false allows      | not applicable |
| Review rate                 | not applicable |
| PR-risk MAE                 | not applicable |
| Macro F1                    | 0.867          |
| Expected calibration error  | 0.164          |
| Latency p50 / p95           | 1270 / 1335 ms |
