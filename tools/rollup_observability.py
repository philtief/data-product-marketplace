#!/usr/bin/env python3
"""Live Marketplace Observability Rollup: KPIs, Usage, Completeness, Cost & UC DQ.

Computes and refreshes live operational snapshots for ``group_registry``:
  1. ``product_usage_weekly`` — aggregated strictly by product, BU, and reader
     group count from ``system.query.history`` / ``system.access.audit`` (zero
     person-level identifiers ever queried or stored), flagging ``unused_90d``.
  2. ``product_cost_weekly`` — monthly compute/warehouse DBU cost mapped from
     ``system.billing.usage`` via product tags (``null`` when untagged).
  3. ``uc_dq_monitoring`` — native Unity Catalog Data Quality Monitoring &
     anomaly results from ``system.data_quality_monitoring.table_results``,
     merged beside ODCS contract CI checks with explicit source provenance
     (``uc_monitor`` vs ``odcs_ci``).
  4. ``kpi_weekly`` — live weekly marketplace KPIs (certified %, column
     documentation completeness %, glossary binding %, SLA pass %, cross-BU
     reuse, active products) paired with configurable target lines.

Usage:
    python tools/rollup_observability.py --registry-schema group_registry --dry-run
    python tools/rollup_observability.py --registry-schema group_registry \
        --warehouse-id "$DATABRICKS_WAREHOUSE_ID" --apply
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from collections import defaultdict
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import yaml

_IDENT_PART = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_\-]*$")

# Fields that must NEVER appear in aggregated usage output (privacy guardrail).
FORBIDDEN_PERSON_FIELDS = frozenset({
    "executed_by", "user_email", "user_id", "user_name", "username",
    "principal_email", "person", "actor_email",
})

DEFAULT_KPI_TARGETS: dict[str, dict[str, Any]] = {
    "certified_products_pct": {"target": 90.0, "operator": ">=", "unit": "pct", "label": "Target ≥ 90%"},
    "column_description_pct": {"target": 95.0, "operator": ">=", "unit": "pct", "label": "Target ≥ 95%"},
    "glossary_binding_pct": {"target": 80.0, "operator": ">=", "unit": "pct", "label": "Target ≥ 80%"},
    "sla_met_pct": {"target": 95.0, "operator": ">=", "unit": "pct", "label": "Target ≥ 95%"},
    "contract_pass_pct": {"target": 95.0, "operator": ">=", "unit": "pct", "label": "Target ≥ 95%"},
    "unused_90d_pct": {"target": 10.0, "operator": "<=", "unit": "pct", "label": "Target ≤ 10%"},
}


def _quote_ident(name: str) -> str:
    parts = [p.strip() for p in name.strip().split(".") if p.strip()]
    if not parts or any(not _IDENT_PART.match(p) for p in parts):
        raise ValueError(f"Unsafe SQL identifier: {name!r}")
    return ".".join(f"`{p}`" for p in parts)


def _norm_securable(name: str | None) -> str:
    return (name or "").strip().strip("`").lower()


def load_kpi_targets(path: Path | None = None) -> dict[str, dict[str, Any]]:
    targets = {k: dict(v) for k, v in DEFAULT_KPI_TARGETS.items()}
    if path is None or not path.is_file():
        return targets
    raw = yaml.safe_load(path.read_text(encoding="utf-8"))
    if isinstance(raw, dict):
        src = raw.get("kpi_targets") if isinstance(raw.get("kpi_targets"), dict) else raw
        for k, v in src.items():
            if isinstance(v, dict) and "target" in v:
                targets[str(k)] = {**targets.get(str(k), {}), **v}
            elif isinstance(v, (int, float)):
                base = dict(targets.get(str(k), {"operator": ">=", "unit": "pct"}))
                base["target"] = float(v)
                op = base.get("operator", ">=")
                suffix = "%" if base.get("unit") == "pct" else ""
                base["label"] = f"Target {'≥' if op == '>=' else '≤'} {base['target']:g}{suffix}"
                targets[str(k)] = base
    return targets


def build_usage_sql(registry_schema: str, window_days: int = 90) -> str:
    """Group/BU-aggregated read telemetry from UC audit & query history (zero person-level columns)."""
    schema_q = _quote_ident(registry_schema)
    days = int(window_days)
    if days < 7 or days > 395:
        raise ValueError("window_days must be between 7 and 395")
    return f"""
