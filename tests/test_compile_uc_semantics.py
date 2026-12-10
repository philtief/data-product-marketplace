"""Unit and integration tests for the Git -> Unity Catalog & Genie Ontology compiler."""
from __future__ import annotations

import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))

import compile_uc_semantics as compiler  # noqa: E402


def _write_yaml(path: Path, data: dict) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(yaml.safe_dump(data, sort_keys=False), encoding="utf-8")
    return path


def _make_sample_repo(tmp_path: Path) -> Path:
    prod_dir = tmp_path / "products" / "claims_intake"
    _write_yaml(
        prod_dir / "odps.yaml",
        {
            "apiVersion": "v1.1.0",
            "kind": "DataProduct",
            "id": "bu_a_claims_intake",
            "name": "Claims intake",
            "version": "1.2.0",
            "status": "active",
            "domain": "C1",
            "tenant": "BU-A",
            "description": {
                "purpose": "Motor claims intake\nfor O'Connor's analytics team.",
                "usage": "Internal analytics & reporting.",
                "limitations": "Refreshed daily; excludes open drafts.",
            },
            "team": {"name": "claims_intake_owners"},
            "customProperties": [
                {"property": "certification", "value": "gold", "vendor": "data-marketplace"},
            ],
            "outputPorts": [
                {
                    "id": "intake_kpis",
                    "name": "Intake KPIs",
                    "type": "metricViews",
                    "version": "1.0.0",
                    "contractId": "bu_a_claims_intake-kpis",
                    "customProperties": [
                        {"property": "portKind", "value": "metric_view", "vendor": "data-marketplace"},
                        {"property": "platform", "value": "databricks", "vendor": "data-marketplace"},
                        {"property": "securable", "value": "bu_a_prod.claims.intake_kpis", "vendor": "data-marketplace"},
                    ],
                },
                {
                    "id": "notifications",
                    "name": "Notifications",
                    "type": "tables",
                    "version": "1.2.0",
                    "contractId": "bu_a_claims_intake-notifications",
                    "customProperties": [
                        {"property": "portKind", "value": "table", "vendor": "data-marketplace"},
                        {"property": "platform", "value": "databricks", "vendor": "data-marketplace"},
                        {"property": "securable", "value": "bu_a_prod.claims.notifications", "vendor": "data-marketplace"},
                    ],
                },
                {
                    "id": "summary_view",
                    "name": "Summary view",
                    "type": "views",
                    "version": "1.0.0",
                    "contractId": "bu_a_claims_intake-summary",
                    "customProperties": [
                        {"property": "portKind", "value": "view", "vendor": "data-marketplace"},
                        {"property": "platform", "value": "databricks", "vendor": "data-marketplace"},
                        {"property": "securable", "value": "bu_a_prod.claims.summary_v", "vendor": "data-marketplace"},
                    ],
                },
                {
                    "id": "attachments",
                    "name": "Attachments",
                    "type": "files",
                    "version": "1.0.0",
                    "contractId": "bu_a_claims_intake-attachments",
                    "customProperties": [
                        {"property": "portKind", "value": "volume", "vendor": "data-marketplace"},
                        {"property": "platform", "value": "databricks", "vendor": "data-marketplace"},
                        {"property": "securable", "value": "bu_a_prod.claims.attachments", "vendor": "data-marketplace"},
                    ],
                },
                {
                    "id": "snowflake_mirror",
                    "name": "Snowflake mirror",
                    "type": "tables",
                    "version": "1.0.0",
                    "contractId": "bu_a_claims_intake-sf",
                    "customProperties": [
                        {"property": "portKind", "value": "table", "vendor": "data-marketplace"},
                        {"property": "platform", "value": "snowflake", "vendor": "data-marketplace"},
                        {"property": "securable", "value": "sf_db.claims.notifications", "vendor": "data-marketplace"},
                    ],
                },
            ],
        },
    )
    _write_yaml(
        prod_dir / "contracts" / "notifications.odcs.yaml",
        {
            "apiVersion": "v3.2.0",
            "kind": "DataContract",
            "id": "bu_a_claims_intake-notifications",
            "version": "1.2.0",
            "status": "active",
            "slaProperties": [{"property": "freshness", "value": 24, "unit": "hours"}],
            "servers": [{"server": "prod", "type": "databricks", "catalog": "bu_a_prod", "schema": "claims"}],
            "context": {"verifiedStatements": ["Filter status = 'VALIDATED' for regulatory reporting."]},
            "schema": [
                {
                    "name": "notifications",
                    "properties": [
                        {
                            "name": "notification_id",
                            "businessName": "Claim FNOL ID",
                            "logicalType": "string",
                            "description": "Primary notification key.",
                            "classification": "internal",
                            "synonyms": ["fnol_id", "claim_ref"],
                            "authoritativeDefinitions": [
                                {"type": "glossary", "url": "glossary://term/TERM-CLM-0012/v3", "description": "Claim notification identifier"}
                            ],
                        },
                        {
                            "name": "policy_id",
                            "logicalType": "string",
                            "description": "Insured's policy number.",
                            "classification": "confidential",
                            "authoritativeDefinitions": [
                                {"type": "glossary", "url": "glossary://term/TERM-POL-0001", "description": "Insurance policy identifier"}
                            ],
                        },
                    ],
                }
            ],
        },
    )
    _write_yaml(
        prod_dir / "contracts" / "intake_kpis.odcs.yaml",
        {
            "apiVersion": "v3.2.0",
            "kind": "DataContract",
            "id": "bu_a_claims_intake-kpis",
            "version": "1.0.0",
            "status": "active",
            "description": {"usage": "Aggregated intake KPIs."},
            "servers": [{"server": "prod", "type": "databricks", "catalog": "bu_a_prod", "schema": "claims"}],
            "schema": [
                {
                    "name": "intake_kpis",
                    "properties": [
                        {
                            "name": "notification_date",
                            "logicalType": "date",
                            "semanticType": "dimension",
                            "transformLogic": "DATE(notification_timestamp)",
                            "description": "Notification date.",
                        },
                        {
                            "name": "notification_count",
                            "logicalType": "integer",
                            "semanticType": "measure",
                            "transformLogic": "COUNT(*)",
                            "description": "Validated notification count.",
                        },
                    ],
                }
            ],
        },
    )
    _write_yaml(
        prod_dir / "contracts" / "summary_view.odcs.yaml",
        {
            "apiVersion": "v3.2.0",
            "kind": "DataContract",
            "id": "bu_a_claims_intake-summary",
            "version": "1.0.0",
            "status": "active",
            "servers": [{"server": "prod", "type": "databricks", "catalog": "bu_a_prod", "schema": "claims"}],
            "schema": [{"name": "summary_v", "properties": [{"name": "notification_id", "logicalType": "string"}]}],
        },
    )
    for cid in ("bu_a_claims_intake-attachments", "bu_a_claims_intake-sf"):
        _write_yaml(
            prod_dir / "contracts" / f"{cid}.odcs.yaml",
            {"apiVersion": "v3.2.0", "kind": "DataContract", "id": cid, "version": "1.0.0", "status": "active", "schema": []},
        )
    # Add a draft product (should be skipped) and a deprecated product (should compile)
    _write_yaml(
        tmp_path / "products" / "draft_product" / "odps.yaml",
        {"apiVersion": "v1.1.0", "kind": "DataProduct", "id": "bu_a_draft", "status": "draft", "outputPorts": []},
    )
    dep_dir = tmp_path / "products" / "legacy_product"
    _write_yaml(
        dep_dir / "odps.yaml",
        {
            "apiVersion": "v1.1.0",
            "kind": "DataProduct",
            "id": "bu_a_legacy",
            "name": "Legacy claims",
            "status": "deprecated",
            "domain": "C1",
            "tenant": "BU-A",
            "team": {"name": "legacy_owners"},
            "description": {"purpose": "Deprecated claims table."},
            "outputPorts": [
                {
                    "id": "data",
                    "type": "tables",
                    "contractId": "bu_a_legacy-data",
                    "customProperties": [
                        {"property": "portKind", "value": "table"},
                        {"property": "platform", "value": "databricks"},
                        {"property": "securable", "value": "bu_a_prod.legacy.claims"},
                    ],
                }
            ],
        },
    )
    _write_yaml(
        dep_dir / "contracts" / "data.odcs.yaml",
        {"apiVersion": "v3.2.0", "kind": "DataContract", "id": "bu_a_legacy-data", "version": "0.9.0", "status": "deprecated", "schema": []},
    )
    return tmp_path


