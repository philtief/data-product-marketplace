"""Rebuild the deterministic sample registry offline, with schema-valid ODPS v1.1.0 and ODCS v3.2.0 docs."""

import copy
import hashlib
import json
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SEED = Path(__file__).with_name("data_seed.json")
LOCAL_TARGETS = [90, 80, 75, 70, 65, 60, 55, 45, 35, 25, 20, 20]
BUSY_AISLES = [("C1", 3), ("B2", 1), ("D1", 2), ("C1", 2), ("D1", 1), ("B2", 3)]
ACRONYMS = {"it": "IT", "hr": "HR", "kpis": "KPIs"}


def label(slug, title=False):
    """Display label for a catalog or port slug, with acronyms kept upper case."""
    words = slug.split("_")
    return " ".join(ACRONYMS.get(w) or (w.capitalize() if title or i == 0 else w) for i, w in enumerate(words))


CATALOGS = ["customer", "marketing", "products", "contracts", "claims", "supply", "finance", "risk", "people", "technology"]
SHARE_NOTE = "Shares are set up by the global hub after approval of a cross-region request."
EXTERNAL_URL = "https://access.example/request?object={catalog.schema.object}"
VENDOR = "data-marketplace"
PORT_TYPE_MAP = {
    "table": "tables",
    "view": "views",
    "metric_view": "metricViews",
    "volume": "files",
    "vector_index": "vectorIndexes",
    "function": "functions",
    "model": "models",
    "mcp_service": "mcpServices",
    "share": "shares",
    "topic": "topics",
}
HIDDEN_PORTS = {
    ("claims_service_group", "internal_health"),
    ("claims_journey_analytics", "data"),
    ("claims_handling_events", "data"),
    ("bu_a_c1_03_003", "data"),
    ("bu_c_d1_02_003", "data"),
}
REPLACEMENTS = {
    "market_segments": "customer_harmonized_group",
    "risk_assessments": "products_harmonized_group",
    "claims_triage_decisions": "claims_notification_group",
    "fraud_rules": "risk_harmonized_group",
    "reserve_movements": "finance_harmonized_group",
    "purchase_commitments": "supply_harmonized_group",
}
POLICY_ID_MAP = {f"GLOBAL-{i}": f"GP-0{i}" for i in range(1, 7)}
KPI_WEEKS = [
    "2026-09-14", "2026-09-21", "2026-09-28", "2026-10-05",
    "2026-10-12", "2026-10-19", "2026-10-26", "2026-11-02",
    "2026-11-09", "2026-11-16", "2026-11-23", "2026-11-30",
]

GLOSSARY_TERMS = {
    "TERM-CLM-0012": "Claim notification identifier",
    "BU-A-CLM-0042": "Motor FNOL reference",
    "TERM-POL-0001": "Insurance policy identifier",
    "BU-A-POL-0014": "Motor policy number",
    "TERM-CLM-0015": "Claim notification timestamp",
    "BU-A-CLM-0045": "FNOL receipt timestamp",
    "TERM-CLM-0016": "Claim notification date",
    "BU-A-CLM-0046": "FNOL date",
    "TERM-CLM-0018": "Insured incident date",
    "BU-A-CLM-0048": "Loss date",
    "TERM-CLM-0021": "First contact channel",
    "BU-A-CLM-0051": "Intake channel",
    "TERM-PRD-0004": "Line of business",
    "BU-A-PRD-0010": "Motor sub-line",
    "TERM-CLM-0024": "Notification lead time",
    "BU-A-CLM-0054": "FNOL delay hours",
    "TERM-CLM-0030": "Validated notification count",
    "BU-A-CLM-0060": "Motor FNOL count",
    "TERM-CLM-0031": "Median notification lead time",
    "BU-A-CLM-0061": "Median FNOL delay",
    "TERM-CLM-0032": "Digital channel share",
    "BU-A-CLM-0062": "Digital intake share",
    "TERM-SVC-0001": "Service request identifier",
    "BU-A-SVC-0011": "Assistant call identifier",
    "TERM-SVC-0002": "Service request payload",
    "BU-A-SVC-0012": "Assistant prompt input",
    "TERM-SVC-0003": "Service output payload",
    "BU-A-SVC-0013": "Assistant recommendation",
    "TERM-DOC-0001": "Document storage path",
    "BU-A-DOC-0011": "Claim photo path",
    "TERM-DOC-0002": "Document media type",
    "BU-A-DOC-0012": "Attachment MIME type",
    "TERM-DOC-0003": "Document upload timestamp",
    "BU-A-DOC-0013": "Photo receipt timestamp",
    "TERM-001": "Core record identifier",
    "TERM-002": "Reporting reference date",
    "TERM-003": "Business unit code",
    "TERM-CORE-001": "Core record identifier",
    "TERM-CORE-002": "Reporting reference date",
    "TERM-CORE-003": "Business unit code",
    "TERM-CLM-099": "Imported batch reference",
    "TERM-PAY-0001": "Settlement payment identifier",
    "TERM-PAY-0002": "Settlement payment date",
    "TERM-PAY-0003": "Net settlement payout amount",
    "TERM-PAY-0004": "Settlement payment status",
    "TERM-RES-0001": "Open reserve identifier",
    "TERM-RES-0002": "Reserve valuation date",
    "TERM-RES-0003": "Outstanding case reserve",
    "TERM-REC-0001": "Recovery case identifier",
    "TERM-REC-0002": "Collected recovery amount",
    "TERM-REC-0003": "Recovery lifecycle status",
    "TERM-RSK-0001": "Risk exposure identifier",
    "TERM-RSK-0002": "Catastrophe peril code",
    "TERM-RSK-0003": "Insured limit amount",
    "TERM-ACT-0001": "Accident year cohort",
    "TERM-ACT-0002": "Development period month",
    "TERM-ACT-0003": "Cumulative incurred loss",
    "TERM-MKT-0001": "Digital campaign identifier",
    "TERM-MKT-0002": "Attributed quote count",
    "TERM-POL-0005": "Policy endorsement identifier",
    "TERM-POL-0006": "Servicing effective date",
    "TERM-POL-0007": "Policy service action",
    "TERM-FIN-0001": "Subledger journal identifier",
    "TERM-FIN-0002": "Chart of accounts code",
    "TERM-FIN-0003": "Financial reporting posting amount",
    "TERM-FIN-0004": "Financial reporting posting date",
    "TERM-FIN-0005": "Transaction currency code",
    "TERM-EVT-0001": "Intake event identifier",
    "TERM-EVT-0002": "Intake event timestamp",
    "TERM-KPI-0001": "KPI reporting week start date",
    "TERM-KPI-0002": "KPI business unit code",
    "TERM-KPI-0003": "KPI operating region",
    "TERM-KPI-0004": "KPI domain hall code",
    "TERM-KPI-0005": "Listed data products count",
    "TERM-KPI-0006": "Output ports under validated ODCS contract share",
    "TERM-KPI-0007": "Contracts passing tests in past seven days share",
    "TERM-KPI-0008": "Certified active products share",
    "TERM-KPI-0009": "Weekly SLA runs met share",
    "TERM-KPI-0010": "Cross-BU reused active products share",
    "TERM-KPI-0011": "Weekly zero-result searches count",
    "TERM-KPI-0012": "Median access request approval time in days",
}

PROP_TERMS = {
    "notification_id": ("TERM-CLM-0012", "BU-A-CLM-0042"),
    "policy_id": ("TERM-POL-0001", "BU-A-POL-0014"),
    "notification_timestamp": ("TERM-CLM-0015", "BU-A-CLM-0045"),
    "notification_date": ("TERM-CLM-0016", "BU-A-CLM-0046"),
    "incident_date": ("TERM-CLM-0018", "BU-A-CLM-0048"),
    "channel": ("TERM-CLM-0021", "BU-A-CLM-0051"),
    "line_of_business": ("TERM-PRD-0004", "BU-A-PRD-0010"),
    "lead_time_hours": ("TERM-CLM-0024", "BU-A-CLM-0054"),
    "notification_count": ("TERM-CLM-0030", "BU-A-CLM-0060"),
    "median_lead_time_hours": ("TERM-CLM-0031", "BU-A-CLM-0061"),
    "share_digital_channel": ("TERM-CLM-0032", "BU-A-CLM-0062"),
    "request_id": ("TERM-SVC-0001", "BU-A-SVC-0011"),
    "input": ("TERM-SVC-0002", "BU-A-SVC-0012"),
    "result": ("TERM-SVC-0003", "BU-A-SVC-0013"),
    "file_path": ("TERM-DOC-0001", "BU-A-DOC-0011"),
    "content_type": ("TERM-DOC-0002", "BU-A-DOC-0012"),
    "uploaded_at": ("TERM-DOC-0003", "BU-A-DOC-0013"),
    "record_id": ("TERM-001", None),
    "reporting_date": ("TERM-002", None),
    "bu_code": ("TERM-003", None),
}


def term_entry(term_id):
    version = "v3" if term_id == "TERM-CLM-0012" else "v1"
    return {
        "type": "glossary",
        "url": f"glossary://term/{term_id}/{version}",
        "description": GLOSSARY_TERMS.get(term_id, term_id),
    }


def short_contract(cid, name, owner, metric=False):
    api_version = "v3.2.0"
    properties = [
        {"name": "channel" if metric else "record_id", "logicalType": "string", "description": "Reporting channel." if metric else "Unique record identifier.", "required": True, "classification": "internal", "authoritativeDefinitions": [term_entry("TERM-CLM-0021" if metric else "TERM-001")]},
        {"name": "notification_count" if metric else "reporting_date", "logicalType": "number" if metric else "date", "description": "Notification count." if metric else "Reporting date.", "required": True, "classification": "internal", "authoritativeDefinitions": [term_entry("TERM-CLM-0030" if metric else "TERM-002")]},
        {"name": "bu_code", "logicalType": "string", "description": "Contributing BU.", "classification": "internal", "authoritativeDefinitions": [term_entry("TERM-003")]},
    ]
    if metric:
        for prop, semantic, logic in zip(properties, ["dimension", "measure", "dimension"], ["channel", "COUNT(*)", "bu_code"]):
            prop.update(semanticType=semantic, transformLogic=logic)
    contract = {
        "apiVersion": api_version,
        "kind": "DataContract",
        "id": cid,
        "name": name,
        "version": "1.0.0",
        "status": "active",
        "owner_group": owner,
        "schema": [{"name": "data", "properties": properties}],
        "quality": [{"id": "completeness", "dimension": "completeness", "description": "Required fields present.", "type": "library", "metric": "nullValues", "mustBe": 0}],
        "slaProperties": [{"property": "freshness", "value": 24, "unit": "hours"}],
        "ci": {"status": "passed", "checked_at": "2026-11-30 06:12 UTC"},
        "terms_of_use": "Use for approved insurance analysis within authorised reader groups.",
    }
    if metric:
        contract["preview"] = [{"channel": label, "notification_count": count} for label, count in [("Digital", 1840), ("Broker", 1220), ("Contact centre", 860), ("Other", 280)]]
    return contract


def make_draft(template, contracts, pid, name, hall, aisle, bu_id, owner_group, steward_group, channel, port_id, port_name, incomplete=False):
    bu_slug = bu_id.lower().replace("-", "_")
    product = copy.deepcopy(template)
    product.update(
        id=pid,
        name=name,
        version="0.9.0" if incomplete else "1.0.0",
        status="draft",
        type="aggregate",
        domain=hall,
        aisle=aisle,
        tenant=bu_id,
        publication="local",
        visibility="bu",
        owner_kind="bu",
        registry_entry=False,
        catalog=f"{bu_slug}_local",
        certification="none",
        inputPorts=[],
        open_prs=[],
        request_destination=True,
        promotion_stage="Local",
    )
    product["description"] = {
        "purpose": f"Draft specification for {name.lower()} in {bu_id.replace('-', ' ')}.",
        "usage": "Internal owner-group review before publication.",
        "limitations": "Unpublished draft; visible only to the owner group.",
    }
    product["team"] = {"owner_group": owner_group, "steward_group": steward_group, "platform_owner": "platform_operations"}
    product["support"] = {"channel": channel}
    product["browse_groups"] = [owner_group]
    product["health"] = {"freshness_hours": 3.0, "completeness_pct": 98.2, "sla": "met", "dq_score": None if incomplete else 94, "maturity_score": 61 if incomplete else 88}
    product["use"] = {"reader_groups_by_bu": {bu_id: 1}, "queries_30d": 40, "cross_bu_reads_30d": 0, "cost_eur_month": 9.5, "use_cases": ["Use case A"]}
    product["releases"] = [{"version": product["version"], "date": "2026-11-29", "class": "minor", "notice": "Draft created for owner review."}]
    product["quality_history"] = [{"date": f"2026-11-{day:02}", "passed": not incomplete or day != 30} for day in range(27, 31)]
    cid = f"{pid}-{port_id}"
    contract = short_contract(cid, port_name, owner_group)
    contract["version"] = product["version"]
    contract["status"] = "draft"
    if incomplete:
        contract["schema"][0]["properties"][0]["description"] = ""
        contract["schema"][0]["properties"][1]["authoritativeDefinitions"] = []
        contract["quality"] = []
        contract["ci"] = {"status": "failed", "checked_at": "2026-11-30 06:12 UTC"}
    contracts[cid] = contract
    product["outputPorts"] = [{
        "id": port_id,
        "name": port_name,
        "kind": "table",
        "version": product["version"],
        "contractId": cid,
        "securable": f"{product['catalog']}.{pid}.{port_id}",
        "inputContracts": [],
        "share_regions": [],
        "suffix": "p1",
    }]
    return product