WITH port_map AS (
  SELECT product_id, port_id, LOWER(TRIM(location)) AS securable
  FROM {schema_q}.`ports`
  WHERE platform = 'databricks' AND location IS NOT NULL
),
audit_reads AS (
  SELECT
    p.product_id,
    COALESCE(request_params['consumer_bu'], 'UNKNOWN') AS consumer_bu,
    DATE_TRUNC('WEEK', event_date) AS week_start,
    COUNT(*) AS query_count,
    COUNT(DISTINCT COALESCE(request_params['reader_group'], 'group_unknown')) AS reader_group_count
  FROM system.access.audit a
  JOIN port_map p
    ON LOWER(TRIM(a.request_params['full_name_arg'])) = p.securable
  WHERE a.event_date >= CURRENT_DATE() - INTERVAL {days} DAYS
    AND a.service_name = 'unityCatalog'
    AND a.action_name IN ('getTable', 'generateTemporaryTableCredential')
    AND a.response.status_code = 200
  GROUP BY 1, 2, 3
)
SELECT
  product_id,
  consumer_bu,
  DATE_FORMAT(week_start, 'yyyy-MM-dd') AS week_start,
  CAST(query_count AS BIGINT) AS query_count,
  CAST(reader_group_count AS INT) AS reader_group_count
FROM audit_reads
ORDER BY product_id, week_start, consumer_bu
""".strip()


def build_cost_sql(registry_schema: str, window_days: int = 30, dbu_rate_eur: float = 0.45) -> str:
    """Monthly tagged DBU cost per data product from ``system.billing.usage``."""
    schema_q = _quote_ident(registry_schema)
    days = int(window_days)
    if days < 1 or days > 365:
        raise ValueError("window_days must be between 1 and 365")
    rate = float(dbu_rate_eur)
    if rate < 0:
        raise ValueError("dbu_rate_eur must be non-negative")
    return f"""
WITH tagged_usage AS (
  SELECT
    COALESCE(custom_tags['data_product_id'], custom_tags['product_id']) AS product_id,
    SUM(usage_quantity) AS total_dbus,
    ROUND(SUM(usage_quantity) * {rate:.4f}, 2) AS cost_eur_month
  FROM system.billing.usage
  WHERE usage_date >= CURRENT_DATE() - INTERVAL {days} DAYS
    AND COALESCE(custom_tags['data_product_id'], custom_tags['product_id']) IS NOT NULL
  GROUP BY 1
)
SELECT
  p.id AS product_id,
  u.total_dbus,
  u.cost_eur_month
FROM {schema_q}.`products` p
LEFT JOIN tagged_usage u ON p.id = u.product_id
ORDER BY p.id
""".strip()


def build_uc_dq_monitoring_sql(registry_schema: str, window_days: int = 30) -> str:
    """Latest native Unity Catalog Data Quality Monitoring results mapped to product ports."""
    schema_q = _quote_ident(registry_schema)
    days = int(window_days)
    if days < 1 or days > 365:
        raise ValueError("window_days must be between 1 and 365")
    return f"""
WITH port_map AS (
  SELECT product_id, port_id, contract_id, LOWER(TRIM(location)) AS securable
  FROM {schema_q}.`ports`
  WHERE platform = 'databricks' AND location IS NOT NULL
),
ranked AS (
  SELECT
    p.product_id,
    p.port_id,
    p.contract_id,
    r.table_name AS securable,
    r.status AS monitor_status,
    r.freshness_status,
    r.completeness_status,
    DATE_FORMAT(r.event_time, "yyyy-MM-dd'T'HH:mm:ss'Z'") AS checked_at,
    ROW_NUMBER() OVER (PARTITION BY p.product_id, p.port_id ORDER BY r.event_time DESC) AS rn
  FROM system.data_quality_monitoring.table_results r
  JOIN port_map p
    ON LOWER(TRIM(CONCAT(r.catalog_name, '.', r.schema_name, '.', r.table_name))) = p.securable
  WHERE r.event_time >= CURRENT_TIMESTAMP() - INTERVAL {days} DAYS
)
SELECT
  product_id,
  port_id,
  contract_id,
  'uc_monitor' AS source,
  monitor_status AS status,
  freshness_status,
  completeness_status,
  checked_at
FROM ranked
WHERE rn = 1
ORDER BY product_id, port_id
""".strip()


def build_observability_ddl(registry_schema: str) -> list[str]:
    schema_q = _quote_ident(registry_schema)
    return [
        f"""
