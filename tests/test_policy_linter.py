"""Unit and real-repo tests for contract inheritance and Policy-as-Code tier linting."""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))

import compile_uc_semantics as compiler  # noqa: E402
import policy_linter as linter  # noqa: E402


def _write_yaml(path: Path, data: dict) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(yaml.safe_dump(data, sort_keys=False), encoding="utf-8")
    return path


def test_contract_inheritance_precedence_and_provenance(tmp_path):
    domain_defaults = {
        "slaProperties": [
            {"property": "freshness", "value": 48, "unit": "hours"},
            {"property": "availability", "value": 99.0, "unit": "percent"},
        ],
        "termsOfUse": "Internal use under domain C1 rules.",
        "support": [{"channel": "#domain-c1-support"}],
        "outboundAllowed": False,
    }
    spec = {
        "id": "bu_a_claims",
        "domain": "C1",
        "contractDefaults": {
            "slaProperties": [{"property": "freshness", "value": 24, "unit": "hours"}],
            "termsOfUse": "Product-specific internal analytics only.",
        },
    }
    port = {"id": "notifications", "contractId": "bu_a_claims-notifications"}
    doc = {
        "id": "bu_a_claims-notifications",
        "version": "1.0.0",
        "schema": [{"name": "notifications", "properties": [{"name": "id", "logicalType": "string"}]}],
    }

    eff, inherited = linter.resolve_effective_contract(spec, port, doc, domain_defaults)
    sla_map = {s["property"]: s["value"] for s in eff["slaProperties"]}
    assert sla_map == {"availability": 99.0, "freshness": 24}
    assert inherited["slaProperties.freshness"] == "product:contractDefaults"
    assert inherited["slaProperties.availability"] == "domain:C1"
    assert eff["termsOfUse"] == "Product-specific internal analytics only."
    assert inherited["termsOfUse"] == "product:contractDefaults"
    assert eff["support"] == [{"channel": "#domain-c1-support"}]
    assert inherited["support"] == "domain:C1"
    assert inherited["customProperties.outboundAllowed"] == "domain:C1"

    # Port-level SLA overrides both product and domain defaults and clears inheritedFrom for that property
    doc["slaProperties"] = [{"property": "freshness", "value": 6, "unit": "hours"}]
    eff2, inherited2 = linter.resolve_effective_contract(spec, port, doc, domain_defaults)
    assert {s["property"]: s["value"] for s in eff2["slaProperties"]}["freshness"] == 6
    assert "slaProperties.freshness" not in inherited2
    assert inherited2["slaProperties.availability"] == "domain:C1"


