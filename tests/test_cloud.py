import json

import httpx

from chargefair import cloud


def test_flink_exchange_reuses_insert_and_reads_version_from_result(monkeypatch):
    sid = "bcde718a-f470-427d-9534-e8f7b36655ec"
    raw = '{"selected_candidate_id":"earliest-departure","explanation":"test payload"}'
    infra = {
        "confluent_flink_rest_endpoint": "https://flink.example.test",
        "confluent_organization_id": "org",
        "confluent_environment_id": "env",
        "app_manager_flink_api_key": "fake-key",
        "app_manager_flink_api_secret": "fake-secret",
        "confluent_flink_compute_pool_id": "pool",
        "confluent_environment_display_name": "catalog",
        "confluent_kafka_cluster_display_name": "database",
    }
    seen = []

    def handle(request):
        seen.append((request.method, request.url.path))
        if request.method == "POST":
            stmt = json.loads(request.content)
            if stmt["name"].startswith("cf-in-"):
                assert stmt["name"] == "cf-in-bcde718af470427d9534e8f7b36655ec-v2"
                assert stmt["spec"]["statement"].startswith("INSERT INTO cf_plan_contexts")
                return httpx.Response(409)
            assert "FROM cf_decisions" in stmt["spec"]["statement"]
            return httpx.Response(201, json={})
        if request.method == "DELETE":
            assert "/cf-out-" in request.url.path
            return httpx.Response(204)
        if request.url.path.endswith("/results"):
            return httpx.Response(200, json={"metadata": {"next": "?page_token=next"}, "results": {
                "data": [{"op": 0, "row": [sid, "2", raw]}] if request.url.query else [],
            }})
        return httpx.Response(200, json={"status": {"phase": "COMPLETED"}})

    client = httpx.Client
    monkeypatch.setattr(cloud.httpx, "Client", lambda **kwargs: client(transport=httpx.MockTransport(handle), **kwargs))
    monkeypatch.setattr(cloud.time, "sleep", lambda _: None)
    assert cloud.FlinkTransport(infra).exchange({"scenario_id": sid, "input_version": 2}) == (sid, 2, raw)
    assert [method for method, _ in seen].count("POST") == 2
    assert seen[-1][0] == "DELETE"