CREATE TABLE IF NOT EXISTS {schema_q}.`product_usage_weekly` (
  `product_id` STRING NOT NULL,
  `consumer_bu` STRING NOT NULL,
  `week_start` STRING NOT NULL,
  `query_count` BIGINT NOT NULL,
  `reader_group_count` INT NOT NULL,
  `refreshed_at` STRING NOT NULL
) USING DELTA
COMMENT 'Group- and BU-aggregated product reads (zero person-level identifiers).'
""".strip(),
        f"""
CREATE TABLE IF NOT EXISTS {schema_q}.`product_cost_weekly` (
  `product_id` STRING NOT NULL,
  `total_dbus` DOUBLE,
  `cost_eur_month` DOUBLE,
  `refreshed_at` STRING NOT NULL
) USING DELTA
COMMENT 'Tagged compute/warehouse monthly cost per data product (NULL when untagged).'
""".strip(),
        f"""
CREATE TABLE IF NOT EXISTS {schema_q}.`uc_dq_monitoring` (
  `product_id` STRING NOT NULL,
  `port_id` STRING NOT NULL,
  `contract_id` STRING,
  `source` STRING NOT NULL,
  `status` STRING NOT NULL,
  `freshness_status` STRING,
  `completeness_status` STRING,
  `checked_at` STRING NOT NULL
) USING DELTA
COMMENT 'Native Unity Catalog Data Quality Monitoring checks mapped to product output ports.'
""".strip(),
        f"""
