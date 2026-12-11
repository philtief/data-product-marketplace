"""Unit and integration tests for Unity Catalog lineage and observability rollups."""
from __future__ import annotations

import json
import sys
import types
from copy import deepcopy
from datetime import UTC, datetime
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
sys.path.insert(0, str(ROOT / "app"))

import app as server  # noqa: E402
import rollup_lineage as rlin  # noqa: E402
import rollup_observability as robs  # noqa: E402


# ── Lineage Rollup & Drift Detection ───────────────────────────────────────────

def test_reconcile_lineage_classifies_aligned_undeclared_and_stale():
    products = [
        {"id": "bu_a_policy", "spec": {"id": "bu_a_policy", "outputPorts": [{"id": "policies"}]}},
        {
            "id": "bu_a_claims",
            "spec": {
                "id": "bu_a_claims",
                "outputPorts": [
                    {
                        "id": "notifications",
                        "inputContracts": [
                            {"id": "bu_a_policy-policies", "version": "1.0.0"},
                            {"id": "bu_b_legacy-feed", "version": "1.0.0"},
                        ],
                    }
                ],
            },
        },
        {"id": "bu_b_legacy", "spec": {"id": "bu_b_legacy", "outputPorts": [{"id": "feed"}]}},
        {"id": "bu_b_shadow", "spec": {"id": "bu_b_shadow", "outputPorts": [{"id": "shadow_out"}]}},
    ]
    ports = [
        {"product_id": "bu_a_policy", "port_id": "policies", "contract_id": "bu_a_policy-policies", "location": "cat.pol.policies"},
        {"product_id": "bu_a_claims", "port_id": "notifications", "contract_id": "bu_a_claims-notifications", "location": "cat.clm.notifications"},
        {"product_id": "bu_b_legacy", "port_id": "feed", "contract_id": "bu_b_legacy-feed", "location": "cat.leg.feed"},
        {"product_id": "bu_b_shadow", "port_id": "shadow_out", "contract_id": "bu_b_shadow-out", "location": "cat.shd.out"},
    ]
    observed = [
        # Aligned: declared + observed within 90d
        {
            "source_securable": "cat.pol.policies",
            "target_securable": "cat.clm.notifications",
            "last_seen_at": "2026-12-08T06:00:00Z",
            "observed_events": 42,
            "columns": ["policy_id", "line_of_business"],
        },
        # Undeclared: observed in UC, missing from ODPS inputContracts
        {
            "source_securable": "cat.clm.notifications",
            "target_securable": "cat.shd.out",
            "last_seen_at": "2026-12-09T11:30:00Z",
            "observed_events": 7,
            "columns": ["notification_id -> claim_ref"],
        },
        # Older than 90d cutoff -> ignored as recent observation, leaving declared_not_seen_90d
        {
            "source_securable": "cat.leg.feed",
            "target_securable": "cat.clm.notifications",
            "last_seen_at": "2026-06-01T00:00:00Z",
            "observed_events": 3,
            "columns": ["legacy_id"],
        },
        # Unmapped working table -> counted in unmapped_observed
        {
            "source_securable": "cat.raw.staging_tmp",
            "target_securable": "cat.clm.notifications",
            "last_seen_at": "2026-12-09T00:00:00Z",
            "observed_events": 1,
        },
    ]

    report = rlin.reconcile_lineage(
        products,
        ports,
        observed,
        window_days=90,
        as_of=datetime(2026, 12, 10, tzinfo=UTC),
    )
    assert report.counts == {"aligned": 1, "observed_not_declared": 1, "declared_not_seen_90d": 1}
    assert report.unmapped_observed == 1

    by_pair = {(e["from_product"], e["to_product"]): e for e in report.edges}
    assert by_pair[("bu_a_policy", "bu_a_claims")]["drift_status"] == "aligned"
    assert by_pair[("bu_a_policy", "bu_a_claims")]["columns"] == ["line_of_business", "policy_id"]
    assert by_pair[("bu_a_claims", "bu_b_shadow")]["drift_status"] == "observed_not_declared"
    assert by_pair[("bu_b_legacy", "bu_a_claims")]["drift_status"] == "declared_not_seen_90d"
    assert by_pair[("bu_b_legacy", "bu_a_claims")]["observed"] is False