def test_gold_tier_passes_with_inherited_sla_and_fails_when_incomplete(tmp_path):
    prod_dir = tmp_path / "products" / "gold_claims"
    _write_yaml(
        prod_dir / "odps.yaml",
        {
            "apiVersion": "v1.1.0",
            "kind": "DataProduct",
            "id": "bu_a_gold_claims",
            "name": "Gold claims",
            "status": "active",
            "domain": "C1",
            "tenant": "BU-A",
            "description": {"purpose": "Claims feed.", "limitations": "Daily snapshot."},
            "team": {
                "name": "claims_owners",
                "members": [{"username": "steward_a", "role": "steward"}],
            },
            "support": [{"channel": "#claims"}],
            "contractDefaults": {
                "slaProperties": [{"property": "freshness", "value": 24, "unit": "hours"}],
            },
            "customProperties": [
                {"property": "certification", "value": "gold", "vendor": "data-marketplace"},
            ],
            "outputPorts": [
                {
                    "id": "main",
                    "type": "tables",
                    "contractId": "bu_a_gold_claims-main",
                    "customProperties": [
                        {"property": "portKind", "value": "table"},
                        {"property": "platform", "value": "databricks"},
                        {"property": "securable", "value": "bu_a.claims.main"},
                    ],
                }
            ],
        },
    )
    contract_path = _write_yaml(
        prod_dir / "contracts" / "main.odcs.yaml",
        {
            "apiVersion": "v3.2.0",
            "kind": "DataContract",
            "id": "bu_a_gold_claims-main",
            "version": "1.0.0",
            "quality": [{"rule": "not_null", "column": "claim_id"}],
            "schema": [
                {
                    "name": "main",
                    "properties": [
                        {
                            "name": "claim_id",
                            "description": "Primary claim identifier.",
                            "classification": "internal",
                            "authoritativeDefinitions": [
                                {"type": "glossary", "url": "glossary://term/TERM-CLM-0012/v3"}
                            ],
                        }
                    ],
                }
            ],
        },
    )

    # 1. Passes Gold because SLA is inherited from product contractDefaults!
    report = linter.lint_repository(tmp_path)
    assert report.error_count == 0
    assert report.products[0]["eligible_certification"] == "gold"
    assert report.products[0]["inherited_fields"]["main"]["slaProperties.freshness"] == "product:contractDefaults"

    # 2. Compiler ALSO includes inherited SLA in the Unity Catalog table comment!
    compiled = compiler.compile_repository(tmp_path, repo_name="r", commit="abc")
    assert compiled.validation_errors == []
    assert "SLA: freshness=24 hours." in compiled.statements[0]

    # 3. Removing description + quality + glossary fails Gold policies GP-04, GP-05, GP-07, GP-08
    broken = yaml.safe_load(contract_path.read_text(encoding="utf-8"))
    broken["quality"] = []
    broken["schema"][0]["properties"][0].pop("description")
    broken["schema"][0]["properties"][0].pop("authoritativeDefinitions")
    _write_yaml(contract_path, broken)

    report2 = linter.lint_repository(tmp_path)
    failed_rules = {f.rule_id for f in report2.findings}
    assert {"GP-04", "GP-05", "GP-07", "GP-08"} <= failed_rules
    assert report2.products[0]["eligible_certification"] == "bronze"


def test_restricted_outbound_violation_blocked_at_all_tiers(tmp_path):
    prod_dir = tmp_path / "products" / "restricted_feed"
    _write_yaml(
        prod_dir / "odps.yaml",
        {
            "apiVersion": "v1.1.0",
            "kind": "DataProduct",
            "id": "bu_a_restricted",
            "status": "active",
            "team": {"name": "owners"},
            "outputPorts": [
                {
                    "id": "export",
                    "contractId": "bu_a_restricted-export",
                    "customProperties": [{"property": "outboundAllowed", "value": True}],
                }
            ],
        },
    )
    _write_yaml(
        prod_dir / "contracts" / "export.odcs.yaml",
        {
            "apiVersion": "v3.2.0",
            "kind": "DataContract",
            "id": "bu_a_restricted-export",
            "schema": [{"name": "export", "properties": [{"name": "ssn", "classification": "restricted"}]}],
        },
    )
    report = linter.lint_repository(tmp_path)
    assert any(f.rule_id == "GP-02" and f.severity == "error" for f in report.findings)
    assert report.products[0]["eligible_certification"] == "none"


def test_cli_json_output_and_exit_codes(tmp_path, capsys):
    prod_dir = tmp_path / "products" / "minimal"
    _write_yaml(
        prod_dir / "odps.yaml",
        {"apiVersion": "v1.1.0", "kind": "DataProduct", "id": "p_min", "status": "active", "team": {"name": "team_a"}, "outputPorts": []},
    )
    rc = linter.main([
        "--repo-root", str(tmp_path),
        "--policies", str(ROOT / "tools" / "policies.example.yaml"),
        "--format", "json",
    ])
    assert rc == 0
    out = json.loads(capsys.readouterr().out)
    assert out["summary"]["checked"] == 1
    assert out["summary"]["errors"] == 0


def test_real_sibling_example_repo_policy_lint():
    sibling = ROOT.parent / "dpm-example-bu-a-data-products"
    if not sibling.is_dir():
        pytest.skip("Sibling example repository not checked out")
    report = linter.lint_repository(sibling)
    assert report.error_count == 0
    by_id = {p["product_id"]: p for p in report.products}
    assert by_id["bu_a_motor_claims_notification"]["eligible_certification"] == "gold"