def full_quality_rules(table_name, is_kpi=False):
    if table_name == "marketplace_kpis":
        return [
            {"id": "accuracy", "dimension": "accuracy", "type": "sql", "description": "Listed product counts must be non-negative.", "query": "SELECT COUNT(*) FROM marketplace_kpis WHERE products_listed < 0", "mustBe": 0},
            {"id": "completeness", "dimension": "completeness", "type": "library", "metric": "nullValues", "mustBe": 0, "description": "Required KPI dimensions and measures must not be null."},
            {"id": "conformity", "dimension": "conformity", "type": "sql", "description": "Region codes must belong to approved marketplace regions.", "query": "SELECT COUNT(*) FROM marketplace_kpis WHERE region NOT IN ('EU West','APAC','GROUP')", "mustBe": 0},
            {"id": "consistency", "dimension": "consistency", "type": "sql", "description": "Share measures must stay between 0 and 100 percent.", "query": "SELECT COUNT(*) FROM marketplace_kpis WHERE certified_products < 0 OR certified_products > 100 OR reuse < 0 OR reuse > 100", "mustBe": 0},
            {"id": "coverage", "dimension": "coverage", "type": "library", "metric": "rowCount", "mustBeGreaterThan": 0, "description": "Weekly KPI snapshot must contain at least one row."},
            {"id": "timeliness", "dimension": "timeliness", "type": "sql", "description": "Latest KPI week must be within seven days.", "query": "SELECT DATEDIFF(CURRENT_DATE(), MAX(week)) FROM marketplace_kpis", "mustBeLessThan": 8},
            {"id": "uniqueness", "dimension": "uniqueness", "type": "library", "metric": "duplicateValues", "mustBe": 0, "description": "Week, BU and domain grain must be unique."},
        ]
    if is_kpi:
        return [
            {"id": "accuracy", "dimension": "accuracy", "type": "sql", "description": "Notification counts must be non-negative.", "query": f"SELECT COUNT(*) FROM {table_name} WHERE notification_count < 0", "mustBe": 0},
            {"id": "completeness", "dimension": "completeness", "type": "library", "metric": "nullValues", "mustBe": 0, "description": "Required KPI dimensions and measures must not be null."},
            {"id": "conformity", "dimension": "conformity", "type": "sql", "description": "Channel values must belong to the approved code list.", "query": f"SELECT COUNT(*) FROM {table_name} WHERE channel NOT IN ('Digital','Broker','Contact centre','Other')", "mustBe": 0},
            {"id": "consistency", "dimension": "consistency", "type": "sql", "description": "Digital channel share must be between 0 and 1.", "query": f"SELECT COUNT(*) FROM {table_name} WHERE share_digital_channel < 0 OR share_digital_channel > 1", "mustBe": 0},
            {"id": "coverage", "dimension": "coverage", "type": "library", "metric": "rowCount", "mustBeGreaterThan": 0, "description": "Daily KPI snapshot must contain at least one row."},
            {"id": "timeliness", "dimension": "timeliness", "type": "sql", "description": "Latest notification date must be within 1 day.", "query": f"SELECT DATEDIFF(CURRENT_DATE(), MAX(notification_date)) FROM {table_name}", "mustBeLessThan": 2},
            {"id": "uniqueness", "dimension": "uniqueness", "type": "library", "metric": "duplicateValues", "mustBe": 0, "description": "Dimension grain must be unique per snapshot."},
        ]
    if table_name == "notifications":
        return [
            {"id": "accuracy", "dimension": "accuracy", "type": "sql", "description": "Lead time hours must be non-negative across published notifications.", "query": "SELECT COUNT(*) FROM notifications WHERE lead_time_hours < 0", "mustBe": 0},
            {"id": "completeness", "dimension": "completeness", "type": "library", "metric": "nullValues", "mustBe": 0, "description": "Required identifier and timestamp columns must not be null."},
            {"id": "conformity", "dimension": "conformity", "type": "sql", "description": "Channel values must belong to the approved code list.", "query": "SELECT COUNT(*) FROM notifications WHERE channel NOT IN ('Digital','Broker','Contact centre','Other')", "mustBe": 0},
            {"id": "consistency", "dimension": "consistency", "type": "sql", "description": "Incident date must not be after notification date.", "query": "SELECT COUNT(*) FROM notifications WHERE incident_date > CAST(notification_timestamp AS DATE)", "mustBe": 0},
            {"id": "coverage", "dimension": "coverage", "type": "library", "metric": "rowCount", "mustBeGreaterThan": 0, "description": "Daily notification batch must contain at least one row."},
            {"id": "timeliness", "dimension": "timeliness", "type": "sql", "description": "Hours since latest notification timestamp must stay within SLA.", "query": "SELECT TIMESTAMPDIFF(HOUR, MAX(notification_timestamp), CURRENT_TIMESTAMP()) FROM notifications", "mustBeLessThan": 24},
            {"id": "uniqueness", "dimension": "uniqueness", "type": "library", "metric": "duplicateValues", "mustBe": 0, "description": "notification_id must be unique."},
        ]
    return [
        {"id": "accuracy", "dimension": "accuracy", "type": "library", "metric": "invalidValues", "mustBe": 0, "description": "Published values must pass schema validation."},
        {"id": "completeness", "dimension": "completeness", "type": "library", "metric": "nullValues", "mustBe": 0, "description": "Required fields must not be null."},
        {"id": "conformity", "dimension": "conformity", "type": "library", "metric": "invalidValues", "mustBe": 0, "description": "Values must conform to documented formats."},
        {"id": "consistency", "dimension": "consistency", "type": "library", "metric": "missingValues", "mustBe": 0, "description": "Cross-field references must remain consistent."},
        {"id": "coverage", "dimension": "coverage", "type": "library", "metric": "rowCount", "mustBeGreaterThan": 0, "description": "Published dataset must not be empty."},
        {"id": "timeliness", "dimension": "timeliness", "type": "library", "metric": "rowCount", "mustBeGreaterOrEqualTo": 1, "description": "Daily refresh must publish current records within SLA."},
        {"id": "uniqueness", "dimension": "uniqueness", "type": "library", "metric": "duplicateValues", "mustBe": 0, "description": "Primary identifiers must be unique."},
    ]


def databricks_server(securable_or_schema):
    parts = securable_or_schema.split(".")
    return {
        "server": "prod",
        "type": "databricks",
        "catalog": parts[0],
        "schema": parts[1],
        "environment": "prod",
    }


def build_odcs_contract(cid, raw, is_full, property_results, request_mode, server=None):
    api_version = raw["apiVersion"]
    is_kpi = any(prop.get("semanticType") for obj in raw["schema"] for prop in obj["properties"])
    schema_objs = []
    for s in raw["schema"]:
        table_name = s["name"]
        props = []
        for prop in s["properties"]:
            pname = prop["name"]
            new_prop = {
                "name": pname,
                "logicalType": prop["logicalType"],
                "description": prop.get("description", ""),
                "classification": prop.get("classification", "internal"),
            }
            p_res = property_results.get(pname, "no_rule")
            if p_res != "no_rule":
                new_prop["required"] = True
            # Authoritative definitions: distinct named terms on full contracts, valid type everywhere.
            raw_defs = prop.get("authoritativeDefinitions") or []
            if is_full and raw_defs:
                if pname in PROP_TERMS:
                    grp_id, bu_id = PROP_TERMS[pname]
                    defs = []
                    if any(d.get("url", "").startswith("glossary://term/TERM-") for d in raw_defs):
                        defs.append(term_entry(grp_id))
                    if bu_id and any("BU-" in d.get("url", "") for d in raw_defs):
                        defs.append(term_entry(bu_id))
                else:
                    defs = []
                    for d in raw_defs:
                        url = d.get("url", "")
                        tid = url.split("/term/")[1].split("/")[0] if "/term/" in url else "TERM-001"
                        defs.append(term_entry(tid))
                if defs:
                    new_prop["authoritativeDefinitions"] = defs
            elif raw_defs:
                defs = []
                for d in raw_defs:
                    url = d["url"].replace("TERM-CORE-", "TERM-")
                    tid = url.split("/term/")[1].split("/")[0] if "/term/" in url else "TERM-001"
                    if is_kpi and pname == "channel" and tid == "TERM-001":
                        tid = "TERM-CLM-0021"
                        url = f"glossary://term/{tid}/v1"
                    elif is_kpi and pname == "notification_count" and tid == "TERM-002":
                        tid = "TERM-CLM-0030"
                        url = f"glossary://term/{tid}/v1"
                    defs.append({
                        "type": "glossary",
                        "url": url,
                    })
                new_prop["authoritativeDefinitions"] = defs
            if is_kpi and prop.get("semanticType"):
                new_prop["semanticType"] = prop["semanticType"]
                logic = prop.get("transformLogic") or prop.get("expression")
                if logic:
                    new_prop["transformLogic"] = logic
            # Property-level quality rules on full contracts (valid ODCS library/sql rules).
            if is_full and raw.get("quality") and p_res != "no_rule":
                if table_name == "notifications" and pname == "incident_date":
                    new_prop["quality"] = [{
                        "dimension": "consistency",
                        "type": "sql",
                        "description": "Incident date must not be after notification date.",
                        "query": "SELECT COUNT(*) FROM notifications WHERE incident_date > CAST(notification_timestamp AS DATE)",
                        "mustBe": 0,
                    }]
                elif table_name == "notifications" and pname == "lead_time_hours":
                    new_prop["quality"] = [{
                        "dimension": "accuracy",
                        "type": "sql",
                        "description": "Lead time hours must be non-negative.",
                        "query": "SELECT COUNT(*) FROM notifications WHERE lead_time_hours < 0",
                        "mustBe": 0,
                    }]
                else:
                    new_prop["quality"] = [{
                        "dimension": "completeness",
                        "type": "library",
                        "metric": "nullValues",
                        "mustBe": 0,
                        "description": f"{pname} must not be null.",
                    }]
            props.append(new_prop)

        schema_obj = {"name": table_name, "properties": props}
        if s.get("physicalName"):
            schema_obj["physicalName"] = s["physicalName"]
        if s.get("physicalType"):
            schema_obj["physicalType"] = s["physicalType"]
        if s.get("description"):
            schema_obj["description"] = s["description"]
        if raw.get("quality"):
            if is_full:
                schema_obj["quality"] = full_quality_rules(table_name, is_kpi=is_kpi)
            else:
                schema_obj["quality"] = [{
                    "id": "completeness",
                    "dimension": "completeness",
                    "description": "Required fields present.",
                    "type": "library",
                    "metric": "nullValues",
                    "mustBe": 0,
                }]
        schema_objs.append(schema_obj)

    # Terms of use moved into standard ODCS description.usage / description.limitations.
    raw_terms = raw.get("terms_of_use") or "Approved internal use."
    if "Keep restricted attributes" in raw_terms:
        usage, limitations = raw_terms.split(" Keep restricted attributes", 1)
        desc = {"usage": usage.strip(), "limitations": "Keep restricted attributes" + limitations}
    else:
        desc = {"usage": raw_terms}

    sla_props = []
    for item in raw.get("slaProperties") or []:
        sla_entry = {"property": item["property"], "value": item["value"]}
        if item.get("unit"):
            sla_entry["unit"] = item["unit"]
        sla_props.append(sla_entry)

    assert server is not None, f"Missing server for contract {cid}"
    doc = {
        "apiVersion": api_version,
        "kind": "DataContract",
        "id": cid,
        "version": raw["version"],
        "status": raw["status"],
        "name": raw["name"],
        "description": desc,
        "team": {"name": raw["owner_group"]},
        "servers": [server],
        "schema": schema_objs,
    }
    if sla_props or not is_full:
        doc["slaProperties"] = sla_props

    # Derive quality_results and ci.status consistently from property_results (review 7.3).
    rules = [r for s in schema_objs for r in (s.get("quality") or [])]
    failing_props = {name for name, res in property_results.items() if res == "fail"}
    quality_results = {}
    if rules:
        for rule in rules:
            dim = rule["dimension"]
            if cid == "motor_claims_notification-notifications" and dim in {"accuracy", "consistency"}:
                quality_results[dim] = "failed"
            elif cid == "claims_notification_group-notifications" and dim == "consistency":
                quality_results[dim] = "failed"
            else:
                quality_results[dim] = "passed"
        if failing_props and "failed" not in quality_results.values():
            quality_results[rules[0]["dimension"]] = "failed"
    has_rule_fail = "failed" in quality_results.values()
    ci_failed = bool(failing_props) or has_rule_fail or (raw["status"] == "draft" and not rules)
    checked_at = raw.get("ci", {}).get("checked_at", "2026-11-30")
    ci_info = {"status": "failed" if ci_failed else "passed", "checked_at": checked_at}
    if raw.get("ci", {}).get("runner"):
        ci_info["runner"] = raw["ci"]["runner"]
    if raw.get("ci", {}).get("server"):
        ci_info["server"] = raw["ci"]["server"]
    registry = {
        "ci": ci_info,
        "property_results": property_results,
        "quality_results": quality_results,
        "request_mode": request_mode,
    }
    if "preview" in raw:
        registry["preview"] = raw["preview"]
    return {"doc": doc, "registry": registry}