def test_compile_table_view_metric_view_and_skips(tmp_path):
    repo = _make_sample_repo(tmp_path)
    res = compiler.compile_repository(
        repo,
        repo_name="bu-a-products",
        commit="abc1234",
        include_system_certification=True,
    )
    assert res.validation_errors == []
    compiled_keys = [(p["product_id"], p["port_id"], p["kind"]) for p in res.compiled_ports]
    assert compiled_keys == [
        ("bu_a_claims_intake", "intake_kpis", "metric_view"),
        ("bu_a_claims_intake", "notifications", "table"),
        ("bu_a_claims_intake", "summary_view", "view"),
        ("bu_a_legacy", "data", "table"),
    ]
    skip_reasons = {(s["product_id"], s["port_id"]): s["reason"] for s in res.skipped}
    assert skip_reasons[("bu_a_claims_intake", "attachments")] == "non_sql_port:volume"
    assert skip_reasons[("bu_a_claims_intake", "snowflake_mirror")] == "external_platform:snowflake"
    assert skip_reasons[("bu_a_draft", None)] == "status:draft"

    sql_blob = "\n".join(res.statements)
    # Single quote & backslash escaped and newline collapsed in table comment, with provenance stamp intact
    assert r"O\'Connor\'s analytics team." in sql_blob
    assert "[source: bu-a-products@abc1234 product:bu_a_claims_intake port:notifications contract:bu_a_claims_intake-notifications@1.2.0]" in sql_blob
    # View uses COMMENT ON VIEW / ALTER VIEW
    assert "COMMENT ON VIEW `bu_a_prod`.`claims`.`summary_v` IS " in sql_blob
    assert "ALTER VIEW `bu_a_prod`.`claims`.`summary_v` SET TAGS (" in sql_blob
    # Table has column comments (with synonyms, businessName, glossary terms) and column tags
    assert "ALTER TABLE `bu_a_prod`.`claims`.`notifications` ALTER COLUMN `notification_id` COMMENT 'Primary notification key. Business name: Claim FNOL ID. Synonyms: fnol_id, claim_ref. Terms: Claim notification identifier (TERM-CLM-0012).';" in sql_blob
    assert r"ALTER TABLE `bu_a_prod`.`claims`.`notifications` ALTER COLUMN `policy_id` COMMENT 'Insured\'s policy number. Terms: Insurance policy identifier (TERM-POL-0001).';" in sql_blob
    assert "ALTER TABLE `bu_a_prod`.`claims`.`notifications` ALTER COLUMN `policy_id` SET TAGS ('classification' = 'confidential', 'glossary_term' = 'TERM-POL-0001');" in sql_blob
    # Certification tags + highest classification tag
    assert "'certification_level' = 'gold'" in sql_blob
    assert "'data_classification' = 'confidential'" in sql_blob
    assert "'system.certification_status' = 'certified'" in sql_blob
    # Deprecated product compiles with deprecated status tag
    assert "'data_product_status' = 'deprecated'" in sql_blob
    # Metric view resolved sibling table source even though metric_view appeared BEFORE table in outputPorts!
    mv = res.metric_views["bu_a_claims_intake__intake_kpis"]
    assert mv["version"] == "1.1"
    assert mv["source"] == "bu_a_prod.claims.notifications"
    assert [d["name"] for d in mv["dimensions"]] == ["notification_date"]
    assert [m["name"] for m in mv["measures"]] == ["notification_count"]