CREATE TABLE IF NOT EXISTS {schema_q}.`kpi_weekly` (
  `kpi_id` STRING NOT NULL,
  `name` STRING NOT NULL,
  `week_start` STRING NOT NULL,
  `value` DOUBLE NOT NULL,
  `unit` STRING NOT NULL,
  `target` DOUBLE,
  `target_operator` STRING,
  `target_label` STRING,
  `source` STRING NOT NULL,
  `definition` STRING,
  `by_bu_json` STRING,
  `refreshed_at` STRING NOT NULL
) USING DELTA
COMMENT 'Live weekly marketplace KPI snapshots with configured governance targets.'
""".strip(),
    ]


def compute_column_completeness(
    products: list[dict[str, Any]],
    contracts: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """Compute column description & glossary binding percentages per product and per BU."""
    per_product: dict[str, dict[str, Any]] = {}
    bu_totals: dict[str, dict[str, int]] = defaultdict(lambda: {"cols": 0, "desc": 0, "terms": 0})
    total_cols = 0
    total_desc = 0
    total_terms = 0

    for item in products:
        spec = item.get("spec") if isinstance(item.get("spec"), dict) else item
        pid = str(spec.get("id") or "")
        bu = str(spec.get("tenant") or "Group")
        p_cols = 0
        p_desc = 0
        p_terms = 0
        for port in spec.get("outputPorts") or []:
            cid = str(port.get("contractId") or "")
            contract = contracts.get(cid)
            if not contract:
                continue
            doc = contract.get("doc") if isinstance(contract.get("doc"), dict) else contract
            for sch in doc.get("schema") or []:
                for prop in sch.get("properties") or []:
                    if not isinstance(prop, dict):
                        continue
                    p_cols += 1
                    if str(prop.get("description") or "").strip():
                        p_desc += 1
                    if prop.get("authoritativeDefinitions"):
                        p_terms += 1
        desc_pct = round((p_desc / p_cols * 100.0), 1) if p_cols else 100.0
        term_pct = round((p_terms / p_cols * 100.0), 1) if p_cols else 0.0
        per_product[pid] = {
            "total_columns": p_cols,
            "described_columns": p_desc,
            "glossary_columns": p_terms,
            "column_description_pct": desc_pct,
            "glossary_binding_pct": term_pct,
        }
        bu_totals[bu]["cols"] += p_cols
        bu_totals[bu]["desc"] += p_desc
        bu_totals[bu]["terms"] += p_terms
        total_cols += p_cols
        total_desc += p_desc
        total_terms += p_terms

    by_bu = {
        bu: {
            "column_description_pct": round((v["desc"] / v["cols"] * 100.0), 1) if v["cols"] else 100.0,
            "glossary_binding_pct": round((v["terms"] / v["cols"] * 100.0), 1) if v["cols"] else 0.0,
        }
        for bu, v in sorted(bu_totals.items())
    }
    return {
        "overall": {
            "total_columns": total_cols,
            "column_description_pct": round((total_desc / total_cols * 100.0), 1) if total_cols else 100.0,
            "glossary_binding_pct": round((total_terms / total_cols * 100.0), 1) if total_cols else 0.0,
        },
        "by_bu": by_bu,
        "by_product": per_product,
    }


def rollup_usage_by_product(
    products: list[dict[str, Any]],
    usage_rows: list[dict[str, Any]],
) -> dict[str, dict[str, Any]]:
    """Aggregate usage strictly by product, BU and reader groups (never person-level)."""
    product_bu = {}
    for item in products:
        spec = item.get("spec") if isinstance(item.get("spec"), dict) else item
        product_bu[str(spec.get("id") or "")] = str(spec.get("tenant") or "Group")

    # Reject / strip any forbidden person-level columns as defense-in-depth
    for row in usage_rows:
        bad = FORBIDDEN_PERSON_FIELDS.intersection(k.lower() for k in row.keys())
        if bad:
            raise ValueError(f"Person-level usage columns are forbidden: {sorted(bad)}")

    weeks_set = sorted({str(r.get("week_start") or "") for r in usage_rows if r.get("week_start")})
    recent_4w = set(weeks_set[-4:]) if weeks_set else set()
    recent_12w = weeks_set[-12:]

    by_prod: dict[str, dict[str, Any]] = {}
    for pid in product_bu:
        by_prod[pid] = {
            "queries_30d": 0,
            "queries_90d": 0,
            "cross_bu_reads_30d": 0,
            "reader_groups_by_bu": {},
            "weekly_map": defaultdict(int),
            "unused_90d": True,
        }

    for row in usage_rows:
        pid = str(row.get("product_id") or "")
        if pid not in by_prod:
            continue
        owner_bu = product_bu[pid]
        consumer_bu = str(row.get("consumer_bu") or "UNKNOWN")
        week = str(row.get("week_start") or "")
        q = int(row.get("query_count") or 0)
        groups = int(row.get("reader_group_count") or 0)

        slot = by_prod[pid]
        slot["queries_90d"] += q
        if week:
            slot["weekly_map"][week] += q
        if not recent_4w or week in recent_4w:
            slot["queries_30d"] += q
            if consumer_bu != owner_bu and consumer_bu != "UNKNOWN":
                slot["cross_bu_reads_30d"] += q
        if groups > 0 and consumer_bu != "UNKNOWN":
            slot["reader_groups_by_bu"][consumer_bu] = max(
                slot["reader_groups_by_bu"].get(consumer_bu, 0),
                groups,
            )

    result: dict[str, dict[str, Any]] = {}
    for pid, slot in by_prod.items():
        weekly_series = [int(slot["weekly_map"].get(w, 0)) for w in recent_12w] if recent_12w else []
        result[pid] = {
            "queries_30d": slot["queries_30d"],
            "queries_90d": slot["queries_90d"],
            "cross_bu_reads_30d": slot["cross_bu_reads_30d"],
            "reader_groups_by_bu": dict(sorted(slot["reader_groups_by_bu"].items())),
            "weekly_queries": weekly_series,
            "unused_90d": slot["queries_90d"] == 0,
        }
    return result


def rollup_cost_by_product(cost_rows: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """Map monthly tagged DBU cost per product; untagged products stay ``None``."""
    out: dict[str, dict[str, Any]] = {}
    for row in cost_rows:
        pid = str(row.get("product_id") or "").strip()
        if not pid:
            continue
        raw_cost = row.get("cost_eur_month")
        raw_dbus = row.get("total_dbus")
        out[pid] = {
            "total_dbus": float(raw_dbus) if raw_dbus is not None and raw_dbus != "" else None,
            "cost_eur_month": round(float(raw_cost), 2) if raw_cost is not None and raw_cost != "" else None,
        }
    return out


def merge_quality_sources(
    odcs_runs: list[dict[str, Any]],
    uc_monitor_rows: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Combine ODCS CI checks and native UC DQ Monitoring checks with explicit source badges."""
    combined: list[dict[str, Any]] = []
    for run in odcs_runs:
        combined.append({
            "product_id": run.get("product_id"),
            "port_id": run.get("port_id"),
            "contract_id": run.get("contract_id"),
            "source": "odcs_ci",
            "source_label": "ODCS CI",
            "status": str(run.get("result") or run.get("status") or "unknown").lower(),
            "checked_at": run.get("run_at") or run.get("checked_at") or "",
            "detail": run.get("detail") or "Contract checks in CI",
        })
    for row in uc_monitor_rows:
        raw_status = str(row.get("monitor_status") or row.get("status") or "unknown").lower()
        normalized = "passed" if raw_status in {"healthy", "passed", "ok", "green"} else (
            "failed" if raw_status in {"unhealthy", "failed", "anomaly", "red"} else "unknown"
        )
        fresh = str(row.get("freshness_status") or "unknown").lower()
        comp = str(row.get("completeness_status") or "unknown").lower()
        combined.append({
            "product_id": row.get("product_id"),
            "port_id": row.get("port_id"),
            "contract_id": row.get("contract_id"),
            "source": "uc_monitor",
            "source_label": "UC Monitor",
            "status": normalized,
            "freshness_status": fresh,
            "completeness_status": comp,
            "checked_at": row.get("checked_at") or "",
            "detail": f"UC Data Quality Monitoring (freshness: {fresh}, completeness: {comp})",
        })
    return combined


