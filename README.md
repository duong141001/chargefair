# ChargeFair

ChargeFair helps fleet dispatchers compare charging rules when stations lose power. It includes a 24-hour fleet simulation at `/day` and the original three-vehicle demo at `/`. The local planner computes the candidates; with cloud setup, a real Confluent Streaming Agent can recommend one. Only a human can approve a validated change, and that approval is simulation-only.

## Run locally — no credentials needed

Install [uv](https://docs.astral.sh/uv/getting-started/installation/) and Python 3.10 or newer (Python 3.11 was used for the Windows verification). From the root of your Git clone, use these same commands in **Linux/macOS (Bash or Zsh)** or **Windows (PowerShell)**:

```sh
uv sync --frozen
uv run --frozen uvicorn chargefair.app:app --host 127.0.0.1 --port 8000
```

- **Fleet day — http://127.0.0.1:8000/day**: Click **Start 24h day run**. Follow 24 synthetic vehicles across North Depot, Central Yard, and South Hub. The server advances at 30×: 24 simulated hours take 48 real minutes of uninterrupted running. Without cloud credentials, equal-share charging continues and eligible inference is marked unavailable. There is no fabricated recommendation and nothing to approve.
- **Original short demo — http://127.0.0.1:8000/**: Click **Start scenario**, then **Simulate capacity drop**. At 60 kW, equal-share meets **2 of 3** departures and earliest-departure meets **3 of 3**. With no cloud configuration, **Request cloud inference** returns `503 Cloud transport is not configured` and approval stays locked.

Neither no-credentials path needs Confluent, Terraform, an API key, or a preloaded database. Run a single Uvicorn worker for the fleet-day clock.

The app creates `chargefair.sqlite3` in the working directory by default. Keep the unauthenticated API bound to loopback; if port 8000 is occupied, use a free port and update the URL. The [API reference](http://127.0.0.1:8000/docs) is also served locally. To run tests from either shell: `uv run --frozen --extra test pytest`.

## Run with real Confluent inference

Use your own isolated Confluent Cloud deployment with Flink and Streaming Agents, Terraform on `PATH`, private Terraform state, and the supplied Flink SQL deployed. A Git clone does not provide that infrastructure, credentials, or a shared live service. Follow the [demo runbook](docs/demo-runbook.md) to connect your deployment, request real inference, and approve a simulated result. Never commit keys, Terraform state, local databases, or raw logs.

## How the decision flows

1. Local Python simulates charging and computes equal-share and earliest-departure candidates. In `/day`, power is capped independently at each site and vehicles stay at their assigned site. Cloud inference is event-driven: a meaningful power drop with a better candidate can trigger a request, up to six reserved attempts per run, including dispatched failures or timeouts. At `/`, inference is still requested manually.
2. The transport sends `scenario_id`, `input_version`, and `context_json` to [`cf_plan_contexts`](sql/01-context.sql). The day sends candidate summaries, not the full schedules or continuous station telemetry. [`cf_dispatch_agent`](sql/03-agent.sql) selects a supplied candidate; [`cf_decisions`](sql/04-decisions.sql) returns the matching identifiers and `raw_response`.
3. The local validator checks version, feasibility and policy: maximize on-time departures, then minimize unmet energy at deadlines, then break ties by candidate ID. A current valid recommendation still needs human approval. The agent's explanation is not independently fact-checked; use the planner's metrics.

## Verification and scope

For `/day`, one expanded-context request to the configured Confluent deployment returned a real, matching result that passed local validation (`ready`; **1 of 6** attempts used). That run was paused without approval. Local tests covered approval and integrated the full simulated day with a controlled clock; neither a real response followed by approval in the same day run nor an uninterrupted 48-minute wall-clock run was demonstrated. The original `/` demo separately completed real inference and simulated approval in browser QA. See the [runbook's evidence notes](docs/demo-runbook.md#evidence-and-limitations).

Synthetic data only: no physical chargers, customer data, payments, live battery telemetry, or measured production savings.
