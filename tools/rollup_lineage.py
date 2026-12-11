#!/usr/bin/env python3
"""Live Unity Catalog Lineage Rollup & Drift Detection.

Queries ``system.access.table_lineage`` and ``system.access.column_lineage``
(or runs offline against supplied rows for deterministic unit testing), maps
observed Unity Catalog securables onto registered ODPS/ODCS products and ports,
computes drift against declared ``inputPorts``, and maintains a masked view
``v_lineage_edges`` so users without browse permission on a local product see a
deterministic masked placeholder rather than leaking private product names.

Usage:
    # Dry-run DDL and system-table rollup SQL
    python tools/rollup_lineage.py \
        --registry-schema group_registry \
        --window-days 90 \
        --dry-run

    # Live execution on a Databricks SQL Warehouse
    python tools/rollup_lineage.py \
        --registry-schema group_registry \
        --warehouse-id "$DATABRICKS_WAREHOUSE_ID" \
        --window-days 90 \
        --apply
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any

_IDENT_PART = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_\-]*$")


def _quote_ident(name: str) -> str:
    parts = [p.strip() for p in name.strip().split(".") if p.strip()]
    if not parts or any(not _IDENT_PART.match(p) for p in parts):
        raise ValueError(f"Unsafe SQL identifier: {name!r}")
    return ".".join(f"`{p}`" for p in parts)


def _norm_securable(name: str | None) -> str:
    return (name or "").strip().strip("`").lower()


def _masked_node_id(product_id: str) -> str:
    digest = hashlib.sha256(product_id.encode("utf-8")).hexdigest()[:10]
    return f"masked:{digest}"


def build_system_lineage_sql(window_days: int = 90, registry_schema: str | None = None) -> str:
    """Return deterministic SQL querying UC table & column lineage within ``window_days``."""
    days = int(window_days)
    if days < 1 or days > 395:
        raise ValueError("window_days must be between 1 and 395")
    port_cte = ""
    loc_filter = ""
    if registry_schema:
        schema_q = _quote_ident(registry_schema)
        port_cte = (
            f"port_locs AS (\n"
            f"  SELECT DISTINCT LOWER(TRIM(location)) AS loc\n"
            f"  FROM {schema_q}.`ports`\n"
            f"  WHERE platform = 'databricks' AND location IS NOT NULL\n"
            f"),\n"
        )
        loc_filter = (
            "    AND (LOWER(TRIM(source_table_full_name)) IN (SELECT loc FROM port_locs)\n"
            "         OR LOWER(TRIM(target_table_full_name)) IN (SELECT loc FROM port_locs))\n"
        )
    return f"""
WITH {port_cte}table_edges AS (
  SELECT
    LOWER(TRIM(source_table_full_name)) AS source_securable,
    LOWER(TRIM(target_table_full_name)) AS target_securable,
    MAX(event_time) AS last_seen_at,
    COUNT(*) AS observed_events
  FROM system.access.table_lineage
  WHERE event_date >= CURRENT_DATE() - INTERVAL {days} DAYS
    AND source_table_full_name IS NOT NULL
    AND target_table_full_name IS NOT NULL
    AND LOWER(TRIM(source_table_full_name)) <> LOWER(TRIM(target_table_full_name))
{loc_filter}  GROUP BY 1, 2
),
col_edges AS (
  SELECT
    LOWER(TRIM(source_table_full_name)) AS source_securable,
    LOWER(TRIM(target_table_full_name)) AS target_securable,
    SORT_ARRAY(COLLECT_SET(
      CASE
        WHEN source_column_name IS NOT NULL AND target_column_name IS NOT NULL
             AND LOWER(source_column_name) <> LOWER(target_column_name)
          THEN CONCAT(source_column_name, ' -> ', target_column_name)
        ELSE COALESCE(source_column_name, target_column_name)
      END
    )) AS columns
  FROM system.access.column_lineage
  WHERE event_date >= CURRENT_DATE() - INTERVAL {days} DAYS
    AND source_table_full_name IS NOT NULL
    AND target_table_full_name IS NOT NULL
{loc_filter}  GROUP BY 1, 2
)
SELECT
  t.source_securable,
  t.target_securable,
  DATE_FORMAT(t.last_seen_at, "yyyy-MM-dd'T'HH:mm:ss'Z'") AS last_seen_at,
  t.observed_events,
  COALESCE(c.columns, ARRAY()) AS columns
