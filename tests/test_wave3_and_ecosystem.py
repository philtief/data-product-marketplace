"""Unit and integration tests for thresholds, alert fan-out, incidents, announcements, intake, GitHub PRs, semantic search and OpenLineage."""
from __future__ import annotations

import json
import sys
import types
from datetime import UTC, datetime
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
sys.path.insert(0, str(ROOT / "app"))

import app as server  # noqa: E402
import contract_thresholds as ct  # noqa: E402
import github_pr as ghpr  # noqa: E402
import notify_alerts as na  # noqa: E402
import openlineage_to_uc as oluc  # noqa: E402


A = {"X-Forwarded-User": "user-a", "X-Forwarded-Email": "a@example.com"}
B = {"X-Forwarded-User": "user-b", "X-Forwarded-Email": "b@example.com"}


def _mcp(client: TestClient, tool: str, arguments: dict, headers: dict = A) -> dict:
    r = client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": arguments}},
        headers={"accept": "application/json, text/event-stream", **headers},
    )
    assert r.status_code == 200, r.text
    return r.json()["result"]


# ── DQ Failure Thresholds & Dimensional Breakdown ──────────────────────────────

def test_threshold_passes_within_percent_and_fails_above_threshold():
    rule = {"id": "completeness", "dimension": "completeness", "threshold": {"maxFailedPercent": 1.0}}
    within = ct.evaluate_rule_with_threshold(rule, total_count=1000, failed_count=4)
    assert within["status"] == "passed_within_threshold"
    assert within["failed_percent"] == 0.4
    assert within["pass_rate"] == 99.6

    exceeded = ct.evaluate_rule_with_threshold(rule, total_count=1000, failed_count=15)
    assert exceeded["status"] == "failed"
    assert exceeded["failed_percent"] == 1.5

    exact_pass = ct.evaluate_rule_with_threshold(rule, total_count=1000, failed_count=0)
    assert exact_pass["status"] == "passed"


def test_dimensional_breakdown_and_pii_rejection():
    rule = {"id": "channel_valid", "dimension": "conformity", "dimensionColumn": "channel", "maxFailedRows": 2}
    res = ct.evaluate_rule_with_threshold(
        rule,
        total_count=200,
        failed_count=2,
        dimension_breakdown=[
            {"dimension_value": "Digital", "total_count": 120, "failed_count": 0},
            {"dimension_value": "Broker", "total_count": 80, "failed_count": 2},
        ],
    )
    assert res["status"] == "passed_within_threshold"
    assert len(res["dimension_breakdown"]) == 2
    assert res["dimension_breakdown"][1]["status"] == "passed_within_threshold"

    sql = ct.build_dimensional_dq_sql("cat.sch.notifications", fail_predicate="lead_time_hours < 0", dimension_column="channel")
    assert "GROUP BY `channel`" in sql and "COUNT(*)" in sql

    with pytest.raises(ValueError, match="Forbidden raw row"):
        ct.evaluate_rule_with_threshold(
            rule,
            total_count=10,
            failed_count=1,
            dimension_breakdown=[{"dimension_value": "Digital", "total_count": 10, "failed_count": 1, "failing_rows": ["secret"]}],
        )


# ── Downstream Lineage Alert Fan-Out & HMAC Webhook Signing ────────────────────

def test_alert_fanout_walks_downstream_masks_hidden_dedupes_and_signs_hmac():
    events = [
        {"id": "ev-1", "product_id": "prod_a", "port_id": "out", "severity": "critical", "title": "Freshness breach", "summary": "Delayed 3h"},
        {"id": "ev-1", "product_id": "prod_a", "port_id": "out", "severity": "critical", "title": "Freshness breach", "summary": "Duplicate"},
        {"id": "ev-w1", "product_id": "prod_a", "port_id": "out", "severity": "warning", "title": "Watch 1", "summary": "Routine notice 1"},
        {"id": "ev-w2", "product_id": "prod_a", "port_id": "out", "severity": "warning", "title": "Watch 2", "summary": "Routine notice 2 same day"},
    ]
    edges = [
        {"from": "prod_a/out", "to": "prod_b/in"},
        {"from": "prod_b/out", "to": "prod_secret_local/in"},
    ]
    subs = [
        {
            "id": "sub-bu-b",
            "url": "https://hooks.example/bu-b",
            "kind": "slack",
            "signing_key": "hmac-demo-key",
            "products": ["prod_b"],
            "visible_products": ["prod_a", "prod_b"],
            "notify_downstream": True,
        }
    ]
    planned = na.plan_alert_fanout(
        events,
        {"prod_a": {"owner": "team_a"}, "prod_b": {"owner": "team_b"}, "prod_secret_local": {"owner": "team_secret"}},
        edges,
        subs,
        as_of=datetime(2026, 12, 10, 12, 0, tzinfo=UTC),
        max_hops=2,
    )
    # 1 deduplicated critical + 1 daily warning digest = 2 total deliveries
    assert len(planned) == 2
    assert planned[0]["payload"]["metadata"]["delivery_mode"] == "immediate"
    assert planned[1]["payload"]["metadata"]["delivery_mode"] == "daily_digest"
    assert planned[0]["payload"]["metadata"]["impacted_products"] == [{"product_id": "prod_b", "hop": 1, "owner": "team_b"}]
    assert planned[0]["payload"]["metadata"]["masked_downstream_count"] == 1
    assert "prod_secret_local" not in planned[0]["body_bytes"]

    sig = planned[0]["headers"]["X-Marketplace-Signature"]
    assert na.verify_webhook_signature("hmac-demo-key", planned[0]["body_bytes"].encode("utf-8"), sig)
    assert not na.verify_webhook_signature("wrong-key", planned[0]["body_bytes"].encode("utf-8"), sig)

    sent_urls = []
    receipts = na.dispatch_webhooks(planned, dry_run=False, transport=lambda url, body, hdrs: (sent_urls.append(url) or 200))
    assert len(receipts) == 2 and all(r["status"] == "sent" for r in receipts)


