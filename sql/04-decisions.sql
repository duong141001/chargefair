CREATE TABLE cf_decisions DISTRIBUTED INTO 1 BUCKETS WITH (
  'changelog.mode' = 'append',
  'kafka.consumer.isolation-level' = 'read-uncommitted'
) AS
SELECT c.scenario_id, c.input_version, CAST(response AS STRING) AS raw_response
FROM cf_plan_contexts /*+ OPTIONS('scan.startup.mode'='earliest-offset') */ c,
LATERAL TABLE(AI_RUN_AGENT(cf_dispatch_agent, c.context_json, MAP['debug', 'true']));
