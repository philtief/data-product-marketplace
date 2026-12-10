#!/usr/bin/env python3
"""Contract inheritance resolver & declarative Policy-as-Code tier linter.

Resolves governance/SLA/terms inheritance across Domain -> Product -> Port
(never inheriting physical schema columns or port-specific SQL quality rules)
and evaluates declarative Gold / Silver / Bronze tier rules from `policies.yaml`.
"""
from __future__ import annotations

import argparse
import copy
import json
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

ACTIVE_STATUSES = frozenset({"active", "deprecated"})
TIER_ORDER = ("none", "bronze", "silver", "gold")
TIER_RANK = {name: idx for idx, name in enumerate(TIER_ORDER)}

DEFAULT_POLICIES: dict[str, Any] = {
    "version": "1.0",
    "rules": [
        {
            "id": "GP-01",
            "title": "Owner team declared",
            "tier": "all",
            "severity": "error",
            "check": "require_owner_team",
            "hint": "Declare team.name in odps.yaml.",
        },
        {
            "id": "GP-02",
            "title": "Restricted data cannot allow outbound sharing",
            "tier": "all",
            "severity": "error",
            "check": "disallow_outbound_for_restricted",
            "hint": "Set outboundAllowed: false on ports with restricted columns.",
        },
        {
            "id": "GP-03",
            "title": "Bronze tier requires support channel and limitations",
            "tier": "bronze",
            "severity": "error",
            "check": "require_support_and_limitations",
            "hint": "Declare support[] and description.limitations in odps.yaml.",
        },
        {
            "id": "GP-04",
            "title": "Silver tier requires >= 80% column descriptions and steward",
            "tier": "silver",
            "severity": "error",
            "check": "min_description_coverage_pct",
            "threshold": 80,
            "require_steward": True,
            "hint": "Document at least 80% of schema columns and assign a steward in team.members.",
        },
        {
            "id": "GP-05",
            "title": "Gold tier requires >= 95% column descriptions",
            "tier": "gold",
            "severity": "error",
            "check": "min_description_coverage_pct",
            "threshold": 95,
            "hint": "Add descriptions to at least 95% of columns across output ports.",
        },
        {
            "id": "GP-06",
            "title": "Gold tier requires effective SLA on every output port",
            "tier": "gold",
            "severity": "error",
            "check": "require_sla",
            "hint": "Declare slaProperties on each port or via contractDefaults in odps.yaml / domain-defaults.yaml.",
        },
        {
            "id": "GP-07",
            "title": "Gold tier requires at least one quality rule per output port",
            "tier": "gold",
            "severity": "error",
            "check": "min_quality_rules_per_port",
            "threshold": 1,
            "hint": "Add at least one ODCS quality rule to every output port contract.",
        },
        {
            "id": "GP-08",
            "title": "Gold tier requires glossary term bindings",
            "tier": "gold",
            "severity": "error",
            "check": "min_glossary_bindings",
            "threshold": 1,
            "hint": "Link at least one column to a glossary term via authoritativeDefinitions.",
        },
    ],
}


@dataclass
class Finding:
    product_id: str
    rule_id: str
    tier: str
    severity: str
    message: str
    hint: str = ""
    port_id: str | None = None


@dataclass
class LintReport:
    products: list[dict[str, Any]] = field(default_factory=list)
    findings: list[Finding] = field(default_factory=list)
    skipped: list[dict[str, Any]] = field(default_factory=list)

    @property
    def error_count(self) -> int:
        return sum(1 for f in self.findings if f.severity == "error")

    @property
    def warning_count(self) -> int:
        return sum(1 for f in self.findings if f.severity == "warning")


