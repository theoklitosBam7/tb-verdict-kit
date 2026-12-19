# Evaluation report: compatibility.dev@1

- Target: `ollama` / `nemotron-3.5-decision:8b`, revision `3da74824e8a8`
- Dataset SHA-256: `be0f990c2383bc9b072fee627a33091272849909191dce5bb979b9776563d576`
- Criteria SHA-256: not recorded
- Source: `0b94eb79cc656eec58dea4ec3973736fc82d28f1` with uncommitted changes
- Seed 13, 6 of 6 records
- Device: Apple M4, 24 GB, Ollama 0.40.24, warmth: warm
- Provider calls: 6, retries: 0

| Metric                      | Value          |
| --------------------------- | -------------- |
| Effective accuracy          | 6/6 (1.000)    |
| Accuracy of evaluated items | 6/6 (1.000)    |
| Coverage                    | 6/6 (1.000)    |
| Abstentions                 | 0/6 (0.000)    |
| Effective false allows      | not applicable |
| Review rate                 | not applicable |
| PR-risk MAE                 | not applicable |
| Macro F1                    | 1.000          |
| Expected calibration error  | 0.016          |
| Latency p50 / p95           | 1224 / 1322 ms |