def test_apply_visibility_mask_hides_private_local_names_and_columns():
    edges = [
        {
            "from_product": "bu_a_secret_local_pricing",
            "from_port": "rates",
            "to_product": "group_claims_view",
            "to_port": "summary",
            "source_securable": "bu_a_priv.pricing.secret_rates",
            "target_securable": "group_cat.claims.summary",
            "declared": True,
            "observed": True,
            "drift_status": "aligned",
            "last_seen_at": "2026-12-09T00:00:00Z",
            "columns": ["secret_margin_pct"],
        },
        {
            "from_product": "bu_a_secret_local_pricing",
            "from_port": "rates",
            "to_product": "bu_a_secret_actuarial",
            "to_port": "model",
            "declared": True,
            "observed": False,
            "drift_status": "declared_not_seen_90d",
        },
    ]
    masked_edges, masked_nodes = rlin.apply_visibility_mask(edges, {"group_claims_view"})
    assert len(masked_edges) == 1
    assert len(masked_nodes) == 1
    assert masked_nodes[0]["kind"] == "masked"
    dumped = json.dumps({"edges": masked_edges, "nodes": masked_nodes})
    assert "bu_a_secret_local_pricing" not in dumped
    assert "bu_a_secret_actuarial" not in dumped
    assert "secret_rates" not in dumped
    assert "secret_margin_pct" not in dumped
    assert masked_edges[0]["from_masked"] is True
    assert masked_edges[0]["to_product"] == "group_claims_view"
    assert masked_edges[0]["columns"] == []


def test_lineage_sql_builders_validate_identifiers_and_window():
    sql = rlin.build_system_lineage_sql(90)
    assert "system.access.table_lineage" in sql
    assert "system.access.column_lineage" in sql
    scoped_sql = rlin.build_system_lineage_sql(30, registry_schema="group_cat.registry")
    assert "`group_cat`.`registry`.`ports`" in scoped_sql
    ddl = rlin.build_lineage_ddl("group_cat.registry")
    assert len(ddl) == 2
    assert "is_account_group_member" in ddl[1]
    assert "COALESCE(browse_groups, ARRAY())" in ddl[1]
    assert "FROM_JSON(browse_groups" not in ddl[1]
    assert "`group_cat`.`registry`.`v_lineage_edges`" in ddl[1]
    with pytest.raises(ValueError):
        rlin.build_system_lineage_sql(999)
    with pytest.raises(ValueError):
        rlin.build_lineage_ddl("bad; DROP TABLE x")


# ── Observability Rollup (Usage, Cost, Completeness, UC DQ & KPIs) ─────────────

def test_observability_usage_strictly_forbids_person_level_telemetry():
    sql = robs.build_usage_sql("group_cat.registry", 90)
    for forbidden in ("executed_by", "user_email", "user_id", "user_name"):
        assert forbidden not in sql.lower()

    products = [
        {"spec": {"id": "p1", "tenant": "BU-A", "status": "active", "outputPorts": []}},
        {"spec": {"id": "p2", "tenant": "BU-B", "status": "active", "outputPorts": []}},
    ]
    usage_rows = [
        {"product_id": "p1", "consumer_bu": "BU-A", "week_start": "2026-11-30", "query_count": 100, "reader_group_count": 2},
        {"product_id": "p1", "consumer_bu": "BU-B", "week_start": "2026-12-07", "query_count": 45, "reader_group_count": 3},
    ]
    rolled = robs.rollup_usage_by_product(products, usage_rows)
    assert rolled["p1"]["queries_30d"] == 145
    assert rolled["p1"]["cross_bu_reads_30d"] == 45
    assert rolled["p1"]["reader_groups_by_bu"] == {"BU-A": 2, "BU-B": 3}
    assert rolled["p1"]["unused_90d"] is False
    assert rolled["p2"]["unused_90d"] is True
    assert rolled["p2"]["queries_30d"] == 0

    with pytest.raises(ValueError, match="Person-level usage columns"):
        robs.rollup_usage_by_product(products, [{"product_id": "p1", "user_email": "alice@example.com", "query_count": 5}])