def compute_kpi_snapshots(
    products: list[dict[str, Any]],
    contracts: dict[str, dict[str, Any]],
    usage_by_product: dict[str, dict[str, Any]],
    uc_monitor_rows: list[dict[str, Any]],
    *,
    targets: dict[str, dict[str, Any]] | None = None,
    week_start: str | None = None,
) -> list[dict[str, Any]]:
    """Compute live governance KPI snapshots with configured target thresholds."""
    tgt = targets or DEFAULT_KPI_TARGETS
    now = datetime.now(UTC)
    wk = week_start or now.strftime("%Y-%m-%d")
    refreshed_at = now.strftime("%Y-%m-%dT%H:%M:%SZ")

    active_products = [
        p for p in products
        if str((p.get("spec") or p).get("status") or "active").lower() in {"active", "deprecated"}
    ]
    n_active = len(active_products) or 1

    completeness = compute_column_completeness(active_products, contracts)

    certified = sum(
        1 for p in active_products
        if str((p.get("registry") or {}).get("certification") or "none").lower() in {"gold", "silver", "bronze"}
    )
    sla_met = sum(
        1 for p in active_products
        if str(((p.get("registry") or {}).get("health") or {}).get("sla") or "").lower() == "met"
    )
    unused_90d = sum(
        1 for p in active_products
        if usage_by_product.get(str((p.get("spec") or p).get("id") or ""), {}).get("unused_90d", False)
    )
    passing_monitors = sum(
        1 for r in uc_monitor_rows
        if str(r.get("monitor_status") or r.get("status") or "").lower() in {"healthy", "passed", "ok"}
    )
    monitor_pct = round((passing_monitors / len(uc_monitor_rows) * 100.0), 1) if uc_monitor_rows else 100.0

    def _row(kpi_id: str, name: str, value: float, unit: str, source: str, definition: str, by_bu: dict[str, float]) -> dict[str, Any]:
        t = tgt.get(kpi_id, {})
        return {
            "kpi_id": kpi_id,
            "name": name,
            "week_start": wk,
            "value": round(float(value), 1),
            "unit": unit,
            "target": t.get("target"),
            "target_operator": t.get("operator"),
            "target_label": t.get("label"),
            "source": source,
            "definition": definition,
            "by_bu": by_bu,
            "by_bu_json": json.dumps(by_bu),
            "refreshed_at": refreshed_at,
        }

    # Per-BU breakdown for key governance ratios
    bu_products: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for p in active_products:
        bu_products[str((p.get("spec") or p).get("tenant") or "Group")].append(p)

    cert_by_bu = {
        bu: round(
            sum(1 for p in ps if str((p.get("registry") or {}).get("certification") or "none").lower() in {"gold", "silver", "bronze"})
            / len(ps) * 100.0,
            1,
        )
        for bu, ps in sorted(bu_products.items())
    }
    sla_by_bu = {
        bu: round(
            sum(1 for p in ps if str(((p.get("registry") or {}).get("health") or {}).get("sla") or "").lower() == "met")
            / len(ps) * 100.0,
            1,
        )
        for bu, ps in sorted(bu_products.items())
    }
    unused_by_bu = {
        bu: round(
            sum(1 for p in ps if usage_by_product.get(str((p.get("spec") or p).get("id") or ""), {}).get("unused_90d", False))
            / len(ps) * 100.0,
            1,
        )
        for bu, ps in sorted(bu_products.items())
    }
    desc_by_bu = {bu: v["column_description_pct"] for bu, v in completeness["by_bu"].items()}
    term_by_bu = {bu: v["glossary_binding_pct"] for bu, v in completeness["by_bu"].items()}

    return [
        _row(
            "certified_products_pct",
            "Certified products",
            certified / n_active * 100.0,
            "pct",
            "group_registry.products",
            "Share of active data products holding Bronze, Silver or Gold certification.",
            cert_by_bu,
        ),
        _row(
            "column_description_pct",
            "Column description coverage",
            completeness["overall"]["column_description_pct"],
            "pct",
            "group_registry.contracts",
            "Share of published ODCS output-port columns carrying a non-empty description.",
            desc_by_bu,
        ),
        _row(
            "glossary_binding_pct",
            "Glossary term bindings",
            completeness["overall"]["glossary_binding_pct"],
            "pct",
            "group_registry.contracts",
            "Share of published columns linked to an authoritative business glossary term.",
            term_by_bu,
        ),
        _row(
            "sla_met_pct",
            "Products meeting SLA",
            sla_met / n_active * 100.0,
            "pct",
            "group_registry.uc_dq_monitoring + quality_results",
            "Share of active products meeting freshness and quality commitments.",
            sla_by_bu,
        ),
        _row(
            "contract_pass_pct",
            "UC Monitor & contract pass rate",
            monitor_pct,
            "pct",
            "system.data_quality_monitoring.table_results",
            "Share of monitored Databricks output ports passing Unity Catalog anomaly checks.",
            {},
        ),
        _row(
            "unused_90d_pct",
            "Unused products (90 days)",
            unused_90d / n_active * 100.0,
            "pct",
            "system.access.audit (BU/group aggregates)",
            "Share of active products with zero observed reads in the last 90 days.",
            unused_by_bu,
        ),
    ]