def _custom_props(record: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for item in record.get("customProperties") or []:
        if isinstance(item, dict) and item.get("property"):
            out[str(item["property"])] = item.get("value")
    return out


def _set_custom_prop(record: dict[str, Any], prop: str, value: Any) -> None:
    props = list(record.get("customProperties") or [])
    for item in props:
        if isinstance(item, dict) and item.get("property") == prop:
            item["value"] = value
            record["customProperties"] = props
            return
    props.append({"property": prop, "value": value, "vendor": "data-marketplace"})
    record["customProperties"] = props


def load_domain_defaults(repo_root: Path, explicit_path: Path | None = None) -> dict[str, dict[str, Any]]:
    """Load optional domain-level contract defaults (`domain-defaults.yaml`)."""
    candidates = [explicit_path] if explicit_path else [
        repo_root / "domain-defaults.yaml",
        repo_root / "domains" / "domain-defaults.yaml",
    ]
    for path in candidates:
        if path and path.is_file():
            raw = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
            if isinstance(raw, dict):
                domains = raw.get("domains") if isinstance(raw.get("domains"), dict) else raw
                return {str(k): v for k, v in domains.items() if isinstance(v, dict)}
    return {}


def resolve_effective_contract(
    spec: dict[str, Any],
    port: dict[str, Any],
    doc: dict[str, Any],
    domain_defaults: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], dict[str, str]]:
    """Materialize effective governance/SLA/terms metadata for an ODCS contract.

    Precedence: Port ODCS > Product `contractDefaults` > Domain defaults.
    Physical `schema` columns and port-specific `quality` rules are never inherited.
    Returns `(effective_doc, inherited_from_map)`.
    """
    eff = copy.deepcopy(doc)
    inherited: dict[str, str] = {}
    prod_defaults = spec.get("contractDefaults") if isinstance(spec.get("contractDefaults"), dict) else {}
    dom_defaults = domain_defaults if isinstance(domain_defaults, dict) else {}
    domain_label = f"domain:{spec.get('domain', 'default')}"

    # 1. slaProperties: merge by property name (port overrides product overrides domain)
    sla_by_prop: dict[str, dict[str, Any]] = {}
    sla_origin: dict[str, str] = {}
    for source_label, source_obj in ((domain_label, dom_defaults), ("product:contractDefaults", prod_defaults)):
        for entry in source_obj.get("slaProperties") or []:
            if isinstance(entry, dict) and entry.get("property"):
                key = str(entry["property"])
                sla_by_prop[key] = copy.deepcopy(entry)
                sla_origin[key] = source_label
    for entry in doc.get("slaProperties") or []:
        if isinstance(entry, dict) and entry.get("property"):
            key = str(entry["property"])
            sla_by_prop[key] = copy.deepcopy(entry)
            sla_origin.pop(key, None)
    if sla_by_prop:
        eff["slaProperties"] = [sla_by_prop[k] for k in sorted(sla_by_prop)]
        for k, origin in sorted(sla_origin.items()):
            inherited[f"slaProperties.{k}"] = origin

    # 2. termsOfUse: port overrides product overrides domain
    if not eff.get("termsOfUse"):
        if prod_defaults.get("termsOfUse"):
            eff["termsOfUse"] = copy.deepcopy(prod_defaults["termsOfUse"])
            inherited["termsOfUse"] = "product:contractDefaults"
        elif dom_defaults.get("termsOfUse"):
            eff["termsOfUse"] = copy.deepcopy(dom_defaults["termsOfUse"])
            inherited["termsOfUse"] = domain_label

    # 3. support: port overrides product.support / product.contractDefaults.support overrides domain
    if not eff.get("support"):
        prod_support = prod_defaults.get("support") or spec.get("support")
        if prod_support:
            eff["support"] = copy.deepcopy(prod_support)
            inherited["support"] = "product:contractDefaults" if prod_defaults.get("support") else "product:support"
        elif dom_defaults.get("support"):
            eff["support"] = copy.deepcopy(dom_defaults["support"])
            inherited["support"] = domain_label

    # 4. customProperties.outboundAllowed
    def _as_bool(val: Any) -> bool:
        if isinstance(val, bool):
            return val
        if isinstance(val, str):
            return val.strip().lower() in {"true", "1", "yes"}
        return bool(val)

    port_props = _custom_props(port)
    doc_props = _custom_props(doc)
    if "outboundAllowed" not in doc_props and "outboundAllowed" not in port_props:
        prod_cp = _custom_props(prod_defaults) if prod_defaults.get("customProperties") else {}
        dom_cp = _custom_props(dom_defaults) if dom_defaults.get("customProperties") else {}
        prod_val = prod_cp.get("outboundAllowed", prod_defaults.get("outboundAllowed"))
        dom_val = dom_cp.get("outboundAllowed", dom_defaults.get("outboundAllowed"))
        if prod_val is not None:
            _set_custom_prop(eff, "outboundAllowed", _as_bool(prod_val))
            inherited["customProperties.outboundAllowed"] = "product:contractDefaults"
        elif dom_val is not None:
            _set_custom_prop(eff, "outboundAllowed", _as_bool(dom_val))
            inherited["customProperties.outboundAllowed"] = domain_label
    elif "outboundAllowed" not in doc_props and "outboundAllowed" in port_props:
        _set_custom_prop(eff, "outboundAllowed", _as_bool(port_props["outboundAllowed"]))
        inherited["customProperties.outboundAllowed"] = f"port:{port.get('id', 'output')}"

    return eff, inherited