def test_deterministic_and_idempotent_output(tmp_path):
    repo = _make_sample_repo(tmp_path)
    first = compiler.compile_repository(repo, repo_name="r", commit="111aaaa")
    second = compiler.compile_repository(repo, repo_name="r", commit="111aaaa")
    assert first.statements == second.statements
    assert first.metric_views == second.metric_views
    assert first.ontology == second.ontology


def test_identifier_injection_and_invalid_fqn_rejected(tmp_path):
    prod_dir = tmp_path / "products" / "bad_prod"
    _write_yaml(
        prod_dir / "odps.yaml",
        {
            "apiVersion": "v1.1.0",
            "kind": "DataProduct",
            "id": "bad_prod",
            "status": "active",
            "outputPorts": [
                {
                    "id": "evil",
                    "type": "tables",
                    "contractId": "bad-evil",
                    "customProperties": [
                        {"property": "portKind", "value": "table"},
                        {"property": "platform", "value": "databricks"},
                        {"property": "securable", "value": "cat.sch.tbl; DROP TABLE x"},
                    ],
                }
            ],
        },
    )
    _write_yaml(
        prod_dir / "contracts" / "evil.odcs.yaml",
        {"apiVersion": "v3.2.0", "kind": "DataContract", "id": "bad-evil", "version": "1.0.0", "schema": []},
    )
    res = compiler.compile_repository(tmp_path)
    assert res.statements == []
    assert any("Invalid object identifier" in e for e in res.validation_errors)


def test_long_comment_preserves_provenance_stamp():
    spec = {"id": "p1", "description": {"purpose": "A" * 2000}, "team": {"name": "owners"}}
    port = {"id": "main"}
    doc = {"id": "p1-main", "version": "2.0.0"}
    comment = compiler._object_comment(spec, port, doc, "my-repo", "deadbeef")
    assert len(comment) <= compiler.MAX_COMMENT_LEN
    assert comment.endswith("[source: my-repo@deadbeef product:p1 port:main contract:p1-main@2.0.0]")