def build_odps_product(raw, contracts):
    team_members = []
    steward = (raw["team"].get("steward_group") or "").strip()
    if steward:
        team_members.append({"username": steward, "role": "steward"})
    platform_owner = (raw["team"].get("platform_owner") or "").strip()
    if platform_owner:
        team_members.append({"username": platform_owner, "role": "platformOwner"})
    team = {"name": raw["team"]["owner_group"], "members": team_members}

    channel = (raw.get("support", {}).get("channel") or "").strip()
    support = [{
        "channel": channel,
        "url": f"https://chat.example/channels/{channel.lstrip('#')}",
        "tool": "teams",
        "scope": "interactive",
    }] if channel else []

    input_ports = [
        {"name": ip["name"], "version": ip["version"], "contractId": ip["contractId"]}
        for ip in raw.get("inputPorts") or []
    ]

    platform = raw.get("platform", "databricks")
    registration = raw.get("registration", "native")
    is_external = registration == "external"

    cls_rank = {"public": 0, "internal": 1, "confidential": 2, "restricted": 3}
    output_ports = []
    for port in raw["outputPorts"]:
        port_platform = port.get("platform", platform)
        port_location = port.get("location") or port.get("securable", "")
        contract_doc = contracts[port["contractId"]]["doc"]
        highest_cls = max(
            (prop.get("classification", "internal") for schema in contract_doc["schema"] for prop in schema["properties"]),
            key=lambda c: cls_rank.get(c, 1),
            default="internal",
        )
        outbound_allowed = port["outbound_allowed"] if "outbound_allowed" in port else (highest_cls not in {"confidential", "restricted"})
        cprops = [
            {"property": "portKind", "value": port["kind"], "vendor": VENDOR},
            {"property": "platform", "value": port_platform, "vendor": VENDOR},
            {"property": "location", "value": port_location, "vendor": VENDOR},
        ]
        if not is_external and port.get("securable"):
            cprops.append({"property": "securable", "value": port["securable"], "vendor": VENDOR})
        cprops.extend([
            {"property": "suffix", "value": port["suffix"], "vendor": VENDOR},
            {"property": "requestMode", "value": port["request_mode"], "vendor": VENDOR},
            {"property": "outboundAllowed", "value": bool(outbound_allowed), "vendor": VENDOR},
        ])
        if port.get("share_regions"):
            cprops.append({"property": "shareRegions", "value": port["share_regions"], "vendor": VENDOR})
        if port.get("request_url"):
            cprops.append({"property": "requestUrl", "value": port["request_url"], "vendor": VENDOR})
        if port.get("request_note"):
            cprops.append({"property": "requestNote", "value": port["request_note"], "vendor": VENDOR})
        op = {
            "id": port["id"],
            "name": port["name"],
            "type": PORT_TYPE_MAP[port["kind"]],
            "version": port["version"],
            "contractId": port["contractId"],
            "customProperties": cprops,
        }
        in_contracts = port.get("inputContracts") or []
        if in_contracts:
            op["inputContracts"] = [
                {"id": cid, "version": contracts[cid]["doc"]["version"]}
                for cid in in_contracts
            ]
        output_ports.append(op)

    spec = {
        "apiVersion": "v1.1.0",
        "kind": "DataProduct",
        "id": raw["id"],
        "name": raw["name"],
        "version": raw["version"],
        "status": raw["status"],
        "type": raw["type"],
        "domain": raw["domain"],
        "tenant": raw["tenant"],
        "description": raw["description"],
        "team": team,
        "support": support,
        "outputPorts": output_ports,
    }
    if input_ports:
        spec["inputPorts"] = input_ports
    spec_cprops = [{"property": "runAs", "value": raw.get("run_as") or f"sp_{raw['id']}", "vendor": VENDOR}]
    if raw["status"] == "deprecated":
        spec["deprecated"] = True
        if raw.get("sunset_date"):
            spec_cprops.append({"property": "sunsetDate", "value": raw["sunset_date"], "vendor": VENDOR})
        if raw.get("replacement_product"):
            spec_cprops.append({"property": "replacementProduct", "value": raw["replacement_product"], "vendor": VENDOR})
    spec["customProperties"] = spec_cprops

    # Ensure latest quality_history entry agrees with port CI outcomes.
    history = copy.deepcopy(raw["quality_history"])
    if history:
        all_ports_passed = all(contracts[op["contractId"]]["registry"]["ci"]["status"] == "passed" for op in output_ports)
        history[-1]["passed"] = all_ports_passed

    registry = {
        "aisle": raw["aisle"],
        "stand": raw["stand"],
        "publication": raw["publication"],
        "owner_kind": raw["owner_kind"],
        "registry_entry": raw["registry_entry"],
        "platform": platform,
        "registration": registration,
        "certification": raw["certification"],
        "visibility": raw["visibility"],
        "health": raw["health"],
        "use": raw["use"],
        "stars": raw["stars"],
        "releases": raw["releases"],
        "request_destination": raw["request_destination"],
        "promotion_stage": raw["promotion_stage"],
        "quality_history": history,
    }
    if is_external:
        registry["listing_groups"] = raw["listing_groups"]
        if raw.get("use_source"):
            registry["use_source"] = raw["use_source"]
    else:
        registry["catalog"] = raw["catalog"]
        registry["browse_groups"] = raw["browse_groups"]
    if raw.get("open_prs"):
        registry["open_prs"] = raw["open_prs"]
    if raw.get("restricted_groups"):
        registry["restricted_groups"] = raw["restricted_groups"]
    if raw.get("build"):
        registry["build"] = raw["build"]
    if raw.get("parts"):
        registry["parts"] = raw["parts"]
    if raw.get("sunset_date"):
        registry["sunset_date"] = raw["sunset_date"]
    if raw.get("replacement_product"):
        registry["replacement_product"] = raw["replacement_product"]

    return {"spec": spec, "registry": registry}


def build_marketplace_kpis_product(template, contracts, lineage_edges):
    """Build the global Enabling product 'Marketplace KPIs' with ODCS v3.2.0 metric view and history table."""
    pid = "marketplace_kpis"
    owner_group = "group_data_office"
    input_refs = [
        ("claims_notification_group", "claims_notification_group-notifications"),
        ("technology_harmonized_group", "technology_harmonized_group-data"),
        ("contracts_harmonized_group", "contracts_harmonized_group-data"),
    ]
    input_ports = [{"name": name, "version": "1.0.0", "contractId": cid} for name, cid in input_refs]
    for src_id, _ in input_refs:
        lineage_edges.append({"from": src_id, "to": pid, "level": "product", "declared": True, "observed": True, "reads_30d": 1240})

    mv_cid = f"{pid}-marketplace_kpis"
    mv_props = [
        {"name": "week", "logicalType": "date", "description": "ISO Monday starting the reporting week.", "required": True, "classification": "internal", "semanticType": "dimension", "transformLogic": "week", "authoritativeDefinitions": [term_entry("TERM-KPI-0001")]},
        {"name": "bu", "logicalType": "string", "description": "Business unit code or GROUP.", "required": True, "classification": "internal", "semanticType": "dimension", "transformLogic": "bu", "authoritativeDefinitions": [term_entry("TERM-KPI-0002")]},
        {"name": "region", "logicalType": "string", "description": "Operating region (EU West or APAC).", "required": True, "classification": "internal", "semanticType": "dimension", "transformLogic": "region", "authoritativeDefinitions": [term_entry("TERM-KPI-0003")]},
        {"name": "domain", "logicalType": "string", "description": "Domain hall code (A1-E2).", "required": True, "classification": "internal", "semanticType": "dimension", "transformLogic": "domain", "authoritativeDefinitions": [term_entry("TERM-KPI-0004")]},
        {"name": "products_listed", "logicalType": "number", "description": "Local products, global domain products and BU registry entries.", "required": True, "classification": "internal", "semanticType": "measure", "transformLogic": "COUNT(DISTINCT product_id)", "authoritativeDefinitions": [term_entry("TERM-KPI-0005")]},
        {"name": "ports_under_contract", "logicalType": "number", "description": "Share of output ports whose ODCS contract validates.", "required": True, "classification": "internal", "semanticType": "measure", "transformLogic": "100.0 * SUM(CASE WHEN contract_valid THEN 1 ELSE 0 END) / COUNT(port_id)", "authoritativeDefinitions": [term_entry("TERM-KPI-0006")]},
        {"name": "contract_tests_passing", "logicalType": "number", "description": "Share of contracts whose last test in the past seven days passed.", "required": True, "classification": "internal", "semanticType": "measure", "transformLogic": "100.0 * SUM(CASE WHEN ci_passed_7d THEN 1 ELSE 0 END) / COUNT(contract_id)", "authoritativeDefinitions": [term_entry("TERM-KPI-0007")]},
        {"name": "certified_products", "logicalType": "number", "description": "Share of active products with a certification.", "required": True, "classification": "internal", "semanticType": "measure", "transformLogic": "100.0 * SUM(CASE WHEN certification != 'none' THEN 1 ELSE 0 END) / COUNT(active_product_id)", "authoritativeDefinitions": [term_entry("TERM-KPI-0008")]},
        {"name": "sla_met", "logicalType": "number", "description": "Share of SLA runs met in the week.", "required": True, "classification": "internal", "semanticType": "measure", "transformLogic": "100.0 * SUM(sla_runs_met) / SUM(sla_runs_total)", "authoritativeDefinitions": [term_entry("TERM-KPI-0009")]},
        {"name": "reuse", "logicalType": "number", "description": "Share of active products read by reader groups from two or more BUs.", "required": True, "classification": "internal", "semanticType": "measure", "transformLogic": "100.0 * SUM(CASE WHEN reader_bu_count >= 2 THEN 1 ELSE 0 END) / COUNT(active_product_id)", "authoritativeDefinitions": [term_entry("TERM-KPI-0010")]},
        {"name": "searches_without_result", "logicalType": "number", "description": "Count of zero-result searches per week from the app's search log.", "required": True, "classification": "internal", "semanticType": "measure", "transformLogic": "SUM(zero_result_searches)", "authoritativeDefinitions": [term_entry("TERM-KPI-0011")]},
        {"name": "time_to_access", "logicalType": "number", "description": "Median days from request to approval. Needs the access management system data; sample values.", "required": True, "classification": "internal", "semanticType": "measure", "transformLogic": "PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY approval_days)", "authoritativeDefinitions": [term_entry("TERM-KPI-0012")]},
    ]
    contracts[mv_cid] = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": mv_cid,
        "name": "Marketplace KPIs",
        "version": "1.0.0",
        "status": "active",
        "owner_group": owner_group,
        "schema": [{"name": "marketplace_kpis", "properties": mv_props}],
        "quality": [{"id": "completeness", "dimension": "completeness", "description": "Required KPI fields present.", "type": "library", "metric": "nullValues", "mustBe": 0}],
        "slaProperties": [{"property": "freshness", "value": 24, "unit": "hours"}],
        "ci": {"status": "passed", "checked_at": "2026-11-30 06:15 UTC"},
        "terms_of_use": "Use for Group Data Office and BU marketplace governance reporting.",
        "preview": [
            {"region": "EU West", "products_listed": 572},
            {"region": "APAC", "products_listed": 106},
            {"region": "Group", "products_listed": 46},
        ],
    }

    hist_cid = f"{pid}-kpi_history"
    hist_props = [
        {"name": "week", "logicalType": "date", "description": "ISO Monday starting the reporting week.", "required": True, "classification": "internal", "authoritativeDefinitions": [term_entry("TERM-KPI-0001")]},
        {"name": "bu", "logicalType": "string", "description": "Business unit code or GROUP.", "required": True, "classification": "internal", "authoritativeDefinitions": [term_entry("TERM-KPI-0002")]},
        {"name": "region", "logicalType": "string", "description": "Operating region.", "required": True, "classification": "internal", "authoritativeDefinitions": [term_entry("TERM-KPI-0003")]},
        {"name": "domain", "logicalType": "string", "description": "Domain hall code.", "required": True, "classification": "internal", "authoritativeDefinitions": [term_entry("TERM-KPI-0004")]},
        {"name": "kpi_id", "logicalType": "string", "description": "Stable KPI identifier.", "required": True, "classification": "internal", "authoritativeDefinitions": [term_entry("TERM-KPI-0005")]},
        {"name": "kpi_value", "logicalType": "number", "description": "Measured KPI value for the reporting grain.", "required": True, "classification": "internal", "authoritativeDefinitions": [term_entry("TERM-KPI-0006")]},
    ]
    contracts[hist_cid] = {
        "apiVersion": "v3.2.0",
        "kind": "DataContract",
        "id": hist_cid,
        "name": "KPI history",
        "version": "1.0.0",
        "status": "active",
        "owner_group": owner_group,
        "schema": [{"name": "kpi_history", "properties": hist_props}],
        "quality": [{"id": "completeness", "dimension": "completeness", "description": "Required history fields present.", "type": "library", "metric": "nullValues", "mustBe": 0}],
        "slaProperties": [{"property": "freshness", "value": 24, "unit": "hours"}],
        "ci": {"status": "passed", "checked_at": "2026-11-30 06:15 UTC"},
        "terms_of_use": "Use for weekly marketplace KPI trend and audit reporting.",
    }

    product = copy.deepcopy(template)
    product.update(
        id=pid,
        name="Marketplace KPIs",
        version="1.0.0",
        status="active",
        type="aggregate",
        domain="E2",
        aisle=0,
        tenant="GROUP",
        publication="global",
        owner_kind="domain",
        registry_entry=False,
        catalog="global_it",
        browse_groups=["all_account_users"],
        certification="gold",
        inputPorts=input_ports,
        outputPorts=[
            {
                "id": "marketplace_kpis",
                "name": "Marketplace KPIs",
                "kind": "metric_view",
                "version": "1.0.0",
                "contractId": mv_cid,
                "securable": f"global_it.{pid}.marketplace_kpis",
                "inputContracts": [cid for _, cid in input_refs],
                "share_regions": [],
                "suffix": "k1",
            },
            {
                "id": "kpi_history",
                "name": "KPI history",
                "kind": "table",
                "version": "1.0.0",
                "contractId": hist_cid,
                "securable": f"global_it.{pid}.kpi_history",
                "inputContracts": [cid for _, cid in input_refs],
                "share_regions": [],
                "suffix": "p1",
            },
        ],
        open_prs=[],
        request_destination=True,
        promotion_stage="Global",
        build="domain_team",
    )
    product.pop("sunset_date", None)
    product.pop("replacement_product", None)
    product["description"] = {
        "purpose": "Weekly marketplace adoption, quality, contract health and access KPIs across BUs, regions and domains.",
        "usage": "Group Data Office reporting and the Marketplace KPIs home screen. Definitions live in the output port contract.",
        "limitations": "Time to access uses sample values until access management approval timestamps are connected.",
    }
    product["team"] = {
        "owner_group": owner_group,
        "steward_group": "group_data_office_stewards",
        "platform_owner": "platform_operations",
    }
    product["support"] = {"channel": "#group-data-office"}
    product["health"] = {"freshness_hours": 1.2, "completeness_pct": 100.0, "sla": "met", "dq_score": 99, "maturity_score": 97}
    product["use"] = {
        "reader_groups_by_bu": {"BU-A": 2, "BU-B": 2, "BU-C": 2, "BU-D": 1, "BU-F": 1},
        "queries_30d": 4120,
        "cross_bu_reads_30d": 2980,
        "cost_eur_month": 14.2,
        "use_cases": ["Use case A", "Grow"],
    }
    product["releases"] = [{"version": "1.0.0", "date": "2026-11-30", "class": "major", "notice": "Published Marketplace KPIs metric view and weekly history table."}]
    product["quality_history"] = [{"date": f"2026-11-{day:02}", "passed": True} for day in range(27, 31)]
    return product


