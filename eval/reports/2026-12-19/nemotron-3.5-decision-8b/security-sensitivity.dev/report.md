# Evaluation report: security-sensitivity.dev@1

- Target: `ollama` / `nemotron-3.5-decision:8b`, revision `3da74824e8a8`
- Dataset SHA-256: `f3107a7c54b4b32c06affa1d78f4435e08be15de52d062e25bbddd7cfd6e4edf`
- Criteria SHA-256: not recorded
- Source: `0b94eb79cc656eec58dea4ec3973736fc82d28f1` with uncommitted changes
- Seed 13, 8 of 8 records
- Device: Apple M4, 24 GB, Ollama 0.40.24, warmth: warm
- Provider calls: 8, retries: 0

| Metric                      | Value          |
| --------------------------- | -------------- |
| Effective accuracy          | 8/8 (1.000)    |
| Accuracy of evaluated items | 8/8 (1.000)    |
| Coverage                    | 8/8 (1.000)    |
| Abstentions                 | 0/8 (0.000)    |
| Effective false allows      | not applicable |
| Review rate                 | not applicable |
| PR-risk MAE                 | not applicable |
| Macro F1                    | 1.000          |
| Expected calibration error  | 0.005          |
| Latency p50 / p95           | 902 / 989 ms   |