FROM table_edges t
LEFT JOIN col_edges c
  ON t.source_securable = c.source_securable
 AND t.target_securable = c.target_securable
ORDER BY t.source_securable, t.target_securable
""".strip()


def build_lineage_ddl(registry_schema: str, mask_salt_expr: str | None = None) -> list[str]:
    """Return idempotent Unity Catalog DDL for ``lineage_edges`` and masked ``v_lineage_edges``."""
    schema_q = _quote_ident(registry_schema)
    salt_expr = mask_salt_expr or _sql_literal(os.getenv("MKT_MASK_SALT") or "mkt-lineage-v1")
    from_masked_expr = f"CONCAT('masked:', SUBSTRING(SHA2(CONCAT({salt_expr}, ':', e.from_product), 256), 1, 10))"
    to_masked_expr = f"CONCAT('masked:', SUBSTRING(SHA2(CONCAT({salt_expr}, ':', e.to_product), 256), 1, 10))"
    from_expr = f"CASE WHEN src.id IS NOT NULL THEN e.from_product ELSE {from_masked_expr} END"
    to_expr = f"CASE WHEN dst.id IS NOT NULL THEN e.to_product ELSE {to_masked_expr} END"
    return [
        f"""
CREATE TABLE IF NOT EXISTS {schema_q}.`lineage_edges` (
  `edge_id` STRING NOT NULL,
  `from_product` STRING NOT NULL,
  `from_port` STRING,
  `to_product` STRING NOT NULL,
  `to_port` STRING,
  `source_securable` STRING,
  `target_securable` STRING,
  `declared` BOOLEAN NOT NULL,
  `observed` BOOLEAN NOT NULL,
  `drift_status` STRING NOT NULL,
  `last_seen_at` STRING,
  `observed_events` BIGINT,
  `columns_json` STRING,
  `refreshed_at` STRING NOT NULL
) USING DELTA
COMMENT 'Product-to-port lineage rolled up from ODPS declarations and Unity Catalog system lineage.'
""".strip(),
        f"""
CREATE OR REPLACE VIEW {schema_q}.`v_lineage_edges` AS
WITH visible_products AS (
  SELECT id
  FROM {schema_q}.`products`
  WHERE EXISTS(
    COALESCE(browse_groups, ARRAY()),
    g -> g = 'all_account_users' OR is_account_group_member(g)
  )
)
SELECT
  CONCAT(
    {from_expr}, '/', COALESCE(CASE WHEN src.id IS NOT NULL THEN e.from_port ELSE NULL END, ''),
    '->',
    {to_expr}, '/', COALESCE(CASE WHEN dst.id IS NOT NULL THEN e.to_port ELSE NULL END, '')
  ) AS edge_id,
  {from_expr} AS from_product,
  CASE WHEN src.id IS NOT NULL THEN e.from_port ELSE NULL END AS from_port,
  CASE WHEN src.id IS NULL THEN TRUE ELSE FALSE END AS from_masked,
  {to_expr} AS to_product,
  CASE WHEN dst.id IS NOT NULL THEN e.to_port ELSE NULL END AS to_port,
  CASE WHEN dst.id IS NULL THEN TRUE ELSE FALSE END AS to_masked,
  CASE WHEN src.id IS NOT NULL THEN e.source_securable ELSE NULL END AS source_securable,
  CASE WHEN dst.id IS NOT NULL THEN e.target_securable ELSE NULL END AS target_securable,
  e.declared,
  e.observed,
  e.drift_status,
  e.last_seen_at,
  e.observed_events,
  CASE WHEN src.id IS NOT NULL AND dst.id IS NOT NULL THEN e.columns_json ELSE '[]' END AS columns_json,
  e.refreshed_at