def _load_contracts_in_dir(product_dir: Path) -> dict[str, dict[str, Any]]:
    contracts_dir = product_dir / "contracts"
    loaded: dict[str, dict[str, Any]] = {}
    if not contracts_dir.is_dir():
        return loaded
    for path in sorted(contracts_dir.glob("*.odcs.yaml")):
        doc = yaml.safe_load(path.read_text(encoding="utf-8"))
        if isinstance(doc, dict):
            if doc.get("id"):
                loaded[str(doc["id"])] = doc
            loaded[path.name.removesuffix(".odcs.yaml")] = doc
    return loaded


def _declared_certification(spec: dict[str, Any]) -> str:
    props = _custom_props(spec)
    raw = str(props.get("certification") or spec.get("certification") or "none").strip().lower()
    return raw if raw in TIER_RANK else "none"


def _evaluate_rule(
    rule: dict[str, Any],
    spec: dict[str, Any],
    ports_info: list[dict[str, Any]],
) -> list[str]:
    check = str(rule.get("check") or "").strip()
    team = spec.get("team") or {}
    desc = spec.get("description") or {}
    errors: list[str] = []

    if check == "require_owner_team":
        if not str(team.get("name") or "").strip():
            errors.append("Missing team.name in odps.yaml.")

    elif check == "disallow_outbound_for_restricted":
        for pinfo in ports_info:
            if pinfo["has_restricted"] and pinfo["outbound_allowed"] is True:
                errors.append(f"Port '{pinfo['port_id']}' contains restricted columns but sets outboundAllowed=true.")

    elif check == "require_support_and_limitations":
        if not (spec.get("support") or any(pinfo["has_support"] for pinfo in ports_info)):
            errors.append("Missing support channel (odps.yaml support[] or inherited contractDefaults.support).")
        if not str(desc.get("limitations") or "").strip():
            errors.append("Missing description.limitations in odps.yaml.")

    elif check == "min_description_coverage_pct":
        threshold = float(rule.get("threshold", 80))
        total_cols = sum(pinfo["total_columns"] for pinfo in ports_info)
        desc_cols = sum(pinfo["described_columns"] for pinfo in ports_info)
        pct = (desc_cols / total_cols * 100.0) if total_cols else 100.0
        if pct < threshold:
            errors.append(f"Column description coverage is {pct:.1f}% ({desc_cols}/{total_cols}), below required {threshold:.0f}%.")
        if rule.get("require_steward"):
            members = team.get("members") or []
            if not any(isinstance(m, dict) and str(m.get("role") or "").lower() == "steward" for m in members):
                errors.append("Missing a team member with role 'steward' in team.members.")

    elif check == "require_sla":
        for pinfo in ports_info:
            if not pinfo["sla_count"]:
                errors.append(f"Port '{pinfo['port_id']}' has no effective slaProperties (neither declared nor inherited).")

    elif check == "min_quality_rules_per_port":
        threshold = int(rule.get("threshold", 1))
        for pinfo in ports_info:
            if pinfo["quality_rules"] < threshold:
                errors.append(f"Port '{pinfo['port_id']}' has {pinfo['quality_rules']} quality rule(s), below required {threshold}.")

    elif check == "min_glossary_bindings":
        threshold = int(rule.get("threshold", 1))
        total_terms = sum(pinfo["glossary_bindings"] for pinfo in ports_info)
        if total_terms < threshold:
            errors.append(f"Product has {total_terms} glossary term binding(s), below required {threshold}.")

    return errors