def test_observability_cost_completeness_uc_dq_and_kpi_targets(tmp_path):
    products = [
        {
            "spec": {"id": "p1", "tenant": "BU-A", "status": "active", "outputPorts": [{"id": "out", "contractId": "c1"}]},
            "registry": {"certification": "gold", "health": {"sla": "met"}},
        },
        {
            "spec": {"id": "p2", "tenant": "BU-B", "status": "active", "outputPorts": [{"id": "out", "contractId": "c2"}]},
            "registry": {"certification": "none", "health": {"sla": "at_risk"}},
        },
    ]
    contracts = {
        "c1": {
            "doc": {
                "schema": [{
                    "name": "t1",
                    "properties": [
                        {"name": "id", "description": "Primary ID", "authoritativeDefinitions": [{"url": "glossary://term/TERM-1"}]},
                        {"name": "amt", "description": "Claim amount"},
                    ],
                }]
            }
        },
        "c2": {
            "doc": {
                "schema": [{
                    "name": "t2",
                    "properties": [
                        {"name": "code", "description": ""},
                        {"name": "val", "description": "Value"},
                    ],
                }]
            }
        },
    }
    comp = robs.compute_column_completeness(products, contracts)
    assert comp["overall"]["column_description_pct"] == 75.0
    assert comp["overall"]["glossary_binding_pct"] == 25.0
    assert comp["by_bu"]["BU-A"]["column_description_pct"] == 100.0
    assert comp["by_bu"]["BU-B"]["column_description_pct"] == 50.0

    costs = robs.rollup_cost_by_product([
        {"product_id": "p1", "total_dbus": 200.0, "cost_eur_month": 90.0},
        {"product_id": "p2", "total_dbus": None, "cost_eur_month": None},
    ])
    assert costs["p1"]["cost_eur_month"] == 90.0
    assert costs["p2"]["cost_eur_month"] is None

    merged_dq = robs.merge_quality_sources(
        [{"product_id": "p1", "port_id": "out", "contract_id": "c1", "result": "passed", "run_at": "2026-12-09T06:00:00Z"}],
        [{"product_id": "p1", "port_id": "out", "contract_id": "c1", "monitor_status": "healthy",
          "freshness_status": "passed", "completeness_status": "passed", "checked_at": "2026-12-09T07:00:00Z"}],
    )
    assert {r["source_label"] for r in merged_dq} == {"ODCS CI", "UC Monitor"}
    assert all(r["status"] == "passed" for r in merged_dq)

    targets_yaml = tmp_path / "targets.yaml"
    targets_yaml.write_text("kpi_targets:\n  certified_products_pct: 85\n", encoding="utf-8")
    targets = robs.load_kpi_targets(targets_yaml)
    assert targets["certified_products_pct"]["target"] == 85.0

    usage = robs.rollup_usage_by_product(products, [
        {"product_id": "p1", "consumer_bu": "BU-B", "week_start": "2026-12-07", "query_count": 20, "reader_group_count": 1},
    ])
    kpis = robs.compute_kpi_snapshots(products, contracts, usage, [{"monitor_status": "healthy"}], targets=targets, week_start="2026-12-07")
    by_id = {k["kpi_id"]: k for k in kpis}
    assert by_id["certified_products_pct"]["value"] == 50.0
    assert by_id["certified_products_pct"]["target"] == 85.0
    assert by_id["column_description_pct"]["value"] == 75.0
    assert by_id["unused_90d_pct"]["value"] == 50.0


# ── End-to-End Registry Mode Rollup Wiring in app/app.py ───────────────────────