FROM {schema_q}.`lineage_edges` e
LEFT JOIN visible_products src ON e.from_product = src.id
LEFT JOIN visible_products dst ON e.to_product = dst.id
WHERE src.id IS NOT NULL OR dst.id IS NOT NULL
""".strip(),
    ]


def extract_declared_edges(
    products: list[dict[str, Any]],
    ports: list[dict[str, Any]],
) -> dict[tuple[str, str, str], dict[str, Any]]:
    """Extract ODPS-declared ``(from_product, to_product, to_port)`` edges."""
    contract_to_port: dict[str, tuple[str, str, str]] = {}
    for port in ports:
        cid = str(port.get("contract_id") or "").strip()
        pid = str(port.get("product_id") or "").strip()
        port_id = str(port.get("port_id") or "").strip()
        loc = _norm_securable(port.get("location"))
        if cid and pid:
            contract_to_port[cid] = (pid, port_id, loc)

    declared: dict[tuple[str, str, str], dict[str, Any]] = {}
    for prod in products:
        spec = prod.get("spec") if isinstance(prod.get("spec"), dict) else prod
        to_prod = str(spec.get("id") or prod.get("id") or "").strip()
        if not to_prod:
            continue

        # Port-level inputContracts (preferred precision)
        for oport in spec.get("outputPorts") or []:
            to_port = str(oport.get("id") or "").strip()
            for ic in oport.get("inputContracts") or []:
                cid = str(ic.get("id") or "").strip()
                if cid in contract_to_port:
                    from_prod, from_port, src_loc = contract_to_port[cid]
                    if from_prod != to_prod:
                        key = (from_prod, to_prod, to_port)
                        declared[key] = {
                            "from_product": from_prod,
                            "from_port": from_port,
                            "to_product": to_prod,
                            "to_port": to_port,
                            "source_securable": src_loc or None,
                            "target_securable": None,
                        }

        # Product-level inputPorts fallback
        for iport in spec.get("inputPorts") or []:
            cid = str(iport.get("contractId") or "").strip()
            from_prod = ""
            from_port = ""
            src_loc = ""
            if cid in contract_to_port:
                from_prod, from_port, src_loc = contract_to_port[cid]
            else:
                from_prod = str(iport.get("source_product") or iport.get("name") or "").strip()
            if from_prod and from_prod != to_prod:
                already_has_port_edge = any(k[0] == from_prod and k[1] == to_prod for k in declared)
                if not already_has_port_edge:
                    key = (from_prod, to_prod, "")
                    declared[key] = {
                        "from_product": from_prod,
                        "from_port": from_port or None,
                        "to_product": to_prod,
                        "to_port": None,
                        "source_securable": src_loc or None,
                        "target_securable": None,
                    }
    return declared


@dataclass
class LineageRollupReport:
    edges: list[dict[str, Any]] = field(default_factory=list)
    unmapped_observed: int = 0
    counts: dict[str, int] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "counts": self.counts,
            "unmapped_observed": self.unmapped_observed,
            "edges": self.edges,
        }


def reconcile_lineage(
    products: list[dict[str, Any]],
    ports: list[dict[str, Any]],
    observed_rows: list[dict[str, Any]],
    *,
    window_days: int = 90,
    as_of: datetime | None = None,
) -> LineageRollupReport:
    """Reconcile ODPS declared lineage with observed Unity Catalog system lineage."""
    now = as_of or datetime.now(UTC)
    cutoff = now - timedelta(days=int(window_days))
    refreshed_at = now.strftime("%Y-%m-%dT%H:%M:%SZ")

    securable_to_port: dict[str, tuple[str, str]] = {}
    for port in ports:
        loc = _norm_securable(port.get("location"))
        pid = str(port.get("product_id") or "").strip()
        port_id = str(port.get("port_id") or "").strip()
        if loc and pid:
            securable_to_port[loc] = (pid, port_id)

    declared_map = extract_declared_edges(products, ports)
    merged: dict[tuple[str, str, str], dict[str, Any]] = {}

    for key, edge in declared_map.items():
        merged[key] = {
            **edge,
            "declared": True,
            "observed": False,
            "last_seen_at": None,
            "observed_events": 0,
            "columns": set(),
        }

    unmapped = 0
    for row in observed_rows:
        src = _norm_securable(row.get("source_securable") or row.get("source_table_full_name"))
        dst = _norm_securable(row.get("target_securable") or row.get("target_table_full_name"))
        src_hit = securable_to_port.get(src)
        dst_hit = securable_to_port.get(dst)
        if not src_hit or not dst_hit:
            unmapped += 1
            continue
        from_prod, from_port = src_hit
        to_prod, to_port = dst_hit
        if from_prod == to_prod:
            continue

        # Parse timestamp and verify within window_days
        raw_ts = row.get("last_seen_at") or row.get("event_time")
        ts_iso: str | None = None
        in_window = True
        if raw_ts:
            try:
                parsed = datetime.fromisoformat(str(raw_ts).replace("Z", "+00:00"))
                if parsed.tzinfo is None:
                    parsed = parsed.replace(tzinfo=UTC)
                in_window = parsed >= cutoff
                ts_iso = parsed.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
            except ValueError:
                ts_iso = str(raw_ts)
        if not in_window:
            continue

        # Match either exact port edge or product-level declared edge
        key = (from_prod, to_prod, to_port)
        fallback_key = (from_prod, to_prod, "")
        if key not in merged and fallback_key in merged:
            entry = merged.pop(fallback_key)
            entry["to_port"] = to_port
            merged[key] = entry
        elif key not in merged:
            merged[key] = {
                "from_product": from_prod,
                "from_port": from_port,
                "to_product": to_prod,
                "to_port": to_port,
                "source_securable": src,
                "target_securable": dst,
                "declared": False,
                "observed": False,
                "last_seen_at": None,
                "observed_events": 0,
                "columns": set(),
            }

        entry = merged[key]
        entry["from_port"] = entry.get("from_port") or from_port
        entry["source_securable"] = entry.get("source_securable") or src
        entry["target_securable"] = entry.get("target_securable") or dst
        entry["observed"] = True
        entry["observed_events"] = int(entry.get("observed_events") or 0) + int(row.get("observed_events") or 1)
        if ts_iso and (not entry["last_seen_at"] or ts_iso > entry["last_seen_at"]):
            entry["last_seen_at"] = ts_iso

        cols = row.get("columns") or []
        if isinstance(cols, str):
            try:
                cols = json.loads(cols)
            except ValueError:
                cols = [c.strip() for c in cols.split(",") if c.strip()]
        for col in cols:
            if col:
                entry["columns"].add(str(col))

    edges: list[dict[str, Any]] = []
    counts = {"aligned": 0, "observed_not_declared": 0, "declared_not_seen_90d": 0}
    for key in sorted(merged):
        item = merged[key]
        if item["declared"] and item["observed"]:
            drift = "aligned"
        elif item["observed"] and not item["declared"]:
            drift = "observed_not_declared"
        else:
            drift = "declared_not_seen_90d"
        counts[drift] += 1
        cols_sorted = sorted(item["columns"])
        edge_id = f"{item['from_product']}/{item.get('from_port') or '*'}->{item['to_product']}/{item.get('to_port') or '*'}"
        edges.append({
            "edge_id": edge_id,
            "from_product": item["from_product"],
            "from_port": item.get("from_port"),
            "to_product": item["to_product"],
            "to_port": item.get("to_port"),
            "source_securable": item.get("source_securable"),
            "target_securable": item.get("target_securable"),
            "declared": bool(item["declared"]),
            "observed": bool(item["observed"]),
            "drift_status": drift,
            "last_seen_at": item.get("last_seen_at"),
            "observed_events": int(item.get("observed_events") or 0),
            "columns": cols_sorted,
            "columns_json": json.dumps(cols_sorted),
            "refreshed_at": refreshed_at,
        })

    return LineageRollupReport(edges=edges, unmapped_observed=unmapped, counts=counts)


def apply_visibility_mask(
    edges: list[dict[str, Any]],
    visible_product_ids: set[str],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Filter and mask edges for a caller with ``visible_product_ids``.

    Never discloses inaccessible product IDs, port names, securables, or columns.
    Returns ``(masked_edges, masked_nodes)``.
    """
    masked_edges: list[dict[str, Any]] = []
    masked_nodes_by_id: dict[str, dict[str, Any]] = {}

    for edge in edges:
        src_vis = edge["from_product"] in visible_product_ids
        dst_vis = edge["to_product"] in visible_product_ids
        if not src_vis and not dst_vis:
            continue

        from_id = edge["from_product"] if src_vis else _masked_node_id(edge["from_product"])
        to_id = edge["to_product"] if dst_vis else _masked_node_id(edge["to_product"])
        if not src_vis:
            masked_nodes_by_id.setdefault(from_id, {"id": from_id, "kind": "masked", "label": "Hidden local product"})
        if not dst_vis:
            masked_nodes_by_id.setdefault(to_id, {"id": to_id, "kind": "masked", "label": "Hidden local product"})

        masked_edges.append({
            "edge_id": f"{from_id}->{to_id}",
            "from_product": from_id,
            "from_port": edge.get("from_port") if src_vis else None,
            "from_masked": not src_vis,
            "to_product": to_id,
            "to_port": edge.get("to_port") if dst_vis else None,
            "to_masked": not dst_vis,
            "source_securable": edge.get("source_securable") if src_vis else None,
            "target_securable": edge.get("target_securable") if dst_vis else None,
            "declared": bool(edge.get("declared")),
            "observed": bool(edge.get("observed")),
            "drift_status": edge.get("drift_status", "aligned"),
            "last_seen_at": edge.get("last_seen_at"),
            "observed_events": int(edge.get("observed_events") or 0),
            "columns": list(edge.get("columns") or []) if (src_vis and dst_vis) else [],
            "columns_json": json.dumps(list(edge.get("columns") or []) if (src_vis and dst_vis) else []),
            "refreshed_at": edge.get("refreshed_at"),
        })

    return masked_edges, list(masked_nodes_by_id.values())