def add_weekly_usage(products):
    """Attach deterministic 12-week weekly_queries and requests_30d to every non-draft product."""
    overrides = {
        "motor_claims_notification": ([5820, 6010, 6190, 6140, 6380, 6510, 6460, 6690, 6820, 6940, 7110, 7240], 14),
        "marketplace_kpis": ([710, 760, 810, 845, 890, 920, 960, 985, 1020, 1055, 1090, 1140], 9),
    }
    for product in products:
        if product["status"] == "draft":
            continue
        pid = product["id"]
        if pid in overrides:
            weekly, reqs = overrides[pid]
            product["use"]["weekly_queries"] = weekly
            product["use"]["requests_30d"] = reqs
            continue
        h = sum((i + 1) * ord(ch) for i, ch in enumerate(pid))
        base = max(12, round(product["use"].get("queries_30d", 100) / 4.2))
        drift = ((h % 9) - 2) * 0.014
        weekly = []
        for w in range(12):
            wave = (((h + w * 13) % 11) - 5) * 0.015
            factor = max(0.35, 1.0 - drift * (11 - w) + wave)
            weekly.append(max(4, round(base * factor)))
        product["use"]["weekly_queries"] = weekly
        product["use"]["requests_30d"] = 1 + (h % 8) + (4 if product["publication"] == "global" else 0)


def _median(values):
    ordered = sorted(values)
    n = len(ordered)
    mid = n // 2
    return round(ordered[mid] if n % 2 else (ordered[mid - 1] + ordered[mid]) / 2.0, 1)


def _ramp_pct(cur, start_delta, seed_idx, clamp_max=100.0):
    """Build a 12-week deterministic percentage series ending at exact `cur`."""
    series = []
    for w in range(11):
        progress = w / 11.0
        wave = (((seed_idx * 7 + w * 5) % 9) - 4) * 0.18
        val = cur - start_delta * (1.0 - progress) + wave * (1.0 - progress * 0.6)
        series.append(round(max(0.0, min(clamp_max, val)), 1))
    series.append(round(cur, 1))
    return series


def build_kpis(data, normalized_products, normalized_contracts):
    """Compute the 8 weekly Marketplace KPIs across Group, regions and all 12 BUs."""
    bus = data["bus"]
    bu_ids = [bu["id"] for bu in bus]
    regions = []
    for bu in bus:
        if bu["region"] not in regions:
            regions.append(bu["region"])
    bus_by_region = {reg: [bu["id"] for bu in bus if bu["region"] == reg] for reg in regions}

    active_all = [p for p in normalized_products if p["spec"]["status"] == "active"]
    by_bu_all = {oid: [p for p in normalized_products if p["spec"]["tenant"] == oid] for oid in bu_ids}
    by_bu_active = {oid: [p for p in active_all if p["spec"]["tenant"] == oid] for oid in bu_ids}
    group_domain_count = sum(1 for p in normalized_products if p["spec"]["tenant"] == "GROUP")

    def pct(num, den):
        return round(100.0 * num / den, 1) if den else 0.0

    def port_ci_passed_7d(port):
        ci = normalized_contracts[port["contractId"]]["registry"]["ci"]
        return ci["status"] == "passed" and ci["checked_at"][:10] >= "2026-11-23"

    def weighted_region_series(bu_series, weights, exact_cur):
        result = {}
        for reg, r_bus in bus_by_region.items():
            total_w = sum(weights[oid] for oid in r_bus)
            series = [
                round(sum(bu_series[oid][w] * weights[oid] for oid in r_bus) / total_w, 1) if total_w else 0.0
                for w in range(11)
            ]
            series.append(round(exact_cur[reg], 1))
            result[reg] = series
        return result

    def weighted_group_series(bu_series, weights, exact_cur):
        total_w = sum(weights[oid] for oid in bu_ids)
        base_last = sum(bu_series[oid][11] * weights[oid] for oid in bu_ids) / total_w if total_w else exact_cur
        offset = exact_cur - base_last
        series = [
            round(max(0.0, min(100.0, (sum(bu_series[oid][w] * weights[oid] for oid in bu_ids) / total_w if total_w else 0.0) + offset * (0.85 + 0.15 * w / 11.0))), 1)
            for w in range(11)
        ]
        series.append(round(exact_cur, 1))
        return series

    # 1. Products listed
    listed_by_bu = {}
    for idx, oid in enumerate(bu_ids):
        cur = len(by_bu_all[oid])
        gain = 2 + (idx * 3) % 7
        series = [max(1, round(cur - gain * (11 - w) / 11.0)) for w in range(11)]
        series.append(cur)
        listed_by_bu[oid] = series
    domain_series = [max(1, round(group_domain_count - 5 * (11 - w) / 11.0)) for w in range(11)] + [group_domain_count]
    listed_group = [sum(listed_by_bu[oid][w] for oid in bu_ids) + domain_series[w] for w in range(12)]
    listed_by_region = {reg: [sum(listed_by_bu[oid][w] for oid in r_bus) for w in range(12)] for reg, r_bus in bus_by_region.items()}

    # 2. Ports under contract
    total_ports_all = sum(len(p["spec"]["outputPorts"]) for p in normalized_products)
    valid_ports_all = sum(1 for p in normalized_products for port in p["spec"]["outputPorts"] if port["contractId"] in normalized_contracts)
    ports_group_cur = pct(valid_ports_all, total_ports_all)
    port_weights = {oid: sum(len(p["spec"]["outputPorts"]) for p in by_bu_all[oid]) for oid in bu_ids}
    ports_by_bu = {}
    for idx, oid in enumerate(bu_ids):
        bu_ports = [port for p in by_bu_all[oid] for port in p["spec"]["outputPorts"]]
        cur = pct(sum(1 for port in bu_ports if port["contractId"] in normalized_contracts), len(bu_ports))
        gap = 3.2 + (idx % 5) * 1.1
        series = []
        for w in range(11):
            val = cur if w >= 9 else cur - gap * (9 - w) / 9.0
            series.append(round(max(85.0, min(100.0, val)), 1))
        series.append(cur)
        ports_by_bu[oid] = series
    ports_region_cur = {
        reg: pct(
            sum(1 for oid in r_bus for p in by_bu_all[oid] for port in p["spec"]["outputPorts"] if port["contractId"] in normalized_contracts),
            sum(port_weights[oid] for oid in r_bus),
        )
        for reg, r_bus in bus_by_region.items()
    }
    ports_group = weighted_group_series(ports_by_bu, port_weights, ports_group_cur)
    ports_by_region = weighted_region_series(ports_by_bu, port_weights, ports_region_cur)

    # 3. Contract tests passing (last 7 days)
    ci_ok_all = sum(1 for p in normalized_products for port in p["spec"]["outputPorts"] if port_ci_passed_7d(port))
    ci_group_cur = pct(ci_ok_all, total_ports_all)
    ci_by_bu = {}
    ci_deltas = [2.4, 1.8, -1.2, 2.1, 1.5, 3.0, -1.5, 2.6, 1.9, 1.4, 2.8, 1.2]
    for idx, oid in enumerate(bu_ids):
        bu_ports = [port for p in by_bu_all[oid] for port in p["spec"]["outputPorts"]]
        cur = pct(sum(1 for port in bu_ports if port_ci_passed_7d(port)), len(bu_ports))
        ci_by_bu[oid] = _ramp_pct(cur, ci_deltas[idx], idx + 11)
    ci_region_cur = {
        reg: pct(
            sum(1 for oid in r_bus for p in by_bu_all[oid] for port in p["spec"]["outputPorts"] if port_ci_passed_7d(port)),
            sum(port_weights[oid] for oid in r_bus),
        )
        for reg, r_bus in bus_by_region.items()
    }
    ci_group = weighted_group_series(ci_by_bu, port_weights, ci_group_cur)
    ci_by_region = weighted_region_series(ci_by_bu, port_weights, ci_region_cur)

    # 4. Certified products (active products with certification != none)
    cert_group_cur = pct(sum(1 for p in active_all if p["registry"]["certification"] != "none"), len(active_all))
    active_weights = {oid: len(by_bu_active[oid]) for oid in bu_ids}
    cert_deltas = [5.4, 4.1, 6.2, 3.3, -1.4, 4.8, 2.9, 5.1, -0.8, 6.5, 4.4, 3.7]
    cert_by_bu = {}
    for idx, oid in enumerate(bu_ids):
        cur = pct(sum(1 for p in by_bu_active[oid] if p["registry"]["certification"] != "none"), len(by_bu_active[oid]))
        cert_by_bu[oid] = _ramp_pct(cur, cert_deltas[idx], idx + 23)
    cert_region_cur = {
        reg: pct(
            sum(1 for oid in r_bus for p in by_bu_active[oid] if p["registry"]["certification"] != "none"),
            sum(active_weights[oid] for oid in r_bus),
        )
        for reg, r_bus in bus_by_region.items()
    }
    cert_group = weighted_group_series(cert_by_bu, active_weights, cert_group_cur)
    cert_by_region = weighted_region_series(cert_by_bu, active_weights, cert_region_cur)

    # 5. SLA met (quality_history runs met on active products)
    sla_runs_all = [r["passed"] for p in active_all for r in p["registry"]["quality_history"]]
    sla_group_cur = pct(sum(sla_runs_all), len(sla_runs_all))
    sla_weights = {oid: sum(len(p["registry"]["quality_history"]) for p in by_bu_active[oid]) for oid in bu_ids}
    sla_deltas = [1.8, -0.9, 1.4, 2.2, 0.7, 1.6, -1.3, 1.1, 0.9, 2.5, -1.1, 1.5]
    sla_by_bu = {}
    for idx, oid in enumerate(bu_ids):
        runs = [r["passed"] for p in by_bu_active[oid] for r in p["registry"]["quality_history"]]
        cur = pct(sum(runs), len(runs))
        sla_by_bu[oid] = _ramp_pct(cur, sla_deltas[idx], idx + 37)
    sla_region_cur = {
        reg: pct(
            sum(r["passed"] for oid in r_bus for p in by_bu_active[oid] for r in p["registry"]["quality_history"]),
            sum(sla_weights[oid] for oid in r_bus),
        )
        for reg, r_bus in bus_by_region.items()
    }
    sla_group = weighted_group_series(sla_by_bu, sla_weights, sla_group_cur)
    sla_by_region = weighted_region_series(sla_by_bu, sla_weights, sla_region_cur)

    # 6. Reuse (active products read by reader groups from 2+ BUs)
    reuse_group_cur = pct(sum(1 for p in active_all if len(p["registry"]["use"]["reader_groups_by_bu"]) >= 2), len(active_all))
    reuse_deltas = [2.2, 6.4, 3.8, 7.1, -1.5, 4.9, 5.5, 8.2, -1.1, 9.4, 6.0, 10.6]
    reuse_by_bu = {}
    for idx, oid in enumerate(bu_ids):
        cur = pct(sum(1 for p in by_bu_active[oid] if len(p["registry"]["use"]["reader_groups_by_bu"]) >= 2), len(by_bu_active[oid]))
        reuse_by_bu[oid] = _ramp_pct(cur, reuse_deltas[idx], idx + 51)
    reuse_region_cur = {
        reg: pct(
            sum(1 for oid in r_bus for p in by_bu_active[oid] if len(p["registry"]["use"]["reader_groups_by_bu"]) >= 2),
            sum(active_weights[oid] for oid in r_bus),
        )
        for reg, r_bus in bus_by_region.items()
    }
    reuse_group = weighted_group_series(reuse_by_bu, active_weights, reuse_group_cur)
    reuse_by_region = weighted_region_series(reuse_by_bu, active_weights, reuse_region_cur)

    # 7. Searches without a result (weekly count)
    search_bases = [48, 42, 39, 36, 31, 29, 27, 24, 21, 18, 16, 15]
    search_by_bu = {}
    for idx, oid in enumerate(bu_ids):
        cur = search_bases[idx]
        start_extra = 9 + (idx * 3) % 8
        series = [
            max(4, round(cur + start_extra * (11 - w) / 11.0 + (((idx * 5 + w * 7) % 5) - 2)))
            for w in range(11)
        ]
        series.append(cur)
        search_by_bu[oid] = series
    search_group = [sum(search_by_bu[oid][w] for oid in bu_ids) for w in range(12)]
    search_by_region = {reg: [sum(search_by_bu[oid][w] for oid in r_bus) for w in range(12)] for reg, r_bus in bus_by_region.items()}

    # 8. Time to access (median days, the access management system sample values)
    tta_cur = [2.4, 3.1, 2.8, 3.6, 4.2, 2.9, 3.8, 4.5, 3.3, 2.1, 4.9, 2.6]
    tta_deltas = [-0.9, -0.6, -0.8, 0.4, -0.5, -1.1, 0.5, -0.7, -0.4, -0.8, 0.3, -0.6]
    tta_by_bu = {}
    for idx, oid in enumerate(bu_ids):
        cur = tta_cur[idx]
        delta = tta_deltas[idx]
        series = [
            round(max(0.8, cur - delta * (11 - w) / 11.0 + (((idx * 3 + w * 5) % 5) - 2) * 0.08), 1)
            for w in range(11)
        ]
        series.append(cur)
        tta_by_bu[oid] = series
    tta_group = [_median([tta_by_bu[oid][w] for oid in bu_ids]) for w in range(12)]
    tta_by_region = {reg: [_median([tta_by_bu[oid][w] for oid in r_bus]) for w in range(12)] for reg, r_bus in bus_by_region.items()}

    return {
        "product_id": "marketplace_kpis",
        "port_id": "marketplace_kpis",
        "weeks": list(KPI_WEEKS),
        "items": [
            {
                "id": "products_listed",
                "name": "Products listed",
                "definition": "Local products, global domain products and BU registry entries.",
                "source": "Registry",
                "unit": "count",
                "group_series": listed_group,
                "by_region": listed_by_region,
                "by_bu": listed_by_bu,
            },
            {
                "id": "ports_under_contract",
                "name": "Ports under contract",
                "definition": "Share of output ports whose ODCS contract validates.",
                "source": "Git and CI",
                "unit": "pct",
                "group_series": ports_group,
                "by_region": ports_by_region,
                "by_bu": ports_by_bu,
            },
            {
                "id": "contract_tests_passing",
                "name": "Contract tests passing",
                "definition": "Share of contracts whose last test in the past seven days passed.",
                "source": "CI",
                "unit": "pct",
                "group_series": ci_group,
                "by_region": ci_by_region,
                "by_bu": ci_by_bu,
            },
            {
                "id": "certified_products",
                "name": "Certified products",
                "definition": "Share of active products with a certification.",
                "source": "Unity Catalog tags",
                "unit": "pct",
                "group_series": cert_group,
                "by_region": cert_by_region,
                "by_bu": cert_by_bu,
            },
            {
                "id": "sla_met",
                "name": "SLA met",
                "definition": "Share of SLA runs met in the week.",
                "source": "Quality and monitoring results",
                "unit": "pct",
                "group_series": sla_group,
                "by_region": sla_by_region,
                "by_bu": sla_by_bu,
            },
            {
                "id": "reuse",
                "name": "Reuse",
                "definition": "Share of active products read by reader groups from two or more BUs.",
                "source": "Grants and audit",
                "unit": "pct",
                "group_series": reuse_group,
                "by_region": reuse_by_region,
                "by_bu": reuse_by_bu,
            },
            {
                "id": "searches_without_result",
                "name": "Searches without a result",
                "definition": "Count per week.",
                "source": "The app's search log",
                "unit": "count",
                "group_series": search_group,
                "by_region": search_by_region,
                "by_bu": search_by_bu,
            },
            {
                "id": "time_to_access",
                "name": "Time to access",
                "definition": "Median days from request to approval.",
                "source": "Access management",
                "unit": "days",
                "note": "Needs the access management system data. Sample values.",
                "group_series": tta_group,
                "by_region": tta_by_region,
                "by_bu": tta_by_bu,
            },
        ],
    }