def lint_repository(
    repo_root: Path,
    *,
    policies: dict[str, Any] | None = None,
    domain_defaults_path: Path | None = None,
    include_non_active: bool = False,
) -> LintReport:
    root = repo_root.resolve()
    policy_cfg = policies if policies is not None else DEFAULT_POLICIES
    rules = list(policy_cfg.get("rules") or [])
    dom_map = load_domain_defaults(root, domain_defaults_path)
    report = LintReport()

    odps_files = sorted(
        p for p in root.rglob("odps.yaml")
        if not any(part.startswith(".") for part in p.relative_to(root).parts)
    )

    for odps_path in odps_files:
        product_dir = odps_path.parent
        spec = yaml.safe_load(odps_path.read_text(encoding="utf-8"))
        if not isinstance(spec, dict) or spec.get("kind") != "DataProduct":
            continue
        product_id = str(spec.get("id") or product_dir.name).strip()
        status = str(spec.get("status") or "active").strip().lower()
        if not include_non_active and status not in ACTIVE_STATUSES:
            report.skipped.append({"product_id": product_id, "reason": f"status:{status}"})
            continue

        contracts = _load_contracts_in_dir(product_dir)
        domain = str(spec.get("domain") or "").strip()
        dom_defaults = dom_map.get(domain) or dom_map.get("*") or {}
        declared_tier = _declared_certification(spec)

        ports_info: list[dict[str, Any]] = []
        inherited_summary: dict[str, dict[str, str]] = {}

        for port in spec.get("outputPorts") or []:
            if not isinstance(port, dict):
                continue
            port_id = str(port.get("id") or "").strip()
            contract_id = str(port.get("contractId") or port_id)
            raw_doc = contracts.get(contract_id) or contracts.get(port_id)
            if raw_doc is None:
                report.findings.append(Finding(
                    product_id=product_id, port_id=port_id, rule_id="GP-00",
                    tier="all", severity="error",
                    message=f"Missing ODCS contract '{contract_id}' for port '{port_id}'.",
                ))
                continue
            eff_doc, inherited = resolve_effective_contract(spec, port, raw_doc, dom_defaults)
            if inherited:
                inherited_summary[port_id] = inherited

            total_cols = 0
            desc_cols = 0
            glossary_bindings = 0
            has_restricted = False
            quality_rules = len(eff_doc.get("quality") or [])
            for sch in eff_doc.get("schema") or []:
                if not isinstance(sch, dict):
                    continue
                quality_rules += len(sch.get("quality") or [])
                for prop in sch.get("properties") or []:
                    if not isinstance(prop, dict):
                        continue
                    total_cols += 1
                    if str(prop.get("description") or "").strip():
                        desc_cols += 1
                    if prop.get("authoritativeDefinitions"):
                        glossary_bindings += 1
                    if str(prop.get("classification") or "").strip().lower() == "restricted":
                        has_restricted = True
                    quality_rules += len(prop.get("quality") or [])

            eff_props = _custom_props(eff_doc)
            port_props = _custom_props(port)
            outbound = eff_props.get("outboundAllowed", port_props.get("outboundAllowed"))
            ports_info.append({
                "port_id": port_id,
                "total_columns": total_cols,
                "described_columns": desc_cols,
                "glossary_bindings": glossary_bindings,
                "has_restricted": has_restricted,
                "outbound_allowed": bool(outbound) if outbound is not None else None,
                "sla_count": len(eff_doc.get("slaProperties") or []),
                "quality_rules": quality_rules,
                "has_support": bool(eff_doc.get("support")),
            })

        # Evaluate declared tier (plus all lower tiers + "all")
        declared_rank = TIER_RANK[declared_tier]
        product_findings: list[Finding] = []
        tier_passed: dict[str, bool] = {"all": True, "bronze": True, "silver": True, "gold": True}

        for rule in rules:
            r_tier = str(rule.get("tier") or "all").strip().lower()
            r_id = str(rule.get("id") or "GP-?")
            r_sev = str(rule.get("severity") or "error").strip().lower()
            r_hint = str(rule.get("hint") or "")
            msgs = _evaluate_rule(rule, spec, ports_info)
            if msgs:
                tier_passed[r_tier] = False
            applies = r_tier == "all" or (r_tier in TIER_RANK and TIER_RANK[r_tier] <= declared_rank)
            if applies:
                for msg in msgs:
                    product_findings.append(Finding(
                        product_id=product_id, rule_id=r_id, tier=r_tier,
                        severity=r_sev, message=msg, hint=r_hint,
                    ))

        eligible_tier = "none"
        if tier_passed["all"]:
            for t in ("bronze", "silver", "gold"):
                if tier_passed[t]:
                    eligible_tier = t
                else:
                    break

        total_cols_all = sum(p["total_columns"] for p in ports_info)
        desc_cols_all = sum(p["described_columns"] for p in ports_info)
        report.findings.extend(product_findings)
        report.products.append({
            "product_id": product_id,
            "domain": domain,
            "status": status,
            "declared_certification": declared_tier,
            "eligible_certification": eligible_tier,
            "ports": len(ports_info),
            "description_coverage_pct": round(desc_cols_all / total_cols_all * 100.0, 1) if total_cols_all else 100.0,
            "glossary_bindings": sum(p["glossary_bindings"] for p in ports_info),
            "inherited_fields": inherited_summary,
            "errors": sum(1 for f in product_findings if f.severity == "error"),
            "warnings": sum(1 for f in product_findings if f.severity == "warning"),
        })

    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Resolve ODPS/ODCS contract inheritance and lint products against declarative tier policies."
    )
    parser.add_argument("--repo-root", type=Path, default=Path("."), help="Path to data product repository root")
    parser.add_argument("--policies", type=Path, help="Path to policies.yaml (defaults to built-in Gold/Silver/Bronze rules)")
    parser.add_argument("--domain-defaults", type=Path, help="Optional path to domain-defaults.yaml")
    parser.add_argument("--include-non-active", action="store_true", help="Include draft/proposed/retired products")
    parser.add_argument("--format", choices=("text", "json"), default="text", help="Output format")
    parser.add_argument("--fail-on", choices=("error", "warning", "none"), default="error",
                        help="Exit non-zero when findings at or above this severity exist")
    args = parser.parse_args(argv)

    policies = None
    if args.policies:
        policies = yaml.safe_load(args.policies.read_text(encoding="utf-8")) or {}

    report = lint_repository(
        args.repo_root,
        policies=policies,
        domain_defaults_path=args.domain_defaults,
        include_non_active=args.include_non_active,
    )

    if args.format == "json":
        print(json.dumps({
            "products": report.products,
            "skipped": report.skipped,
            "findings": [f.__dict__ for f in report.findings],
            "summary": {
                "checked": len(report.products),
                "skipped": len(report.skipped),
                "errors": report.error_count,
                "warnings": report.warning_count,
            },
        }, indent=2, ensure_ascii=False))
    else:
        for prod in report.products:
            status_mark = "PASS" if prod["errors"] == 0 else "FAIL"
            print(
                f"[{status_mark}] {prod['product_id']} (declared={prod['declared_certification']}, "
                f"eligible={prod['eligible_certification']}, docs={prod['description_coverage_pct']}%, "
                f"terms={prod['glossary_bindings']})"
            )
        for f in report.findings:
            print(f"  {f.severity.upper()} [{f.rule_id}/{f.tier}] {f.product_id}: {f.message}"
                  + (f" Hint: {f.hint}" if f.hint else ""), file=sys.stderr if f.severity == "error" else sys.stdout)
        print(f"Checked {len(report.products)} products ({len(report.skipped)} skipped): "
              f"{report.error_count} error(s), {report.warning_count} warning(s).")

    if args.fail_on == "error" and report.error_count > 0:
        return 1
    if args.fail_on == "warning" and (report.error_count > 0 or report.warning_count > 0):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
