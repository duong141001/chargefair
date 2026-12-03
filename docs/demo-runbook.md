# ChargeFair demo runbook

Start one loopback Uvicorn worker using the [README](../README.md#run-locally--no-credentials-needed). These paths use only synthetic data.

## Fleet day — `/day`

1. Open **http://127.0.0.1:8000/day** and click **Start 24h day run**. Follow 24 vehicles at North Depot, Central Yard and South Hub. Each site has an independent power profile. The server advances the clock at 30×: 24 hours of simulated time take 48 real minutes without interruption. The page displays server state; refreshing it does not reset the run. If the app restarts, use **Resume paused run** to continue from the saved point without catching up for downtime. Use the existing run if one is already active.
2. **Without cloud setup**, let equal-share charging continue. The dashboard shows site power, vehicle energy and forecast risk. When a drop qualifies for inference, the decision is marked unavailable; no AI response is generated and there is no simulated rule to approve.
3. **With cloud setup** (see [deployment steps below](#prepare-your-own-confluent-deployment)), start a day run and let the server detect a meaningful power drop with an improved candidate forecast. The app sends the versioned summary automatically, not on every poll. The run reserves at most six attempts; failures and timeouts count, and restarting doesn't reset the budget. Forecasts assume current site caps hold; predicted on-time counts are not actual completed-day outcomes.
4. If the recommendation is current and valid, review the forecast and click **Approve simulated rule**. Approval can change future charging allocations within each site but never moves a vehicle or shares capacity between sites. Later availability or vehicle-presence changes can invalidate a recommendation and return charging to baseline. The final summary reports simulated actuals separately from forecasts.

## Path A — original short demo, no credentials

Open **http://127.0.0.1:8000/**.

1. Click **Start scenario**. Expect input version 1, three vehicles and 180 kW. Both candidate plans serve all three departures on time in the fixture.
2. Click **Simulate capacity drop**. Expect input version 2 and 60 kW. Equal-share meets two deadlines and leaves vehicle A about 6.67 kWh short at departure; earliest-departure meets all three. These are planner results, not an AI response.
3. Stop here to demo the local planner. If you click **Request cloud inference** with no cloud setup, the API returns HTTP `503` with `Cloud transport is not configured`. The comparison remains available and approval stays locked; pending or unavailable inference is not a recommendation.

## Path B — real inference and simulated approval

### Prepare your own Confluent deployment

- Use your own isolated Confluent Cloud environment with a Kafka cluster, Flink compute pool and access to Confluent-hosted text generation and Streaming Agents. The [Terraform configuration](../terraform/main.tf) provisions the core infrastructure (requires Terraform 1.9+ and authorized Confluent Cloud API credentials); initialize and apply it only in your own deployment. Supply the declared variables privately and keep Terraform state and generated API keys out of Git. Provisioning and inference may incur charges.
- In your deployment's Flink SQL workspace, select its catalog, database and compute pool. Submit [01-context](../sql/01-context.sql), [02-model](../sql/02-model.sql), [03-agent](../sql/03-agent.sql), and [04-decisions](../sql/04-decisions.sql) in order. Check that the source is visible in the catalog before submitting the dependent decision statement. For an existing deployment, verify what is already present rather than recreating the agent or decisions table. No Lightning Tables are required.
- With Terraform on `PATH`, point the local server to the private Terraform working directory for that deployment. It must expose the `infra` output defined by the provided module. The app reads that output in memory; do not print or share it. If the local app is already running, stop only that instance and restart it in the configured shell.

Linux/macOS (Bash or Zsh):

```sh
export CHARGEFAIR_TERRAFORM_DIR='/absolute/path/to/your/terraform'
uv run --frozen uvicorn chargefair.app:app --host 127.0.0.1 --port 8000
```

Windows (PowerShell):

```powershell
$env:CHARGEFAIR_TERRAFORM_DIR = 'C:/absolute/path/to/your/terraform'
uv run --frozen uvicorn chargefair.app:app --host 127.0.0.1 --port 8000
```

### Run the cloud demo

1. Complete the start and drop steps in Path A, then click **Request cloud inference**. This sends the current scenario/version to Flink; neither starting nor dropping capacity calls Confluent. If the API returns `504`, retry the same scenario and version rather than creating a new one; the adapter can reuse the existing insert.
2. Review the recommendation alongside the planner's metrics. The result must correlate to the same `scenario_id` and `input_version` from `cf_plan_contexts` and `cf_decisions`. The [API reference](http://127.0.0.1:8000/docs) exposes `GET /api/state`: look for `agent.status: ready`, `validation_status: valid`, and `source_version` matching the current `input_version`. The raw model response remains in `agent.raw_response`. Do not approve an absent, invalid, or stale result. A running SQL statement by itself is not evidence of inference.
3. Click **Approve simulated decision**. Expect a receipt for that scenario, version and candidate with `simulated: true`. For new approvals, playback projects the approved schedule at 30× simulated time (two real seconds per simulated minute); approval retries do not restart playback. This is not equipment control, battery state of charge or live telemetry.

## Evidence and limitations

- **Fleet-day verification** (`plans/reports/day-backend.md`, internal): a one-shot request with the expanded fleet context returned a matching real Confluent response. Local validation marked it `ready`, budget used was **1/6**, and the run was paused without approval. A controlled-clock test covered the full simulated day, not an uninterrupted 48-minute wall-clock run. Real inference followed by human approval in the same fleet-day run is not proven.
- **Original demo backend cloud smoke** (`plans/reports/backend-cloud.md`, internal): matching synthetic version-2 input and raw Confluent output were read; the local validator accepted `earliest-departure` and a simulated approval succeeded. This was an already configured environment, not a fresh deployment test.
- **Independent Chrome DevTools retest 1** (`docs/qa/ui-retest-1.md`, internal): desktop start/drop/real inference/approval and mobile display of the approved decision were exercised on that earlier UI snapshot; not every error or accessibility condition was covered.
- **Approved-plan playback** (`plans/reports/backend-playback.md`, internal): local tests checked timing boundaries, power and energy limits, and approval retries. This test evidence is not a fresh Confluent or browser test of playback.

Never replace a missing cloud result with a fabricated response. Keep credentials, Terraform state and raw operator logs out of this repository and out of shared screenshots.
