CREATE TABLE IF NOT EXISTS cf_plan_contexts (
  scenario_id STRING,
  input_version INT,
  context_json STRING
) DISTRIBUTED INTO 1 BUCKETS WITH (
  'changelog.mode' = 'append',
  'kafka.consumer.isolation-level' = 'read-uncommitted'
);