def test_metric_view_missing_formula_and_drift_detection(tmp_path):
    repo = _make_sample_repo(tmp_path)
    # 1. Drift check against a checked-in metric view YAML with mismatched expression
    mv_dir = tmp_path / "metric_views"
    _write_yaml(
        mv_dir / "bu_a_claims_intake__intake_kpis.yaml",
        {
            "version": "1.1",
            "dimensions": [{"name": "notification_date", "expr": "DATE(wrong_col)"}],
            "measures": [],
        },
    )
    res = compiler.compile_repository(repo, metric_view_dir=mv_dir)
    assert any("expr drift" in e for e in res.validation_errors)
    assert any("missing measure 'notification_count'" in e for e in res.validation_errors)

    # 2. Missing transformLogic on measure fails contract compilation
    bad_mv = repo / "products" / "claims_intake" / "contracts" / "intake_kpis.odcs.yaml"
    doc = yaml.safe_load(bad_mv.read_text(encoding="utf-8"))
    del doc["schema"][0]["properties"][1]["transformLogic"]
    _write_yaml(bad_mv, doc)
    res2 = compiler.compile_repository(repo)
    assert any("missing transformLogic" in e for e in res2.validation_errors)


def test_changed_files_and_catalog_override(tmp_path):
    repo = _make_sample_repo(tmp_path)
    legacy_odps = repo / "products" / "legacy_product" / "odps.yaml"
    res = compiler.compile_repository(
        repo,
        changed_files={legacy_odps},
        catalog_override="dev_sandbox",
        repo_name="r",
        commit="abc",
    )
    assert res.validation_errors == []
    assert [p["product_id"] for p in res.compiled_ports] == ["bu_a_legacy"]
    assert res.compiled_ports[0]["fqn"] == "dev_sandbox.legacy.claims"
    assert "`dev_sandbox`.`legacy`.`claims`" in res.statements[0]


def test_cli_emit_artifacts_and_apply_mocked(tmp_path, monkeypatch, capsys):
    repo = _make_sample_repo(tmp_path)
    mv_out = tmp_path / "out" / "mvs"
    ont_out = tmp_path / "out" / "ontology.json"

    rc = compiler.main([
        "--repo-root", str(repo),
        "--repo-name", "bu-a",
        "--commit", "cafe123",
        "--emit-metric-views", str(mv_out),
        "--emit-ontology", str(ont_out),
        "--format", "json",
        "--dry-run",
    ])
    assert rc == 0
    payload = json.loads(capsys.readouterr().out)
    assert len(payload["compiled_ports"]) == 4
    assert (mv_out / "bu_a_claims_intake__intake_kpis.yaml").is_file()
    ontology = json.loads(ont_out.read_text(encoding="utf-8"))
    assert ontology["source"] == {"repository": "bu-a", "commit": "cafe123"}
    term_ids = {t["id"] for t in ontology["glossary_terms"]}
    assert {"TERM-CLM-0012", "TERM-POL-0001"} <= term_ids

    # Apply path via mocked Databricks SDK client
    executed_sql: list[str] = []

    class FakeClient:
        class statement_execution:
            @staticmethod
            def execute_statement(warehouse_id, statement, wait_timeout):
                assert warehouse_id == "wh-123"
                assert wait_timeout == "50s"
                executed_sql.append(statement)
                return SimpleNamespace(status=SimpleNamespace(state="SUCCEEDED", error=None))

    count = compiler.apply_statements(payload["statements"], "wh-123", client=FakeClient())
    assert count == len(payload["statements"])
    assert executed_sql == payload["statements"]

    # Loud failure when SQL Warehouse returns FAILED
    class FailingClient:
        class statement_execution:
            @staticmethod
            def execute_statement(**kwargs):
                return SimpleNamespace(status=SimpleNamespace(state="FAILED", error=SimpleNamespace(message="Permission denied")))

    with pytest.raises(RuntimeError, match="Permission denied"):
        compiler.apply_statements(["COMMENT ON TABLE `a`.`b`.`c` IS 'x';"], "wh-123", client=FailingClient())


def test_real_sibling_example_repo_if_present():
    sibling = ROOT.parent / "dpm-example-bu-a-data-products"
    if not sibling.is_dir():
        pytest.skip("Sibling example repository not checked out")
    res = compiler.compile_repository(sibling)
    assert res.validation_errors == []
    assert len(res.compiled_ports) >= 4
    assert "bu_a_motor_claims_notification__notification_kpis" in res.metric_views