# ── Announcements, Incidents & Product Request Intake in app/app.py ────────────

def test_announcements_filtering_in_context_pack_and_get_product(monkeypatch, tmp_path):
    text = (ROOT / "prototype" / "data.js").read_text(encoding="utf-8")
    seed = json.loads(text.removeprefix("window.MKT_DATA = ").rstrip().removesuffix(";"))
    seed["products"][0]["spec"]["announcements"] = [
        {"id": "ann-active", "severity": "deprecation", "title": "v1 sunset", "message": "Migrate to v2",
         "startsAt": "2020-01-01T00:00:00Z", "endsAt": "2099-01-01T00:00:00Z"},
        {"id": "ann-expired", "severity": "warning", "title": "Old", "message": "Done",
         "startsAt": "2020-01-01T00:00:00Z", "endsAt": "2021-01-01T00:00:00Z"},
        {"id": "ann-future", "severity": "notice", "title": "Future", "message": "Later",
         "startsAt": "2098-01-01T00:00:00Z", "endsAt": "2099-01-01T00:00:00Z"},
    ]
    pid = seed["products"][0]["spec"]["id"]
    port_id = seed["products"][0]["spec"]["outputPorts"][0]["id"]
    pack = server.build_context_pack(seed, pid, port_id)
    assert [a["id"] for a in pack["announcements"]] == ["ann-active"]

    (tmp_path / "data.js").write_text("window.MKT_DATA = " + json.dumps(seed) + ";", encoding="utf-8")
    monkeypatch.delenv("MKT_DATA_SOURCE", raising=False)
    monkeypatch.setattr(server, "STATIC", tmp_path)
    app = server.create_app(store=server.MemoryStore())
    with TestClient(app) as c:
        res = _mcp(c, "get_product", {"product_id": pid})
        assert [a["id"] for a in res["structuredContent"]["active_announcements"]] == ["ann-active"]


