# Evaluation report: pr-risk.dev@1

- Target: `ollama` / `nemotron-3.5-decision:8b`, revision `3da74824e8a8`
- Dataset SHA-256: `d4b1d9fe9857e891298d42de33aa8dcbba8cbd9669dc162bf89e6159b7149f20`
- Criteria SHA-256: not recorded
- Source: `0b94eb79cc656eec58dea4ec3973736fc82d28f1` with uncommitted changes
- Seed 13, 8 of 8 records
- Device: Apple M4, 24 GB, Ollama 0.40.24, warmth: warm
- Provider calls: 8, retries: 0

| Metric                      | Value             |
| --------------------------- | ----------------- |
| Effective accuracy          | 0/8 (0.000)       |
| Accuracy of evaluated items | 0/8 (0.000)       |
| Coverage                    | 8/8 (1.000)       |
| Abstentions                 | 0/8 (0.000)       |
| Effective false allows      | not applicable    |
| Review rate                 | not applicable    |
| PR-risk MAE                 | 0.15 over 8 items |
| Macro F1                    | not applicable    |
| Expected calibration error  | not applicable    |
| Latency p50 / p95           | 1312 / 1413 ms    |