def test_registry_mode_with_rollups_wires_lineage_usage_cost_uc_dq_and_kpis(monkeypatch, tmp_path):
    # Load static seed from prototype/data.js
    text = (ROOT / "prototype" / "data.js").read_text(encoding="utf-8")
    seed = json.loads(text.removeprefix("window.MKT_DATA = ").rstrip().removesuffix(";"))
    prod = deepcopy(seed["products"][0])
    pid = prod["spec"]["id"]
    port = prod["spec"]["outputPorts"][0]
    cid = port["contractId"]
    contract_doc = seed["contracts"][cid]["doc"]

    rows = {
        "repositories": [{"id": "bu-a", "name": "BU-A", "last_sync_at": "2026-12-10T07:00:00Z"}],
        "products": [{
            "id": pid, "owner_kind": "bu", "domain": prod["spec"]["domain"],
            "spec_json": json.dumps(prod["spec"]), "browse_groups": json.dumps(["all_account_users"]),
            "committed_at": "2026-12-10T06:00:00Z", "repository": "bu-a", "path": "odps.yaml", "commit": "abc123",
            "ci_json": json.dumps({"schema": "passed"}),
        }],
        "ports": [{
            "product_id": pid, "port_id": port["id"], "contract_id": cid, "version": port["version"],
            "kind": "table", "platform": "databricks", "location": "cat.sch.tbl",
        }],
        "contracts": [{
            "contract_id": cid, "version": contract_doc["version"], "is_latest": True,
            "doc_json": json.dumps(contract_doc), "committed_at": "2026-12-10T06:00:00Z",
            "repository": "bu-a", "path": "contract.odcs.yaml", "commit": "abc123",
            "ci_json": json.dumps({"schema": "passed"}),
        }],
        "product_parts": [],
        "quality_results": [{
            "contract_id": cid, "run_at": "2026-12-10T06:30:00Z", "result": "passed",
            "checks_json": json.dumps({"completeness": "passed"}),
        }],
        "ingest_errors": [],
        # Lineage and observability rollup tables
        "v_lineage_edges": [
            {
                "edge_id": f"{pid}->masked:9f8e7d6c5b",
                "from_product": pid,
                "from_port": port["id"],
                "from_masked": False,
                "to_product": "masked:9f8e7d6c5b",
                "to_port": None,
                "to_masked": True,
                "declared": False,
                "observed": True,
                "drift_status": "observed_not_declared",
                "last_seen_at": "2026-12-09T12:00:00Z",
                "columns_json": "[]",
            }
        ],
        "product_usage_weekly": [
            {"product_id": pid, "consumer_bu": "BU-B", "week_start": "2026-12-07", "query_count": 320, "reader_group_count": 4},
        ],
        "product_cost_weekly": [
            {"product_id": pid, "total_dbus": None, "cost_eur_month": None},
        ],
        "uc_dq_monitoring": [
            {
                "product_id": pid, "port_id": port["id"], "contract_id": cid,
                "status": "healthy", "freshness_status": "passed", "completeness_status": "passed",
                "checked_at": "2026-12-10T06:45:00Z",
            }
        ],
        "kpi_weekly": [
            {
                "kpi_id": "certified_products_pct", "name": "Certified products",
                "week_start": "2026-12-07", "value": 92.5, "unit": "pct",
                "target": 90.0, "target_operator": ">=", "target_label": "Target ≥ 90%",
                "source": "group_registry.products", "definition": "Share certified.",
                "by_bu_json": json.dumps({"BU-A": 95.0, "BU-B": 90.0}),
            }
        ],
    }

    class RollupRunner:
        def execute_statement(self, **kwargs):
            from databricks.sdk.service.sql import StatementResponse

            table = kwargs["statement"].split("FROM", 1)[1].strip().split(".")[-1].strip("`")
            trows = rows[table]
            cols = list(dict.fromkeys(k for r in trows for k in r)) or ["id"]
            cells = [
                [None if r.get(k) is None else r[k] if isinstance(r[k], str) else json.dumps(r[k]) for k in cols]
                for r in trows
            ]
            return StatementResponse.from_dict({
                "statement_id": f"st-{table}",
                "status": {"state": "SUCCEEDED"},
                "manifest": {"schema": {"columns": [{"name": c} for c in cols]}, "total_row_count": len(cells), "truncated": False},
                "result": {"data_array": cells, "next_chunk_index": None},
            })

    monkeypatch.setenv("MKT_DATA_SOURCE", "registry")
    monkeypatch.setenv("MKT_REGISTRY_SCHEMA", "dpm_e2e.registry")
    monkeypatch.setenv("MKT_REGISTRY_ROLLUPS", "1")
    monkeypatch.setenv("DATABRICKS_WAREHOUSE_ID", "wh-test")
    monkeypatch.setattr(server, "STATIC", ROOT / "prototype")

    app = server.create_app(
        store=server.MemoryStore(),
        user_client=lambda token: types.SimpleNamespace(statement_execution=RollupRunner()),
    )
    c = TestClient(app)
    r = c.get("/data.js", headers={"X-Forwarded-Access-Token": "tok-1"})
    assert r.status_code == 200
    payload = json.loads(r.text.removeprefix("window.MKT_DATA = ").removesuffix(";"))

    # Lineage rollup verified
    assert len(payload["lineage_edges"]) == 1
    assert payload["lineage_edges"][0]["drift_status"] == "observed_not_declared"
    assert payload["lineage_edges"][0]["to"] == "masked:9f8e7d6c5b"
    assert any(n["id"] == "masked:9f8e7d6c5b" and n["kind"] == "masked" for n in payload["lineage_nodes"])

    # Observability rollup verified
    p_reg = payload["products"][0]["registry"]
    assert p_reg["use"]["queries_30d"] == 320
    assert p_reg["use"]["cross_bu_reads_30d"] == 320
    assert p_reg["use"]["unused_90d"] is False
    assert p_reg["use"]["cost_eur_month"] is None
    assert payload["contracts"][cid]["registry"]["uc_monitor"]["source_label"] == "UC Monitor"
    assert payload["contracts"][cid]["registry"]["uc_monitor"]["status"] == "passed"
    assert payload["kpis"]["is_live"] is True
    assert payload["kpis"]["items"][0]["target"] == 90.0
    assert payload["kpis"]["items"][0]["group_series"][-1] == 92.5

    # Live registry metadata and dynamic governance policy counts
    assert payload["meta"]["sample_data"] is False
    assert payload["meta"]["refreshed_at"] == "2026-12-10 07:00 UTC"
    assert all(pol["checked"] == 1 for pol in payload["policies"])
