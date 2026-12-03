"""One versioned context round trip through the existing Confluent Flink tables."""
import json
import subprocess
import time
from pathlib import Path
from urllib.parse import urljoin, urlsplit
from uuid import UUID, uuid4

import httpx


class CloudError(RuntimeError):
    pass


class CloudTimeout(CloudError):
    pass


def load_infrastructure(terraform_dir: str):
    try:
        result = subprocess.run(
            ["terraform", "output", "-json", "infra"], cwd=Path(terraform_dir),
            capture_output=True, encoding="utf-8", errors="replace", check=True, timeout=15,
        )
        return json.loads(result.stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        raise CloudError("Unable to read isolated Terraform configuration") from None


class FlinkTransport:
    def __init__(self, infra):
        self.base = (infra["confluent_flink_rest_endpoint"].rstrip("/")
                     + "/sql/v1/organizations/" + infra["confluent_organization_id"]
                     + "/environments/" + infra["confluent_environment_id"] + "/statements")
        self.auth = (infra["app_manager_flink_api_key"], infra["app_manager_flink_api_secret"])
        self.pool = infra["confluent_flink_compute_pool_id"]
        self.properties = {
            "sql.current-catalog": infra["confluent_environment_display_name"],
            "sql.current-database": infra["confluent_kafka_cluster_display_name"],
        }

    def request(self, method, url, *, conflict_ok=False, **kwargs):
        if urlsplit(url)[:2] != urlsplit(self.base)[:2]:
            raise CloudError("Unexpected Flink results host")
        try:
            response = self.http.request(method, url, **kwargs)
            if conflict_ok and response.status_code == 409:
                return None
            response.raise_for_status()
            return response.json() if response.content else {}
        except httpx.HTTPStatusError as exc:
            raise CloudError(f"Flink {method} failed (HTTP {exc.response.status_code})") from None
        except (httpx.RequestError, ValueError):
            raise CloudError(f"Flink {method} request failed") from None

    def submit(self, name, sql, *, conflict_ok=False):
        return self.request("POST", self.base, conflict_ok=conflict_ok, json={
            "name": name,
            "spec": {"statement": sql, "compute_pool_id": self.pool, "properties": self.properties},
        })

    def phase(self, url):
        phase = self.request("GET", url)["status"]["phase"]
        if phase in {"FAILED", "STOPPED", "DELETING", "DELETED"}:
            raise CloudError(f"Flink statement is {phase}")
        return phase

    def exchange(self, context):
        scenario = UUID(context["scenario_id"])
        sid, version = str(scenario), context["input_version"]
        payload = json.dumps(context, ensure_ascii=True, separators=(",", ":"), allow_nan=False)
        escaped = payload.replace("'", "''")
        insert = f"cf-in-{scenario.hex}-v{version}"
        select = f"cf-out-{uuid4().hex}"
        with httpx.Client(auth=self.auth, timeout=10) as self.http:
            deadline = time.monotonic() + 90
            self.submit(insert, f"INSERT INTO cf_plan_contexts VALUES ('{sid}', {version}, '{escaped}')",
                        conflict_ok=True)
            while self.phase(f"{self.base}/{insert}") != "COMPLETED":
                if time.monotonic() >= deadline:
                    raise CloudTimeout("Timed out waiting for context publication")
                time.sleep(1)

            url = f"{self.base}/{select}"
            try:
                self.submit(select, "SELECT scenario_id, input_version, raw_response "
                            "FROM cf_decisions /*+ OPTIONS('scan.startup.mode'='earliest-offset') */ "
                            f"WHERE scenario_id = '{sid}' AND input_version = {version} LIMIT 1")
                page_url = f"{url}/results"
                while time.monotonic() < deadline:
                    if self.phase(url) in {"RUNNING", "COMPLETED"}:
                        page = self.request("GET", page_url)
                        for row in page.get("results", {}).get("data", []):
                            row_sid, row_version, raw = row["row"]
                            # Flink REST serializes SQL INT cells as strings.
                            if row["op"] == 0 and row_sid == sid and row_version == str(version):
                                return row_sid, int(row_version), raw
                        next_page = page.get("metadata", {}).get("next")
                        if next_page:
                            page_url = urljoin(page_url, next_page)
                    time.sleep(1)
                raise CloudTimeout("Timed out waiting for a matching cloud decision")
            finally:
                # Only this uniquely named read query is ours to remove.
                try:
                    self.request("DELETE", url)
                except CloudError:
                    pass