def test_incident_lifecycle_and_product_request_intake_api(monkeypatch):
    monkeypatch.delenv("MKT_DATA_SOURCE", raising=False)
    monkeypatch.setattr(server, "STATIC", ROOT / "prototype")

    def fake_user_client(token: str):
        groups = [types.SimpleNamespace(display="data_office")] if token == "gdo-tok" else []
        return types.SimpleNamespace(current_user=types.SimpleNamespace(me=lambda: types.SimpleNamespace(groups=groups)))

    app = server.create_app(store=server.MemoryStore(), user_client=fake_user_client)
    with TestClient(app) as c:
        # Incident lifecycle: open -> acknowledged -> resolved
        created = c.post(
            "/api/incidents",
            json={"product_id": "motor_claims_notification", "port_id": "notifications",
                  "title": "Lead time negative values", "severity": "critical", "summary": "3 failing rows"},
            headers=A,
        )
        assert created.status_code == 201, created.text
        inc_id = created.json()["id"]
        assert created.json()["status"] == "open"

        ack = c.post(f"/api/incidents/{inc_id}/transition",
                     json={"status": "acknowledged", "assignee": "bu_a_claims_stewards"}, headers=A)
        assert ack.status_code == 200 and ack.json()["status"] == "acknowledged"

        resolved = c.post(
            f"/api/incidents/{inc_id}/transition",
            json={"status": "resolved", "root_cause_category": "upstream_etl", "resolution_note": "Backfilled partition"},
            headers=A,
        )
        assert resolved.status_code == 200 and resolved.json()["status"] == "resolved"
        assert resolved.json()["root_cause_category"] == "upstream_etl"

        # Structured Product Request Intake
        req = c.post(
            "/api/product-requests",
            json={
                "title": "Commercial property exposure by postcode",
                "business_use_case": "Catastrophe accumulation modeling across EMEA",
                "target_domain": "R1",
                "target_bu": "BU-A",
                "required_grain": "policy_id x postcode",
                "freshness_sla": "Daily 06:00 UTC",
            },
            headers=A,
        )
        assert req.status_code == 201, req.text
        req_id = req.json()["id"]
        assert "product-request" in req.json()["github_issue_payload"]["labels"]

        # Requester A sees own request; unrelated user B does not; Data Office sees all!
        assert len(c.get("/api/product-requests", headers=A).json()["requests"]) == 1
        assert len(c.get("/api/product-requests", headers=B).json()["requests"]) == 0
        gdo_list = c.get("/api/product-requests", headers={**B, "X-Forwarded-Access-Token": "gdo-tok"}).json()
        assert gdo_list["scope"] == "all" and len(gdo_list["requests"]) == 1

        # Data Office triages request; non-owner B cannot
        assert c.patch(f"/api/product-requests/{req_id}", json={"status": "triaged"}, headers=B).status_code == 403
        patched = c.patch(f"/api/product-requests/{req_id}", json={"status": "triaged", "note": "Assigned to R1"},
                          headers={**B, "X-Forwarded-Access-Token": "gdo-tok"})
        assert patched.status_code == 200 and patched.json()["status"] == "triaged"


# ── GitHub App Draft PR & Human-Gated MCP propose_contract_pr ──────────────────

def test_github_pr_guardrails_and_human_gated_propose_contract_pr(monkeypatch):
    # Direct module guardrails
    with pytest.raises(ValueError, match="allowlist"):
        ghpr.validate_repo_allowed("evil/unregistered", {"org/bu-a-data-products"})
    branch = ghpr.make_branch_name("bu_a_motor_claims", "verified_statement")
    assert branch.startswith("mkt/")

    # End-to-end human-gated flow: zero GitHub calls when MCP tool is called; Draft PR opened ONLY on approve!
    github_calls: list[tuple[str, str, dict | None]] = []

    def mock_github(method, url, headers, body):
        github_calls.append((method, url, body))
        if method == "GET" and "/git/ref/heads/" in url:
            return 200, {"object": {"sha": "deadbeef1234"}}
        if method == "POST" and url.endswith("/git/refs"):
            return 201, {"ref": body["ref"]}
        if method == "GET" and "/contents/" in url:
            return 200, {"sha": "fileblobsha"}
        if method == "PUT" and "/contents/" in url:
            return 200, {"content": {"path": "updated"}}
        if method == "POST" and url.endswith("/pulls"):
            assert body["draft"] is True
            assert body["head"].startswith("mkt/")
            return 201, {"number": 42, "html_url": "https://git.example/org/repo/pull/42", "draft": True}
        raise AssertionError(f"Unexpected call: {method} {url}")

    monkeypatch.delenv("MKT_DATA_SOURCE", raising=False)
    monkeypatch.setenv("MKT_GITHUB_TOKEN", "ghs_test_token")
    monkeypatch.setattr(server, "STATIC", ROOT / "prototype")
    app = server.create_app(store=server.MemoryStore(), github_transport=mock_github)
    with TestClient(app) as c:
        # 1. Agent calls propose_contract_pr -> pending write ONLY, ZERO GitHub API calls!
        res = _mcp(c, "propose_contract_pr", {
            "product_id": "motor_claims_notification",
            "port_id": "notifications",
            "change_kind": "verified_statement",
            "patch": {"statement": "Filter channel = 'Digital' for web intake KPIs"},
            "rationale": "Clarify canonical filter for digital channel metrics",
        })
        assert not res.get("isError"), res
        write_id = res["structuredContent"]["write_id"]
        assert res["structuredContent"]["status"] == "pending"
        assert github_calls == [], "GitHub API must NOT be called before human approval!"

        # PII/credential guard blocks secrets in propose_contract_pr
        bad = _mcp(c, "propose_contract_pr", {
            "product_id": "motor_claims_notification",
            "port_id": "notifications",
            "change_kind": "description",
            "patch": {"description": "Contact bob@example.com"},
            "rationale": "Update description",
        })
        assert bad["isError"]

        # 2. Signed-in human approves in My tasks -> opens Draft PR on mkt/* branch!
        approved = c.post(f"/api/agent-writes/{write_id}/approve", json={"note": "Looks good"}, headers=A)
        assert approved.status_code == 200, approved.text
        body = approved.json()
        assert body["status"] == "approved"
        assert body["pr_result"]["mode"] == "github"
        assert body["pr_result"]["draft"] is True
        assert body["pr_result"]["branch"].startswith("mkt/")
        assert body["pr_result"]["pr_number"] == 42
        assert len(github_calls) == 5

        # 3. UI /api/prs/propose preview mode works cleanly when token is unset
        monkeypatch.delenv("MKT_GITHUB_TOKEN", raising=False)
        monkeypatch.delenv("GITHUB_TOKEN", raising=False)
        preview = c.post(
            "/api/prs/propose",
            json={
                "product_id": "motor_claims_notification",
                "port_id": "notifications",
                "change_kind": "quality_rule",
                "patch": {"id": "non_negative_lead_time", "mustBe": 0},
                "rationale": "Guard against negative lead times",
            },
            headers=A,
        )
        assert preview.status_code == 201 and preview.json()["mode"] == "preview"
        assert preview.json()["branch"].startswith("mkt/")