def _sql_lit(value: Any) -> str:
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, (int, float)):
        return str(value)
    escaped = str(value).replace("\\", "\\\\").replace("'", "\\'")
    return f"'{escaped}'"


def _execute_sql(client: Any, warehouse_id: str, statement: str, *, max_wait_s: int = 180) -> list[dict[str, Any]]:
    import time
    from databricks.sdk.service.sql import (
        Disposition,
        ExecuteStatementRequestOnWaitTimeout,
        Format,
        StatementState,
    )

    for attempt in range(3):
        resp = client.statement_execution.execute_statement(
            warehouse_id=warehouse_id,
            statement=statement,
            disposition=Disposition.INLINE,
            format=Format.JSON_ARRAY,
            wait_timeout="50s",
            on_wait_timeout=ExecuteStatementRequestOnWaitTimeout.CONTINUE,
        )
        deadline = time.monotonic() + max_wait_s
        while resp.status and resp.status.state in {StatementState.PENDING, StatementState.RUNNING}:
            if time.monotonic() >= deadline:
                raise RuntimeError(f"SQL timed out after {max_wait_s}s: {statement[:120]}")
            time.sleep(2)
            resp = client.statement_execution.get_statement(resp.statement_id)
        if resp.status and resp.status.state == StatementState.SUCCEEDED:
            if not resp.manifest or not resp.result or not resp.result.data_array:
                return []
            cols = [c.name for c in (resp.manifest.schema.columns or [])]
            return [dict(zip(cols, row)) for row in resp.result.data_array]
        err = getattr(resp.status, "error", None)
        msg = str(getattr(err, "message", resp.status))
        if attempt < 2 and ("DELTA_CONFLICTING_METADATA_DOMAIN" in msg or "MetadataChangedException" in msg):
            time.sleep(2)
            continue
        raise RuntimeError(f"SQL failed: {msg}")
    return []