def add_repository_context(data):
    """Attach Git provenance and the CI checks against group-owned part contracts."""
    repositories = {repo["bu"]: repo for repo in data["repositories"]}
    for repo in repositories.values():
        repo["head_commit"] = hashlib.sha1(f"{repo['id']}@2026-11-30".encode()).hexdigest()[:7]

    def source(bu, path):
        repo = repositories[bu]
        return {"repository": repo["id"], "path": path, "commit": repo["head_commit"]}

    catalogs = {domain["hall"]: catalog for domain, catalog in zip(data["domains"], CATALOGS)}
    products = {p["spec"]["id"]: p for p in data["products"]}
    examples = {(example["product"], example["bu"]): example for example in data.pop("part_contract_examples")}
    for pid, product in products.items():
        spec, registry = product["spec"], product["registry"]
        prefix = f"domains/{catalogs[spec['domain']]}/" if registry["owner_kind"] == "domain" else ""
        directory = f"{prefix}products/{pid}"
        registry["source"] = source(spec["tenant"], f"{directory}/odps.yaml")
        for port in spec["outputPorts"]:
            data["contracts"][port["contractId"]]["registry"]["source"] = source(spec["tenant"], f"{directory}/contracts/{port['id']}.odcs.yaml")

        for part in registry.get("parts", []):
            contract = data["contracts"][part["contract_id"]]
            example = examples.get((pid, part["bu"]), {})
            current = example.get("current_version", "1.0.0")
            implemented = example.get("implemented_version", current)
            group_id = f"global_{part['contract_id']}"
            part["group_contract_id"] = group_id
            group_doc = copy.deepcopy(contract["doc"])
            group_doc.update(id=group_id, name=f"{spec['name']}: {part['bu']} part requirements", version=current)
            group_doc["team"]["name"] = spec["team"]["name"]
            group_registry = copy.deepcopy(contract["registry"])
            group_registry["source"] = source("GROUP", f"{directory}/parts/{part['bu'].lower()}.odcs.yaml")
            if implemented != current:
                previous = copy.deepcopy(group_doc)
                previous["version"] = implemented
                previous_source = dict(group_registry["source"], commit=hashlib.sha1(f"{group_id}@{implemented}".encode()).hexdigest()[:7])
                group_registry["previous_versions"] = [{"doc": previous, "source": previous_source}]
            data["contracts"][group_id] = {"doc": group_doc, "registry": group_registry}

            producer = products[part["source_product"]]["spec"]
            contract["doc"]["team"]["name"] = producer["team"]["name"]
            contract["doc"].setdefault("customProperties", []).append({"property": "implementsContract", "value": f"{group_id}@{implemented}"})
            contract["registry"]["source"] = source(part["bu"], f"products/{producer['id']}/contracts/{pid}-part.odcs.yaml")
            result = {
                "status": "due" if implemented != current else "conforms",
                "checked_at": "2026-11-30 06:12 UTC",
                "runner": "datacontract breaking",
            }
            missing = example.get("missing_required_column")
            if missing:
                required = next((prop for schema in group_doc["schema"] for prop in schema["properties"] if prop["name"] == missing), None)
                if required is None:
                    required = {"name": missing, "logicalType": "string", "description": label(missing) + ".", "classification": "internal", "authoritativeDefinitions": [term_entry("TERM-CORE-001")]}
                    group_doc["schema"][0]["properties"].append(required)
                    group_registry["property_results"][missing] = "no_rule"
                required["required"] = True
                for schema in contract["doc"]["schema"]:
                    schema["properties"] = [prop for prop in schema["properties"] if prop["name"] != missing]
                contract["registry"]["property_results"].pop(missing, None)
                result.update(status="fails", reason=f"Missing required column {missing}")
            contract["registry"]["conformance"] = result
            if result["status"] != "conforms":
                bu_name = part["bu"].replace("-", " ")
                summary = (
                    f"Update {bu_name} part of {spec['name']} to {group_id}@{current} (implements {implemented})"
                    if result["status"] == "due" else
                    f"Fix {bu_name} part of {spec['name']}: {result['reason']}; rerun CI conformance"
                )
                data["tasks"].append({
                    "id": f"task-conformance-{part['contract_id']}",
                    "kind": "bu_part", "bu": part["bu"],
                    "group": part["bu"].lower().replace("-", "_") + "_users",
                    "product": pid, "contract_id": part["contract_id"],
                    "conformance": result["status"], "summary": summary,
                    "due": f"Due · current {current}" if result["status"] == "due" else "CI conformance failed",
                    "tab": "Parts", "link_label": "Update part contract" if result["status"] == "due" else "Fix part contract",
                })
    assert all("source" in contract["registry"] for contract in data["contracts"].values()), "Every contract needs Git provenance"