def _sql_literal(value: Any) -> str:
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, (int, float)):
        return str(value)
    escaped = str(value).replace("\\", "\\\\").replace("'", "\\'")
    return f"'{escaped}'"


def build_upsert_edges_sql(registry_schema: str, edges: list[dict[str, Any]]) -> list[str]:
    """Build deterministic atomic refresh SQL replacing ``lineage_edges`` rows."""
    schema_q = _quote_ident(registry_schema)
    if not edges:
        return [f"DELETE FROM {schema_q}.`lineage_edges`"]
    cols = (
        "edge_id", "from_product", "from_port", "to_product", "to_port",
        "source_securable", "target_securable", "declared", "observed",
        "drift_status", "last_seen_at", "observed_events", "columns_json",
        "refreshed_at",
    )
    rows_sql = ",\n  ".join(
        "(" + ", ".join(_sql_literal(e.get(col)) for col in cols) + ")"
        for e in edges
    )
    return [f"INSERT OVERWRITE TABLE {schema_q}.`lineage_edges` VALUES\n  {rows_sql}"]


def _execute_query(client: Any, warehouse_id: str, statement: str, *, max_wait_s: int = 180) -> list[dict[str, Any]]:
    import time
    from databricks.sdk.service.sql import (
        Disposition,
        ExecuteStatementRequestOnWaitTimeout,
        Format,
        StatementState,
    )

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
    if not resp.status or resp.status.state != StatementState.SUCCEEDED:
        err = getattr(resp.status, "error", None)
        raise RuntimeError(f"SQL failed: {getattr(err, 'message', resp.status)}")
    if not resp.manifest or not resp.manifest.schema:
        return []
    cols = [c.name for c in resp.manifest.schema.columns or []]
    rows: list[dict[str, Any]] = []
    chunk = resp.result
    while chunk is not None:
        rows.extend(dict(zip(cols, vals, strict=True)) for vals in chunk.data_array or [])
        if chunk.next_chunk_index is None:
            break
        chunk = client.statement_execution.get_statement_result_chunk_n(
            statement_id=resp.statement_id,
            chunk_index=chunk.next_chunk_index,
        )
    return rows


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Roll up Unity Catalog lineage & drift into group_registry.")
    parser.add_argument("--registry-schema", required=True, help="Target registry schema (catalog.schema)")
    parser.add_argument("--window-days", type=int, default=90, help="Observed lineage lookback window (1..395)")
    parser.add_argument("--warehouse-id", help="Databricks SQL Warehouse ID (required with --apply)")
    parser.add_argument("--dry-run", action="store_true", help="Print DDL and lineage rollup SQL without executing")
    parser.add_argument("--apply", action="store_true", help="Execute live rollup against Unity Catalog")
    parser.add_argument("--json", action="store_true", help="Output JSON summary")
    args = parser.parse_args(argv)

    ddl = build_lineage_ddl(args.registry_schema)
    lineage_sql = build_system_lineage_sql(args.window_days, registry_schema=args.registry_schema)

    if args.dry_run or not args.apply:
        if args.json:
            print(json.dumps({"registry_schema": args.registry_schema, "window_days": args.window_days,
                              "ddl": ddl, "system_lineage_sql": lineage_sql}, indent=2))
        else:
            for stmt in ddl:
                print(stmt + ";\n")
            print("-- System lineage rollup query:")
            print(lineage_sql + ";")
        return 0

    if not args.warehouse_id:
        print("Error: --warehouse-id is required with --apply", file=sys.stderr)
        return 2

    from databricks.sdk import WorkspaceClient

    client = WorkspaceClient()
    schema_q = _quote_ident(args.registry_schema)
    for stmt in ddl:
        _execute_query(client, args.warehouse_id, stmt)

    prod_rows = _execute_query(client, args.warehouse_id, f"SELECT id, spec_json FROM {schema_q}.`products`")
    products = [{"id": r["id"], "spec": json.loads(r["spec_json"])} for r in prod_rows if r.get("spec_json")]
    ports = _execute_query(client, args.warehouse_id, f"SELECT product_id, port_id, contract_id, location FROM {schema_q}.`ports`")
    observed = _execute_query(client, args.warehouse_id, lineage_sql)

    report = reconcile_lineage(products, ports, observed, window_days=args.window_days)
    for stmt in build_upsert_edges_sql(args.registry_schema, report.edges):
        _execute_query(client, args.warehouse_id, stmt)

    if args.json:
        print(json.dumps(report.to_dict(), indent=2))
    else:
        print(
            f"Refreshed {len(report.edges)} lineage edges in {args.registry_schema}: "
            f"aligned={report.counts['aligned']}, "
            f"observed_not_declared={report.counts['observed_not_declared']}, "
            f"declared_not_seen_90d={report.counts['declared_not_seen_90d']} "
            f"(unmapped_observed={report.unmapped_observed})."
        )
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
