# ChargeFair: Dispatching a fleet when charging capacity drops

*A personal portfolio case study in deterministic simulation, event-driven AI, and human approval.*

## Tóm tắt

ChargeFair mô phỏng một ngày sạc của 24 xe tại ba trạm. Khi công suất giảm, bộ lập lịch Python so sánh chia đều công suất và ưu tiên xe khởi hành sớm. Confluent Streaming Agent chỉ đề xuất một phương án đã tính sẵn; ứng dụng kiểm tra phiên bản và quy tắc trước khi cho người vận hành phê duyệt mô phỏng. Lượt chia đều hoàn tất với 18/24 xe đủ năng lượng trước giờ khởi hành; lượt có một đề xuất AI thật được phê duyệt mô phỏng đạt 21/24 xe. Năng lượng thiếu lúc khởi hành giảm từ 42,48 xuống 25,60 kWh. Phương án ưu tiên chỉ áp dụng từ khoảng 00:26 đến 00:55 theo giờ mô phỏng, sau đó hệ thống quay về chia đều. Đây là kết quả trên một kịch bản tổng hợp, không phải bằng chứng về hiệu quả vận hành thực tế.

## The problem

When a depot loses power, fair sharing and departure readiness can point to different decisions. A van leaving soon may need priority over one that can wait. The prototype asks whether a dispatcher can compare those choices, see why one ranks higher, and approve a change without allowing a model to set charger power. Here, an **on-time departure** means the vehicle received its required energy by its scheduled departure, not that a real trip was tracked.

## What the prototype models

The [`/day` simulator](../src/chargefair/day_simulation.py) runs a fixed 24-hour UTC fixture: 24 synthetic vehicles, eight each at North Depot, Central Yard, and South Hub. Each site's profile has 288 five-minute slots, with drops, recovery, and a Central Yard outage. Sites are rated at 180 kW each; every vehicle is capped at 60 kW and stays assigned to one site. Sites do not lend each other capacity. The fixture uses the same vehicle pattern across sites, which limits how broadly its results apply.

The server runs at 30× simulated time: 24 simulated hours require about 48 uninterrupted wall-clock minutes. Five-minute profile slots are not the simulation's integration step. The solver splits intervals at slot changes, arrivals, departures, or energy completion. Energy delivered in each interval is `power (kW) × duration (hours)`, reported in kWh. A vehicle charges only between arrival and departure, never receives more than its requested energy, and the sum of vehicle power at a site never exceeds that site's available power. The model assumes lossless charging; it does not model battery state of charge, charging curves, hardware, or live telemetry.

## How a recommendation becomes a decision

1. **Local Python** advances the simulation and computes two candidates: equal-share and earliest-departure. A meaningful capacity drop can queue inference when an alternative improves the forecast. Forecasts hold current observed site caps constant and account for known arrivals and departures. Forecast scores are not final simulated totals.
2. The local transport submits a versioned summary to [`cf_plan_contexts`](../sql/01-context.sql): `scenario_id STRING`, `input_version INT`, and `context_json STRING`. The fleet-day payload contains candidate summaries rather than continuous station events or full schedules.
3. Flink SQL calls [`AI_RUN_AGENT`](../sql/04-decisions.sql) with [`cf_dispatch_agent`](../sql/03-agent.sql). [`cf_decisions`](../sql/04-decisions.sql) returns `scenario_id`, `input_version`, and `raw_response STRING`. The agent proposes a candidate ID and a short explanation; it cannot author a schedule or execute a change.
4. [Local validation](../src/chargefair/day_api.py) matches the returned run and version, checks feasibility, and enforces the ranking: maximize on-time departures, minimize total unmet kWh, then break ties by candidate ID. The model's explanation is not independently fact-checked. Only an explicit human approval can apply a valid recommendation, and only to future simulated allocations.

Python owns the simulated state and all power allocation. Confluent processes versioned recommendation requests and returns decisions; there is no per-station Kafka telemetry feed and no Lightning Tables dependency.

### What happens when conditions change

- **Versioning and fallback.** Changes in capacity or vehicle presence can supersede a pending recommendation and return an applied alternate rule to equal-share. The history retains the approval; it is not the same as the active rule.
- **Restarts and retries.** SQLite persists the run, clock cursor, request IDs, and reserved budget. Restart pauses the run at the saved cursor; an explicit Resume continues without adding downtime. Replaying the same approval request returns its original receipt without applying the rule twice. A new request against a stale version is rejected.
- **Inference budget.** The product allows up to six reserved attempts per run, including dispatched attempts that fail or time out. The QA run authorized **one** real exchange, not six. Without cloud configuration, equal-share continues, inference is shown as unavailable, and no substitute AI output is generated.

## Results: baseline and one approved intervention

| Observed run | On time | Missed | Delivered (kWh) | Unmet at departure (kWh) |
| --- | ---: | ---: | ---: | ---: |
| Cloud-off equal-share baseline, completed | 18 | 6 | 617.519444 | 42.480556 |
| One real AI recommendation and simulated approval, completed | 21 | 3 | 634.400000 | 25.600000 |

Across these two completed runs on the same synthetic fixture, on-time departures rose from **75% to 87.5%** (+3 vehicles, **+12.5 percentage points**). Unmet energy at departure was **16.880556 kWh lower** (about **39.74%** relative to baseline). Both runs accounted for 660 kWh of requested energy. This is a two-run comparison, not a controlled statistical experiment or a production impact estimate.

The baseline delivered and unmet energy sum to **660 kWh**, the total requirement of this fixture. QA observed completion after the run paused at `03:24:57` simulated UTC during a server restart and resumed from the same point. This was a completed simulation, not an uninterrupted 48-minute run.

On the cloud-enabled run, a real response selected earliest-departure for input version 5. QA approved it in the browser at about `00:26` simulated UTC and observed the rule apply, the version advance, and the budget remain at **1/6**. QA verified that repeating the same approval returned the original receipt and that a new request against the stale version was rejected. Around `00:55`, the alternate rule ended and equal-share resumed. Later events at `06:00` and `13:00` queued and went stale without inference under the one-exchange QA cap. At completion, all 24 vehicles had departed with zero charging power. The initial candidate forecasts (18 versus 24 on-time departures) are not final results. This run shows one approved intervention, not continuous AI optimization or behavior at the six-attempt product limit.

## Reproducing and interpreting the evidence

Follow the [README](../README.md) and [runbook](demo-runbook.md) for the no-credential dashboard or an isolated Confluent deployment. The published judge snapshot `4bab3da` was verified from a clean Windows archive with a frozen lockfile and an existing offline dependency cache: six installed UI assets matched the source, both dashboards responded over HTTP, restart/resume preserved the clock, and 16 tests passed. This does not establish first-time package downloads, Linux/macOS behavior, or a fresh cloud deployment.

The engineering takeaway is the division of responsibility: code owns the constraints and the clock; AI recommends among bounded choices; a human decides whether to apply the current recommendation. Results describe one synthetic fixture and do not establish fleet-wide effectiveness, production savings, or real-world charging performance.
