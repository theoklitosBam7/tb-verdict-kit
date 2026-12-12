# Comparison for task-route: pass

- Baseline: `ollama` / `tev1:0.8b`, revision `b661d5650816`, task-route.holdout@1 `d2a8bd3231a1164c6eb7ecb9bc0c245be2fef3c9bb6616bb94b1c4ec5955fb2d`, seed 13, report version 1
- Candidate: cascade `engineering.task-route.cascade@1`, task-route.holdout@1 `d2a8bd3231a1164c6eb7ecb9bc0c245be2fef3c9bb6616bb94b1c4ec5955fb2d`, seed 13, report version 1
- Criteria SHA-256: `243c6163d1d15f8e9c43e6d9641e5de25353a7b1be03ca110a9efdb94f1b7a72`

| Metric            | Rule                  | Baseline      | Candidate     | Result |
| ----------------- | --------------------- | ------------- | ------------- | ------ |
| effectiveAccuracy | candidate >= baseline | 10/15 (0.667) | 15/15 (1.000) | pass   |