def build_data():
    data = json.loads(SEED.read_text())
    data["meta"]["user"]["role"] = "Product owner, BU A"
    data["meta"]["user"]["groups"] = ["bu_a_users", "bu_c_users", "bu_a_claims_notification_owners"]
    data["glossary_terms"] = dict(GLOSSARY_TERMS)
    products, contracts = data["products"], data["contracts"]
    important = {"motor_claims_notification", "policy_master", "customer_contact_events", "broker_portfolio", "claims_fraud_scoring", "claims_reserving_inputs", "customer_360_marketing", "legal_matter_aggregates", "claims_intake_events", "partner_onboarding"}
    registry = set(important)
    # Give every BU a registry presence, then favour the busy claims hall.
    for bu in data["bus"]:
        registry.add(next(p["id"] for p in products if p["tenant"] == bu["id"]))
    candidates = sorted(products, key=lambda p: (p["domain"] != "C1", p["id"]))
    for product in candidates:
        if len(registry) == 30:
            break
        registry.add(product["id"])
    empty = {("E1", 3), ("D2", 1), ("A2", 3)}
    for product in products:
        bu = product["tenant"].lower().replace("-", "_")
        product["owner_kind"] = "bu"
        product["registry_entry"] = product["id"] in registry
        product["publication"] = "global" if product["registry_entry"] else "local"
        if product["registry_entry"] and product["status"] == "draft":
            product["status"] = "active"
        if product["id"] == "legal_matter_aggregates":
            product["use"]["reader_groups_by_bu"].pop("BU-A", None)
        if product["id"] == "purchase_commitments":
            product["sunset_date"] = "2026-12-28"
        if product["id"] in REPLACEMENTS:
            product["replacement_product"] = REPLACEMENTS[product["id"]]
        if product["id"] != "motor_claims_notification":
            product["quality_history"] = [{"date": run["date"], "passed": run["passed"]} for run in product["quality_history"]]
        else:
            product["quality_history"] = [{"date": run["date"], "passed": run["passed"]} for run in product["quality_history"]]
        product["browse_groups"] = ["all_account_users"] if product["registry_entry"] else [bu + "_users"]
        product["catalog"] = bu + "_" + product["publication"]
        product["promotion_stage"] = "Global" if product["registry_entry"] else ["Local", "Nominated", "In group review"][len(product["id"]) % 3]
        if product["registry_entry"]:
            product["description"]["purpose"] += " Listed so the group knows it exists; access through the BU."
        if (product["domain"], product["aisle"]) in empty:
            product["aisle"] = 2
        for port in product["outputPorts"]:
            port["securable"] = product["catalog"] + "." + product["id"] + "." + port["id"]

    # Add 5 explicit local drafts (2 owned by the pretend user's group in C1·03, 3 owned by other groups).
    template = copy.deepcopy(products[0])
    extra_drafts = [
        make_draft(template, contracts, "motor_claims_triage_draft", "Motor claim triage draft", "C1", 3, "BU-A", "bu_a_claims_notification_owners", "bu_a_claims_stewards", "#bu-a-claims", "triage_scores", "Triage scores", incomplete=False),
        make_draft(template, contracts, "claims_intake_draft", "Claim intake draft", "C1", 3, "BU-A", "bu_a_claims_notification_owners", "", "", "intake_events", "Intake events", incomplete=True),
        make_draft(template, contracts, "policy_renewal_draft", "Policy renewal draft", "B2", 1, "BU-A", "bu_a_policy_owners", "bu_a_policy_stewards", "#bu-a-policy", "renewal_draft", "Renewal draft", incomplete=False),
        make_draft(template, contracts, "finance_close_draft", "Finance close draft", "D1", 2, "BU-C", "bu_c_d1_owners", "bu_c_d1_stewards", "#bu-c-finance", "close_lines", "Close lines", incomplete=False),
        make_draft(template, contracts, "pricing_tariff_draft", "Pricing tariff draft", "B2", 2, "BU-C", "bu_c_b2_owners", "bu_c_b2_stewards", "#bu-c-pricing", "tariff_draft", "Tariff draft", incomplete=False),
    ]
    products.extend(extra_drafts)

    # Local ownership is uneven. The largest BUs fill their main capability first.
    all_aisles = [(d["hall"], c["aisle"]) for d in data["domains"] for c in d["capabilities"] if (d["hall"], c["aisle"]) not in empty]
    counts = Counter(p["tenant"] for p in products if p["publication"] == "local")
    serial = 0
    for index, (bu, target) in enumerate(zip(data["bus"], LOCAL_TARGETS)):
        amount = target - counts[bu["id"]]
        busy = BUSY_AISLES[index % len(BUSY_AISLES)]
        for i in range(amount):
            serial += 1
            hall, aisle = busy if i < min(amount, 72 - index * 6) else all_aisles[(serial * 17 + index) % len(all_aisles)]
            if index in {6, 7} and i < 22:
                hall, aisle = "C1", 3
            capability = next(c["name"] for d in data["domains"] if d["hall"] == hall for c in d["capabilities"] if c["aisle"] == aisle)
            pid = f"{bu['id'].lower().replace('-', '_')}_{hall.lower()}_{aisle:02}_{i + 1:03}"
            owner = f"{bu['id'].lower().replace('-', '_')}_{hall.lower()}_owners"
            name = f"{capability.removesuffix(' Management')}, {['motor', 'property', 'commercial', 'travel', 'liability'][i % 5]} {i + 1} ({bu['name']})"
            product = copy.deepcopy(template)
            product.update(id=pid, name=name, version="1.0.0", status="active", type=["sourceAligned", "aggregate", "consumerAligned"][serial % 3], domain=hall, aisle=aisle, tenant=bu["id"], publication="local", owner_kind="bu", registry_entry=False, catalog=f"{bu['id'].lower().replace('-', '_')}_local", certification=["gold", "silver", "bronze", "none"][serial % 4], inputPorts=[], open_prs=[], request_destination=True, promotion_stage=["Local", "Local", "Nominated", "In group review"][serial % 4])
            product.pop("sunset_date", None)
            product.pop("replacement_product", None)
            product["description"] = {"purpose": f"{capability} for {bu['name']}.", "usage": "Approved BU analysis.", "limitations": "Daily; sample data."}
            product["team"] = {"owner_group": owner, "steward_group": owner.replace("owners", "stewards"), "platform_owner": "platform_operations"}
            product["support"] = {"channel": "#" + bu["id"].lower() + "-data"}
            product["browse_groups"] = [bu["id"].lower().replace("-", "_") + "_users"]
            product["health"] = {"freshness_hours": 1 + serial % 9, "completeness_pct": 97 + serial % 30 / 10, "sla": "at_risk" if serial % 17 == 0 else "met", "dq_score": 85 + serial % 15, "maturity_score": 76 + serial % 24}
            product["use"] = {"reader_groups_by_bu": {bu["id"]: 2}, "queries_30d": 200 + serial, "cross_bu_reads_30d": 0, "cost_eur_month": 12.5 + serial % 25, "use_cases": ["Use case A"]}
            release_day = 5 + (serial * 3) % 26
            product["releases"] = [{"version": "1.0.0", "date": f"2026-11-{release_day:02}", "class": "major", "notice": "First release."}]
            product["quality_history"] = [{"date": f"2026-11-{day:02}", "passed": (serial + day) % 31 != 0} for day in range(27, 31)]
            cid = pid + "-data"
            contracts[cid] = short_contract(cid, name, owner)
            product["outputPorts"] = [{"id": "data", "name": "Data", "kind": "table", "version": "1.0.0", "contractId": cid, "securable": f"{product['catalog']}.{pid}.data", "inputContracts": [], "share_regions": [], "suffix": "p1"}]
            products.append(product)

    by_id = {p["id"]: p for p in products}
    flagship = by_id["motor_claims_notification"]
    data["global_domain_owners"] = [{"hall": d["hall"], "group": f"global_{catalog}_domain_owners", "name": f"Global {label(catalog, title=True)} domain owner"} for d, catalog in zip(data["domains"], CATALOGS)]
    owners = {o["hall"]: o for o in data["global_domain_owners"]}
    for index, (domain, catalog) in enumerate(zip(data["domains"], CATALOGS)):
        hall = domain["hall"]
        amount = 4 + (index < 5)
        for i in range(amount):
            special = hall == "C1" and i == 0
            pid = "claims_notification_group" if special else f"{catalog}_{['harmonized', 'performance', 'exposure', 'service', 'insights'][i]}_group"
            name = "Claims notification, group view" if special else f"{label(catalog)}, {['harmonized view', 'group performance', 'group exposure', 'group service', 'group insights'][i]}"
            product = copy.deepcopy(flagship if special else template)
            owner = owners[hall]
            product.update(id=pid, name=name, version="1.0.0", status="active", type="aggregate" if i % 4 != 3 else "consumerAligned", domain=hall, aisle=0, tenant="GROUP", publication="global", owner_kind="domain", registry_entry=False, catalog="global_" + catalog, browse_groups=["all_account_users"], inputPorts=[], outputPorts=[], open_prs=[], request_destination=True, promotion_stage="Global", build="parts" if special or (index + i) % 3 else "domain_team")
            product.pop("sunset_date", None)
            product.pop("replacement_product", None)
            product["description"] = {"purpose": f"Harmonized {catalog.replace('_', ' ')} assets owned by the global domain.", "usage": "Group reporting across the contracted BU contributions.", "limitations": "Missing and late BU deliveries remain visible. Invented sample data."}
            product["team"] = {"owner_group": owner["group"], "steward_group": f"global_{catalog}_stewards", "platform_owner": "platform_operations"}
            product["support"] = {"channel": "#global-" + catalog.replace("_", "-")}
            release_day = 30 if special else 10 + (index * 3 + i * 5) % 21
            product["releases"] = [{"version": "1.0.0", "date": f"2026-11-{release_day:02}", "class": "major", "notice": "First harmonized release."}]
            if not special:
                product["quality_history"] = [{"date": f"2026-11-{day:02}", "passed": True} for day in range(27, 31)]
            product["use"]["reader_groups_by_bu"] = {"BU-B": 3, "BU-C": 2} if pid == "claims_service_group" else {"BU-A": 4, "BU-B": 3, "BU-C": 2}
            part_bus = ["BU-A", "BU-B", "BU-D", "BU-F"] if special else [data["bus"][((8 if hall == "C1" else index) + offset) % 12]["id"] for offset in range(6 + (index + i) % 3)]
            parts = []
            for offset, bu_id in enumerate(part_bus):
                choices = [p for p in products if p["owner_kind"] == "bu" and p["tenant"] == bu_id and p["status"] != "draft"]
                choices.sort(key=lambda p: (p["publication"] != "global", p["domain"] != hall, p["id"]))
                source = flagship if special and bu_id == "BU-A" else choices[0]
                cid = f"{pid}-{bu_id.lower()}-part"
                contract = copy.deepcopy(contracts[flagship["outputPorts"][0]["contractId"]]) if special else short_contract(cid, name + " part", owner["group"])
                contract.update(id=cid, name=f"{bu_id} {name} part", version="1.0.0", owner_group=owner["group"])
                contracts[cid] = contract
                status = ["delivered", "delivered", "late", "missing"][offset] if special else ("missing" if offset == 5 else "late" if offset == 4 else "delivered")
                part = {"bu": bu_id, "part_schema": f"global_{catalog}.{bu_id.lower().replace('-', '_')}_{pid}", "contract_id": cid, "version": "1.0.0", "status": status, "last_delivery": None if status == "missing" else "2026-11-28 06:00 UTC" if status == "late" else "2026-11-30 06:00 UTC", "sla": "Daily by 06:00 UTC", "source_product": source["id"]}
                parts.append(part)
                product["inputPorts"].append({"name": source["id"], "version": "1.0.0" if product["build"] == "parts" else source["outputPorts"][0]["version"], "contractId": cid if product["build"] == "parts" else source["outputPorts"][0]["contractId"]})
                data["lineage_edges"].append({"from": source["id"], "to": pid, "level": "product", "declared": True, "observed": status == "delivered", "reads_30d": 300 if status == "delivered" else 0})
            if product["build"] == "parts":
                product["parts"] = parts
            if pid == "claims_service_group":
                service_ports = [
                    ("data", "Claims service view", "view", "p1", False),
                    ("claims_mcp", "Claims service MCP", "mcp_service", "m1", False),
                    ("partner_share", "Cross-region partner share", "share", "s1", False),
                    ("internal_health", "Internal support diagnostics", "function", "f1", False),
                ]
                for port_id, port_name, port_kind, suffix, metric in service_ports:
                    cid = f"{pid}-{port_id}"
                    contracts[cid] = short_contract(cid, port_name, owner["group"], metric)
                    product["outputPorts"].append({"id": port_id, "name": port_name, "kind": port_kind, "version": "1.0.0", "contractId": cid, "securable": f"global_{catalog}.{pid}.{port_id}", "inputContracts": [p["contractId"] for p in product["inputPorts"]], "share_regions": ["APAC"] if port_kind == "share" else [], "suffix": suffix})
            else:
                for port_id, metric in [("notifications" if special else "data", False), ("notification_kpis" if special else "kpis", True)]:
                    cid = pid + "-" + port_id
                    source_cid = flagship["outputPorts"][1 if metric else 0]["contractId"]
                    contract = copy.deepcopy(contracts[source_cid]) if special else short_contract(cid, name, owner["group"], metric)
                    contract.update(id=cid, name=label(port_id), version="1.0.0", owner_group=owner["group"])
                    contracts[cid] = contract
                    product["outputPorts"].append({"id": port_id, "name": contract["name"], "kind": "metric_view" if metric else "view", "version": "1.0.0", "contractId": cid, "securable": f"global_{catalog}.{pid}.{port_id}", "inputContracts": [p["contractId"] for p in product["inputPorts"]], "share_regions": [], "suffix": "k1" if metric else "p1"})
            products.append(product)

    # Add the global Enabling product "Marketplace KPIs" owned by the Group Data Office.
    marketplace_kpis = build_marketplace_kpis_product(template, contracts, data["lineage_edges"])
    products.append(marketplace_kpis)

    # Add 8 external-platform products (route C: registered from ODPS/ODCS in Git, no UC catalog).
    external_seeds = data.pop("external_products", [])
    external_prop_results = {}
    contract_servers = {}
    full_external_contracts = set()
    for ext in external_seeds:
        ext_ports = []
        for port in ext["ports"]:
            cid = f"{ext['id']}-{port['id']}"
            raw_props = []
            prop_res = {}
            for prop in port["properties"]:
                prop_res[prop["name"]] = prop["result"]
                raw_props.append({
                    "name": prop["name"],
                    "logicalType": prop["logicalType"],
                    "description": prop["description"],
                    "classification": prop["classification"],
                    "authoritativeDefinitions": [{
                        "type": "glossary",
                        "url": f"glossary://term/{prop['term']}/v1",
                        "description": GLOSSARY_TERMS.get(prop["term"], prop["term"]),
                    }],
                })
            ext_schema = {"name": port["table_name"], "properties": raw_props}
            if port.get("physicalType"):
                ext_schema["physicalType"] = port["physicalType"]
                ext_schema["physicalName"] = port["location"]
            elif port["kind"] == "view":
                ext_schema["physicalType"] = "view"
                ext_schema["physicalName"] = port["location"]
            if port.get("schema_description"):
                ext_schema["description"] = port["schema_description"]
            contracts[cid] = {
                "apiVersion": "v3.2.0",
                "kind": "DataContract",
                "id": cid,
                "name": port["name"],
                "version": ext["version"],
                "status": ext["status"],
                "owner_group": ext["team"]["owner_group"],
                "schema": [ext_schema],
                "quality": [{"id": "completeness", "dimension": "completeness", "description": "Required fields present.", "type": "library", "metric": "nullValues", "mustBe": 0}],
                "slaProperties": port["slaProperties"],
                "ci": port["ci"],
                "terms_of_use": port["terms_of_use"],
            }
            external_prop_results[cid] = prop_res
            contract_servers[cid] = copy.deepcopy(port["server"])
            full_external_contracts.add(cid)
            ext_ports.append({
                "id": port["id"],
                "name": port["name"],
                "kind": port["kind"],
                "version": ext["version"],
                "contractId": cid,
                "platform": ext["platform"],
                "location": port["location"],
                "inputContracts": [],
                "share_regions": [],
                "suffix": port["suffix"],
                "request_mode": "external",
                "request_url": f"https://access.example/request?product={ext['id']}&port={port['id']}&platform={ext['platform']}",
            })
        products.append({
            "id": ext["id"],
            "name": ext["name"],
            "version": ext["version"],
            "status": ext["status"],
            "type": ext["type"],
            "domain": ext["domain"],
            "aisle": ext["aisle"],
            "tenant": ext["tenant"],
            "publication": ext["publication"],
            "owner_kind": "bu",
            "registry_entry": ext["registry_entry"],
            "visibility": ext["visibility"],
            "platform": ext["platform"],
            "registration": "external",
            "certification": ext["certification"],
            "listing_groups": list(ext["listing_groups"]),
            "description": ext["description"],
            "team": ext["team"],
            "support": ext["support"],
            "health": ext["health"],
            "use": ext["use"],
            "use_source": ext["use_source"],
            "stars": ext["stars"],
            "releases": ext["releases"],
            "quality_history": ext["quality_history"],
            "inputPorts": [],
            "outputPorts": ext_ports,
            "open_prs": [],
            "request_destination": True,
            "promotion_stage": "Global" if ext["publication"] == "global" else "Local",
        })

    # External lineage edge: Claims payments ledger (Snowflake) feeds Claims reserving inputs (Databricks).
    reserving = by_id["claims_reserving_inputs"]
    reserving["inputPorts"].append({
        "name": "claims_payments_ledger",
        "version": "1.2.0",
        "contractId": "claims_payments_ledger-payments",
    })
    reserving["outputPorts"][0].setdefault("inputContracts", []).append("claims_payments_ledger-payments")
    data["lineage_edges"].append({
        "from": "claims_payments_ledger/payments",
        "to": "claims_reserving_inputs",
        "level": "port",
        "declared": True,
        "observed": True,
        "reads_30d": 1420,
        "external": True,
    })

    # Visibility across every product: group (global), restricted (15 local products), bu (remaining local).
    restricted_map = {
        "product_catalogue": ["bu_a_claims_notification_owners", "bu_a_claims_stewards"],
        "offer_performance": ["bu_a_claims_notification_owners", "bu_a_claims_stewards"],
        "product_documents": ["bu_a_claims_notification_owners", "bu_a_claims_stewards"],
        "bu_a_c1_03_001": ["bu_a_actuarial_leads"],
        "bu_a_c1_03_002": ["bu_a_actuarial_leads"],
        "bu_c_d1_02_001": ["bu_c_actuarial_leads"],
        "bu_c_d1_02_002": ["bu_c_actuarial_leads"],
    }
    for bu_id in ["BU-B", "BU-D", "BU-E", "BU-F", "BU-G", "BU-H", "BU-I", "BU-J"]:
        candidate = next(p for p in products if p["tenant"] == bu_id and p["publication"] == "local" and p["status"] != "draft" and p.get("registration") != "external")
        restricted_map[candidate["id"]] = [f"{bu_id.lower().replace('-', '_')}_risk_leads"]

    for product in products:
        if product.get("registration") == "external":
            continue
        product["platform"] = "databricks"
        product["registration"] = "native"
        bu_slug = product["tenant"].lower().replace("-", "_")
        if product["publication"] == "global":
            product["visibility"] = "group"
        elif product["status"] == "draft":
            product["visibility"] = "bu"
            product["browse_groups"] = [product["team"]["owner_group"]]
            product["promotion_stage"] = "Local"
        elif product["id"] in restricted_map:
            product["visibility"] = "restricted"
            product["restricted_groups"] = restricted_map[product["id"]]
            product["catalog"] = f"{bu_slug}_restricted"
            product["browse_groups"] = list(product["restricted_groups"])
            for port in product["outputPorts"]:
                port["securable"] = f"{product['catalog']}.{product['id']}.{port['id']}"
        else:
            product["visibility"] = "bu"
            product["browse_groups"] = [f"{bu_slug}_users"]

    # Assign request_mode per output port across every product.
    port_by_contract = {}
    for product in products:
        is_ext = product.get("registration") == "external"
        for port in product["outputPorts"]:
            if not is_ext:
                if (product["id"], port["id"]) in HIDDEN_PORTS:
                    port["request_mode"] = "hidden"
                elif port["kind"] in {"mcp_service", "model"}:
                    port["request_mode"] = "external"
                    port["request_url"] = EXTERNAL_URL
                elif port["kind"] == "share":
                    port["request_mode"] = "disabled"
                    port["request_note"] = SHARE_NOTE
                else:
                    port["request_mode"] = "request"
            port_by_contract[port["contractId"]] = port

    # Preserve the flagship's stand; all other stands count up without gaps.
    stand_counts = Counter()
    for product in sorted(products, key=lambda p: (p["id"] != "motor_claims_notification", p["id"] != "claims_notification_group", p["id"] != "claims_payments_ledger", p["tenant"] == "BU-A" and p["publication"] == "local")):
        key = product["domain"], product["aisle"]
        stand_counts[key] += 1
        product["stand"] = stand_counts[key]

    # Deterministic star counts and varied release dates for directory sorting.
    featured_stars = {
        "motor_claims_notification": 42,
        "claims_notification_group": 38,
        "marketplace_kpis": 34,
        "policy_master": 31,
        "broker_portfolio": 27,
        "customer_360_marketing": 24,
        "claims_service_group": 19,
    }
    for idx, product in enumerate(products):
        if product.get("registration") == "external":
            continue
        if product["status"] == "draft":
            product["stars"] = 0
        elif product["id"] in featured_stars:
            product["stars"] = featured_stars[product["id"]]
        elif product["publication"] == "global":
            product["stars"] = 4 + (idx * 7) % 23
        else:
            product["stars"] = (idx * 5) % 16
        if product["id"] not in {"motor_claims_notification", "claims_notification_group", "motor_claims_triage_draft", "claims_intake_draft"} and product["releases"]:
            if product["releases"][0]["date"] == "2026-11-27":
                day = 10 + (idx * 3) % 21
                product["releases"][0]["date"] = f"2026-11-{day:02}"

    global_products = [p for p in products if p["publication"] == "global" and p.get("registration") != "external"]
    for index, product in enumerate(global_products):
        product["certification"] = "none" if index >= len(global_products) - 6 else ["gold", "silver", "bronze"][index % 3]
        product["health"]["sla"] = "breached" if product["id"] in {"claims_notification_group", "claims_intake_events", "claims_reserving_inputs", "policy_master"} else "met"
    flagship["certification"] = "gold"
    marketplace_kpis["certification"] = "gold"
    add_weekly_usage(products)
    group = next(p for p in products if p["id"] == "claims_notification_group")
    data["lineage_edges"].append({"from": "motor_claims_notification/notifications", "to": group["id"], "level": "port", "declared": True, "observed": True, "reads_30d": 300})
    data["ask_examples"].append({"question": "Which BUs have not delivered their part of claims notification?", "answer": "BU F has not delivered its part of Claims notification, group view (C1·00·01). BU D's delivery is late; BU A and BU B have delivered. Contact global_claims_domain_owners.", "citations": ["claims_notification_group"]})

    # Keep only referenced contracts and trim bulk contracts before normalizing to ODCS.
    referenced = {port["contractId"] for p in products for port in p["inputPorts"] + p["outputPorts"]}
    referenced |= {cid for p in products for port in p["outputPorts"] for cid in port["inputContracts"]}
    raw_contracts = {cid: contract for cid, contract in contracts.items() if cid in referenced}
    full_contracts = {port["contractId"] for p in (flagship, group, marketplace_kpis) for port in p["outputPorts"]}
    full_contracts |= {part["contract_id"] for part in group["parts"]}
    full_contracts |= {"motor_claims_triage_draft-triage_scores", "claims_intake_draft-intake_events"}
    full_contracts |= full_external_contracts

    # Map every Databricks output port and BU part contract to its ODCS databricks server.
    for product in products:
        if product.get("registration") != "external":
            for port in product["outputPorts"]:
                contract_servers[port["contractId"]] = databricks_server(port["securable"])
        for part in product.get("parts") or []:
            contract_servers[part["contract_id"]] = databricks_server(part["part_schema"])
    for cid, contract in raw_contracts.items():
        if cid in full_contracts:
            continue
        for schema in contract["schema"]:
            schema["properties"] = schema["properties"][:3]
            for prop in schema["properties"]:
                prop.pop("quality", None)
                prop["description"] = prop["name"].replace("_", " ").capitalize() + "."
                prop["authoritativeDefinitions"] = prop.get("authoritativeDefinitions", [])[:1]
        is_kpi = any(prop.get("semanticType") for obj in contract["schema"] for prop in obj["properties"])
        contract["name"] = "KPIs" if is_kpi else contract["schema"][0]["name"].capitalize()
        contract["terms_of_use"] = "Approved internal use."
        contract["ci"]["checked_at"] = "2026-11-30"
        contract["slaProperties"] = contract["slaProperties"][:1]

    # Per-column quality results on contracts.
    flagship_results = {
        "motor_claims_notification-notifications": {
            "notification_id": "pass",
            "policy_id": "pass",
            "notification_timestamp": "pass",
            "incident_date": "fail",
            "channel": "pass",
            "line_of_business": "no_rule",
            "lead_time_hours": "fail",
        },
        "motor_claims_notification-notification_kpis": {
            "notification_count": "pass",
            "median_lead_time_hours": "pass",
            "share_digital_channel": "pass",
            "notification_date": "pass",
            "channel": "pass",
            "line_of_business": "no_rule",
        },
        "motor_claims_notification-claims_assistant": {
            "request_id": "pass",
            "input": "pass",
            "result": "no_rule",
        },
        "motor_claims_notification-claims_photos": {
            "file_path": "pass",
            "content_type": "pass",
            "uploaded_at": "no_rule",
        },
    }
    product_by_contract = {port["contractId"]: p for p in products for port in p["outputPorts"]}
    normalized_contracts = {}
    for cid, raw in raw_contracts.items():
        if cid in flagship_results:
            prop_results = dict(flagship_results[cid])
        elif cid in external_prop_results:
            prop_results = dict(external_prop_results[cid])
        else:
            owner_product = product_by_contract.get(cid)
            props = [prop["name"] for schema in raw["schema"] for prop in schema["properties"]]
            if not raw.get("quality"):
                prop_results = {name: "no_rule" for name in props}
            elif cid == "claims_notification_group-notifications":
                prop_results = {name: ("fail" if name == "incident_date" else "no_rule" if name == "line_of_business" else "pass") for name in props}
            elif owner_product and owner_product["health"]["sla"] == "breached":
                prop_results = {name: ("fail" if i == 1 else "pass" if i == 0 else "no_rule") for i, name in enumerate(props)}
            else:
                prop_results = {name: ("no_rule" if i == len(props) - 1 else "pass") for i, name in enumerate(props)}
        req_mode = port_by_contract[cid]["request_mode"] if cid in port_by_contract else "request"
        normalized_contracts[cid] = build_odcs_contract(cid, raw, cid in full_contracts, prop_results, req_mode, server=contract_servers.get(cid))

    data["contracts"] = normalized_contracts

    # Convert every product to {spec, registry}.
    normalized_products = [build_odps_product(p, normalized_contracts) for p in products]
    data["products"] = normalized_products
    norm_by_id = {p["spec"]["id"]: p for p in normalized_products}
    norm_ports = {
        (p["spec"]["id"], port["id"]): port
        for p in normalized_products
        for port in p["spec"]["outputPorts"]
    }

    # Registered consumers: emit kind="service" lineage nodes and port-level edges for every active consumer.
    consumers = copy.deepcopy(data.get("consumers", []))
    data["consumers"] = consumers
    existing_node_ids = {n["id"] for n in data["lineage_nodes"]}
    for idx, consumer in enumerate(consumers):
        if consumer["status"] != "active":
            continue
        if consumer["id"] not in existing_node_ids:
            data["lineage_nodes"].append({
                "id": consumer["id"],
                "name": consumer["name"],
                "kind": "service",
                "consumer_kind": consumer["kind"],
                "owner_group": consumer["owner_group"],
                "bu": consumer["bu"],
                "service_principal": consumer["service_principal"],
                "output_to": consumer["output_to"],
                "platform": consumer["platform"],
            })
            existing_node_ids.add(consumer["id"])
        for r_idx, read in enumerate(consumer["reads"]):
            port_obj = norm_ports[(read["product"], read["port"])]
            port_outbound = next((cp["value"] for cp in port_obj["customProperties"] if cp["property"] == "outboundAllowed"), False)
            data["lineage_edges"].append({
                "from": f"{read['product']}/{read['port']}",
                "to": consumer["id"],
                "level": "port",
                "declared": True,
                "observed": True,
                "reads_30d": 1200 + idx * 430 + r_idx * 180,
                "service_principal": consumer["service_principal"],
                "output_to": consumer["output_to"],
                "outbound_allowed": bool(port_outbound),
            })

    data["kpis"] = build_kpis(data, normalized_products, normalized_contracts)
    # Keep Marketplace KPIs preview in sync with generated region counts.
    listed_kpi = next(k for k in data["kpis"]["items"] if k["id"] == "products_listed")
    normalized_contracts["marketplace_kpis-marketplace_kpis"]["registry"]["preview"] = [
        {"region": "EU West", "products_listed": listed_kpi["by_region"]["EU West"][-1]},
        {"region": "APAC", "products_listed": listed_kpi["by_region"]["APAC"][-1]},
        {"region": "Group", "products_listed": sum(1 for p in normalized_products if p["spec"]["tenant"] == "GROUP")},
    ]

    # Rename policies GLOBAL-1..6 -> GP-01..GP-06 and compute counts from spec/doc.
    global_norm = [p for p in normalized_products if p["registry"]["publication"] == "global"]
    for policy in data["policies"]:
        policy["id"] = POLICY_ID_MAP.get(policy["id"], policy["id"])
        failing = []
        for product in global_norm:
            outputs = [normalized_contracts[port["contractId"]]["doc"] for port in product["spec"]["outputPorts"]]
            if policy["id"] == "GP-03" and any(
                not any(t["url"].startswith("glossary://term/TERM-") for t in (prop.get("authoritativeDefinitions") or []))
                for doc in outputs for s in doc["schema"] for prop in s["properties"]
            ):
                failing.append(product["spec"]["id"])
            if policy["id"] == "GP-04" and any(
                not normalized_contracts[port["contractId"]]["doc"].get("slaProperties")
                for port in product["spec"]["outputPorts"]
                if next((cp["value"] for cp in port.get("customProperties", []) if cp["property"] == "portKind"), "") in {"table", "view"}
            ):
                failing.append(product["spec"]["id"])
        policy.update(checked=len(global_norm), failing_product_ids=failing, failing=len(failing), passing=len(global_norm) - len(failing))

    # Invented tasks for user groups (plus one non-member task to verify group filtering).
    data["tasks"] = [
        {
            "id": "task-pr-542",
            "kind": "pr_review",
            "group": "bu_a_claims_notification_owners",
            "product": "motor_claims_notification",
            "pr_number": 542,
            "summary": "Review PR #542: Add a Group term to the channel property",
            "due": "Open 2 days",
            "url": "https://git.example/products/pull/542",
            "external": True,
            "link_label": "Open PR #542",
        },
        {
            "id": "task-pr-549",
            "kind": "pr_review",
            "group": "bu_a_claims_notification_owners",
            "product": "motor_claims_triage_draft",
            "pr_number": 549,
            "summary": "Review PR #549: Publish motor claim triage draft to BU A",
            "due": "Open 1 day",
            "url": "https://git.example/products/pull/549",
            "external": True,
            "link_label": "Open PR #549",
        },
        {
            "id": "task-part-claims-exp",
            "kind": "bu_part",
            "group": "bu_a_claims_notification_owners",
            "product": "claims_exposure_group",
            "summary": "BU A part delivery is late for Claims, group exposure (last delivery 28 Nov)",
            "due": "2 days late",
            "tab": "Parts",
            "link_label": "Inspect parts",
        },
        {
            "id": "task-part-settlement-perf",
            "kind": "bu_part",
            "group": "bu_c_users",
            "product": "claims_performance_group",
            "summary": "BU C part is missing from Settlement, group performance",
            "due": "Missing",
            "tab": "Parts",
            "link_label": "Inspect parts",
        },
        {
            "id": "task-sla-reserving",
            "kind": "sla_breach",
            "group": "bu_a_claims_notification_owners",
            "product": "claims_reserving_inputs",
            "summary": "Freshness SLA breached on daily load; confirm rerun and notify readers",
            "due": "Breached today",
            "tab": "Quality",
            "link_label": "Check quality",
        },
        {
            "id": "task-contract-notifications",
            "kind": "contract_check",
            "group": "bu_a_claims_notification_owners",
            "product": "motor_claims_notification",
            "summary": "2 of 7 columns failing quality checks on Notifications (incident_date, lead_time_hours)",
            "due": "Failed 06:12 UTC",
            "tab": "Ports and contracts",
            "link_label": "View contract",
        },
        {
            "id": "task-deprecation-purchase",
            "kind": "deprecation",
            "group": "bu_c_users",
            "product": "purchase_commitments",
            "summary": "Sunset date 2026-12-28 reached in 27 days; move consumers to replacement port",
            "due": "Due in 27 days",
            "tab": "Versions",
            "link_label": "View versions",
        },
        {
            "id": "task-other-group-hidden",
            "kind": "pr_review",
            "group": "bu_b_policy_owners",
            "product": "broker_portfolio",
            "pr_number": 612,
            "summary": "Review PR #612: Update broker channel semantics",
            "due": "Open 3 days",
            "url": "https://git.example/products/pull/612",
            "external": True,
            "link_label": "Open PR #612",
        },
    ]

    # Governance coverage & demand signals (invented sample registry data).
    working_by_bu = [148, 162, 134, 155, 118, 129, 108, 96, 88, 72, 64, 59]
    product_tables_by_bu = []
    for bu, working in zip(data["bus"], working_by_bu):
        prod_tables = sum(
            1
            for p in normalized_products
            if p["spec"]["tenant"] == bu["id"] and p["spec"]["status"] != "draft" and p["registry"].get("registration") != "external"
            for port in p["spec"]["outputPorts"]
            if next((cp["value"] for cp in port.get("customProperties", []) if cp["property"] == "portKind"), "") in {"table", "view", "metric_view"}
        )
        product_tables_by_bu.append({"bu": bu["id"], "working_tables": working, "product_tables": prod_tables})
    data["coverage"] = {
        "by_bu": product_tables_by_bu,
        "unmanaged_tables": [
            {"table": "bu_a_work.claims_staging.raw_fnol_feed", "bu": "BU-A", "domain": "C1", "reads_30d": 14820},
            {"table": "bu_b_work.policy_stage.policy_endorsement_snap", "bu": "BU-B", "domain": "B2", "reads_30d": 11490},
            {"table": "bu_c_work.finance_prep.gl_journal_extract", "bu": "BU-C", "domain": "D1", "reads_30d": 9310},
            {"table": "bu_d_work.fraud_lab.claim_network_edges", "bu": "BU-D", "domain": "D2", "reads_30d": 7640},
            {"table": "bu_f_work.partner_hub.broker_payout_stage", "bu": "BU-F", "domain": "A2", "reads_30d": 6180},
        ],
        "uncovered_terms": {
            "total": 23,
            "top": [
                {"term": "Claims reserve adequacy ratio", "code": "TERM-CLM-048", "domain": "C1"},
                {"term": "Net combined ratio", "code": "TERM-FIN-019", "domain": "D1"},
                {"term": "Policy lapse propensity", "code": "TERM-POL-033", "domain": "B2"},
                {"term": "Broker commission clawback", "code": "TERM-SLS-021", "domain": "A2"},
                {"term": "Climate catastrophe exposure", "code": "TERM-RSK-014", "domain": "D2"},
            ],
        },
        "zero_result_searches": [
            {"query": "telematics driving score", "count": 84},
            {"query": "reinsurance treaty cession", "count": 61},
            {"query": "esg carbon footprint scope 3", "count": 49},
            {"query": "cyber underwriting loss ratio", "count": 37},
            {"query": "bancassurance partner churn", "count": 28},
        ],
    }

    # Governance scheduled analyses (invented sample runs, scoped by BU for visibility enforcement).
    data["analyses"] = [
        {
            "id": "access_review",
            "name": "Access review",
            "scope": "Reader groups with no reads in 90 days; recertification due",
            "schedule": "Monthly",
            "last_run": "2026-11-30 05:00 UTC",
            "findings": [
                {"product": "motor_claims_notification", "bu": "BU-A", "summary": "bu_a_analytics_readers: 0 reads in 90 days; recertification due 2026-12-20"},
                {"product": "motor_claims_notification", "bu": "BU-D", "summary": "bu_d_claims_readers: 0 reads in 90 days; recertification due 2026-12-15"},
                {"product": "policy_master", "bu": "BU-G", "summary": "bu_g_underwriting_readers: 0 reads in 90 days; recertification due 2026-12-18"},
                {"product": "customer_360_marketing", "bu": "BU-E", "summary": "bu_e_campaign_readers: 0 reads in 90 days; recertification overdue"},
                {"product": "claims_notification_group", "bu": "BU-C", "summary": "bu_c_reporting_readers: 14-day recertification window open"},
            ],
        },
        {
            "id": "duplicate_products",
            "name": "Duplicate products",
            "scope": "Pairs with near-identical names or schemas",
            "schedule": "Weekly",
            "last_run": "2026-11-29 03:00 UTC",
            "findings": [
                {"product": "motor_claims_notification", "bu": "BU-A", "summary": "94% schema overlap with claims_notification_group (BU A part already harmonized)"},
                {"product": "policy_master", "bu": "BU-A", "summary": "88% schema overlap with contracts_harmonized_group; candidate for consolidation"},
                {"product": "broker_portfolio", "bu": "BU-B", "summary": "83% name and column similarity with broker_directory across BU B and BU J"},
            ],
        },
        {
            "id": "use_without_request",
            "name": "Use without a request",
            "scope": "Reads of product tables by principals outside reader groups, and bulk reads of personal data",
            "schedule": "Daily",
            "last_run": "2026-11-30 06:30 UTC",
            "findings": [
                {"product": "customer_contact_events", "bu": "BU-A", "summary": "240 reads in 7 days by service principal sp_crm_sync outside approved reader groups"},
                {"product": "customer_360_marketing", "bu": "BU-C", "summary": "Bulk read of 1.4M confidential customer rows by group bu_c_ad_hoc_analysts"},
                {"product": "claims_reserving_inputs", "bu": "BU-A", "summary": "52 reads by workspace admin role bypassing reader-group grant path"},
            ],
        },
        {
            "id": "weekly_governance",
            "name": "Weekly governance report",
            "scope": "Per BU scorecard",
            "schedule": "Weekly",
            "last_run": "2026-11-30 07:00 UTC",
            "findings": [
                {"product": "motor_claims_notification", "bu": "BU-A", "summary": "BU A: 92% certified, 39% table coverage, 2 column quality rules failing on C1·03·01"},
                {"product": "broker_portfolio", "bu": "BU-B", "summary": "BU B: 88% certified, 34% table coverage, GP-03 missing Group terms on 1 product"},
                {"product": "customer_360_marketing", "bu": "BU-C", "summary": "BU C: 86% certified, 37% table coverage, GP-04 missing table SLA on 1 product"},
                {"product": "claims_notification_group", "bu": "GROUP", "summary": f"Global domain products: {sum(1 for p in normalized_products if p['registry']['owner_kind'] == 'domain' and p['spec']['status'] == 'active')} active, 1 missing part, 1 late part"},
            ],
        },
        {
            "id": "external_contract_tests",
            "name": "External products without a passing contract test in the last 7 days",
            "scope": "External-platform ports whose latest datacontract test failed or is older than 7 days",
            "schedule": "Daily",
            "last_run": "2026-11-30 06:30 UTC",
            "findings": [
                {
                    "product": p["spec"]["id"],
                    "bu": p["spec"]["tenant"],
                    "summary": (
                        f"{port['name']}: Contract test failed on {normalized_contracts[port['contractId']]['registry']['ci']['checked_at']} ({p['registry']['platform']})"
                        if normalized_contracts[port["contractId"]]["registry"]["ci"]["status"] != "passed"
                        else f"{port['name']}: Last passing contract test was {normalized_contracts[port['contractId']]['registry']['ci']['checked_at'][:10]} (> 7 days old; {p['registry']['platform']})"
                    ),
                }
                for p in normalized_products
                if p["registry"].get("registration") == "external"
                for port in p["spec"]["outputPorts"]
                if normalized_contracts[port["contractId"]]["registry"]["ci"]["status"] != "passed"
                or normalized_contracts[port["contractId"]]["registry"]["ci"]["checked_at"][:10] < "2026-11-23"
            ],
        },
        {
            "id": "unregistered_service_principals",
            "name": "Service principals reading a product without a consumer entry",
            "scope": "Service principals observed reading a product port in lineage with no registered consumer entry in Git",
            "schedule": "Daily",
            "last_run": "2026-11-30 06:30 UTC",
            "findings": [
                {
                    "product": edge["from"].split("/")[0],
                    "bu": norm_by_id[edge["from"].split("/")[0]]["spec"]["tenant"],
                    "service_principal": edge.get("service_principal") or node["service_principal"],
                    "summary": (
                        f"Service principal {edge.get('service_principal') or node['service_principal']} observed reading "
                        f"{norm_by_id[edge['from'].split('/')[0]]['spec']['name']} ({edge['from'].split('/')[1] if '/' in edge['from'] else 'product'}) "
                        f"with {edge.get('reads_30d', 0)} reads in 30 days and no consumer entry in Git"
                    ),
                }
                for node_map in [{n["id"]: n for n in data["lineage_nodes"]}]
                for registered_sps in [{c["service_principal"] for c in consumers}]
                for edge in data["lineage_edges"]
                if edge.get("observed") and edge.get("to") in node_map
                for node in [node_map[edge["to"]]]
                if node.get("kind") == "service"
                and (edge.get("service_principal") or node.get("service_principal"))
                and (edge.get("service_principal") or node.get("service_principal")) not in registered_sps
            ],
        },
        {
            "id": "disallowed_outbound_consumers",
            "name": "Consumers sending data outside the group from a port that does not allow it",
            "scope": "Registered consumers with output_to = outside_group reading a port whose outboundAllowed is false",
            "schedule": "Daily",
            "last_run": "2026-11-30 06:30 UTC",
            "findings": [
                {
                    "product": read["product"],
                    "bu": consumer["bu"],
                    "consumer": consumer["id"],
                    "summary": (
                        f"{consumer['name']} ({consumer['id']}, owner {consumer['owner_group']}) sends data outside the group "
                        f"from {norm_ports[(read['product'], read['port'])]['name']} (outboundAllowed is false)"
                    ),
                }
                for consumer in consumers
                if consumer["output_to"] == "outside_group"
                for read in consumer["reads"]
                if not next(
                    (cp["value"] for cp in norm_ports[(read["product"], read["port"])]["customProperties"] if cp["property"] == "outboundAllowed"),
                    False,
                )
            ],
        },
    ]

    add_repository_context(data)
    group_repository = next(repo for repo in data["repositories"] if repo["id"] == "group-data-products")
    data["contract_template"]["source"]["commit"] = group_repository["head_commit"]
    return data


if __name__ == "__main__":
    result = build_data()
    text = "window.MKT_DATA = " + json.dumps(result, ensure_ascii=False, separators=(",", ":")) + ";\n"
    destination = ROOT / "prototype" / "data.js"
    destination.write_text(text)
    print(f"Generated {len(result['products'])} products, {len(result['contracts'])} contracts; {len(text.encode()):,} bytes")