# ── Hybrid Semantic Search & OpenLineage-to-UC Adapter ─────────────────────────

def test_semantic_search_conceptual_match_and_strict_visibility_postfilter(monkeypatch):
    monkeypatch.delenv("MKT_DATA_SOURCE", raising=False)
    monkeypatch.setattr(server, "STATIC", ROOT / "prototype")

    # 1. Conceptual fallback matches "car accident intake" -> motor_claims_notification
    app = server.create_app(store=server.MemoryStore())
    with TestClient(app) as c:
        res = _mcp(c, "semantic_search", {"query": "car accident intake", "limit": 5})
        assert not res.get("isError"), res
        ids = [r["id"] for r in res["structuredContent"]["results"]]
        assert "motor_claims_notification" in ids

    # 2. Vector Search mode strictly post-filters out hidden/unlisted products!
    monkeypatch.setenv("MKT_VECTOR_SEARCH_INDEX", "group_cat.registry.products_vs_idx")

    def fake_vs(index_name, query, k):
        assert index_name == "group_cat.registry.products_vs_idx"
        return [
            {"product_id": "bu_z_hidden_secret_product", "score": 0.99},
            {"product_id": "motor_claims_notification", "score": 0.91},
        ]

    app_vs = server.create_app(store=server.MemoryStore(), vector_search_client=fake_vs)
    with TestClient(app_vs) as c:
        resp = c.get("/api/semantic-search", params={"q": "car accident intake"}, headers=A)
        assert resp.status_code == 200
        payload = resp.json()
        assert payload["mode"] == "vector_search"
        assert [r["id"] for r in payload["results"]] == ["motor_claims_notification"]
        assert "bu_z_hidden_secret_product" not in json.dumps(payload)


def test_openlineage_to_uc_translates_external_and_uc_column_lineage():
    run_event = {
        "eventType": "COMPLETE",
        "job": {"namespace": "dbt://prod", "name": "build_claims_summary"},
        "inputs": [
            {
                "namespace": "snowflake://eu-west.snowflakecomputing.com",
                "name": "CLAIMS_DB.PAYMENTS.LEDGER",
                "facets": {"schema": {"fields": [{"name": "claim_id"}, {"name": "paid_eur"}]}},
            }
        ],
        "outputs": [
            {
                "namespace": "databricks://eu-west",
                "name": "bu_a_global.motor_claims_notification.notifications",
                "facets": {
                    "columnLineage": {
                        "fields": {
                            "notification_id": {
                                "inputFields": [{
                                    "namespace": "snowflake://eu-west.snowflakecomputing.com",
                                    "name": "CLAIMS_DB.PAYMENTS.LEDGER",
                                    "field": "claim_id",
                                }]
                            }
                        }
                    }
                },
            }
        ],
    }
    plan = oluc.translate_run_event(run_event)
    assert len(plan["external_metadata_requests"]) == 1
    meta = plan["external_metadata_requests"][0]["body"]
    assert meta["system_type"] == "SNOWFLAKE"
    assert meta["columns"] == ["claim_id", "paid_eur"]

    assert len(plan["external_lineage_requests"]) == 1
    rel = plan["external_lineage_requests"][0]["body"]
    assert rel["target"] == {"table": {"name": "bu_a_global.motor_claims_notification.notifications"}}
    assert rel["source"] == {"external_metadata": {"name": meta["name"]}}
    assert rel["columns"] == [{"source": "claim_id", "target": "notification_id"}]

    dry = oluc.push_to_uc(plan, dry_run=True)
    assert dry["mode"] == "dry_run" and dry["external_lineage_count"] == 1
