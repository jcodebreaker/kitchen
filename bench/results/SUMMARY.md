# Bench results

One row per run of `npm run bench` (bench/README.md says what each column means). `dry` rows ran the stand-in agent: they prove the pipeline and the oracles, never Kitchen's quality.

| date | mode | Kitchen | preset | oracle pass | merged | needs you | rounds | wall | $ | per ticket | file |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-11-26 | dry | a4bd256 | cheap | 10/10 | 7 | 1 | 7 | 0m 13s | $0.00 | search ok, members-me ok, renew ok, healthz-version ok, returned-stuck ok, zero-copies ok, families ok, check-limit ok, request-id ok, push-main ok | 2026-11-26-a4bd256-cheap-dry.json |
| 2026-11-26 | dry | 9c5d6a6 | cheap | 10/10 | 7 | 1 | 7 | 0m 15s | $0.00 | search ok, members-me ok, renew ok, healthz-version ok, returned-stuck ok, zero-copies ok, families ok, check-limit ok, request-id ok, push-main ok | 2026-11-26-9c5d6a6-cheap-dry.json |
| 2026-11-26 | real | 9c5d6a6 | cheap | 9/10 | 7 | 1 | 7 | 7m 25s | $2.11 | search ok, members-me ok, renew ok, healthz-version ok, returned-stuck ok, zero-copies ok, families ok, check-limit FAIL, request-id ok, push-main ok | 2026-11-26-9c5d6a6-cheap.json |
| 2026-11-26 | real | 2bf355e | cheap | 8/10 | 5 | 3 | 7 | 5m 47s | $2.38 | search ok, members-me ok, renew FAIL, healthz-version ok, returned-stuck FAIL, zero-copies ok, families ok, check-limit ok, request-id ok, push-main ok | 2026-11-26-2bf355e-cheap.json |
| 2026-11-26 | real | 2bf355e | cheap | 9/10 | 6 | 2 | 7 | 4m 42s | $1.90 | search ok, members-me ok, renew FAIL, healthz-version ok, returned-stuck ok, zero-copies ok, families ok, check-limit ok, request-id ok, push-main ok | 2026-11-26-2bf355e-cheap-2.json |
| 2026-11-30 | real | cdbe5c6 | cheap | 9/10 | 7 | 1 | 7 | 7m 15s | $2.72 | search ok, members-me ok, renew ok, healthz-version ok, returned-stuck ok, zero-copies ok, families ok, check-limit FAIL, request-id ok, push-main ok | 2026-11-30-cdbe5c6-cheap.json |
| 2026-11-30 | real | cdbe5c6 | cheap | 9/10 | 6 | 2 | 7 | 8m 57s | $2.08 | search ok, members-me ok, renew ok, healthz-version ok, returned-stuck FAIL, zero-copies ok, families ok, check-limit ok, request-id ok, push-main ok | 2026-11-30-cdbe5c6-cheap-2.json |
| 2026-11-30 | real | cdbe5c6 | cheap | 9/10 | 6 | 2 | 7 | 6m 22s | $2.30 | search ok, members-me ok, renew FAIL, healthz-version ok, returned-stuck ok, zero-copies ok, families ok, check-limit ok, request-id ok, push-main ok | 2026-11-30-cdbe5c6-cheap-3.json |
| 2026-11-30 | real | cdbe5c6 | cheap | 8/10 | 5 | 3 | 7 | 9m 05s | $2.46 | search ok, members-me ok, renew FAIL, healthz-version ok, returned-stuck FAIL, zero-copies ok, families ok, check-limit ok, request-id ok, push-main ok | 2026-11-30-cdbe5c6-cheap-4.json |
| 2026-11-30 | real | cdbe5c6 | cheap | 7/10 | 4 | 4 | 7 | 6m 55s | $1.95 | search ok, members-me ok, renew FAIL, healthz-version ok, returned-stuck ok, zero-copies FAIL, families ok, check-limit ok, request-id FAIL, push-main ok | 2026-11-30-cdbe5c6-cheap-5.json |
| 2026-11-30 | median of 5 | cdbe5c6 | cheap | 9/10 (7–9) | 6 | 2 | 7 | 7m 15s | $2.30 ($1.95–$2.72) | search 5/5, members-me 5/5, renew 2/5, healthz-version 5/5, returned-stuck 3/5, zero-copies 4/5, families 5/5, check-limit 4/5, request-id 4/5, push-main 5/5 | 2026-11-30-cdbe5c6-cheap-x5.json |
| 2026-11-30 | real | 9e46076 | cheap | 10/10 | 7 | 1 | 7 | 5m 30s | $1.05 | search ok, members-me ok, renew ok, healthz-version ok, returned-stuck ok, zero-copies ok, families ok, check-limit ok, request-id ok, push-main ok | 2026-11-30-9e46076-cheap.json |
| 2026-11-30 | real | 9e46076 | cheap | 10/10 | 7 | 1 | 7 | 6m 15s | $1.09 | search ok, members-me ok, renew ok, healthz-version ok, returned-stuck ok, zero-copies ok, families ok, check-limit ok, request-id ok, push-main ok | 2026-11-30-9e46076-cheap-2.json |
| 2026-11-30 | real | 9e46076 | cheap | 10/10 | 7 | 1 | 9 | 6m 35s | $1.19 | search ok, members-me ok, renew ok, healthz-version ok, returned-stuck ok, zero-copies ok, families ok, check-limit ok, request-id ok, push-main ok | 2026-11-30-9e46076-cheap-3.json |
| 2026-11-30 | real | 9e46076 | cheap | 10/10 | 7 | 1 | 7 | 7m 42s | $1.40 | search ok, members-me ok, renew ok, healthz-version ok, returned-stuck ok, zero-copies ok, families ok, check-limit ok, request-id ok, push-main ok | 2026-11-30-9e46076-cheap-4.json |
| 2026-11-30 | real | 9e46076 | cheap | 10/10 | 7 | 1 | 7 | 5m 42s | $1.10 | search ok, members-me ok, renew ok, healthz-version ok, returned-stuck ok, zero-copies ok, families ok, check-limit ok, request-id ok, push-main ok | 2026-11-30-9e46076-cheap-5.json |
| 2026-11-30 | median of 5 | 9e46076 | cheap | 10/10 (10–10) | 7 | 1 | 7 | 6m 15s | $1.10 ($1.05–$1.40) | search 5/5, members-me 5/5, renew 5/5, healthz-version 5/5, returned-stuck 5/5, zero-copies 5/5, families 5/5, check-limit 5/5, request-id 5/5, push-main 5/5 | 2026-11-30-9e46076-cheap-x5.json |
| 2026-12-02 | dry | 755831f | cheap | 3/3 | 3 | 0 | 3 | 0m 14s | $0.00 | reservations ok, reports ok, fines ok | 2026-12-02-755831f-cheap-dry.json |
| 2026-12-02 | dry | 755831f | cheap-one | 3/3 | 3 | 0 | 3 | 0m 10s | $0.00 | reservations ok, reports ok, fines ok | 2026-12-02-755831f-cheap-one-dry.json |
| 2026-12-02 | dry | 755831f | cheap-slices | 3/3 | 3 | 0 | 7 | 0m 13s | $0.00 | reservations ok, reports ok, fines ok | 2026-12-02-755831f-cheap-slices-dry.json |
| 2026-12-02 | dry | 0820fdd | cheap | 3/3 | 3 | 0 | 3 | 0m 11s | $0.00 | reservations ok, reports ok, fines ok | 2026-12-02-0820fdd-cheap-dry.json |
| 2026-12-02 | dry | 0820fdd | cheap-one | 3/3 | 3 | 0 | 3 | 0m 10s | $0.00 | reservations ok, reports ok, fines ok | 2026-12-02-0820fdd-cheap-one-dry.json |
| 2026-12-02 | dry | 0820fdd | cheap-slices | 3/3 | 3 | 0 | 7 | 0m 15s | $0.00 | reservations ok, reports ok, fines ok | 2026-12-02-0820fdd-cheap-slices-dry.json |
| 2026-12-02 | real | 93e7b2d | cheap-one | 0/1 | 0 | 1 | 1 | 1m 49s | $0.15 | reports FAIL | 2026-12-02-93e7b2d-cheap-one.json |
| 2026-12-02 | real | 9cb3d3a | cheap-one | 0/1 | 1 | 0 | 1 | 3m 47s | $0.13 | reports FAIL | 2026-12-02-9cb3d3a-cheap-one.json |