def apply_observability_rollups(
    registry_schema: str,
    warehouse_id: str,
    *,
    window_days: int = 90,
    cost_window_days: int = 30,
    dbu_rate_eur: float = 0.45,
    targets: dict[str, dict[str, Any]] | None = None,
    client: Any = None,
) -> dict[str, Any]:
    """Create rollup tables if missing and refresh usage, cost, UC DQ monitoring, and weekly KPIs."""
    if client is None:
        from databricks.sdk import WorkspaceClient
        client = WorkspaceClient()
    schema_q = _quote_ident(registry_schema)
    now = datetime.now(UTC)
    refreshed_at = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    week_start = (now - __import__("datetime").timedelta(days=now.weekday())).strftime("%Y-%m-%d")
    for stmt in build_observability_ddl(registry_schema):
        _execute_sql(client, warehouse_id, stmt)
    usage_sql = build_usage_sql(registry_schema, window_days)
    cost_sql = build_cost_sql(registry_schema, cost_window_days, dbu_rate_eur)
    dq_sql = build_uc_dq_monitoring_sql(registry_schema, cost_window_days)
    statuses: dict[str, str] = {}
    for name, insert_sql in [
        (
            "product_usage_weekly",
            f"INSERT OVERWRITE TABLE {schema_q}.`product_usage_weekly` "
            f"SELECT product_id, consumer_bu, week_start, query_count, reader_group_count, '{refreshed_at}' AS refreshed_at "
            f"FROM ({usage_sql}) u",
        ),
        (
            "product_cost_weekly",
            f"INSERT OVERWRITE TABLE {schema_q}.`product_cost_weekly` "
            f"SELECT product_id, total_dbus, cost_eur_month, '{refreshed_at}' AS refreshed_at "
            f"FROM ({cost_sql}) c",
        ),
        (
            "uc_dq_monitoring",
            f"INSERT OVERWRITE TABLE {schema_q}.`uc_dq_monitoring` "
            f"SELECT product_id, port_id, contract_id, source, status, freshness_status, completeness_status, checked_at "
            f"FROM ({dq_sql}) d",
        ),
    ]:
        try:
            _execute_sql(client, warehouse_id, insert_sql)
            statuses[name] = "refreshed"
        except RuntimeError as exc:
            if name == "uc_dq_monitoring" and (
                "INSUFFICIENT_PERMISSIONS" in str(exc) or "TABLE_OR_VIEW_NOT_FOUND" in str(exc)
            ):
                statuses[name] = "skipped_unavailable"
            else:
                raise

    # Compute live kpi_weekly rows from current registry tables + usage/monitor snapshots
    prod_rows = _execute_sql(client, warehouse_id, f"SELECT id, bu, spec_json FROM {schema_q}.`products`")
    port_rows = _execute_sql(client, warehouse_id, f"SELECT product_id, port_id, contract_id FROM {schema_q}.`ports`")
    contract_rows = _execute_sql(
        client, warehouse_id,
        f"SELECT contract_id, doc_json FROM {schema_q}.`contracts` WHERE is_latest = TRUE",
    )
    qr_rows = _execute_sql(
        client, warehouse_id,
        f"SELECT contract_id, result, run_at FROM {schema_q}.`quality_results`",
    )
    usage_rows = _execute_sql(
        client, warehouse_id,
        f"SELECT product_id, consumer_bu, week_start, query_count, reader_group_count FROM {schema_q}.`product_usage_weekly`",
    )
    uc_rows = _execute_sql(
        client, warehouse_id,
        f"SELECT product_id, port_id, contract_id, status, freshness_status, completeness_status, checked_at FROM {schema_q}.`uc_dq_monitoring`",
    )
    latest_qr: dict[str, dict[str, Any]] = {}
    for qr in qr_rows:
        cid = str(qr.get("contract_id") or "")
        if cid and (cid not in latest_qr or str(qr.get("run_at") or "") > str(latest_qr[cid].get("run_at") or "")):
            latest_qr[cid] = qr
    ports_by_prod: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for pr in port_rows:
        ports_by_prod[str(pr.get("product_id") or "")].append(pr)
    contracts_map: dict[str, dict[str, Any]] = {}
    for cr in contract_rows:
        cid = str(cr.get("contract_id") or "")
        try:
            doc = json.loads(cr.get("doc_json") or "{}")
        except Exception:
            doc = {}
        contracts_map[cid] = {"doc": doc}
    products_list: list[dict[str, Any]] = []
    for pr in prod_rows:
        pid = str(pr.get("id") or "")
        try:
            spec = json.loads(pr.get("spec_json") or "{}")
        except Exception:
            spec = {"id": pid}
        spec.setdefault("id", pid)
        spec.setdefault("tenant", str(pr.get("bu") or "Group"))
        p_ports = ports_by_prod.get(pid, [])
        if p_ports and not spec.get("outputPorts"):
            spec["outputPorts"] = [{"id": pt["port_id"], "contractId": pt["contract_id"]} for pt in p_ports]
        cert = "none"
        for cp in spec.get("customProperties") or []:
            if isinstance(cp, dict) and cp.get("property") == "certification":
                cert = str(cp.get("value") or "none").lower()
        if cert == "none" and p_ports:
            cert = "gold" if all(
                (latest_qr.get(str(pt.get("contract_id") or ""), {}).get("result") or "").lower() == "passed"
                for pt in p_ports
            ) else "silver"
        sla_ok = all(
            (latest_qr.get(str(pt.get("contract_id") or ""), {}).get("result") or "passed").lower() != "failed"
            for pt in p_ports
        )
        products_list.append({
            "spec": spec,
            "registry": {"certification": cert, "health": {"sla": "met" if sla_ok else "breached"}},
        })
    usage_by_prod = rollup_usage_by_product(products_list, usage_rows)
    kpi_rows = compute_kpi_snapshots(
        products_list, contracts_map, usage_by_prod, uc_rows, targets=targets, week_start=week_start,
    )
    if kpi_rows:
        _execute_sql(client, warehouse_id, f"DELETE FROM {schema_q}.`kpi_weekly` WHERE week_start = {_sql_lit(week_start)}")
        vals = ",\n".join(
            "(" + ", ".join([
                _sql_lit(r["kpi_id"]),
                _sql_lit(r["name"]),
                _sql_lit(r["week_start"]),
                _sql_lit(r["value"]),
                _sql_lit(r["unit"]),
                _sql_lit(r.get("target")),
                _sql_lit(r.get("target_operator")),
                _sql_lit(r.get("target_label")),
                _sql_lit(r["source"]),
                _sql_lit(r.get("definition")),
                _sql_lit(r.get("by_bu_json")),
                _sql_lit(r["refreshed_at"]),
            ]) + ")"
            for r in kpi_rows
        )
        _execute_sql(
            client, warehouse_id,
            f"INSERT INTO {schema_q}.`kpi_weekly` "
            "(kpi_id, name, week_start, value, unit, target, target_operator, target_label, source, definition, by_bu_json, refreshed_at) "
            f"VALUES {vals}",
        )
        statuses["kpi_weekly"] = f"refreshed ({len(kpi_rows)} rows)"
    return {
        "mode": "applied",
        "registry_schema": registry_schema,
        "week_start": week_start,
        "refreshed_at": refreshed_at,
        "tables": statuses,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Roll up live KPIs, usage, cost & UC DQ monitoring into group_registry.")
    parser.add_argument("--registry-schema", required=True, help="Target registry schema (catalog.schema)")
    parser.add_argument("--warehouse-id", help="Databricks SQL Warehouse ID (required with --apply)")
    parser.add_argument("--window-days", type=int, default=90, help="Lookback window for usage (default: 90)")
    parser.add_argument("--cost-window-days", type=int, default=30, help="Lookback window for billing cost (default: 30)")
    parser.add_argument("--dbu-rate-eur", type=float, default=0.45, help="Reference EUR per DBU for cost rollup")
    parser.add_argument("--targets-file", type=Path, help="Optional YAML file defining KPI targets")
    parser.add_argument("--dry-run", action="store_true", help="Print DDL and observability SQL queries")
    parser.add_argument("--apply", action="store_true", help="Execute DDL and refresh rollup tables on Databricks SQL")
    parser.add_argument("--json", action="store_true", help="Output JSON plan")
    args = parser.parse_args(argv)

    if args.apply:
        if not args.warehouse_id:
            parser.error("--warehouse-id is required with --apply")
        summary = apply_observability_rollups(
            args.registry_schema,
            args.warehouse_id,
            window_days=args.window_days,
            cost_window_days=args.cost_window_days,
            dbu_rate_eur=args.dbu_rate_eur,
            targets=load_kpi_targets(args.targets_file),
        )
        print(json.dumps(summary, indent=2))
        return 0

    ddl = build_observability_ddl(args.registry_schema)
    usage_sql = build_usage_sql(args.registry_schema, args.window_days)
    cost_sql = build_cost_sql(args.registry_schema, args.cost_window_days, args.dbu_rate_eur)
    dq_sql = build_uc_dq_monitoring_sql(args.registry_schema, args.cost_window_days)
    targets = load_kpi_targets(args.targets_file)

    if args.json:
        print(json.dumps({
            "registry_schema": args.registry_schema,
            "ddl": ddl,
            "usage_sql": usage_sql,
            "cost_sql": cost_sql,
            "uc_dq_monitoring_sql": dq_sql,
            "kpi_targets": targets,
        }, indent=2))
    else:
        for stmt in ddl:
            print(stmt + ";\n")
        print("-- Usage rollup (BU/group aggregates only, zero person-level identifiers):\n" + usage_sql + ";\n")
        print("-- Cost rollup (tagged billing usage):\n" + cost_sql + ";\n")
        print("-- UC Data Quality Monitoring rollup:\n" + dq_sql + ";")
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
