"""Data Marketplace prototype as a Databricks App.

Serves the static prototype from ``static/`` and stores each user's app state
(watches, stars, drafts, saved views, request log) under ``/api/state``. In a
deployed Databricks App with a Lakebase resource the state lives in Lakebase
Postgres through a small ``psycopg_pool.ConnectionPool``, with explicit
``user_id = %s`` filters on every statement backed by forced row-level security
and a lock around one-time schema setup. Without the Lakebase resource (local
runs, tests) state lives in memory.

Identity and access:
- Users are identified by ``X-Forwarded-User`` (falling back to
  ``X-Forwarded-Email`` only when ``X-Forwarded-User`` is absent).
- Fail closed: when running in Databricks Apps (``DATABRICKS_APP_NAME`` or
  ``DATABRICKS_APP_PORT`` set) and neither header is present, every
  ``/api/state`` route (and ``/api/me`` without an OBO token) returns 401.
  Local runs keep the fixed local user ``local.user@example.com``.
- ``GET /api/me`` returns the signed-in user's id and display name, using
  on-behalf-of-user access via the Databricks SDK when
  ``X-Forwarded-Access-Token`` is present and header identity otherwise.
- Each user is capped at 200 keys and 256 KiB UTF-8 per value (413 on excess).

The prototype's catalogue data is invented.
"""
from __future__ import annotations

import base64
import csv
import hashlib
import io
import json
import os
import re
import threading
import time
from collections import deque
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager, contextmanager
from contextvars import ContextVar
from copy import deepcopy
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Any, Protocol
from urllib.parse import quote
from uuid import uuid4

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from mcp.server.mcpserver import Context, MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import CallToolResult, TextContent, ToolAnnotations
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

STATIC = Path(os.getenv("MKT_STATIC_DIR", Path(__file__).parent / "static"))
KEY_PREFIX = "mkt."
MAX_KEY = 200
MAX_KEYS = 200
MAX_VALUE = 256 * 1024
LOCAL_USER = "local.user@example.com"
REGISTRY_TABLES = (
    "repositories", "products", "ports", "contracts", "product_parts", "quality_results", "ingest_errors",
)
ROLLUP_REGISTRY_TABLES = (
    "v_lineage_edges", "kpi_weekly", "product_usage_weekly", "product_cost_weekly", "uc_dq_monitoring",
)
FORBIDDEN_USAGE_KEYS = frozenset({
    "executed_by", "user_email", "user_id", "user_name", "username", "principal_email", "person", "actor_email",
})
REGISTRY_CACHE_SECONDS = 60

_PII_OR_CREDENTIAL_RE = re.compile(
    r"\S+@[\w.\[\]:-]+|\bbearer\s+\S+|"
    r"\b(?:api[_ -]?key|(?:access[_ -]?|refresh[_ -]?)?token|(?:client[_ -]?)?secret(?:[_ -]?key)?)"
    r"['\"]?\s*[:=]\s*['\"]?\S+|\bdapi[a-z0-9]{16,}|"
    r"\bsk-[a-z0-9_-]{16,}|\bgh[pousr]_[a-z0-9]{20,}|\bgithub_pat_[a-z0-9_]{20,}|"
    r"\beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+",
    re.IGNORECASE,
)

_CONCEPT_EXPANSIONS: dict[str, tuple[str, ...]] = {
    "car": ("motor", "vehicle", "auto"),
    "auto": ("motor", "vehicle", "car"),
    "vehicle": ("motor", "car", "auto"),
    "accident": ("incident", "loss", "fnol", "claim", "claims"),
    "crash": ("incident", "loss", "fnol", "claim", "claims"),
    "intake": ("notification", "fnol", "contact"),
    "fnol": ("notification", "incident", "claims"),
    "bill": ("cost", "payment", "payments", "billing", "spend"),
    "spend": ("cost", "billing", "payment", "payments"),
    "payout": ("payment", "payments", "reserve", "reserving", "claim"),
    "client": ("customer", "policyholder", "broker"),
    "home": ("property", "household"),
    "house": ("home", "property"),
    "fraud": ("scoring", "risk", "anomaly"),
    "kpi": ("metric", "measure", "performance"),
}


def _active_announcements(items: list[dict] | None, now: datetime | None = None) -> list[dict]:
    """Filter announcements strictly to those active at ``now`` (startsAt <= now <= endsAt)."""
    if not items:
        return []
    current = now or datetime.now(UTC)
    active: list[dict] = []
    for raw in items:
        if not isinstance(raw, dict):
            continue
        start_s, end_s = raw.get("startsAt"), raw.get("endsAt")
        try:
            start = datetime.fromisoformat(str(start_s).replace("Z", "+00:00")) if start_s else None
            end = datetime.fromisoformat(str(end_s).replace("Z", "+00:00")) if end_s else None
            if start and start.tzinfo is None:
                start = start.replace(tzinfo=UTC)
            if end and end.tzinfo is None:
                end = end.replace(tzinfo=UTC)
        except ValueError:
            continue
        if start and current < start:
            continue
        if end and current > end:
            continue
        sev = str(raw.get("severity") or "notice").lower()
        if sev not in {"notice", "warning", "deprecation", "critical"}:
            sev = "notice"
        active.append({
            "id": str(raw.get("id") or ""),
            "severity": sev,
            "title": str(raw.get("title") or ""),
            "message": str(raw.get("message") or ""),
            "startsAt": start_s,
            "endsAt": end_s,
        })
    return active


def _load_github_pr_module():
    import importlib.util
    here = Path(__file__).resolve().parent
    candidates = (
        here / "github_pr.py",
        here / "tools" / "github_pr.py",
        here.parent / "tools" / "github_pr.py",
    )
    mod_path = next((p for p in candidates if p.is_file()), None)
    if mod_path is None:
        raise RuntimeError("github_pr helper unavailable")
    spec = importlib.util.spec_from_file_location("mkt_github_pr", mod_path)
    if spec is None or spec.loader is None:
        raise RuntimeError("github_pr helper unavailable")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _default_vector_search_client(index_name: str, query: str, limit: int) -> list[dict[str, Any]]:
    from databricks.sdk import WorkspaceClient

    resp = WorkspaceClient().vector_search_indexes.query_index(
        index_name=index_name,
        columns=["product_id"],
        query_text=query,
        num_results=max(1, min(int(limit), 50)),
    )
    manifest = getattr(resp, "manifest", None)
    cols = [c.name for c in (getattr(manifest, "columns", None) or [])]
    data_array = getattr(getattr(resp, "result", None), "data_array", None) or []
    hits: list[dict[str, Any]] = []
    for row in data_array:
        mapped = dict(zip(cols, row, strict=False)) if cols else {}
        pid = mapped.get("product_id") or (row[0] if row else None)
        score = mapped.get("score") or (row[-1] if len(row) > 1 else 0.0)
        if pid:
            hits.append({"product_id": str(pid), "score": float(score or 0.0)})
    return hits


def _semantic_search_products(
    current: dict,
    query: str,
    *,
    domain: str | None = None,
    business_unit: str | None = None,
    limit: int = 10,
    vector_client: Any = None,
) -> dict[str, Any]:
    """Hybrid conceptual / Databricks Vector Search strictly post-filtered to visible products."""
    visible_by_id = {p["spec"]["id"]: p for p in current["products"]}
    allowed_ids = {
        pid for pid, p in visible_by_id.items()
        if (not domain or p["spec"].get("domain") == domain)
        and (not business_unit or p["spec"].get("tenant") == business_unit)
    }
    contracts = current.get("contracts", {})

    def _entry(product: dict, score: float, matched_on: list[str]) -> dict[str, Any]:
        spec, reg = product["spec"], product["registry"]
        return {
            "id": spec["id"],
            "name": spec.get("name"),
            "domain": spec.get("domain"),
            "business_unit": spec.get("tenant"),
            "owner": spec.get("team", {}).get("name"),
            "stand_code": f"{spec.get('domain')}·{reg.get('aisle', 0):02}·{reg.get('stand', 0):02}",
            "certification": reg.get("certification", "none"),
            "status": spec.get("status"),
            "score": round(float(score), 4),
            "matched_on": matched_on[:6],
            "purpose": (spec.get("description") or {}).get("purpose", ""),
        }

    index_name = (os.getenv("MKT_VECTOR_SEARCH_INDEX") or "").strip()
    if index_name and vector_client is not None:
        raw_hits = vector_client(index_name, query, max(limit * 3, 20))
        results: list[dict[str, Any]] = []
        seen: set[str] = set()
        for hit in raw_hits:
            pid = str(hit.get("product_id") or hit.get("id") or "")
            # Strict visibility post-filter: drop any product outside caller's visible UC set!
            if pid not in allowed_ids or pid in seen:
                continue
            seen.add(pid)
            results.append(_entry(visible_by_id[pid], float(hit.get("score") or 0.0), list(hit.get("matched_on") or ["vector_index"])))
            if len(results) >= limit:
                break
        return {"mode": "vector_search", "index": index_name, "results": results}

    # Deterministic conceptual token + synonym scoring fallback (works offline & without ES/VS)
    stop_words = {"the", "and", "for", "with", "from", "that", "this", "not", "are", "was", "have", "all", "into"}
    base_tokens = [t for t in re.findall(r"[a-z0-9]+", query.lower()) if len(t) >= 2 and t not in stop_words]
    expanded: dict[str, float] = {}
    for tok in base_tokens:
        expanded[tok] = max(expanded.get(tok, 0.0), 1.0)
        for syn in _CONCEPT_EXPANSIONS.get(tok, ()):
            expanded[syn] = max(expanded.get(syn, 0.0), 0.75)

    scored: list[tuple[float, dict[str, Any]]] = []
    for pid in sorted(allowed_ids):
        product = visible_by_id[pid]
        spec = product["spec"]
        desc = spec.get("description") or {}
        name_text = f"{spec.get('name', '')} {pid.replace('_', ' ')}".lower()
        desc_text = f"{desc.get('purpose', '')} {desc.get('usage', '')}".lower()
        col_chunks: list[str] = []
        for port in spec.get("outputPorts") or []:
            col_chunks.append(str(port.get("name") or ""))
            doc = (contracts.get(port.get("contractId")) or {}).get("doc") or {}
            for sch in doc.get("schema") or []:
                for prop in sch.get("properties") or []:
                    col_chunks.append(" ".join([
                        str(prop.get("name") or ""),
                        str(prop.get("businessName") or ""),
                        str(prop.get("description") or ""),
                        " ".join(str(s) for s in (prop.get("synonyms") or [])),
                    ]))
        col_text = " ".join(col_chunks).lower()

        score = 0.0
        matched: list[str] = []
        for term, weight in expanded.items():
            pat = rf"\b{re.escape(term)}\b" if len(term) < 4 else rf"\b{re.escape(term)}"
            hit = False
            if re.search(pat, name_text):
                score += 3.0 * weight
                hit = True
            if re.search(pat, desc_text):
                score += 1.8 * weight
                hit = True
            if re.search(pat, col_text):
                score += 1.2 * weight
                hit = True
            if hit:
                matched.append(term)
        if score > 0:
            scored.append((score, _entry(product, score, sorted(set(matched)))))

    scored.sort(key=lambda item: (-item[0], item[1]["id"]))
    return {"mode": "conceptual_fallback", "results": [item[1] for item in scored[:limit]]}


def build_context_pack(data: dict, product_id: str, port_id: str) -> dict:
    """Project MKT_DATA into at most 16 KiB of compact UTF-8 JSON, without I/O.

    Keep this projection in step with buildContextPack in prototype/app.js.
    Protected metadata that cannot fit is refused instead of silently cut.
    """
    product = next((p for p in data["products"] if p["spec"]["id"] == product_id), None)
    if product is None:
        raise ValueError("Unknown product")
    spec, registry = product["spec"], product["registry"]
    port = next((p for p in spec.get("outputPorts", []) if p["id"] == port_id), None)
    if port is None:
        raise ValueError("Unknown output port")
    contract = data["contracts"].get(port.get("contractId"))
    if contract is None:
        raise ValueError("Unknown port contract")
    doc, results = contract["doc"], contract.get("registry", {})

    def extensions(record):
        return {p["property"]: p["value"] for p in record.get("customProperties", [])
                if p.get("vendor") == "data-marketplace"}

    props = extensions(port)
    server = next(iter(doc.get("servers", [])), {})
    kind = props.get("portKind") or {
        "tables": "table", "views": "view", "metricViews": "metric_view", "files": "volume", "models": "model",
        "functions": "function", "vectorIndexes": "vector_index", "mcpServices": "mcp_service",
        "shares": "share", "topics": "topic",
    }.get(port.get("type"), port.get("type"))
    platform = props.get("platform") or registry.get("platform") or server.get("type", "databricks")
    first_schema = next(iter(doc.get("schema", [])), {})
    location = props.get("location") or props.get("securable") or server.get("location") or ".".join(
        str(value) for value in (server.get("catalog") or server.get("database") or server.get("project"),
                                server.get("schema") or server.get("dataset"),
                                first_schema.get("physicalName") or first_schema.get("name")) if value)
    mode = props.get("requestMode") or results.get("request_mode", "request")
    replacements = {"catalog.schema.object": location, "location": location, "dataProductId": product_id,
                    "product": product_id, "outputPortId": port_id, "port": port_id,
                    "platform": platform, "dataContractId": doc.get("id", port.get("contractId"))}
    destination = re.sub(r"\{([^{}]+)\}", lambda match: quote(str(replacements[match[1]]), safe="~()*!.'-_")
                         if match[1] in replacements else match[0], props.get("requestUrl", ""))
    access = {
        "request_mode": mode,
        "destination": None if mode in {"hidden", "disabled"} else destination or (
            "Access management system" if mode == "request" else None),
        "ask_for": {"product_id": product_id, "port_id": port_id, "contract_id": doc.get("id"),
                    "contract_version": doc.get("version"), "location": location,
                    "provide": ["requesting principal", "intended purpose"]},
        "note": props.get("requestNote", ""),
    }
    fields = ("name", "businessName", "logicalType", "semanticType", "description", "classification", "required",
              "primaryKey", "synonyms")

    def column(prop):
        value = {key: deepcopy(prop[key]) for key in fields if key in prop}
        if "properties" in prop:
            value["properties"] = [column(child) for child in prop["properties"]]
        return value

    schema = [{**{key: deepcopy(s[key]) for key in ("name", "businessName", "description") if key in s},
               "properties": [column(p) for p in s.get("properties", [])]} for s in doc.get("schema", [])]
    relationships, definitions, rules, entity_context = [], [], [], []

    def collect(record, path, field=None):
        relationships.extend({"path": path, **deepcopy(r)} for r in record.get("relationships", []))
        definitions.extend({"path": path, **deepcopy(d)} for d in record.get("authoritativeDefinitions", []))
        if "context" in record and path not in {"product", "port", "contract"}:
            entity_context.append({"path": path, "context": deepcopy(record["context"])})
        for rule in record.get("quality", []):
            result = results.get("quality_results", {}).get(rule.get("id"),
                results.get("quality_results", {}).get(rule.get("dimension"), "unknown"))
            if field:
                result = {"pass": "passed", "fail": "failed"}.get(results.get("property_results", {}).get(field), "unknown")
            rules.append({"path": path, "rule": deepcopy(rule), "result": deepcopy(result)})
        for index, child in enumerate(record.get("properties", [])):
            collect(child, f"{path}/properties/{index}", child.get("name"))

    collect(spec, "product")
    collect(port, "port")
    collect(doc, "contract")
    for index, item in enumerate(doc.get("schema", [])):
        collect(item, f"schema/{index}")
    context = {key: deepcopy(record["context"]) for key, record in (("product", spec), ("port", port), ("contract", doc))
               if "context" in record}
    if entity_context:
        context["entities"] = entity_context
    description = spec.get("description", {})
    team = spec.get("team", {})
    active_ann = _active_announcements(spec.get("announcements"))
    pack = {
        "product": {"id": product_id, "name": spec.get("name"),
                    "stand_code": f"{spec.get('domain')}·{registry.get('aisle', 0):02}·{registry.get('stand', 0):02}",
                    "domain": spec.get("domain"), "business_unit": spec.get("tenant"), "owner": team.get("name"),
                    "steward": [m.get("username") or m.get("name") for m in team.get("members", [])
                                if m.get("role") == "steward"],
                    "certification": registry.get("certification", "none"), "status": spec.get("status")},
        "port": {"id": port_id, "name": port.get("name"), "kind": kind, "platform": platform, "location": location},
        "purpose": description.get("purpose", ""), "usage": description.get("usage", ""),
        "limitations": description.get("limitations", ""), "schema": schema,
        "relationships": relationships, "authoritativeDefinitions": definitions,
        "quality": {"rules": rules, "latest": deepcopy(results.get("ci", {})),
                    "dimensions": deepcopy(results.get("quality_results", {})),
                    "columns": deepcopy(results.get("property_results", {}))},
        "sla": {"properties": deepcopy(doc.get("slaProperties", [])), "state": registry.get("health", {}).get("sla", "unknown")},
        "terms_of_use": deepcopy(doc.get("description", {})),
        **({"announcements": active_ann} if active_ann else {}),
        **({"context": context} if context else {}), "access": access, "sample_query": None,
        "sources": {"spec": _source(registry.get("source", {})), "contract": _source(results.get("source", {}))},
    }
    documented_query = doc.get("sampleQuery") or next(
        (p["value"] for p in doc.get("customProperties", []) if p["property"] == "sampleQuery"), None)
    if not documented_query and isinstance(doc.get("context"), dict):
        documented_query = next((p["value"] for statement in doc["context"].get("verifiedStatements", [])
                                 for p in statement.get("customProperties", []) if p["property"] in {"sql", "sampleQuery"}), None)

    def query():
        if documented_query:
            return documented_query
        columns = schema[0]["properties"] if schema else []
        if kind == "model" and location:
            inputs = ", ".join("'" + p["name"].replace("'", "''") + "', `" +
                               p["name"].replace("`", "``") + "`" for p in columns)
            argument = f"named_struct({inputs})" if columns else "input_data"
            return "SELECT ai_query('" + location.replace("'", "''") + f"', {argument}) AS prediction"
        if kind not in {"table", "view", "metric_view"} or not location:
            return None
        if not columns:
            return None
        mark = '"' if platform in {"snowflake", "postgres"} else "`"

        def identifier(value):
            if platform == "sqlserver":
                return "[" + value.replace("]", "]]") + "]"
            return mark + value.replace(mark, mark * 2) + mark

        target = identifier(location) if platform == "bigquery" else ".".join(identifier(p) for p in location.split("."))
        names = [f"MEASURE({identifier(p['name'])}) AS {identifier(p['name'])}" if
                 kind == "metric_view" and p.get("semanticType") == "measure" else identifier(p["name"]) for p in columns]
        prefix = "SELECT TOP 10 " if platform == "sqlserver" else "SELECT "
        return prefix + ", ".join(names) + " FROM " + target + (" GROUP BY ALL" if kind == "metric_view" and any(
            p.get("semanticType") == "measure" for p in columns) else "") + ("" if platform == "sqlserver" else " LIMIT 10")

    pack["sample_query"] = query()

    def fits():
        return len(json.dumps(pack, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) <= 16 * 1024

    if fits():
        return pack
    pack["truncated"] = {"column_descriptions": 0, "optional_columns": 0}

    def columns_in(items):
        for item in items:
            yield item
            yield from columns_in(item.get("properties", []))

    columns = [p for s in schema for p in columns_in(s["properties"])]
    shortened = set()
    for length in (160, 0):
        for index, prop in enumerate(columns):
            text = prop.get("description", "")
            if len(text) > length:
                prop["description"] = text[:length] + "…" if length else ""
                shortened.add(index)
        pack["truncated"]["column_descriptions"] = len(shortened)
        if fits():
            return pack

    def drop_optional(items):
        for index in range(len(items) - 1, -1, -1):
            prop = items[index]
            if not any(p.get("required") or p.get("primaryKey") for p in columns_in([prop])):
                items.pop(index)
                pack["truncated"]["optional_columns"] += 1
                pack["sample_query"] = query()
                if fits():
                    return True
            elif drop_optional(prop.get("properties", [])):
                return True
        return False

    for item in reversed(schema):
        if drop_optional(item["properties"]):
            return pack
    raise ValueError("Context pack exceeds 16 KiB; protected metadata cannot be shortened")


def _json_value(value: Any, default: Any) -> Any:
    return json.loads(value) if isinstance(value, str) else value if value is not None else deepcopy(default)


def _registry_query(client: Any, warehouse: str, schema: str, table: str) -> list[dict]:
    from databricks.sdk.service.sql import (
        Disposition,
        ExecuteStatementRequestOnWaitTimeout,
        Format,
        StatementState,
    )

    qualified = ".".join(f"`{part}`" for part in (*schema.split("."), table))
    response = client.statement_execution.execute_statement(
        warehouse_id=warehouse, statement=f"SELECT * FROM {qualified}",
        disposition=Disposition.INLINE, format=Format.JSON_ARRAY, wait_timeout="50s",
        on_wait_timeout=ExecuteStatementRequestOnWaitTimeout.CANCEL,
    )
    if not response.status or response.status.state != StatementState.SUCCEEDED:
        raise RuntimeError("Registry query did not succeed")
    manifest = response.manifest
    if not manifest or not manifest.schema or manifest.truncated:
        raise RuntimeError("Incomplete registry result")
    columns = [column.name for column in manifest.schema.columns or []]
    rows = []
    chunk = response.result
    while chunk is not None:
        rows.extend(dict(zip(columns, values, strict=True)) for values in chunk.data_array or [])
        if chunk.next_chunk_index is None:
            break
        chunk = client.statement_execution.get_statement_result_chunk_n(
            statement_id=response.statement_id, chunk_index=chunk.next_chunk_index,
        )
    if manifest.total_row_count is not None and len(rows) != manifest.total_row_count:
        raise RuntimeError("Incomplete registry rows")
    return rows


def _source(row: dict) -> dict:
    return {key: row.get(key) for key in ("repository", "path", "commit")}


def _ci(row: dict) -> dict:
    checks = _json_value(row.get("ci_json"), {})
    if "status" not in checks:
        results = set(checks.values())
        if results & {"failed", "failure", "error", "cancelled", "timed_out", "action_required"}:
            status = "failed"
        elif results and results <= {"passed", "success", "skipped", "neutral"}:
            status = "passed"
        else:
            status = "running" if results else "unknown"
        checks["status"] = status
    checks.setdefault("checked_at", row.get("committed_at") or "")
    return checks


def _registry_ports(spec: dict, rows: list[dict]) -> list[dict]:
    original = {port["id"]: port for port in spec.get("outputPorts", [])}
    used = {cp["value"] for port in original.values() for cp in port.get("customProperties", []) if cp["property"] == "suffix"}
    ports = []
    for row in sorted(rows, key=lambda row: row["port_id"]):
        port = deepcopy(original.get(row["port_id"], {}))
        port.update(id=row["port_id"], version=row["version"], contractId=row["contract_id"])
        port.setdefault("name", row["port_id"].replace("_", " ").title())
        port.setdefault("type", {
            "table": "tables", "view": "views", "metric_view": "metricViews", "volume": "files", "function": "functions",
            "model": "models", "vector_index": "vectorIndexes", "mcp_service": "mcpServices", "share": "shares", "topic": "topics",
        }[row["kind"]])
        properties = port.setdefault("customProperties", [])
        app_properties = {cp["property"]: cp for cp in properties if cp.get("vendor") == "data-marketplace"}
        suffix = app_properties.get("suffix", {}).get("value")
        if not suffix:
            number = 1
            while f"p{number}" in used:
                number += 1
            suffix = f"p{number}"
            used.add(suffix)
        values = {"portKind": row["kind"], "platform": row["platform"], "location": row["location"],
                  "securable": row["location"], "suffix": suffix,
                  "requestMode": app_properties.get("requestMode", {}).get("value", "request")}
        for key, value in values.items():
            if key in app_properties:
                app_properties[key]["value"] = value
            else:
                properties.append({"property": key, "value": value, "vendor": "data-marketplace"})
        ports.append(port)
    return ports


def _product_defaults(spec: dict, row: dict, seed: dict, used_stands: set[tuple]) -> dict:
    domain = next(domain for domain in seed["domains"] if domain["hall"] == spec["domain"])
    owner_kind = row.get("owner_kind") or "bu"
    aisle = 0 if owner_kind == "domain" else domain["capabilities"][0]["aisle"]
    stand = 1
    while (spec["domain"], aisle, stand) in used_stands:
        stand += 1
    used_stands.add((spec["domain"], aisle, stand))
    props = {cp["property"]: cp["value"] for port in spec["outputPorts"][:1] for cp in port["customProperties"]}
    platform = props.get("platform", "databricks")
    groups = _json_value(row.get("browse_groups"), [])
    return {
        "aisle": aisle, "stand": stand, "publication": "global", "owner_kind": owner_kind,
        "registry_entry": owner_kind == "bu", "platform": platform,
        "registration": "native" if platform == "databricks" else "external", "certification": "none",
        "visibility": "group" if "all_account_users" in groups else "bu", "browse_groups": groups,
        "listing_groups": groups, "health": {"freshness_hours": 0, "completeness_pct": 0, "sla": "at_risk",
                                               "dq_score": 0, "maturity_score": 0},
        "use": {"reader_groups_by_bu": {}, "queries_30d": 0, "cross_bu_reads_30d": 0, "cost_eur_month": 0,
                "use_cases": [], "weekly_queries": [], "requests_30d": 0},
        "stars": 0, "releases": [], "open_prs": [], "request_destination": False, "promotion_stage": "Local",
        "quality_history": [{"date": (row.get("committed_at") or "Unknown")[:10], "passed": False}],
        "catalog": props.get("location", "").split(".")[0], "build": "domain_team", "parts": [],
    }


def _registry_data(seed: dict, tables: dict[str, list[dict]]) -> dict:
    seed_products = {p["spec"]["id"]: p["registry"] for p in seed["products"]}
    used_stands = {(p["spec"]["domain"], p["registry"]["aisle"], p["registry"]["stand"]) for p in seed["products"]}
    contracts = {}
    for row in tables["contracts"]:
        if str(row.get("is_latest")).lower() not in {"true", "1"}:
            continue
        cid = row["contract_id"]
        doc = _json_value(row["doc_json"], {})
        reg = deepcopy(seed["contracts"].get(cid, {}).get("registry", {}))
        reg.setdefault("property_results", {p["name"]: "no_rule" for s in doc.get("schema", []) for p in s.get("properties", [])})
        dimensions = {rule["dimension"]: "unknown" for s in doc.get("schema", []) for rule in s.get("quality", [])}
        reg.setdefault("quality_results", dimensions)
        reg.setdefault("request_mode", "request")
        reg.update(source=_source(row), ci=_ci(row))
        previous = [{"doc": _json_value(old["doc_json"], {})} for old in tables["contracts"]
                    if old["contract_id"] == cid and old["version"] != row["version"]]
        if previous:
            reg["previous_versions"] = previous
        reg.setdefault("previous_versions", [])
        if row.get("conformance"):
            value = row["conformance"]
            reg["conformance"] = _json_value(value, {}) if value.startswith("{") else {"status": value}
        runs = [run for run in tables["quality_results"] if run["contract_id"] == cid]
        if runs:
            latest = max(runs, key=lambda run: run["run_at"])
            reg["ci"].update(status=latest["result"], checked_at=latest["run_at"])
            checks = _json_value(latest["checks_json"], {})
            reg["quality_results"] = dict(dimensions)
            if isinstance(checks, dict):
                reg["quality_results"].update(checks)
            else:
                properties = {}
                for check in checks:
                    result = check["result"]
                    dimension = check.get("dimension")
                    if dimension and reg["quality_results"].get(dimension) != "failed":
                        reg["quality_results"][dimension] = result
                    field = check.get("field")
                    if field and properties.get(field) != "fail":
                        properties[field] = {"passed": "pass", "failed": "fail"}.get(result, "no_rule")
                reg["property_results"].update(properties)
        contracts[cid] = {"doc": doc, "registry": reg}

    products = []
    for row in sorted(tables["products"], key=lambda row: row["id"]):
        spec = _json_value(row["spec_json"], {})
        spec["outputPorts"] = _registry_ports(spec, [p for p in tables["ports"] if p["product_id"] == row["id"]])
        if row["id"] in seed_products:
            reg = deepcopy(seed_products[row["id"]])
        else:
            reg = _product_defaults(spec, row, seed, used_stands)
        reg.update(source=_source(row), ci=_ci(row))
        reg["browse_groups"] = _json_value(row.get("browse_groups"), reg.get("browse_groups", []))
        old_parts = {part["bu"]: part for part in reg.get("parts", [])}
        parts = []
        for part_row in tables["product_parts"]:
            if part_row["domain_product_id"] != row["id"]:
                continue
            contract = contracts[part_row["part_contract_id"]]
            part = deepcopy(old_parts.get(part_row["bu"], {}))
            part.update(bu=part_row["bu"], source_product=part_row["part_product_id"],
                        contract_id=part_row["part_contract_id"], group_contract_id=part_row["implements"].rsplit("@", 1)[0],
                        version=contract["doc"]["version"])
            for key, value in {"part_schema": "", "status": "missing", "last_delivery": None, "sla": "Unknown"}.items():
                part.setdefault(key, value)
            value = part_row["conformance"]
            contract["registry"]["conformance"] = _json_value(value, {}) if value.startswith("{") else {"status": value}
            parts.append(part)
        if "parts" in reg or parts:
            reg["parts"] = parts
        if parts:
            reg["build"] = "parts"
        products.append({"spec": spec, "registry": reg})
    seed.update(products=products, contracts=contracts, repositories=deepcopy(tables["repositories"]))
    # Refresh Group publication policy counts from live registry products and contracts.
    global_prods = [p for p in products if p["registry"].get("publication") == "global"]
    for policy in seed.get("policies") or []:
        pid = policy.get("id")
        failing: list[str] = []
        for prod in global_prods:
            spec_p = prod["spec"]
            out_ports = spec_p.get("outputPorts") or []
            if pid == "GP-01" and (not (spec_p.get("team") or {}).get("name") or any(pt.get("contractId") not in contracts for pt in out_ports)):
                failing.append(spec_p["id"])
            elif pid == "GP-03" and any(
                not any(str(t.get("url") or "").startswith("glossary://term/TERM-") for t in (prop.get("authoritativeDefinitions") or []))
                for pt in out_ports
                if pt.get("contractId") in contracts
                for sch in (contracts[pt["contractId"]]["doc"].get("schema") or [])
                for prop in (sch.get("properties") or [])
            ):
                failing.append(spec_p["id"])
            elif pid == "GP-04" and any(
                not (contracts.get(pt.get("contractId"), {}).get("doc", {}).get("slaProperties"))
                for pt in out_ports
                if next((cp.get("value") for cp in (pt.get("customProperties") or []) if cp.get("property") == "portKind"), pt.get("kind", "")) in {"table", "view"}
            ):
                failing.append(spec_p["id"])
        policy.update(checked=len(global_prods), failing_product_ids=failing, failing=len(failing), passing=len(global_prods) - len(failing))
    sync_times = [str(r.get("last_sync_at") or r.get("committed_at") or "") for r in tables.get("repositories") or [] if r.get("last_sync_at") or r.get("committed_at")]
    if sync_times:
        latest_sync = max(sync_times)
        m_ts = re.match(r"^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})", latest_sync)
        if m_ts:
            seed.setdefault("meta", {})["refreshed_at"] = f"{m_ts.group(1)} {m_ts.group(2)} UTC"
    _apply_rollup_tables(seed, tables)
    return seed


def _apply_rollup_tables(seed: dict, tables: dict[str, list[dict]]) -> None:
    """Overlay optional lineage and observability rollup tables onto the registry catalogue payload."""
    products_by_id = {p["spec"]["id"]: p for p in seed["products"]}
    contracts = seed["contracts"]

    # Live observed + declared lineage & drift (masked endpoints preserved, zero private leakage)
    if "v_lineage_edges" in tables and tables["v_lineage_edges"] is not None:
        live_edges = []
        existing_nodes = {n["id"]: n for n in seed.get("lineage_nodes", [])}
        for row in tables["v_lineage_edges"]:
            from_id = str(row.get("from_product") or "").strip()
            to_id = str(row.get("to_product") or "").strip()
            if not from_id or not to_id:
                continue
            from_masked = str(row.get("from_masked", "")).lower() in {"true", "1"} or from_id.startswith("masked:")
            to_masked = str(row.get("to_masked", "")).lower() in {"true", "1"} or to_id.startswith("masked:")
            if from_masked:
                existing_nodes.setdefault(from_id, {"id": from_id, "kind": "masked", "label": "Hidden local product"})
            if to_masked:
                existing_nodes.setdefault(to_id, {"id": to_id, "kind": "masked", "label": "Hidden local product"})
            from_port = None if from_masked else row.get("from_port")
            to_port = None if to_masked else row.get("to_port")
            from_ref = f"{from_id}/{from_port}" if from_port else from_id
            to_ref = f"{to_id}/{to_port}" if to_port else to_id
            cols = [] if (from_masked or to_masked) else _json_value(row.get("columns_json"), [])
            declared = str(row.get("declared", "")).lower() in {"true", "1"}
            observed = str(row.get("observed", "")).lower() in {"true", "1"}
            drift = str(row.get("drift_status") or (
                "aligned" if (declared and observed) else ("observed_not_declared" if observed else "declared_not_seen_90d")
            ))
            live_edges.append({
                "from": from_ref,
                "to": to_ref,
                "declared": declared,
                "observed": observed,
                "drift_status": drift,
                "last_seen_at": row.get("last_seen_at"),
                "columns": cols if isinstance(cols, list) else [],
            })
        seed["lineage_edges"] = live_edges
        seed["lineage_nodes"] = list(existing_nodes.values())

    # Group/BU aggregated product usage (strictly zero person-level telemetry)
    if "product_usage_weekly" in tables and tables["product_usage_weekly"]:
        usage_rows = tables["product_usage_weekly"]
        weeks = sorted({str(r.get("week_start") or "") for r in usage_rows if r.get("week_start")})
        recent_4w = set(weeks[-4:]) if weeks else set()
        recent_12w = weeks[-12:]
        usage_agg: dict[str, dict[str, Any]] = {
            pid: {"q30": 0, "q90": 0, "xbu30": 0, "groups": {}, "weekly": {}}
            for pid in products_by_id
        }
        for row in usage_rows:
            if FORBIDDEN_USAGE_KEYS.intersection(k.lower() for k in row.keys()):
                raise ValueError("Person-level usage columns are forbidden in product_usage_weekly")
            pid = str(row.get("product_id") or "")
            if pid not in usage_agg:
                continue
            slot = usage_agg[pid]
            owner_bu = str(products_by_id[pid]["spec"].get("tenant") or "")
            consumer_bu = str(row.get("consumer_bu") or "")
            wk = str(row.get("week_start") or "")
            q = int(float(row.get("query_count") or 0))
            grp = int(float(row.get("reader_group_count") or 0))
            slot["q90"] += q
            if wk:
                slot["weekly"][wk] = slot["weekly"].get(wk, 0) + q
            if not recent_4w or wk in recent_4w:
                slot["q30"] += q
                if consumer_bu and consumer_bu != owner_bu and consumer_bu != "UNKNOWN":
                    slot["xbu30"] += q
            if grp > 0 and consumer_bu and consumer_bu != "UNKNOWN":
                slot["groups"][consumer_bu] = max(slot["groups"].get(consumer_bu, 0), grp)
        for pid, slot in usage_agg.items():
            use = products_by_id[pid]["registry"].setdefault("use", {})
            use["queries_30d"] = slot["q30"]
            use["cross_bu_reads_30d"] = slot["xbu30"]
            use["reader_groups_by_bu"] = dict(sorted(slot["groups"].items()))
            use["weekly_queries"] = [slot["weekly"].get(w, 0) for w in recent_12w] if recent_12w else []
            use["unused_90d"] = slot["q90"] == 0

    # Tagged billing cost per product (None when untagged)
    if "product_cost_weekly" in tables and tables["product_cost_weekly"] is not None:
        cost_map = {str(r.get("product_id") or ""): r for r in tables["product_cost_weekly"]}
        for pid, prod in products_by_id.items():
            if pid in cost_map:
                raw_cost = cost_map[pid].get("cost_eur_month")
                prod["registry"].setdefault("use", {})["cost_eur_month"] = (
                    round(float(raw_cost), 2) if raw_cost is not None and raw_cost != "" else None
                )

    # Native Unity Catalog Data Quality Monitoring alongside ODCS CI
    if "uc_dq_monitoring" in tables and tables["uc_dq_monitoring"] is not None:
        by_prod: dict[str, list[dict[str, Any]]] = {}
        for row in tables["uc_dq_monitoring"]:
            pid = str(row.get("product_id") or "")
            cid = str(row.get("contract_id") or "")
            raw_status = str(row.get("status") or row.get("monitor_status") or "unknown").lower()
            norm_status = "passed" if raw_status in {"healthy", "passed", "ok"} else (
                "failed" if raw_status in {"unhealthy", "failed", "anomaly"} else "unknown"
            )
            entry = {
                "port_id": str(row.get("port_id") or ""),
                "contract_id": cid,
                "source": "uc_monitor",
                "source_label": "UC Monitor",
                "status": norm_status,
                "freshness_status": str(row.get("freshness_status") or "unknown").lower(),
                "completeness_status": str(row.get("completeness_status") or "unknown").lower(),
                "checked_at": str(row.get("checked_at") or ""),
            }
            if cid and cid in contracts:
                contracts[cid].setdefault("registry", {})["uc_monitor"] = entry
            if pid in products_by_id:
                by_prod.setdefault(pid, []).append(entry)
        for pid, entries in by_prod.items():
            products_by_id[pid]["registry"]["uc_monitor_checks"] = entries

    # Live weekly KPI snapshots + configured governance target lines
    if "kpi_weekly" in tables and tables["kpi_weekly"]:
        rows = tables["kpi_weekly"]
        weeks = sorted({str(r.get("week_start") or "") for r in rows if r.get("week_start")})[-12:]
        grouped: dict[str, list[dict[str, Any]]] = {}
        for r in rows:
            kid = str(r.get("kpi_id") or "").strip()
            if kid:
                grouped.setdefault(kid, []).append(r)
        seed_items = {it["id"]: it for it in seed.get("kpis", {}).get("items", [])}
        bu_regions = {bu["id"]: bu["region"] for bu in seed.get("bus", [])}
        live_items = []
        for kid, krows in grouped.items():
            krows_sorted = sorted(krows, key=lambda x: str(x.get("week_start") or ""))
            latest = krows_sorted[-1]
            by_wk = {str(r.get("week_start") or ""): float(r.get("value") or 0) for r in krows_sorted}
            series = [by_wk.get(w, float(latest.get("value") or 0)) for w in weeks] if weeks else [float(latest.get("value") or 0)]
            while len(series) < 5:
                series.insert(0, series[0])
            by_bu_raw = _json_value(latest.get("by_bu_json"), {})
            by_bu = {bu: [float(val)] * len(series) for bu, val in by_bu_raw.items()} if isinstance(by_bu_raw, dict) else {}
            by_region: dict[str, list[float]] = {}
            for reg in sorted(set(bu_regions.values())):
                vals = [float(by_bu_raw[b]) for b, rname in bu_regions.items() if rname == reg and b in by_bu_raw]
                if vals:
                    by_region[reg] = [round(sum(vals) / len(vals), 1)] * len(series)
            base = deepcopy(seed_items.get(kid, {}))
            base.update({
                "id": kid,
                "name": str(latest.get("name") or base.get("name") or kid.replace("_", " ").title()),
                "definition": str(latest.get("definition") or base.get("definition") or ""),
                "unit": str(latest.get("unit") or base.get("unit") or "pct"),
                "source": str(latest.get("source") or base.get("source") or "group_registry"),
                "group_series": series,
                "by_bu": by_bu or base.get("by_bu", {}),
                "by_region": by_region or base.get("by_region", {}),
            })
            if latest.get("target") is not None and latest.get("target") != "":
                base["target"] = float(latest["target"])
                base["target_operator"] = str(latest.get("target_operator") or ">=")
                base["target_label"] = str(latest.get("target_label") or f"Target {base['target_operator']} {base['target']:g}")
            live_items.append(base)
        if live_items:
            seed.setdefault("kpis", {})
            if weeks:
                seed["kpis"]["weeks"] = weeks
            seed["kpis"]["items"] = live_items
            seed["kpis"]["is_live"] = True
            seed.setdefault("meta", {})["sample_data"] = False


class TooManyKeysError(Exception):
    """Raised when a user tries to store more than MAX_KEYS distinct keys."""


class Store(Protocol):
    kind: str

    def items(self, user: str) -> dict[str, str]: ...
    def put(self, user: str, key: str, value: str) -> None: ...
    def delete(self, user: str, key: str) -> None: ...
    def delete_all(self, user: str) -> int: ...


class MemoryStore:
    kind = "memory"

    def __init__(self) -> None:
        self._data: dict[str, dict[str, str]] = {}
        self._lock = threading.Lock()

    def items(self, user: str) -> dict[str, str]:
        with self._lock:
            return dict(self._data.get(user, {}))

    def put(self, user: str, key: str, value: str) -> None:
        with self._lock:
            bucket = self._data.setdefault(user, {})
            if key not in bucket and len(bucket) >= MAX_KEYS:
                raise TooManyKeysError(f"At most {MAX_KEYS} keys per user")
            bucket[key] = value

    def delete(self, user: str, key: str) -> None:
        with self._lock:
            self._data.get(user, {}).pop(key, None)

    def delete_all(self, user: str) -> int:
        with self._lock:
            return len(self._data.pop(user, {}))


# Row-level security limits every statement to the signed-in user's rows as a backstop
# behind the explicit WHERE user_id = %s filters. The app's service principal owns the
# table, so FORCE makes the policy apply to the owner too.
_SCHEMA_INIT_LOCK = "SELECT pg_advisory_xact_lock(hashtext('marketplace_schema_init'))"

_SCHEMA = (
    _SCHEMA_INIT_LOCK,
    "CREATE SCHEMA IF NOT EXISTS marketplace",
    """CREATE TABLE IF NOT EXISTS marketplace.app_state (
        user_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, key))""",
    "ALTER TABLE marketplace.app_state ENABLE ROW LEVEL SECURITY",
    "ALTER TABLE marketplace.app_state FORCE ROW LEVEL SECURITY",
    """DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'marketplace'
                       AND tablename = 'app_state' AND policyname = 'own_rows') THEN
            CREATE POLICY own_rows ON marketplace.app_state
                USING (user_id = current_setting('mkt.user', true))
                WITH CHECK (user_id = current_setting('mkt.user', true));
        END IF; END $$""",
)


class LakebaseStore:
    """Lakebase Postgres through the app's postgres resource, with a pooled connection and OAuth token refresh."""

    kind = "lakebase"
    _TOKEN_TTL = 45 * 60
    _schema = _SCHEMA

    def __init__(self, endpoint: str, pool: Any | None = None, pool_owner: "LakebaseStore | None" = None) -> None:
        self._endpoint = endpoint
        self._token: str | None = None
        self._token_at = 0.0
        self._token_lock = threading.Lock()
        self._pool_lock = threading.Lock()
        self._schema_lock = threading.Lock()
        self._pool = pool
        self._pool_owner = pool_owner
        self._ready = False

    def _password(self) -> str:
        with self._token_lock:
            if self._token is None or time.monotonic() - self._token_at > self._TOKEN_TTL:
                from databricks.sdk import WorkspaceClient

                credential = WorkspaceClient().postgres.generate_database_credential(endpoint=self._endpoint)
                if not credential.token:
                    raise RuntimeError("Lakebase returned no token")
                self._token, self._token_at = credential.token, time.monotonic()
            return self._token

    def _connect_kwargs(self) -> dict[str, Any]:
        return {
            "host": os.environ["PGHOST"],
            "dbname": os.environ["PGDATABASE"],
            "user": os.environ["PGUSER"],
            "port": int(os.getenv("PGPORT", "5432")),
            "sslmode": os.getenv("PGSSLMODE", "require"),
            "password": self._password(),
            "connect_timeout": 10,
        }

    def _get_pool(self) -> Any:
        if self._pool_owner is not None:
            return self._pool_owner._get_pool()
        if self._pool is None:
            with self._pool_lock:
                if self._pool is None:
                    from psycopg_pool import ConnectionPool

                    self._pool = ConnectionPool(
                        kwargs=self._connect_kwargs,
                        min_size=0,
                        max_size=4,
                        max_lifetime=self._TOKEN_TTL,
                        max_idle=240,
                        timeout=10,
                        check=ConnectionPool.check_connection,
                        open=True,
                    )
        return self._pool

    def _ensure_schema(self, connection: Any) -> None:
        if self._ready:
            return
        with self._schema_lock:
            if self._ready:
                return
            with connection.cursor() as cursor:
                for statement in self._schema:
                    cursor.execute(statement)
            connection.commit()
            self._ready = True

    @contextmanager
    def _connection(self):
        with self._get_pool().connection() as connection:
            self._ensure_schema(connection)
            yield connection

    def close(self) -> None:
        if self._pool_owner is not None:
            return
        with self._pool_lock:
            if self._pool is not None:
                close = getattr(self._pool, "close", None)
                if callable(close):
                    close()
                self._pool = None

    def _run(self, user: str, sql: str, params: tuple = ()) -> list[tuple]:
        with self._connection() as connection, connection.cursor() as cursor:
            cursor.execute("SELECT set_config('mkt.user', %s, true)", (user,))
            cursor.execute(sql, params)
            rows = cursor.fetchall() if cursor.description else []
            connection.commit()
            return rows

    def items(self, user: str) -> dict[str, str]:
        return dict(
            self._run(
                user,
                "SELECT key, value FROM marketplace.app_state WHERE user_id = %s",
                (user,),
            )
        )

    def put(self, user: str, key: str, value: str) -> None:
        with self._connection() as connection, connection.cursor() as cursor:
            cursor.execute("SELECT set_config('mkt.user', %s, true)", (user,))
            cursor.execute(
                "SELECT COUNT(*) FROM marketplace.app_state WHERE user_id = %s AND key <> %s",
                (user, key),
            )
            rows = cursor.fetchall() if cursor.description else []
            if rows and rows[0][0] >= MAX_KEYS:
                raise TooManyKeysError(f"At most {MAX_KEYS} keys per user")
            cursor.execute(
                """INSERT INTO marketplace.app_state (user_id, key, value) VALUES (%s, %s, %s)
                   ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
                   WHERE marketplace.app_state.user_id = %s""",
                (user, key, value, user),
            )
            connection.commit()

    def delete(self, user: str, key: str) -> None:
        self._run(
            user,
            "DELETE FROM marketplace.app_state WHERE user_id = %s AND key = %s",
            (user, key),
        )

    def delete_all(self, user: str) -> int:
        return len(
            self._run(
                user,
                "DELETE FROM marketplace.app_state WHERE user_id = %s RETURNING key",
                (user,),
            )
        )


def make_store() -> Store:
    endpoint = os.getenv("MKT_POSTGRES_ENDPOINT")
    if endpoint and os.getenv("PGHOST"):
        return LakebaseStore(endpoint)
    return MemoryStore()


def utc_now() -> datetime:
    return datetime.now(UTC)


def agent_clock() -> float:
    return time.monotonic()


def _decide_agent_write(
    write: dict, caller: str, status: str, note: str | None, can_hide: bool, extra: dict | None = None
) -> dict:
    if caller != write["on_behalf_of"] and not (status == "hidden" and can_hide):
        raise HTTPException(403, "Only the named person may decide this write")
    if status == "hidden":
        if write["status"] != "approved" or write["kind"] != "feedback":
            raise HTTPException(409, "Only approved feedback can be hidden")
    elif write["status"] != "pending":
        raise HTTPException(409, "Write is no longer pending")
    return {**write, **(extra or {}), "status": status, "decided_at": utc_now().isoformat(), "decided_by": caller,
            "decision_note": write["decision_note"] if status == "hidden" else note}


class AgentStore(Protocol):
    kind: str

    def list_writes(self) -> list[dict]: ...
    def get_write(self, write_id: str) -> dict | None: ...
    def create_write(self, write: dict) -> None: ...
    def decide_write(self, write_id: str, caller: str, status: str, note: str | None = None,
                     can_hide: bool = False, extra: dict | None = None) -> dict: ...


class MemoryAgentStore:
    kind = "memory"

    def __init__(self) -> None:
        self._writes: dict[str, dict] = {}
        self._lock = threading.Lock()

    def list_writes(self) -> list[dict]:
        with self._lock:
            return deepcopy(list(self._writes.values()))

    def get_write(self, write_id: str) -> dict | None:
        with self._lock:
            return deepcopy(self._writes.get(write_id))

    def create_write(self, write: dict) -> None:
        with self._lock:
            if write["id"] in self._writes:
                raise HTTPException(409, "Id already exists")
            self._writes[write["id"]] = deepcopy(write)

    def decide_write(self, write_id: str, caller: str, status: str, note: str | None = None,
                     can_hide: bool = False, extra: dict | None = None) -> dict:
        with self._lock:
            write = self._writes.get(write_id)
            if write is None:
                raise HTTPException(404, "Unknown write")
            decided = _decide_agent_write(write, caller, status, note, can_hide, extra=extra)
            self._writes[write_id] = decided
            return deepcopy(decided)


_AGENT_SCHEMA = (
    _SCHEMA_INIT_LOCK,
    "CREATE SCHEMA IF NOT EXISTS marketplace",
    """CREATE TABLE IF NOT EXISTS marketplace.agent_writes (
        id TEXT PRIMARY KEY, record JSONB NOT NULL)""",
    "ALTER TABLE marketplace.agent_writes DROP COLUMN IF EXISTS agent_id, DROP COLUMN IF EXISTS grant_id",
)


class LakebaseAgentStore(LakebaseStore):
    """Write records use the state store's lazy pool, OAuth refresh and schema-lock pattern.

    JSONB retains the same records as the memory store. Only this app accesses
    this table; the REST/MCP boundary applies person and catalogue visibility.
    A row lock makes concurrent approvals, rejections and hides atomic.
    """

    _schema = _AGENT_SCHEMA

    @staticmethod
    def _get(cursor: Any, write_id: str, *, lock: bool = False) -> dict | None:
        cursor.execute("SELECT record FROM marketplace.agent_writes WHERE id = %s" +
                       (" FOR UPDATE" if lock else ""), (write_id,))
        rows = cursor.fetchall()
        return _json_value(rows[0][0], {}) if rows else None

    def list_writes(self) -> list[dict]:
        with self._connection() as connection, connection.cursor() as cursor:
            cursor.execute("SELECT record FROM marketplace.agent_writes ORDER BY id")
            return [_json_value(row[0], {}) for row in cursor.fetchall()]

    def get_write(self, write_id: str) -> dict | None:
        with self._connection() as connection, connection.cursor() as cursor:
            return self._get(cursor, write_id)

    def create_write(self, write: dict) -> None:
        with self._connection() as connection, connection.cursor() as cursor:
            cursor.execute("INSERT INTO marketplace.agent_writes (id, record) VALUES (%s, %s::jsonb) "
                           "ON CONFLICT (id) DO NOTHING RETURNING id", (write["id"], json.dumps(write)))
            if not cursor.fetchall():
                raise HTTPException(409, "Id already exists")
            connection.commit()

    def decide_write(self, write_id: str, caller: str, status: str, note: str | None = None,
                     can_hide: bool = False, extra: dict | None = None) -> dict:
        with self._connection() as connection, connection.cursor() as cursor:
            write = self._get(cursor, write_id, lock=True)
            if write is None:
                raise HTTPException(404, "Unknown write")
            decided = _decide_agent_write(write, caller, status, note, can_hide, extra=extra)
            cursor.execute("UPDATE marketplace.agent_writes SET record = %s::jsonb WHERE id = %s",
                           (json.dumps(decided), write_id))
            connection.commit()
            return decided


def make_agent_store(pool_owner: LakebaseStore | None = None) -> AgentStore:
    endpoint = os.getenv("MKT_POSTGRES_ENDPOINT")
    return LakebaseAgentStore(endpoint, pool_owner=pool_owner) if endpoint and os.getenv("PGHOST") else MemoryAgentStore()


DEFAULT_AUDIT_LIMIT = 500
MAX_AUDIT_LIMIT = 10_000
AUDIT_ACTIONS = frozenset({"mcp_tool", "write_decision", "state_delete", "incident", "product_request", "pr_proposal"})
AUDIT_OUTCOMES = frozenset({"ok", "denied", "rate_limited", "error"})
AUDIT_CSV_COLUMNS = (
    "id", "time", "caller", "caller_label", "source_client", "action_type", "tool",
    "product_id", "port_id", "argument_hash", "outcome", "result_count", "duration_ms", "write_id",
)
_AUDIT_ID_RE = re.compile(r"^[\w.:/-]{1,120}$")


def _make_audit_id() -> str:
    return f"{time.time_ns():020d}-{uuid4().hex[:12]}"


def _safe_audit_id(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    return cleaned if _AUDIT_ID_RE.fullmatch(cleaned) else None


def _parse_iso_utc(raw: str, field_name: str) -> datetime:
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError as error:
        raise HTTPException(400, f"Invalid {field_name} timestamp") from error
    return parsed.replace(tzinfo=UTC) if parsed.tzinfo is None else parsed.astimezone(UTC)


def _encode_cursor(ts_iso: str, entry_id: str) -> str:
    raw = json.dumps({"t": ts_iso, "i": entry_id}, separators=(",", ":")).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _decode_cursor(cursor: str) -> tuple[datetime, str]:
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        obj = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
        if not isinstance(obj, dict) or not isinstance(obj.get("t"), str) or not isinstance(obj.get("i"), str):
            raise ValueError("cursor fields")
        return _parse_iso_utc(obj["t"], "cursor"), obj["i"]
    except HTTPException:
        raise
    except Exception as error:
        raise HTTPException(400, "Invalid cursor") from error


def _csv_safe(value: Any) -> str:
    if value is None:
        return ""
    text = str(value)
    trimmed = text.lstrip(" \t\r\n")
    return "'" + text if (text and text[0] in ("=", "+", "-", "@", "\t", "\r")) or (trimmed and trimmed[0] in ("=", "+", "-", "@")) else text


class AuditStore(Protocol):
    kind: str

    def append(self, entry: dict) -> dict: ...
    def query(
        self,
        *,
        caller: str | None = None,
        since: datetime | None = None,
        until: datetime | None = None,
        tool: str | None = None,
        action_type: str | None = None,
        product_id: str | None = None,
        outcome: str | None = None,
        limit: int = DEFAULT_AUDIT_LIMIT,
        cursor: tuple[datetime, str] | None = None,
    ) -> tuple[list[dict], str | None]: ...


class MemoryAuditStore:
    kind = "memory"

    def __init__(self, maxlen: int = MAX_AUDIT_LIMIT) -> None:
        self._entries: deque[tuple[datetime, dict]] = deque(maxlen=maxlen)
        self._lock = threading.Lock()

    def append(self, entry: dict) -> dict:
        stored = deepcopy(entry)
        ts = _parse_iso_utc(stored["time"], "time")
        with self._lock:
            self._entries.append((ts, stored))
        return stored

    def query(
        self,
        *,
        caller: str | None = None,
        since: datetime | None = None,
        until: datetime | None = None,
        tool: str | None = None,
        action_type: str | None = None,
        product_id: str | None = None,
        outcome: str | None = None,
        limit: int = DEFAULT_AUDIT_LIMIT,
        cursor: tuple[datetime, str] | None = None,
    ) -> tuple[list[dict], str | None]:
        with self._lock:
            snapshot = list(self._entries)
        matched = []
        for ts, row in snapshot:
            if caller is not None and row["caller"] != caller:
                continue
            if since is not None and ts < since:
                continue
            if until is not None and ts > until:
                continue
            if tool is not None and row["tool"] != tool:
                continue
            if action_type is not None and row["action_type"] != action_type:
                continue
            if product_id is not None and row.get("product_id") != product_id:
                continue
            if outcome is not None and row["outcome"] != outcome:
                continue
            if cursor is not None and (ts, row["id"]) >= cursor:
                continue
            matched.append((ts, row["id"], row))
        matched.sort(key=lambda item: (item[0], item[1]), reverse=True)
        has_more = len(matched) > limit
        page = matched[:limit]
        next_cursor = _encode_cursor(page[-1][2]["time"], page[-1][2]["id"]) if has_more and page else None
        page.reverse()
        return [deepcopy(item[2]) for item in page], next_cursor


_AUDIT_SCHEMA = (
    _SCHEMA_INIT_LOCK,
    "CREATE SCHEMA IF NOT EXISTS marketplace",
    """CREATE TABLE IF NOT EXISTS marketplace.agent_audit (
        id TEXT PRIMARY KEY,
        ts_utc TIMESTAMPTZ NOT NULL,
        caller_id TEXT NOT NULL,
        caller_label TEXT NOT NULL DEFAULT '',
        source_client TEXT NOT NULL DEFAULT '',
        action_type TEXT NOT NULL DEFAULT 'mcp_tool',
        tool_name TEXT NOT NULL,
        product_id TEXT,
        port_id TEXT,
        args_sha256 TEXT NOT NULL,
        outcome TEXT NOT NULL,
        result_count INTEGER NOT NULL DEFAULT 0,
        duration_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
        write_id TEXT)""",
    "CREATE INDEX IF NOT EXISTS idx_agent_audit_caller_ts ON marketplace.agent_audit (caller_id, ts_utc DESC, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_agent_audit_ts ON marketplace.agent_audit (ts_utc DESC, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_agent_audit_product_ts ON marketplace.agent_audit (product_id, ts_utc DESC) WHERE product_id IS NOT NULL",
)


class LakebaseAuditStore(LakebaseStore):
    """Append-only durable audit table in Lakebase Postgres (`marketplace.agent_audit`)."""

    _schema = _AUDIT_SCHEMA

    def append(self, entry: dict) -> dict:
        stored = deepcopy(entry)
        ts = _parse_iso_utc(stored["time"], "time")
        with self._connection() as connection, connection.cursor() as cursor:
            cursor.execute(
                """INSERT INTO marketplace.agent_audit (
                       id, ts_utc, caller_id, caller_label, source_client, action_type,
                       tool_name, product_id, port_id, args_sha256, outcome,
                       result_count, duration_ms, write_id
                   ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)""",
                (
                    stored["id"], ts, stored["caller"], stored.get("caller_label", ""),
                    stored.get("source_client", ""), stored.get("action_type", "mcp_tool"),
                    stored["tool"], stored.get("product_id"), stored.get("port_id"),
                    stored["argument_hash"], stored["outcome"], int(stored.get("result_count", 0)),
                    float(stored.get("duration_ms", 0.0)), stored.get("write_id"),
                ),
            )
            connection.commit()
        return stored

    def query(
        self,
        *,
        caller: str | None = None,
        since: datetime | None = None,
        until: datetime | None = None,
        tool: str | None = None,
        action_type: str | None = None,
        product_id: str | None = None,
        outcome: str | None = None,
        limit: int = DEFAULT_AUDIT_LIMIT,
        cursor: tuple[datetime, str] | None = None,
    ) -> tuple[list[dict], str | None]:
        clauses: list[str] = []
        params: list[Any] = []
        if caller is not None:
            clauses.append("caller_id = %s")
            params.append(caller)
        if since is not None:
            clauses.append("ts_utc >= %s")
            params.append(since)
        if until is not None:
            clauses.append("ts_utc <= %s")
            params.append(until)
        if tool is not None:
            clauses.append("tool_name = %s")
            params.append(tool)
        if action_type is not None:
            clauses.append("action_type = %s")
            params.append(action_type)
        if product_id is not None:
            clauses.append("product_id = %s")
            params.append(product_id)
        if outcome is not None:
            clauses.append("outcome = %s")
            params.append(outcome)
        if cursor is not None:
            clauses.append("(ts_utc, id) < (%s, %s)")
            params.extend([cursor[0], cursor[1]])
        where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        sql = (
            "SELECT id, ts_utc, caller_id, caller_label, source_client, action_type, "
            "tool_name, product_id, port_id, args_sha256, outcome, result_count, duration_ms, write_id "
            f"FROM marketplace.agent_audit{where} ORDER BY ts_utc DESC, id DESC LIMIT %s"
        )
        params.append(limit + 1)
        with self._connection() as connection, connection.cursor() as db_cursor:
            db_cursor.execute(sql, tuple(params))
            raw_rows = db_cursor.fetchall()
        has_more = len(raw_rows) > limit
        page = []
        for row in raw_rows[:limit]:
            ts_val = row[1]
            ts_iso = ts_val.astimezone(UTC).isoformat() if isinstance(ts_val, datetime) else str(ts_val)
            page.append({
                "id": row[0], "time": ts_iso, "caller": row[2], "caller_label": row[3],
                "source_client": row[4], "action_type": row[5], "tool": row[6],
                "product_id": row[7], "port_id": row[8], "argument_hash": row[9],
                "outcome": row[10], "result_count": row[11], "duration_ms": row[12], "write_id": row[13],
            })
        next_cursor = _encode_cursor(page[-1]["time"], page[-1]["id"]) if has_more and page else None
        page.reverse()
        return page, next_cursor


def make_audit_store(pool_owner: LakebaseStore | None = None) -> AuditStore:
    endpoint = os.getenv("MKT_POSTGRES_ENDPOINT")
    return LakebaseAuditStore(endpoint, pool_owner=pool_owner) if endpoint and os.getenv("PGHOST") else MemoryAuditStore()


class AgentRateLimiter:
    """Per-caller calls per minute and per-caller writes per day."""

    def __init__(self) -> None:
        self._rpm = int(os.getenv("MKT_AGENT_RPM", "60"))
        self._daily = int(os.getenv("MKT_AGENT_WRITES_PER_DAY", "50"))
        if self._rpm < 0 or self._daily < 0:
            raise ValueError("Agent rate limits must be non-negative")
        self._calls: dict[str, deque] = {}
        self._writes: dict[str, deque] = {}
        self._lock = threading.Lock()

    def _prune(self, now: float) -> None:
        # Drop inactive keys too, so completed users do not accumulate.
        for buckets, window in ((self._calls, 60), (self._writes, 86400)):
            for key in list(buckets):
                while buckets[key] and buckets[key][0] <= now - window:
                    buckets[key].popleft()
                if not buckets[key]:
                    del buckets[key]

    def check_caller(self, caller: str) -> None:
        with self._lock:
            now = agent_clock()
            self._prune(now)
            calls = self._calls.setdefault(caller, deque(maxlen=self._rpm + 1))
            calls.append(now)
            if len(calls) > self._rpm:
                raise ToolError("Rate limit exceeded: calls per minute")

    def check_write(self, caller: str) -> None:
        with self._lock:
            now = agent_clock()
            self._prune(now)
            writes = self._writes.setdefault(caller, deque(maxlen=self._daily + 1))
            writes.append(now)
            if len(writes) > self._daily:
                raise ToolError("Rate limit exceeded: daily writes")


def _make_user_client(token: str) -> Any:
    from databricks.sdk import WorkspaceClient
    from databricks.sdk.config import Config

    host = os.getenv("DATABRICKS_HOST") or Config().host
    return WorkspaceClient(host=host, token=token, auth_type="pat")


class Value(BaseModel):
    value: str


class AgentDecisionInput(BaseModel):
    model_config = {"extra": "forbid"}
    note: str | None = None


INCIDENT_STATUSES = frozenset({"open", "acknowledged", "mitigating", "resolved"})
INCIDENT_SEVERITIES = frozenset({"critical", "warning", "info"})
REQUEST_STATUSES = frozenset({"new", "triaged", "in_build", "fulfilled", "declined"})


class IncidentCreateInput(BaseModel):
    model_config = {"extra": "forbid"}
    product_id: str
    port_id: str | None = None
    source_write_id: str | None = None
    title: str = Field(min_length=1, max_length=300)
    severity: str = "warning"
    summary: str = Field(default="", max_length=2000)


class IncidentTransitionInput(BaseModel):
    model_config = {"extra": "forbid"}
    status: str
    assignee: str | None = Field(default=None, max_length=200)
    root_cause_category: str | None = Field(default=None, max_length=120)
    resolution_note: str | None = Field(default=None, max_length=2000)


class ProductRequestCreateInput(BaseModel):
    model_config = {"extra": "forbid"}
    title: str = Field(min_length=1, max_length=200)
    business_use_case: str = Field(min_length=1, max_length=2000)
    target_domain: str = Field(min_length=1, max_length=40)
    target_bu: str = Field(min_length=1, max_length=60)
    required_grain: str = Field(default="", max_length=500)
    freshness_sla: str = Field(default="Daily", max_length=120)


class ProductRequestPatchInput(BaseModel):
    model_config = {"extra": "forbid"}
    status: str
    note: str | None = Field(default=None, max_length=1000)


class PrProposalInput(BaseModel):
    model_config = {"extra": "forbid"}
    product_id: str
    port_id: str | None = None
    change_kind: str = "contract_change"
    patch: dict[str, Any]
    rationale: str = Field(min_length=1, max_length=2000)
    file_path: str | None = None
    new_content: str | None = None


class MemoryIncidentStore:
    kind = "memory"

    def __init__(self) -> None:
        self._items: dict[str, dict] = {}
        self._lock = threading.Lock()

    def list_all(self) -> list[dict]:
        with self._lock:
            return sorted(deepcopy(list(self._items.values())), key=lambda x: x["created_at"], reverse=True)

    def get(self, incident_id: str) -> dict | None:
        with self._lock:
            return deepcopy(self._items.get(incident_id))

    def create(self, record: dict) -> dict:
        with self._lock:
            self._items[record["id"]] = deepcopy(record)
            return deepcopy(record)

    def update(self, incident_id: str, updater: Callable[[dict], dict]) -> dict:
        with self._lock:
            existing = self._items.get(incident_id)
            if existing is None:
                raise HTTPException(404, "Unknown incident")
            updated = updater(deepcopy(existing))
            self._items[incident_id] = updated
            return deepcopy(updated)

    def anonymize_user(self, user: str) -> int:
        changed = 0
        with self._lock:
            for rec in self._items.values():
                touched = False
                if rec.get("created_by") == user:
                    rec["created_by"] = "deleted-user"
                    rec["created_by_label"] = "Deleted user"
                    touched = True
                if rec.get("updated_by") == user:
                    rec["updated_by"] = "deleted-user"
                    touched = True
                if touched:
                    changed += 1
        return changed


_INCIDENT_SCHEMA = (
    _SCHEMA_INIT_LOCK,
    "CREATE SCHEMA IF NOT EXISTS marketplace",
    "CREATE TABLE IF NOT EXISTS marketplace.incidents (id TEXT PRIMARY KEY, record JSONB NOT NULL)",
)


class LakebaseIncidentStore(LakebaseStore):
    _schema = _INCIDENT_SCHEMA

    def list_all(self) -> list[dict]:
        with self._connection() as connection, connection.cursor() as cursor:
            cursor.execute("SELECT record FROM marketplace.incidents ORDER BY record->>'created_at' DESC, id DESC")
            return [r[0] if isinstance(r[0], dict) else json.loads(r[0]) for r in cursor.fetchall()]

    def get(self, incident_id: str) -> dict | None:
        with self._connection() as connection, connection.cursor() as cursor:
            cursor.execute("SELECT record FROM marketplace.incidents WHERE id = %s", (incident_id,))
            row = cursor.fetchone()
            return None if row is None else (row[0] if isinstance(row[0], dict) else json.loads(row[0]))

    def create(self, record: dict) -> dict:
        with self._connection() as connection, connection.cursor() as cursor:
            cursor.execute("INSERT INTO marketplace.incidents (id, record) VALUES (%s, %s::jsonb)",
                           (record["id"], json.dumps(record)))
            connection.commit()
            return deepcopy(record)

    def update(self, incident_id: str, updater: Callable[[dict], dict]) -> dict:
        with self._connection() as connection, connection.cursor() as cursor:
            cursor.execute("SELECT record FROM marketplace.incidents WHERE id = %s FOR UPDATE", (incident_id,))
            row = cursor.fetchone()
            if row is None:
                raise HTTPException(404, "Unknown incident")
            existing = row[0] if isinstance(row[0], dict) else json.loads(row[0])
            updated = updater(existing)
            cursor.execute("UPDATE marketplace.incidents SET record = %s::jsonb WHERE id = %s",
                           (json.dumps(updated), incident_id))
            connection.commit()
            return deepcopy(updated)

    def anonymize_user(self, user: str) -> int:
        with self._connection() as connection, connection.cursor() as cursor:
            cursor.execute(
                """UPDATE marketplace.incidents
                   SET record = jsonb_set(
                     jsonb_set(record, '{created_by}', '"deleted-user"'::jsonb, false),
                     '{created_by_label}', '"Deleted user"'::jsonb, false
                   )
                   WHERE record->>'created_by' = %s RETURNING id""",
                (user,),
            )
            changed = len(cursor.fetchall())
            connection.commit()
            return changed


class MemoryProductRequestStore:
    kind = "memory"

    def __init__(self) -> None:
        self._items: dict[str, dict] = {}
        self._lock = threading.Lock()

    def list_all(self) -> list[dict]:
        with self._lock:
            return sorted(deepcopy(list(self._items.values())), key=lambda x: x["created_at"], reverse=True)

    def get(self, request_id: str) -> dict | None:
        with self._lock:
            return deepcopy(self._items.get(request_id))

    def create(self, record: dict) -> dict:
        with self._lock:
            self._items[record["id"]] = deepcopy(record)
            return deepcopy(record)

    def update(self, request_id: str, updater: Callable[[dict], dict]) -> dict:
        with self._lock:
            existing = self._items.get(request_id)
            if existing is None:
                raise HTTPException(404, "Unknown product request")
            updated = updater(deepcopy(existing))
            self._items[request_id] = updated
            return deepcopy(updated)

    def delete_for_user(self, user: str) -> int:
        with self._lock:
            victims = [rid for rid, rec in self._items.items() if rec.get("requester_id") == user]
            for rid in victims:
                del self._items[rid]
            return len(victims)


_PRODUCT_REQUEST_SCHEMA = (
    _SCHEMA_INIT_LOCK,
    "CREATE SCHEMA IF NOT EXISTS marketplace",
    "CREATE TABLE IF NOT EXISTS marketplace.product_requests (id TEXT PRIMARY KEY, record JSONB NOT NULL)",
)


class LakebaseProductRequestStore(LakebaseStore):
    _schema = _PRODUCT_REQUEST_SCHEMA

    def list_all(self) -> list[dict]:
        with self._connection() as connection, connection.cursor() as cursor:
            cursor.execute("SELECT record FROM marketplace.product_requests ORDER BY record->>'created_at' DESC, id DESC")
            return [r[0] if isinstance(r[0], dict) else json.loads(r[0]) for r in cursor.fetchall()]

    def get(self, request_id: str) -> dict | None:
        with self._connection() as connection, connection.cursor() as cursor:
            cursor.execute("SELECT record FROM marketplace.product_requests WHERE id = %s", (request_id,))
            row = cursor.fetchone()
            return None if row is None else (row[0] if isinstance(row[0], dict) else json.loads(row[0]))

    def create(self, record: dict) -> dict:
        with self._connection() as connection, connection.cursor() as cursor:
            cursor.execute("INSERT INTO marketplace.product_requests (id, record) VALUES (%s, %s::jsonb)",
                           (record["id"], json.dumps(record)))
            connection.commit()
            return deepcopy(record)

    def update(self, request_id: str, updater: Callable[[dict], dict]) -> dict:
        with self._connection() as connection, connection.cursor() as cursor:
            cursor.execute("SELECT record FROM marketplace.product_requests WHERE id = %s FOR UPDATE", (request_id,))
            row = cursor.fetchone()
            if row is None:
                raise HTTPException(404, "Unknown product request")
            existing = row[0] if isinstance(row[0], dict) else json.loads(row[0])
            updated = updater(existing)
            cursor.execute("UPDATE marketplace.product_requests SET record = %s::jsonb WHERE id = %s",
                           (json.dumps(updated), request_id))
            connection.commit()
            return deepcopy(updated)

    def delete_for_user(self, user: str) -> int:
        with self._connection() as connection, connection.cursor() as cursor:
            cursor.execute("DELETE FROM marketplace.product_requests WHERE record->>'requester_id' = %s RETURNING id", (user,))
            removed = len(cursor.fetchall())
            connection.commit()
            return removed


def make_incident_store(pool_owner: LakebaseStore | None = None) -> Any:
    endpoint = os.getenv("MKT_POSTGRES_ENDPOINT")
    return LakebaseIncidentStore(endpoint, pool_owner=pool_owner) if endpoint and os.getenv("PGHOST") else MemoryIncidentStore()


def make_product_request_store(pool_owner: LakebaseStore | None = None) -> Any:
    endpoint = os.getenv("MKT_POSTGRES_ENDPOINT")
    return LakebaseProductRequestStore(endpoint, pool_owner=pool_owner) if endpoint and os.getenv("PGHOST") else MemoryProductRequestStore()


MCP_INSTRUCTIONS = (
    "Live source of truth for data products, ODPS and ODCS contracts, schemas, business terms, "
    "metric formulas, usage limitations, quality results, lineage, and access paths. "
    "Before writing SQL or answering questions about a data product, call search_products, "
    "search_columns, get_term_context, and get_context_pack (or get_product, get_quality, get_graph, "
    "root_cause_analysis) so you use its published purpose, limitations, formulas, approved code values, "
    "and join hints instead of guessing from table names. "
    "Write tools propose changes for the signed-in person to approve in My tasks (#/tasks) and grant no data access."
)


class _McpCompatMiddleware:
    """Accept /mcp/ and UC HTTP proxy requests that omit text/event-stream from Accept."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: dict, receive: Any, send: Any) -> None:
        if scope.get("type") == "http" and scope.get("path") in {"/mcp", "/mcp/"}:
            headers = list(scope.get("headers") or [])
            accept = next((v for k, v in headers if k.lower() == b"accept"), b"")
            if b"text/event-stream" not in accept.lower():
                headers = [(k, v) for k, v in headers if k.lower() != b"accept"]
                headers.append((b"accept", b"application/json, text/event-stream"))
            scope = {**scope, "path": "/mcp", "headers": headers}
            if "raw_path" in scope:
                scope["raw_path"] = b"/mcp"
        await self.app(scope, receive, send)


def _make_agent_server(catalogue_data: Callable, user_of: Callable, user_label_of: Callable, record_call: Callable,
                        agent_store: AgentStore, vector_search_client: Callable | None = None) -> MCPServer:
    call_audit: ContextVar[dict] = ContextVar("agent_call_audit")
    limiter = AgentRateLimiter()

    def deny(message: str):
        call_audit.get()["outcome"] = "denied"
        raise ToolError(message)

    class AuditedMCP(MCPServer):
        async def call_tool(self, name: str, arguments: dict[str, Any], context: Context):
            started, caller, caller_label, count = time.perf_counter(), "unidentified", "", 0
            metadata = {"write_id": None, "outcome": "error"}
            audit_token = call_audit.set(metadata)
            try:
                caller = user_of(context.request_context.request)
                caller_label = user_label_of(context.request_context.request)
                try:
                    limiter.check_caller(caller)
                except ToolError:
                    metadata["outcome"] = "rate_limited"
                    raise
                result = await super().call_tool(name, arguments, context)
                # All tools have a dict output schema. Use compact JSON for the
                # text twin too, so a context pack respects its byte budget on MCP.
                payload = result.structured_content
                count = next((len(payload[key]) for key in ("products", "results", "columns", "domains", "terms", "nodes", "ports", "causes")
                              if isinstance(payload.get(key), list)), 1)
                metadata["outcome"] = "ok"
                return CallToolResult(content=[TextContent(type="text", text=json.dumps(
                    payload, ensure_ascii=False, separators=(",", ":")))], structured_content=payload)
            except HTTPException as error:
                metadata["outcome"] = "denied" if error.status_code < 500 else "error"
                raise ToolError(str(error.detail)) from error
            except ToolError as error:
                if metadata["outcome"] == "error" and str(error).startswith("Unknown "):
                    metadata["outcome"] = "denied"
                raise
            finally:
                args_dict = arguments if isinstance(arguments, dict) else {}
                client_info = getattr(getattr(context.session, "client_params", None), "client_info", None)
                raw_client = args_dict.get("client_name") if isinstance(args_dict.get("client_name"), str) else ""
                source_client = (raw_client.strip() or (getattr(client_info, "name", None) or "").strip() or "MCP client")[:120]
                entry = {
                    "id": _make_audit_id(),
                    "time": datetime.now(UTC).isoformat(),
                    "caller": caller,
                    "caller_label": caller_label,
                    "source_client": source_client,
                    "action_type": "mcp_tool",
                    "tool": name,
                    "product_id": _safe_audit_id(args_dict.get("product_id")),
                    "port_id": _safe_audit_id(args_dict.get("port_id")),
                    "argument_hash": hashlib.sha256(json.dumps(arguments, ensure_ascii=False, sort_keys=True,
                        separators=(",", ":")).encode()).hexdigest(),
                    "result_count": count,
                    "duration_ms": round((time.perf_counter() - started) * 1000, 3),
                    **metadata,
                }
                await run_in_threadpool(record_call, entry)
                call_audit.reset(audit_token)

    # Apps terminates OAuth and supplies the trusted identity/token headers.
    # Stateless transport reads those headers again on every call, including after
    # a caller switch. The ASGI route shares the parent FastAPI lifespan.
    agent = AuditedMCP("Data Marketplace", instructions=MCP_INSTRUCTIONS)
    def read_tool():
        return agent.tool(annotations=ToolAnnotations(
            read_only_hint=True, destructive_hint=False, idempotent_hint=True, open_world_hint=False))

    async def snapshot(ctx: Context) -> dict:
        try:
            return await run_in_threadpool(catalogue_data, ctx.request_context.request)
        except HTTPException as error:
            raise ToolError(str(error.detail)) from error

    def product_of(current, product_id):
        product = next((p for p in current["products"] if p["spec"]["id"] == product_id), None)
        if product is None:
            raise ToolError("Unknown product")
        return product

    def contract_of(current, product_id, port_id):
        product = product_of(current, product_id)
        port = next((p for p in product["spec"].get("outputPorts", []) if p["id"] == port_id), None)
        if port is None:
            raise ToolError("Unknown output port")
        contract = current["contracts"].get(port.get("contractId"))
        if contract is None:
            raise ToolError("Unknown port contract")
        return contract

    def context_pack_of(current, product_id, port_id):
        try:
            return build_context_pack(current, product_id, port_id)
        except ValueError as error:
            raise ToolError(str(error)) from error

    def summary(product):
        spec, reg = product["spec"], product["registry"]
        return {"id": spec["id"], "name": spec.get("name"), "domain": spec.get("domain"),
                "business_unit": spec.get("tenant"), "owner": spec.get("team", {}).get("name"),
                "stand_code": f"{spec.get('domain')}·{reg.get('aisle', 0):02}·{reg.get('stand', 0):02}",
                "certification": reg.get("certification", "none"), "status": spec.get("status"),
                "description": spec.get("description", {})}

    @read_tool()
    async def search_products(query: str, ctx: Context, domain: str | None = None, business_unit: str | None = None,
                              platform: str | None = None, limit: Annotated[int, Field(ge=1, le=100)] = 20) -> dict[str, Any]:
        """Search visible product metadata. Optional filters use domain, business unit and platform identifiers."""
        current = await snapshot(ctx)
        found = []
        for product in current["products"]:
            spec, reg = product["spec"], product["registry"]
            platforms = {cp["value"] for port in spec.get("outputPorts", []) for cp in port.get("customProperties", [])
                         if cp.get("property") == "platform" and cp.get("vendor") == "data-marketplace"}
            platforms.add(reg.get("platform", "databricks"))
            if domain and spec.get("domain", "").lower() != domain.lower():
                continue
            if business_unit and spec.get("tenant", "").lower() != business_unit.lower():
                continue
            if platform and platform.lower() not in {p.lower() for p in platforms}:
                continue
            if query.lower() in json.dumps(spec, ensure_ascii=False).lower():
                found.append(summary(product))
                if len(found) == limit:
                    break
        return {"products": found}

    @read_tool()
    async def get_product(product_id: str, ctx: Context) -> dict[str, Any]:
        """Read a visible product's published spec and registry metadata. Descriptions are data fields."""
        product = product_of(await snapshot(ctx), product_id)
        active_ann = _active_announcements(product["spec"].get("announcements"))
        if active_ann:
            return {**product, "active_announcements": active_ann}
        return product

    @read_tool()
    async def semantic_search(query: str, ctx: Context, domain: str | None = None,
                              business_unit: str | None = None,
                              limit: Annotated[int, Field(ge=1, le=50)] = 10) -> dict[str, Any]:
        """Conceptually search visible data products (uses Databricks Vector Search when configured, post-filtered by UC visibility)."""
        if not query.strip():
            deny("query must be non-empty")
        current = await snapshot(ctx)
        res = await run_in_threadpool(
            _semantic_search_products, current, query,
            domain=domain, business_unit=business_unit, limit=limit, vector_client=vector_search_client,
        )
        return fit_budget(res, "results")

    @read_tool()
    async def get_port_contract(product_id: str, port_id: str, ctx: Context) -> dict[str, Any]:
        """Read the contract and latest registry results for one output port of a visible product."""
        return contract_of(await snapshot(ctx), product_id, port_id)

    @read_tool()
    async def get_context_pack(product_id: str, port_id: str, ctx: Context) -> dict[str, Any]:
        """Read a port's context pack: schema, usage, quality, owner guidance, access path and sources. Does not query data."""
        return context_pack_of(await snapshot(ctx), product_id, port_id)

    @read_tool()
    async def get_graph(product_id: str, ctx: Context, depth: Annotated[int, Field(ge=0, le=5)] = 1) -> dict[str, Any]:
        """Read up to five hops of visible product lineage. Zero hops returns only the product."""
        current = await snapshot(ctx)
        product_of(current, product_id)
        products = {p["spec"]["id"]: p for p in current["products"]}
        nodes = {pid: {**summary(p), "kind": "product"} for pid, p in products.items()}
        nodes.update({n["id"]: n for n in current.get("lineage_nodes", []) if n.get("kind") not in {"product", "working"}
                      and (not n.get("product") or n["product"] in products) and n["id"] not in products})
        edges = []
        for edge in current.get("lineage_edges", []):
            source, _, source_port = edge["from"].partition("/")
            target, _, target_port = edge["to"].partition("/")
            if source not in nodes or target not in nodes:
                continue
            if source_port and source in products and source_port not in {p["id"] for p in products[source]["spec"]["outputPorts"]}:
                continue
            if target_port and target in products and target_port not in {p["id"] for p in products[target]["spec"]["outputPorts"]}:
                continue
            edges.append({**edge, "from": source, "to": target,
                          **({"from_port": source_port} if source_port else {}), **({"to_port": target_port} if target_port else {})})
        for pid, product in products.items():
            for port in product["spec"].get("inputPorts", []):
                if port.get("name") in products and not any(e["from"] == port["name"] and e["to"] == pid for e in edges):
                    edges.append({"from": port["name"], "to": pid, "declared": True, "observed": False, "level": "product"})
        selected = {product_id}
        for _ in range(depth):
            selected |= {endpoint for edge in edges if edge["from"] in selected or edge["to"] in selected
                         for endpoint in (edge["from"], edge["to"])}
        return {"nodes": [nodes[pid] for pid in sorted(selected)],
                "edges": [edge for edge in edges if edge["from"] in selected and edge["to"] in selected]}

    @read_tool()
    async def get_quality(product_id: str, ctx: Context) -> dict[str, Any]:
        """Read each visible output port's quality rules, latest results and SLA state. Does not run checks."""
        current = await snapshot(ctx)
        product = product_of(current, product_id)
        ports = []

        def rules(record, path):
            return [{"path": path, "rule": rule} for rule in record.get("quality", [])] + [rule
                for key in ("schema", "properties") for index, child in enumerate(record.get(key, []))
                for rule in rules(child, f"{path}/{key}/{index}")]

        for port in product["spec"].get("outputPorts", []):
            contract = contract_of(current, product_id, port["id"])
            doc, reg = contract["doc"], contract.get("registry", {})
            ports.append({"port_id": port["id"], "contract_id": doc.get("id"), "rules": rules(doc, "contract"),
                          "latest": reg.get("ci", {}), "dimensions": reg.get("quality_results", {}),
                          "columns": reg.get("property_results", {}), "sla_properties": doc.get("slaProperties", [])})
        return {"product_id": product_id, "health": product["registry"].get("health", {}), "ports": ports}

    @read_tool()
    async def get_access_path(product_id: str, port_id: str, ctx: Context) -> dict[str, Any]:
        """Read where and what to request for a visible port. Does not send requests, approve or grant access."""
        return context_pack_of(await snapshot(ctx), product_id, port_id)["access"]

    @read_tool()
    async def list_domains(ctx: Context) -> dict[str, Any]:
        """List the marketplace's published domain taxonomy."""
        return {"domains": (await snapshot(ctx)).get("domains", [])}

    @read_tool()
    async def list_terms(ctx: Context, query: str | None = None) -> dict[str, Any]:
        """List authoritative term links from visible products and their output contracts, optionally filtered by text."""
        current = await snapshot(ctx)
        terms = {}

        def collect(record):
            if isinstance(record, dict):
                for definition in record.get("authoritativeDefinitions", []):
                    url = definition.get("url", "")
                    term_id = url.rstrip("/").split("/")[-2] if "/" in url else url
                    term = {**definition, "name": current.get("glossary_terms", {}).get(term_id, definition.get("description", term_id))}
                    if url and (not query or query.lower() in json.dumps(term, ensure_ascii=False).lower()):
                        terms[url] = term
                for value in record.values():
                    collect(value)
            elif isinstance(record, list):
                for item in record:
                    collect(item)

        for product in current["products"]:
            collect(product["spec"])
            for port in product["spec"].get("outputPorts", []):
                collect(contract_of(current, product["spec"]["id"], port["id"])["doc"])
        return {"terms": [terms[url] for url in sorted(terms)]}

    def iter_properties(items, prefix=""):
        for prop in items or []:
            if not isinstance(prop, dict):
                continue
            name = prop.get("name", "")
            full_name = f"{prefix}.{name}" if prefix and name else name
            yield full_name, prop
            if isinstance(prop.get("properties"), list):
                yield from iter_properties(prop["properties"], full_name)

    def extract_terms(current, definitions):
        glossary = current.get("glossary_terms", {})
        found = []
        for definition in definitions or []:
            if not isinstance(definition, dict):
                continue
            url = definition.get("url", "")
            if not url:
                continue
            term_id = url.rstrip("/").split("/")[-2] if "/" in url else url
            found.append({
                "id": term_id,
                "name": glossary.get(term_id, definition.get("description", term_id)),
                "type": definition.get("type", "glossary"),
                "url": url,
                **({"description": definition["description"]} if definition.get("description") else {}),
            })
        return found

    def port_kind_and_location(port, doc, reg):
        props = {p["property"]: p["value"] for p in port.get("customProperties", []) if p.get("vendor") == "data-marketplace"}
        server = next(iter(doc.get("servers", [])), {})
        kind = props.get("portKind") or {
            "tables": "table", "views": "view", "metricViews": "metric_view", "files": "volume", "models": "model",
            "functions": "function", "vectorIndexes": "vector_index", "mcpServices": "mcp_service",
            "shares": "share", "topics": "topic",
        }.get(port.get("type"), port.get("type"))
        first_schema = next(iter(doc.get("schema", [])), {})
        location = props.get("location") or props.get("securable") or server.get("location") or ".".join(
            str(value) for value in (server.get("catalog") or server.get("database") or server.get("project"),
                                     server.get("schema") or server.get("dataset"),
                                     first_schema.get("physicalName") or first_schema.get("name")) if value)
        return kind, location

    def fit_budget(payload, list_key, max_bytes=16 * 1024):
        def size():
            return len(json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))

        if size() <= max_bytes:
            return payload
        payload["truncated"] = True
        items = payload[list_key]
        while items and size() > max_bytes:
            items.pop()
        return payload

    @read_tool()
    async def search_columns(query: str, ctx: Context, domain: str | None = None,
                             business_unit: str | None = None, semantic_type: str | None = None,
                             classification: str | None = None,
                             limit: Annotated[int, Field(ge=1, le=100)] = 20) -> dict[str, Any]:
        """Search visible output port columns by name, business name, synonyms, formula, description or glossary term."""
        current = await snapshot(ctx)
        needle = query.strip().lower()
        ranked = []
        for product in current["products"]:
            spec, reg = product["spec"], product["registry"]
            if domain and spec.get("domain", "").lower() != domain.lower():
                continue
            if business_unit and spec.get("tenant", "").lower() != business_unit.lower():
                continue
            stand_code = f"{spec.get('domain')}·{reg.get('aisle', 0):02}·{reg.get('stand', 0):02}"
            for port in spec.get("outputPorts", []):
                contract = current["contracts"].get(port.get("contractId"))
                if contract is None:
                    continue
                doc, creg = contract["doc"], contract.get("registry", {})
                kind, location = port_kind_and_location(port, doc, reg)
                prop_results = creg.get("property_results", {})
                for table in doc.get("schema", []):
                    for col_name, prop in iter_properties(table.get("properties", [])):
                        if semantic_type and (prop.get("semanticType") or "").lower() != semantic_type.lower():
                            continue
                        if classification and (prop.get("classification") or "").lower() != classification.lower():
                            continue
                        terms = extract_terms(current, prop.get("authoritativeDefinitions"))
                        if needle:
                            name_l = col_name.lower()
                            short_l = prop.get("name", "").lower()
                            bname_l = (prop.get("businessName") or "").lower()
                            raw_syn = prop.get("synonyms")
                            syn_text = " ".join(raw_syn).lower() if isinstance(raw_syn, list) else str(raw_syn or "").lower()
                            term_text = " ".join(f"{t['id']} {t['name']} {t['url']} {t.get('description', '')}" for t in terms).lower()
                            desc_text = f"{prop.get('description', '')} {prop.get('transformLogic', '')}".lower()
                            if needle in {name_l, short_l}:
                                rank = 0
                            elif name_l.startswith(needle) or short_l.startswith(needle):
                                rank = 1
                            elif needle in name_l or needle in bname_l or needle in syn_text or needle in term_text:
                                rank = 2
                            elif needle in desc_text:
                                rank = 3
                            else:
                                continue
                        else:
                            rank = 3
                        entry = {
                            "column": col_name,
                            **({"business_name": prop["businessName"]} if prop.get("businessName") else {}),
                            "logical_type": prop.get("logicalType"),
                            **({"semantic_type": prop["semanticType"]} if prop.get("semanticType") else {}),
                            "classification": prop.get("classification"),
                            "description": prop.get("description", ""),
                            **({"transform_logic": prop["transformLogic"]} if prop.get("transformLogic") else {}),
                            "quality": prop_results.get(prop.get("name"), prop_results.get(col_name, "no_rule")),
                            "terms": [{"id": t["id"], "name": t["name"], "url": t["url"]} for t in terms],
                            "product_id": spec["id"],
                            "product_name": spec.get("name"),
                            "stand_code": stand_code,
                            "domain": spec.get("domain"),
                            "business_unit": spec.get("tenant"),
                            "port_id": port["id"],
                            "port_name": port.get("name"),
                            "port_kind": kind,
                            "location": location,
                        }
                        ranked.append((rank, stand_code, port["id"], col_name, entry))
        ranked.sort(key=lambda item: (item[0], item[1], item[2], item[3]))
        payload = {"columns": [item[4] for item in ranked[:limit]], "total_matches": len(ranked)}
        return fit_budget(payload, "columns")

    @read_tool()
    async def get_term_context(term_query: str, ctx: Context,
                               limit: Annotated[int, Field(ge=1, le=50)] = 20) -> dict[str, Any]:
        """Resolve glossary terms by ID, name or URL to all visible bound products, ports, columns, formulas and quality status."""
        current = await snapshot(ctx)
        needle = term_query.strip().lower()
        indexed: dict[str, dict[str, Any]] = {}

        def add_binding(definitions, binding):
            for term in extract_terms(current, definitions):
                entry = indexed.setdefault(term["url"], {
                    "id": term["id"],
                    "name": term["name"],
                    "url": term["url"],
                    **({"description": term["description"]} if term.get("description") else {}),
                    "bindings": [],
                })
                if term.get("description") and not entry.get("description"):
                    entry["description"] = term["description"]
                entry["bindings"].append(binding)

        for product in current["products"]:
            spec, reg = product["spec"], product["registry"]
            stand_code = f"{spec.get('domain')}·{reg.get('aisle', 0):02}·{reg.get('stand', 0):02}"
            base = {"product_id": spec["id"], "product_name": spec.get("name"), "stand_code": stand_code,
                    "domain": spec.get("domain"), "business_unit": spec.get("tenant")}
            add_binding(spec.get("authoritativeDefinitions"), {"scope": "product", **base})
            for port in spec.get("outputPorts", []):
                contract = current["contracts"].get(port.get("contractId"))
                if contract is None:
                    continue
                doc, creg = contract["doc"], contract.get("registry", {})
                prop_results = creg.get("property_results", {})
                port_base = {**base, "port_id": port["id"], "port_name": port.get("name")}
                add_binding(port.get("authoritativeDefinitions"), {"scope": "port", **port_base})
                add_binding(doc.get("authoritativeDefinitions"), {"scope": "port", **port_base})
                for table in doc.get("schema", []):
                    for col_name, prop in iter_properties(table.get("properties", [])):
                        add_binding(prop.get("authoritativeDefinitions"), {
                            "scope": "column",
                            **port_base,
                            "column": col_name,
                            "logical_type": prop.get("logicalType"),
                            **({"semantic_type": prop["semanticType"]} if prop.get("semanticType") else {}),
                            **({"transform_logic": prop["transformLogic"]} if prop.get("transformLogic") else {}),
                            "quality": prop_results.get(prop.get("name"), prop_results.get(col_name, "no_rule")),
                        })

        matched = []
        for entry in indexed.values():
            haystack = f"{entry['id']} {entry['name']} {entry['url']} {entry.get('description', '')}".lower()
            if needle and needle not in haystack:
                continue
            rank = 0 if needle and needle == entry["id"].lower() else (
                1 if needle and needle == entry["name"].lower() else 2)
            bindings = sorted(entry["bindings"], key=lambda b: (b["stand_code"], b.get("port_id", ""), b.get("column", "")))
            matched.append((rank, entry["id"], entry["url"], {
                **{k: v for k, v in entry.items() if k != "bindings"},
                "bindings_count": len(bindings),
                "bindings": bindings,
            }))
        matched.sort(key=lambda item: (item[0], item[1], item[2]))
        selected = [item[3] for item in matched[:limit]]
        payload: dict[str, Any] = {"terms": selected, "total_terms": len(matched)}
        max_bytes = 16 * 1024

        def size():
            return len(json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))

        if size() > max_bytes:
            payload["truncated"] = True
            # First trim bindings evenly from largest binding lists while preserving matched terms.
            while size() > max_bytes:
                largest = max(payload["terms"], key=lambda t: len(t["bindings"]), default=None)
                if largest is None or len(largest["bindings"]) <= 1:
                    break
                largest["bindings"].pop()
            while payload["terms"] and size() > max_bytes:
                payload["terms"].pop()
        return payload

    @read_tool()
    async def root_cause_analysis(product_id: str, ctx: Context, port_id: str | None = None,
                                  max_depth: Annotated[int, Field(ge=1, le=5)] = 4) -> dict[str, Any]:
        """Trace upstream lineage, contract failures, SLA breaches, BU part conformance and approved data issues."""
        current = await snapshot(ctx)
        target = product_of(current, product_id)
        if port_id is not None:
            contract_of(current, product_id, port_id)
        products = {p["spec"]["id"]: p for p in current["products"]}
        non_product_nodes = {n["id"] for n in current.get("lineage_nodes", []) if n.get("kind") not in {"product", "masked"}}
        explicit_masked = {n["id"] for n in current.get("lineage_nodes", []) if n.get("kind") == "masked"}

        upstream_map: dict[str, list[tuple[str, str | None, str | None]]] = {}
        for edge in current.get("lineage_edges", []):
            src, _, src_port = edge["from"].partition("/")
            dst, _, dst_port = edge["to"].partition("/")
            upstream_map.setdefault(dst, []).append((src, src_port or None, dst_port or None))
        for pid, prod in products.items():
            seen_sources = {src for src, _, _ in upstream_map.get(pid, [])}
            for inp in prod["spec"].get("inputPorts", []):
                src = inp.get("name")
                if src and src not in seen_sources:
                    upstream_map.setdefault(pid, []).append((src, None, None))
                    seen_sources.add(src)
            for part in prod["registry"].get("parts", []):
                src = part.get("source_product")
                if src and src not in seen_sources:
                    upstream_map.setdefault(pid, []).append((src, None, None))
                    seen_sources.add(src)

        visited: dict[str, tuple[int, list[str]]] = {product_id: (0, [product_id])}
        port_scope: dict[str, set[str] | None] = {product_id: {port_id} if port_id else None}
        masked_upstream_ids: set[str] = set()
        queue = deque([(product_id, 0, [product_id])])

        while queue:
            curr_id, depth, path = queue.popleft()
            if depth >= max_depth:
                continue
            for src_id, src_port, dst_port in upstream_map.get(curr_id, []):
                if curr_id == product_id and port_id and dst_port and dst_port != port_id:
                    continue
                if src_id in products:
                    if src_id not in visited:
                        visited[src_id] = (depth + 1, [src_id] + path)
                        port_scope[src_id] = {src_port} if src_port else None
                        queue.append((src_id, depth + 1, [src_id] + path))
                    else:
                        if src_port is None:
                            port_scope[src_id] = None
                        elif port_scope.get(src_id) is not None:
                            port_scope[src_id].add(src_port)
                elif src_id in explicit_masked or src_id not in non_product_nodes:
                    masked_upstream_ids.add(src_id)

        approved_issues: dict[str, list[dict]] = {}
        for write in await run_in_threadpool(agent_store.list_writes):
            if write.get("status") == "approved" and write.get("kind") == "data_issue":
                approved_issues.setdefault(write["product_id"], []).append(write)

        causes = []
        for pid, (hop, path) in visited.items():
            prod = products[pid]
            spec, reg = prod["spec"], prod["registry"]
            stand_code = f"{spec.get('domain')}·{reg.get('aisle', 0):02}·{reg.get('stand', 0):02}"
            owner = spec.get("team", {}).get("name")
            allowed_ports = port_scope.get(pid)
            base_cause = {
                "product_id": pid,
                "product_name": spec.get("name"),
                "stand_code": stand_code,
                "owner": owner,
                "hop_distance": hop,
                "path": path,
            }

            # 1. Output port contract CI / quality / column failures.
            for port in spec.get("outputPorts", []):
                if allowed_ports is not None and port["id"] not in allowed_ports:
                    continue
                contract = current["contracts"].get(port.get("contractId"))
                if contract is None:
                    continue
                creg = contract.get("registry", {})
                ci = creg.get("ci", {})
                failed_dims = sorted(dim for dim, status in creg.get("quality_results", {}).items()
                                     if str(status).lower() in {"fail", "failed"})
                failed_cols = sorted(col for col, status in creg.get("property_results", {}).items()
                                     if str(status).lower() in {"fail", "failed"})
                ci_failed = str(ci.get("status", "")).lower() in {"fail", "failed"}
                if ci_failed or failed_dims or failed_cols:
                    details = {"ci_status": ci.get("status"), "checked_at": ci.get("checked_at"),
                               "failed_dimensions": failed_dims, "failed_columns": failed_cols}
                    parts_summary = []
                    if failed_dims:
                        parts_summary.append(f"dimensions {', '.join(failed_dims)}")
                    if failed_cols:
                        parts_summary.append(f"columns {', '.join(failed_cols)}")
                    summary_text = f"Contract check failed on port {port['id']}" + (
                        f" ({'; '.join(parts_summary)})" if parts_summary else "")
                    causes.append({**base_cause, "port_id": port["id"], "kind": "quality_failure",
                                   "severity": "critical", "summary": summary_text, "details": details})

            # 2. Product SLA health.
            health = reg.get("health", {})
            sla = str(health.get("sla", "")).lower()
            if sla in {"breached", "at_risk"}:
                causes.append({
                    **base_cause,
                    "kind": "sla_breach",
                    "severity": "critical" if sla == "breached" else "warning",
                    "summary": f"Product SLA is {sla} (freshness {health.get('freshness_hours')}h, completeness {health.get('completeness_pct')}%)",
                    "details": {k: health.get(k) for k in ("sla", "freshness_hours", "completeness_pct", "dq_score") if k in health},
                })

            # 3. Global domain product BU parts (conformance + delivery status).
            for part in reg.get("parts", []):
                src = part.get("source_product")
                visible_src = src if src in products else None
                if src and not visible_src:
                    masked_upstream_ids.add(src)
                conf = current["contracts"].get(part.get("contract_id"), {}).get("registry", {}).get("conformance", {})
                conf_status = str(conf.get("status", "")).lower() if isinstance(conf, dict) else str(conf).lower()
                if conf_status in {"fails", "failed", "due"}:
                    reason = conf.get("reason") if isinstance(conf, dict) else None
                    causes.append({
                        **base_cause,
                        "kind": "part_conformance",
                        "severity": "critical" if conf_status in {"fails", "failed"} else "warning",
                        "summary": f"{part.get('bu')} part conformance is {conf_status}" + (f": {reason}" if reason else ""),
                        "details": {"bu": part.get("bu"), "conformance": conf_status,
                                    **({"reason": reason} if reason else {}),
                                    **({"source_product": visible_src} if visible_src else {})},
                    })
                part_status = str(part.get("status", "")).lower()
                if part_status in {"missing", "late"}:
                    causes.append({
                        **base_cause,
                        "kind": "part_delivery",
                        "severity": "critical" if part_status == "missing" else "warning",
                        "summary": f"{part.get('bu')} part delivery is {part_status} (SLA: {part.get('sla')})",
                        "details": {"bu": part.get("bu"), "status": part_status, "last_delivery": part.get("last_delivery"),
                                    "sla": part.get("sla"),
                                    **({"source_product": visible_src} if visible_src else {})},
                    })

            # 4. Approved open data issues reported via MCP.
            for issue in approved_issues.get(pid, []):
                if allowed_ports is not None and issue.get("port_id") and issue["port_id"] not in allowed_ports:
                    continue
                payload_i = issue.get("payload", {})
                causes.append({
                    **base_cause,
                    **({"port_id": issue["port_id"]} if issue.get("port_id") else {}),
                    "kind": "data_issue",
                    "severity": "warning",
                    "summary": payload_i.get("summary", "Approved data issue"),
                    "details": {"write_id": issue["id"], "rule_id": payload_i.get("rule_id"),
                                "decided_at": issue.get("decided_at")},
                })

        kind_order = {"quality_failure": 0, "part_conformance": 1, "part_delivery": 2, "sla_breach": 3, "data_issue": 4}
        causes.sort(key=lambda c: (
            0 if c["hop_distance"] > 0 else 1,
            0 if c["severity"] == "critical" else 1,
            -c["hop_distance"],
            kind_order.get(c["kind"], 9),
            c["product_id"],
            c.get("port_id", ""),
        ))
        target_health = target["registry"].get("health", {})
        result = {
            "product_id": product_id,
            **({"port_id": port_id} if port_id else {}),
            "max_depth": max_depth,
            "target_health": {k: target_health.get(k) for k in ("sla", "freshness_hours", "completeness_pct", "dq_score")
                              if k in target_health},
            "causes": causes,
            "upstream_checked": len(visited) - 1,
            "masked_upstream": bool(masked_upstream_ids),
            "masked_upstream_count": len(masked_upstream_ids),
        }
        return fit_budget(result, "causes")

    @read_tool()
    async def get_write_status(write_id: str, ctx: Context) -> dict[str, Any]:
        """Read a write made on behalf of the signed-in person. Other people's writes are not discoverable."""
        write = await run_in_threadpool(agent_store.get_write, write_id)
        if write is None or write["on_behalf_of"] != user_of(ctx.request_context.request):
            deny("Unknown write")
        return write

    def write_tool():
        return agent.tool(annotations=ToolAnnotations(
            read_only_hint=False, destructive_hint=False, idempotent_hint=False, open_world_hint=False))

    async def submit_write(ctx, client_name, product_id, port_id, kind, payload):
        current = await snapshot(ctx)
        product = next((p for p in current["products"] if p["spec"]["id"] == product_id), None)
        if product is None or (port_id is not None and port_id not in {p["id"] for p in product["spec"].get("outputPorts", [])}):
            deny("Unknown product or output port")
        caller = user_of(ctx.request_context.request)
        try:
            limiter.check_write(caller)
        except ToolError:
            call_audit.get()["outcome"] = "rate_limited"
            raise
        client_info = getattr(getattr(ctx.session, "client_params", None), "client_info", None)
        source_client = ((client_name or "").strip() or (getattr(client_info, "name", None) or "").strip() or "MCP client")[:120]
        write = {"id": uuid4().hex, "kind": kind, "status": "pending", "source_client": source_client,
                 "on_behalf_of": caller, "on_behalf_of_label": user_label_of(ctx.request_context.request),
                 "product_id": product_id, "port_id": port_id, "payload": payload, "created_at": utc_now().isoformat(), "decided_at": None, "decided_by": None, "decision_note": None}
        try:
            await run_in_threadpool(agent_store.create_write, write)
        except HTTPException as error:
            deny(str(error.detail))
        call_audit.get()["write_id"] = write["id"]
        return {"write_id": write["id"], "status": "pending", "approval_required": True, "on_behalf_of": caller,
                "on_behalf_of_label": write["on_behalf_of_label"], "source_client": source_client, "approval_url": "#/tasks"}

    @write_tool()
    async def post_feedback(product_id: str, kind: str, message: Annotated[str, Field(min_length=1, max_length=2000)],
                            ctx: Context, port_id: str | None = None,
                            client_name: Annotated[str | None, Field(max_length=120)] = None) -> dict[str, Any]:
        """Propose feedback, a usage note or a question. The signed-in person must approve it in My tasks."""
        if kind not in {"feedback", "usage_note", "question"} or not message.strip():
            deny("Feedback requires kind feedback, usage_note or question and a non-empty message")
        return await submit_write(ctx, client_name, product_id, port_id, "feedback", {"kind": kind, "message": message})

    @write_tool()
    async def report_data_issue(product_id: str, port_id: str,
                                summary: Annotated[str, Field(min_length=1, max_length=2000)], ctx: Context,
                                rule_id: str | None = None,
                                sample_evidence: Annotated[str | None, Field(max_length=1000)] = None,
                                client_name: Annotated[str | None, Field(max_length=120)] = None) -> dict[str, Any]:
        """Propose a port data issue without personal data or credentials. Requires the person's approval in My tasks."""
        if not summary.strip() or not port_id.strip():
            deny("An issue requires a port and a non-empty summary")
        if sample_evidence and re.search(
            r"\S+@[\w.\[\]:-]+|\bbearer\s+\S+|"
            r"\b(?:api[_ -]?key|(?:access[_ -]?|refresh[_ -]?)?token|(?:client[_ -]?)?secret(?:[_ -]?key)?)"
            r"['\"]?\s*[:=]\s*['\"]?\S+|\bdapi[a-z0-9]{16,}|"
            r"\bsk-[a-z0-9_-]{16,}|\bgh[pousr]_[a-z0-9]{20,}|\bgithub_pat_[a-z0-9_]{20,}|"
            r"\beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+", sample_evidence, re.IGNORECASE
        ):
            deny("Sample evidence must not contain email addresses or credentials")
        return await submit_write(ctx, client_name, product_id, port_id, "data_issue",
                                  {"summary": summary, "rule_id": rule_id, "sample_evidence": sample_evidence})

    @write_tool()
    async def register_agent_consumer(product_id: str, port_id: str,
                                      consumer_name: Annotated[str, Field(min_length=1, max_length=120)],
                                      purpose: Annotated[str, Field(min_length=1, max_length=1000)], ctx: Context,
                                      service_principal: Annotated[str | None, Field(max_length=200)] = None,
                                      output_description: Annotated[str | None, Field(max_length=1000)] = None,
                                      client_name: Annotated[str | None, Field(max_length=120)] = None) -> dict[str, Any]:
        """Record an external agent as a consumer of a port. The person approves in My tasks; no data access is granted."""
        if not consumer_name.strip() or not purpose.strip() or not port_id.strip():
            deny("A consumer registration requires a port, a consumer name and a non-empty purpose")
        return await submit_write(ctx, client_name, product_id, port_id, "consumer_registration",
                                  {"consumer_name": consumer_name, "service_principal": service_principal,
                                   "purpose": purpose, "output_description": output_description})

    @write_tool()
    async def propose_contract_pr(
        product_id: str,
        port_id: str,
        change_kind: str,
        patch: dict[str, Any],
        rationale: Annotated[str, Field(min_length=1, max_length=2000)],
        ctx: Context,
        client_name: Annotated[str | None, Field(max_length=120)] = None,
    ) -> dict[str, Any]:
        """Propose a contract update (verified_statement, quality_rule or description). Opens a Draft PR only after the signed-in person approves it in My tasks."""
        if change_kind not in {"verified_statement", "quality_rule", "description"}:
            deny("change_kind must be verified_statement, quality_rule or description")
        if not isinstance(patch, dict) or not patch or not rationale.strip() or not port_id.strip():
            deny("propose_contract_pr requires a port_id, non-empty patch object and rationale")
        serialized = json.dumps(patch, ensure_ascii=False)
        if len(serialized.encode("utf-8")) > 16 * 1024:
            deny("Contract PR patch must be at most 16 KiB")
        if _PII_OR_CREDENTIAL_RE.search(rationale) or _PII_OR_CREDENTIAL_RE.search(serialized):
            deny("Contract PR proposal must not contain email addresses or credentials")
        return await submit_write(
            ctx, client_name, product_id, port_id, "contract_pr",
            {"change_kind": change_kind, "patch": patch, "rationale": rationale.strip()},
        )

    return agent


def create_app(
    store: Store | None = None,
    user_client: Callable[[str], Any] | None = None,
    agent_store: AgentStore | None = None,
    audit_store: AuditStore | None = None,
    incident_store: Any | None = None,
    product_request_store: Any | None = None,
    github_transport: Callable | None = None,
    vector_search_client: Callable | None = None,
) -> FastAPI:
    resolved_store = store or make_store()
    pool_owner = resolved_store if isinstance(resolved_store, LakebaseStore) else None
    resolved_agent_store = agent_store if agent_store is not None else make_agent_store(pool_owner=pool_owner)
    resolved_audit_store = audit_store if audit_store is not None else make_audit_store(pool_owner=pool_owner)
    resolved_incident_store = incident_store if incident_store is not None else make_incident_store(pool_owner=pool_owner)
    resolved_request_store = product_request_store if product_request_store is not None else make_product_request_store(pool_owner=pool_owner)
    resolved_vs_client = vector_search_client if vector_search_client is not None else (
        _default_vector_search_client if (os.getenv("MKT_VECTOR_SEARCH_INDEX") or "").strip() else None
    )
    make_user_client = user_client or _make_user_client
    app_limiter = AgentRateLimiter()

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        async with agent_server.session_manager.run():
            try:
                yield
            finally:
                for backing in (
                    _app.state.store, _app.state.agent_store, _app.state.audit_store,
                    _app.state.incident_store, _app.state.product_request_store,
                ):
                    close = getattr(backing, "close", None)
                    if callable(close):
                        close()

    app = FastAPI(title="Data Marketplace prototype", docs_url=None, redoc_url=None, lifespan=lifespan)
    app.state.store = resolved_store
    app.state.agent_store = resolved_agent_store
    app.state.audit_store = resolved_audit_store
    app.state.incident_store = resolved_incident_store
    app.state.product_request_store = resolved_request_store
    registry_mode = os.getenv("MKT_DATA_SOURCE") == "registry"
    registry_schema = os.getenv("MKT_REGISTRY_SCHEMA", "")
    warehouse = os.getenv("DATABRICKS_WAREHOUSE_ID", "")
    raw_rollups = (os.getenv("MKT_REGISTRY_ROLLUPS") or "").strip()
    if raw_rollups.lower() in {"1", "true", "yes", "all"}:
        enabled_rollups: tuple[str, ...] = ROLLUP_REGISTRY_TABLES
    elif raw_rollups:
        requested = [part.strip() for part in raw_rollups.split(",") if part.strip()]
        enabled_rollups = tuple(t for t in requested if t in ROLLUP_REGISTRY_TABLES)
    else:
        enabled_rollups = ()
    registry_cache: dict[bytes, tuple[float, dict]] = {}
    registry_lock = threading.Lock()

    def registry_tables(request: Request) -> dict:
        token = (request.headers.get("x-forwarded-access-token") or "").strip()
        if not token:
            raise HTTPException(503, "Missing user access token", headers={"Cache-Control": "no-store"})
        if not warehouse or not re.fullmatch(r"[\w-]+\.[\w-]+", registry_schema):
            raise HTTPException(503, "Registry is not configured", headers={"Cache-Control": "no-store"})
        # A token change must cause a fresh permission check, even for the same identity header.
        key = hashlib.sha256(token.encode()).digest()
        now = time.monotonic()
        with registry_lock:
            for expired in [key for key, (until, _) in registry_cache.items() if until <= now]:
                del registry_cache[expired]
            if key in registry_cache:
                return registry_cache[key][1]
        try:
            workspace_client = make_user_client(token)
            all_names = REGISTRY_TABLES + enabled_rollups
            with ThreadPoolExecutor(max_workers=len(all_names)) as executor:
                reads = {name: executor.submit(_registry_query, workspace_client, warehouse, registry_schema, name)
                         for name in all_names}
                tables = {}
                for name in REGISTRY_TABLES:
                    tables[name] = reads[name].result()
                for name in enabled_rollups:
                    try:
                        tables[name] = reads[name].result()
                    except Exception:  # noqa: BLE001 -- optional rollup table may not be provisioned yet
                        continue
        except Exception as error:
            raise HTTPException(503, "Registry unavailable", headers={"Cache-Control": "no-store"}) from error
        with registry_lock:
            registry_cache[key] = (time.monotonic() + REGISTRY_CACHE_SECONDS, tables)
        return tables

    @app.get("/api/registry/status")
    def registry_status(request: Request) -> JSONResponse:
        if not registry_mode:
            return JSONResponse({"mode": "seed"})
        tables = registry_tables(request)
        return JSONResponse({
            "mode": "registry", "schema": registry_schema,
            "counts": {name: len(rows) for name, rows in tables.items()},
            "committed_at": max((r["committed_at"] for r in tables["products"] if r.get("committed_at")), default=None),
            "last_sync_at": max((r["last_sync_at"] for r in tables["repositories"] if r.get("last_sync_at")), default=None),
        }, headers={"Cache-Control": "no-store"})

    def catalogue_data(request: Request) -> dict:
        tables = registry_tables(request) if registry_mode else None
        try:
            text = (STATIC / "data.js").read_text()
            seed = json.loads(text.removeprefix("window.MKT_DATA = ").rstrip().removesuffix(";"))
            return _registry_data(seed, tables) if tables is not None else seed
        except Exception as error:
            message = "Registry data unavailable" if registry_mode else "Catalogue unavailable"
            raise HTTPException(503, message, headers={"Cache-Control": "no-store"}) from error

    if registry_mode:
        @app.get("/data.js")
        def registry_data(request: Request) -> Response:
            data = catalogue_data(request)
            return Response("window.MKT_DATA = " + json.dumps(data) + ";", media_type="application/javascript",
                            headers={"Cache-Control": "no-store"})

    def in_databricks_apps() -> bool:
        return bool(os.getenv("DATABRICKS_APP_NAME") or os.getenv("DATABRICKS_APP_PORT"))

    def header_identity(request: Request) -> str | None:
        # Databricks Apps sets X-Forwarded-User (stable IdP id); fall back to email only if absent.
        forwarded_user = (request.headers.get("x-forwarded-user") or "").strip()
        if forwarded_user:
            return forwarded_user
        forwarded_email = (request.headers.get("x-forwarded-email") or "").strip()
        if forwarded_email:
            return forwarded_email
        return None

    def user_of(request: Request) -> str:
        uid = header_identity(request)
        if uid:
            return uid
        if in_databricks_apps():
            raise HTTPException(status_code=401, detail="Missing user identity header")
        return LOCAL_USER

    def user_label_of(request: Request) -> str:
        # Display only: the numeric id from user_of stays the key for every ownership and permission check.
        for name in ("x-forwarded-email", "x-forwarded-preferred-username"):
            label = (request.headers.get(name) or "").strip()
            if label:
                return label
        return user_of(request)

    audit_lock = threading.Lock()

    def record_call(entry: dict) -> None:
        stored = {
            "id": entry.get("id") or _make_audit_id(),
            "time": entry.get("time") or datetime.now(UTC).isoformat(),
            "caller": entry["caller"],
            "caller_label": entry.get("caller_label", ""),
            "source_client": entry.get("source_client", ""),
            "action_type": entry.get("action_type", "mcp_tool"),
            "tool": entry["tool"],
            "product_id": entry.get("product_id"),
            "port_id": entry.get("port_id"),
            "argument_hash": entry["argument_hash"],
            "result_count": int(entry.get("result_count", 0)),
            "duration_ms": float(entry.get("duration_ms", 0.0)),
            "write_id": entry.get("write_id"),
            "outcome": entry["outcome"],
        }
        try:
            resolved_audit_store.append(stored)
        except Exception:  # noqa: BLE001 -- audit DB outage must not silently drop stdout trail
            pass
        with audit_lock:
            print(json.dumps(stored, ensure_ascii=False, separators=(",", ":")), flush=True)

    def record_app_action(request: Request, caller: str, action_type: str, tool: str, args_payload: dict[str, Any],
                          outcome: str, started: float, *, product_id: str | None = None,
                          port_id: str | None = None, write_id: str | None = None, result_count: int = 1) -> None:
        record_call({
            "caller": caller,
            "caller_label": user_label_of(request),
            "source_client": "web-app",
            "action_type": action_type,
            "tool": tool,
            "product_id": _safe_audit_id(product_id),
            "port_id": _safe_audit_id(port_id),
            "argument_hash": hashlib.sha256(json.dumps(args_payload, ensure_ascii=False, sort_keys=True,
                separators=(",", ":")).encode()).hexdigest(),
            "result_count": result_count,
            "duration_ms": round((time.perf_counter() - started) * 1000, 3),
            "write_id": write_id,
            "outcome": outcome,
        })

    agent_server = _make_agent_server(
        catalogue_data, user_of, user_label_of, record_call, resolved_agent_store,
        vector_search_client=resolved_vs_client,
    )
    app.router.routes.extend(agent_server.streamable_http_app(
        host="0.0.0.0", stateless_http=True, json_response=True, streamable_http_path="/mcp").routes)

    @app.middleware("http")
    async def agent_identity(request: Request, call_next):
        agent_route = request.url.path in {"/mcp", "/mcp/"} or any(request.url.path == prefix or
            request.url.path.startswith(prefix + "/") for prefix in (
                "/api/agent-writes", "/api/agent-audit", "/api/context-pack",
                "/api/incidents", "/api/product-requests", "/api/prs", "/api/semantic-search",
            ))
        if agent_route:
            try:
                user_of(request)
            except HTTPException as error:
                return JSONResponse({"detail": error.detail}, status_code=error.status_code,
                                    headers={"Cache-Control": "no-store"})
        try:
            response = await call_next(request)
        except Exception:
            if request.url.path.startswith("/api/agent-writes"):
                return JSONResponse({"detail": "Agent state unavailable"}, status_code=503,
                                    headers={"Cache-Control": "no-store"})
            raise
        if agent_route:
            response.headers["Cache-Control"] = "no-store"
        return response

    # Registered after agent_identity so it runs outermost: /mcp/ normalizes before identity checks and routing.
    app.add_middleware(_McpCompatMiddleware)

    def caller_groups(request: Request) -> set[str] | None:
        # Only the caller's authenticated SDK identity can establish group membership.
        # Sample persona groups and client-supplied group names are never authority.
        if not hasattr(request.state, "caller_groups"):
            request.state.caller_groups = None
            token = (request.headers.get("x-forwarded-access-token") or "").strip()
            if token:
                try:
                    current_user = make_user_client(token).current_user.me()
                    request.state.caller_groups = {g.display for g in current_user.groups or [] if g.display}
                except Exception:  # noqa: BLE001 -- unavailable membership must fail closed
                    request.state.caller_groups = set()
        return request.state.caller_groups

    def is_data_office(request: Request) -> bool:
        configured = {g.strip() for g in os.getenv("MKT_DATA_OFFICE_GROUPS", "data_office").split(",") if g.strip()}
        if not configured:
            return False
        groups = caller_groups(request)
        return bool(groups and (groups & configured))

    def visible_product(current: dict, product_id: str, port_id: str | None = None) -> dict | None:
        product = next((p for p in current["products"] if p["spec"]["id"] == product_id), None)
        if product and (port_id is None or port_id in {p["id"] for p in product["spec"].get("outputPorts", [])}):
            return product
        return None

    def owns_product(current: dict, product_id: str, request: Request, caller: str) -> bool:
        product = visible_product(current, product_id)
        if product is None:
            return False
        team = product["spec"].get("team", {})
        principals = {team.get("name"), team.get("id")}
        principals.update(m.get("username") or m.get("id") or m.get("name") for m in team.get("members", [])
                          if m.get("role") in {"owner", "steward"})
        if caller in principals:
            return True
        groups = caller_groups(request)
        return bool(groups and (principals & groups))

    @app.get("/api/agent-writes")
    def agent_writes(request: Request, product_id: str | None = None, status: str | None = None,
                     include_hidden: bool = False) -> dict:
        caller = user_of(request)
        if status is not None and status not in {"pending", "approved", "rejected", "hidden"}:
            raise HTTPException(400, "Unknown write status")
        current = catalogue_data(request)
        found = []
        for write in resolved_agent_store.list_writes():
            if write.get("kind") not in {"feedback", "data_issue", "consumer_registration", "contract_pr"}:
                continue
            if (product_id is not None and write["product_id"] != product_id) or (status is not None and write["status"] != status):
                continue
            own = write["on_behalf_of"] == caller
            state = write["status"]
            owner = owns_product(current, write["product_id"], request, caller) if state in {"approved", "hidden"} else False
            if (state in {"pending", "rejected"} and own or
                state == "approved" and visible_product(current, write["product_id"]) is not None or
                state == "hidden" and include_hidden and (own or owner)):
                found.append({**write, "can_hide": (own or owner) and state == "approved" and write["kind"] == "feedback",
                              "owner_triage": owner and state == "approved" and write["kind"] == "data_issue"})
        return {"writes": found}

    def write_of(write_id: str) -> dict:
        write = resolved_agent_store.get_write(write_id)
        if write is None:
            raise HTTPException(404, "Unknown write")
        return write

    def decide_write(write_id: str, request: Request, status: str, body: AgentDecisionInput | None) -> dict:
        started = time.perf_counter()
        caller = user_of(request)
        tool = "approve_write" if status == "approved" else "reject_write"
        args_meta = {"write_id": write_id, "status": status, "has_note": bool(body and body.note)}
        write: dict | None = None
        try:
            write = write_of(write_id)
            if write["on_behalf_of"] != caller:
                raise HTTPException(403, "Only the named person may decide this write")
            if write["status"] != "pending":
                raise HTTPException(409, "Write is no longer pending")
            current = catalogue_data(request)
            product = visible_product(current, write["product_id"], write["port_id"])
            if status == "approved" and product is None:
                raise HTTPException(409, "Product or output port is no longer visible")
            extra: dict[str, Any] | None = None
            if status == "approved" and write.get("kind") == "contract_pr" and product is not None:
                if not (owns_product(current, write["product_id"], request, caller) or is_data_office(request)):
                    raise HTTPException(403, "Only a product owner, steward or Data Office member may approve a contract PR")
                try:
                    pr_receipt = _open_draft_pr_for_product(
                        current, product, write.get("port_id"),
                        write["payload"]["change_kind"], write["payload"]["patch"], write["payload"]["rationale"],
                    )
                except ValueError as error:
                    raise HTTPException(400, str(error)) from error
                except Exception as error:
                    raise HTTPException(502, f"Draft PR creation failed: {type(error).__name__}") from error
                extra = {"pr_result": pr_receipt}
            decided = resolved_agent_store.decide_write(
                write_id, caller, status, body.note if body else None, extra=extra,
            )
            record_app_action(request, caller, "write_decision", tool, args_meta, "ok", started,
                              product_id=decided.get("product_id"), port_id=decided.get("port_id"), write_id=write_id)
            return decided
        except HTTPException as error:
            record_app_action(request, caller, "write_decision", tool, args_meta,
                              "denied" if error.status_code < 500 else "error", started,
                              product_id=write.get("product_id") if write else None,
                              port_id=write.get("port_id") if write else None, write_id=write_id, result_count=0)
            raise

    @app.post("/api/agent-writes/{write_id}/approve")
    def approve_agent_write(write_id: str, request: Request, body: AgentDecisionInput | None = None) -> dict:
        return decide_write(write_id, request, "approved", body)

    @app.post("/api/agent-writes/{write_id}/reject")
    def reject_agent_write(write_id: str, request: Request, body: AgentDecisionInput | None = None) -> dict:
        return decide_write(write_id, request, "rejected", body)

    @app.post("/api/agent-writes/{write_id}/hide")
    def hide_agent_write(write_id: str, request: Request) -> dict:
        started = time.perf_counter()
        caller = user_of(request)
        args_meta = {"write_id": write_id, "status": "hidden"}
        write: dict | None = None
        try:
            write = write_of(write_id)
            owner = False if caller == write["on_behalf_of"] else owns_product(catalogue_data(request), write["product_id"], request, caller)
            decided = resolved_agent_store.decide_write(write_id, caller, "hidden", can_hide=owner)
            record_app_action(request, caller, "write_decision", "hide_write", args_meta, "ok", started,
                              product_id=decided.get("product_id"), port_id=decided.get("port_id"), write_id=write_id)
            return decided
        except HTTPException as error:
            record_app_action(request, caller, "write_decision", "hide_write", args_meta,
                              "denied" if error.status_code < 500 else "error", started,
                              product_id=write.get("product_id") if write else None,
                              port_id=write.get("port_id") if write else None, write_id=write_id, result_count=0)
            raise

    def _open_draft_pr_for_product(
        current: dict,
        product: dict,
        port_id: str | None,
        change_kind: str,
        patch: dict[str, Any],
        rationale: str,
        *,
        file_path_override: str | None = None,
        new_content_override: str | None = None,
    ) -> dict[str, Any]:
        gh = _load_github_pr_module()
        spec = product["spec"]
        reg = product["registry"]
        token = (os.getenv("MKT_GITHUB_TOKEN") or os.getenv("GITHUB_TOKEN") or "").strip() or None
        gh_org = (os.getenv("MKT_GITHUB_ORG") or "").strip()
        extra_allowed = {
            r.strip() for r in (os.getenv("MKT_GITHUB_ALLOWED_REPOS") or "").split(",") if "/" in r.strip()
        }

        registered_full: set[str] = set(extra_allowed)
        registered_short: set[str] = set()
        for r in current.get("repositories") or []:
            for candidate in (r.get("repository"), r.get("repo"), r.get("id")):
                val = str(candidate or "").strip()
                if not val:
                    continue
                if "/" in val:
                    registered_full.add(val)
                else:
                    registered_short.add(val)

        raw_repo = str((reg.get("source") or {}).get("repository") or "").strip()
        if not raw_repo:
            raise ValueError("No registered repository is configured for this product")
        if "/" in raw_repo:
            src_repo = raw_repo
            allowed_repos = set(registered_full)
            if raw_repo in registered_full:
                allowed_repos.add(raw_repo)
        else:
            if raw_repo not in registered_short:
                raise ValueError(f"Repository {raw_repo!r} is not registered in the marketplace")
            if gh_org:
                src_repo = f"{gh_org}/{raw_repo}"
                allowed_repos = registered_full | {f"{gh_org}/{s}" for s in registered_short}
            elif not token:
                src_repo = f"local-preview/{raw_repo}"
                allowed_repos = registered_full | {f"local-preview/{s}" for s in registered_short}
            else:
                raise ValueError("MKT_GITHUB_ORG or owner/repo repository identifier is required for live PRs")

        # Non-destructive sidecar proposal file when submitting a JSON patch without full YAML content.
        patch_digest = hashlib.sha256(
            json.dumps({"p": spec["id"], "port": port_id, "k": change_kind, "patch": patch}, sort_keys=True).encode("utf-8")
        ).hexdigest()[:8]
        kind_slug = re.sub(r"[^a-z0-9-]+", "-", change_kind.lower()).strip("-") or "change"
        port_slug = re.sub(r"[^a-z0-9-]+", "-", (port_id or "product").lower()).strip("-") or "product"
        default_sidecar = f"products/{spec['id']}/proposals/{port_slug}-{kind_slug}-{patch_digest}.proposal.json"

        target_path = file_path_override or default_sidecar
        gh.validate_contract_file_path(target_path)

        if new_content_override is not None:
            content = new_content_override
            if len(content.encode("utf-8")) > gh.MAX_PROPOSAL_BYTES:
                raise ValueError(f"new_content exceeds maximum size of {gh.MAX_PROPOSAL_BYTES} bytes")
            if _PII_OR_CREDENTIAL_RE.search(content):
                raise ValueError("PR content must not contain email addresses or credentials")
        else:
            sidecar_doc = {
                "product_id": spec["id"],
                "port_id": port_id,
                "change_kind": change_kind,
                "rationale": rationale.strip(),
                "patch": patch,
            }
            content = json.dumps(sidecar_doc, indent=2, sort_keys=True) + "\n"

        proposal = gh.build_contract_pr_proposal(
            product_id=spec["id"],
            port_id=port_id,
            change_kind=change_kind,
            patch=patch,
            rationale=rationale,
            repo=src_repo,
            file_path=target_path,
        )
        return gh.create_draft_pr(
            proposal,
            allowed_repos=allowed_repos,
            new_file_content=content,
            token=token,
            transport=github_transport,
        )

    @app.get("/api/incidents")
    def list_incidents(request: Request, product_id: str | None = None, status: str | None = None) -> dict:
        user_of(request)
        if status is not None and status not in INCIDENT_STATUSES:
            raise HTTPException(400, "Unknown incident status")
        current = catalogue_data(request)
        visible_ids = {p["spec"]["id"] for p in current["products"]}
        items = [
            inc for inc in resolved_incident_store.list_all()
            if inc["product_id"] in visible_ids
            and (product_id is None or inc["product_id"] == product_id)
            and (status is None or inc["status"] == status)
        ]
        return {"incidents": items}

    @app.post("/api/incidents", status_code=201)
    def create_incident(body: IncidentCreateInput, request: Request) -> dict:
        started = time.perf_counter()
        caller = user_of(request)
        try:
            app_limiter.check_write(caller)
        except ToolError as error:
            raise HTTPException(429, str(error)) from error
        if body.severity not in INCIDENT_SEVERITIES:
            raise HTTPException(400, "severity must be critical, warning or info")
        current = catalogue_data(request)
        if visible_product(current, body.product_id, body.port_id) is None:
            raise HTTPException(404, "Unknown product or output port")
        if body.source_write_id is not None:
            linked = resolved_agent_store.get_write(body.source_write_id)
            if linked is None or linked.get("product_id") != body.product_id:
                raise HTTPException(400, "source_write_id must reference an existing write for this product")
        now_iso = utc_now().isoformat()
        record = {
            "id": f"inc-{uuid4().hex[:10]}",
            "product_id": body.product_id,
            "port_id": body.port_id,
            "source_write_id": body.source_write_id,
            "title": body.title.strip(),
            "severity": body.severity,
            "summary": body.summary.strip(),
            "status": "open",
            "assignee": None,
            "root_cause_category": None,
            "resolution_note": None,
            "created_by": caller,
            "created_by_label": user_label_of(request),
            "created_at": now_iso,
            "updated_at": now_iso,
        }
        created = resolved_incident_store.create(record)
        record_app_action(request, caller, "incident", "create_incident",
                          {"product_id": body.product_id, "severity": body.severity}, "ok", started,
                          product_id=body.product_id, port_id=body.port_id)
        return created

    @app.post("/api/incidents/{incident_id}/transition")
    def transition_incident(incident_id: str, body: IncidentTransitionInput, request: Request) -> dict:
        started = time.perf_counter()
        caller = user_of(request)
        if body.status not in INCIDENT_STATUSES:
            raise HTTPException(400, "Unknown incident status")
        existing = resolved_incident_store.get(incident_id)
        if existing is None:
            raise HTTPException(404, "Unknown incident")
        current = catalogue_data(request)
        if visible_product(current, existing["product_id"]) is None:
            raise HTTPException(404, "Unknown incident")
        if not (
            existing.get("created_by") == caller
            or owns_product(current, existing["product_id"], request, caller)
            or is_data_office(request)
        ):
            raise HTTPException(403, "Only the reporter, product owner/steward or Data Office may transition this incident")

        def _apply(rec: dict) -> dict:
            rec["status"] = body.status
            if body.assignee is not None:
                rec["assignee"] = body.assignee.strip() or None
            if body.root_cause_category is not None:
                rec["root_cause_category"] = body.root_cause_category.strip() or None
            if body.resolution_note is not None:
                rec["resolution_note"] = body.resolution_note.strip() or None
            rec["updated_at"] = utc_now().isoformat()
            rec["updated_by"] = caller
            return rec

        updated = resolved_incident_store.update(incident_id, _apply)
        record_app_action(request, caller, "incident", "transition_incident",
                          {"incident_id": incident_id, "status": body.status}, "ok", started,
                          product_id=updated["product_id"], port_id=updated.get("port_id"))
        return updated

    @app.get("/api/product-requests")
    def list_product_requests(request: Request, status: str | None = None) -> dict:
        caller = user_of(request)
        if status is not None and status not in REQUEST_STATUSES:
            raise HTTPException(400, "Unknown request status")
        gdo = is_data_office(request)
        items = [
            req for req in resolved_request_store.list_all()
            if (gdo or req["requester_id"] == caller)
            and (status is None or req["status"] == status)
        ]
        return {"requests": items, "scope": "all" if gdo else "self"}

    @app.post("/api/product-requests", status_code=201)
    def create_product_request(body: ProductRequestCreateInput, request: Request) -> dict:
        started = time.perf_counter()
        caller = user_of(request)
        try:
            app_limiter.check_write(caller)
        except ToolError as error:
            raise HTTPException(429, str(error)) from error
        label = user_label_of(request)
        now_iso = utc_now().isoformat()
        issue_payload = {
            "title": f"[Product Request] {body.title.strip()}",
            "labels": ["product-request", f"domain:{body.target_domain.strip()}", f"bu:{body.target_bu.strip()}"],
            "body": (
                f"## Requested data product\n\n"
                f"- **Title:** {body.title.strip()}\n"
                f"- **Target domain:** `{body.target_domain.strip()}`\n"
                f"- **Target BU:** `{body.target_bu.strip()}`\n"
                f"- **Required grain / metrics:** {body.required_grain.strip() or 'Not specified'}\n"
                f"- **Desired freshness SLA:** {body.freshness_sla.strip()}\n\n"
                f"### Business use case\n{body.business_use_case.strip()}\n"
            ),
        }
        record = {
            "id": f"req-{uuid4().hex[:10]}",
            "requester_id": caller,
            "requester_label": label,
            "title": body.title.strip(),
            "business_use_case": body.business_use_case.strip(),
            "target_domain": body.target_domain.strip(),
            "target_bu": body.target_bu.strip(),
            "required_grain": body.required_grain.strip(),
            "freshness_sla": body.freshness_sla.strip(),
            "status": "new",
            "github_issue_payload": issue_payload,
            "created_at": now_iso,
            "updated_at": now_iso,
        }
        created = resolved_request_store.create(record)
        record_app_action(request, caller, "product_request", "create_product_request",
                          {"domain": record["target_domain"], "bu": record["target_bu"]}, "ok", started)
        return created

    @app.patch("/api/product-requests/{request_id}")
    def patch_product_request(request_id: str, body: ProductRequestPatchInput, request: Request) -> dict:
        started = time.perf_counter()
        caller = user_of(request)
        if body.status not in REQUEST_STATUSES:
            raise HTTPException(400, "Unknown request status")
        existing = resolved_request_store.get(request_id)
        if existing is None:
            raise HTTPException(404, "Unknown product request")
        if existing["requester_id"] != caller and not is_data_office(request):
            raise HTTPException(403, "Only the requester or Data Office may update this request")
        if not is_data_office(request) and body.status != "declined":
            raise HTTPException(403, "Only Data Office members may triage or fulfil requests; requesters may withdraw (declined)")

        def _apply(rec: dict) -> dict:
            rec["status"] = body.status
            if body.note is not None:
                rec["note"] = body.note.strip()
            rec["updated_at"] = utc_now().isoformat()
            return rec

        updated = resolved_request_store.update(request_id, _apply)
        record_app_action(request, caller, "product_request", "patch_product_request",
                          {"request_id": request_id, "status": body.status}, "ok", started)
        return updated

    @app.post("/api/prs/propose", status_code=201)
    def propose_pr(body: PrProposalInput, request: Request) -> dict:
        started = time.perf_counter()
        caller = user_of(request)
        try:
            app_limiter.check_write(caller)
        except ToolError as error:
            raise HTTPException(429, str(error)) from error
        current = catalogue_data(request)
        product = visible_product(current, body.product_id, body.port_id)
        if product is None:
            raise HTTPException(404, "Unknown product or output port")
        if not (owns_product(current, body.product_id, request, caller) or is_data_office(request)):
            raise HTTPException(403, "Only a product owner, steward or Data Office member may propose a direct PR")
        patch_json = json.dumps(body.patch, ensure_ascii=False)
        if len(patch_json.encode("utf-8")) > 16 * 1024:
            raise HTTPException(400, "PR patch must be at most 16 KiB")
        if (
            _PII_OR_CREDENTIAL_RE.search(body.rationale)
            or _PII_OR_CREDENTIAL_RE.search(patch_json)
            or (body.new_content and _PII_OR_CREDENTIAL_RE.search(body.new_content))
        ):
            raise HTTPException(400, "PR proposal must not contain email addresses or credentials")
        try:
            receipt = _open_draft_pr_for_product(
                current, product, body.port_id, body.change_kind, body.patch, body.rationale,
                file_path_override=body.file_path, new_content_override=body.new_content,
            )
        except ValueError as error:
            raise HTTPException(400, str(error)) from error
        except Exception as error:
            raise HTTPException(502, f"Draft PR creation failed: {type(error).__name__}") from error
        record_app_action(request, caller, "pr_proposal", "propose_pr",
                          {"product_id": body.product_id, "change_kind": body.change_kind}, "ok", started,
                          product_id=body.product_id, port_id=body.port_id)
        return receipt

    @app.get("/api/semantic-search")
    def semantic_search_api(
        request: Request,
        q: str = Query(..., min_length=1, max_length=300),
        domain: str | None = None,
        business_unit: str | None = None,
        limit: int = Query(default=10, ge=1, le=50),
    ) -> dict:
        user_of(request)
        current = catalogue_data(request)
        return _semantic_search_products(
            current, q, domain=domain, business_unit=business_unit, limit=limit,
            vector_client=resolved_vs_client,
        )

    @app.get("/api/context-pack/{product_id}/{port_id}")
    def context_pack(product_id: str, port_id: str, request: Request) -> JSONResponse:
        user_of(request)
        current = catalogue_data(request)
        try:
            pack = build_context_pack(current, product_id, port_id)
        except ValueError as error:
            raise HTTPException(404 if str(error).startswith("Unknown") else 413, str(error),
                                headers={"Cache-Control": "no-store"}) from error
        return JSONResponse(pack, headers={"Cache-Control": "no-store"})

    @app.get("/api/agent-audit")
    def agent_audit(
        request: Request,
        since: str | None = Query(default=None, alias="from"),
        until: str | None = Query(default=None, alias="to"),
        tool: str | None = None,
        action_type: str | None = None,
        product_id: str | None = None,
        outcome: str | None = None,
        scope: str = "mine",
        caller: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
        fmt: str = Query(default="json", alias="format"),
        download: bool = False,
    ) -> Response:
        signed_in = user_of(request)
        if fmt not in {"json", "csv"}:
            raise HTTPException(400, "Format must be json or csv")
        if scope not in {"mine", "all"}:
            raise HTTPException(400, "Scope must be mine or all")
        if action_type is not None and action_type not in AUDIT_ACTIONS:
            raise HTTPException(400, "Unknown action_type")
        if outcome is not None and outcome not in AUDIT_OUTCOMES:
            raise HTTPException(400, "Unknown outcome")
        want_other = scope == "all" or (caller is not None and caller != signed_in)
        if want_other and not is_data_office(request):
            raise HTTPException(403, "Data Office membership is required to view other callers' audit records")
        effective_caller = caller if want_other else signed_in
        effective_limit = limit if limit is not None else (MAX_AUDIT_LIMIT if fmt == "csv" else DEFAULT_AUDIT_LIMIT)
        if effective_limit < 1 or effective_limit > MAX_AUDIT_LIMIT:
            raise HTTPException(400, f"Limit must be between 1 and {MAX_AUDIT_LIMIT}")
        since_dt = _parse_iso_utc(since, "from") if since else None
        until_dt = _parse_iso_utc(until, "to") if until else None
        if since_dt and until_dt and since_dt > until_dt:
            raise HTTPException(400, "'from' must not be after 'to'")
        cursor_pair = _decode_cursor(cursor) if cursor else None
        try:
            entries, next_cursor = resolved_audit_store.query(
                caller=effective_caller, since=since_dt, until=until_dt, tool=tool,
                action_type=action_type, product_id=product_id, outcome=outcome,
                limit=effective_limit, cursor=cursor_pair,
            )
        except Exception as error:
            raise HTTPException(503, "Audit store unavailable") from error
        if fmt == "csv":
            buf = io.StringIO()
            writer = csv.writer(buf)
            writer.writerow(AUDIT_CSV_COLUMNS)
            for row in entries:
                writer.writerow([_csv_safe(row.get(col)) for col in AUDIT_CSV_COLUMNS])
            return Response(
                buf.getvalue(),
                media_type="text/csv; charset=utf-8",
                headers={"Cache-Control": "no-store", "Content-Disposition": 'attachment; filename="agent-audit.csv"'},
            )
        headers = {"Cache-Control": "no-store"}
        if download:
            headers["Content-Disposition"] = 'attachment; filename="agent-audit.json"'
        return JSONResponse(
            {"entries": entries, "store": resolved_audit_store.kind,
             "scope": "all" if want_other else "mine", "next_cursor": next_cursor},
            headers=headers,
        )

    def check(key: str) -> None:
        if not key.startswith(KEY_PREFIX) or len(key) > MAX_KEY:
            raise HTTPException(
                status_code=400,
                detail=f"Keys start with '{KEY_PREFIX}' and have at most {MAX_KEY} characters",
            )

    @app.get("/api/health")
    def health() -> dict:
        return {"status": "ok", "store": app.state.store.kind}

    @app.get("/api/me")
    def get_me(request: Request) -> dict:
        token = (request.headers.get("x-forwarded-access-token") or "").strip()
        if token:
            try:
                current = make_user_client(token).current_user.me()
                uid = str(
                    getattr(current, "id", None)
                    or getattr(current, "user_name", None)
                    or header_identity(request)
                    or ""
                ).strip()
                display_name = (
                    getattr(current, "display_name", None)
                    or getattr(current, "user_name", None)
                    or uid
                )
                if uid:
                    return {"id": uid, "display_name": display_name, "source": "obo"}
            except Exception:
                pass
        uid = user_of(request)
        display_name = (
            (request.headers.get("x-forwarded-preferred-username") or "").strip()
            or (request.headers.get("x-forwarded-email") or "").strip()
            or uid
        )
        source = "header" if header_identity(request) else "local"
        return {"id": uid, "display_name": display_name, "source": source}

    @app.get("/api/state")
    def get_state(request: Request) -> JSONResponse:
        user = user_of(request)
        try:
            items = app.state.store.items(user)
        except Exception as error:  # the page falls back to the browser's storage
            return JSONResponse({"store": app.state.store.kind, "error": type(error).__name__}, status_code=503)
        return JSONResponse({"store": app.state.store.kind, "items": items})

    @app.put("/api/state/{key}")
    def put_state(key: str, body: Value, request: Request) -> dict:
        user = user_of(request)
        check(key)
        if len(body.value.encode("utf-8")) > MAX_VALUE:
            raise HTTPException(status_code=413, detail=f"Values may be at most {MAX_VALUE} bytes (UTF-8)")
        try:
            app.state.store.put(user, key, body.value)
        except TooManyKeysError as error:
            raise HTTPException(status_code=413, detail=str(error)) from error
        return {"ok": True}

    @app.delete("/api/state")
    def delete_all_state(request: Request) -> dict:
        # The user's own deletion; the same call runs for users removed from the identity provider.
        started = time.perf_counter()
        caller = user_of(request)
        deleted = app.state.store.delete_all(caller)
        if hasattr(resolved_request_store, "delete_for_user"):
            deleted += int(resolved_request_store.delete_for_user(caller))
        if hasattr(resolved_incident_store, "anonymize_user"):
            resolved_incident_store.anonymize_user(caller)
        record_app_action(request, caller, "state_delete", "delete_state", {"scope": "all"},
                          "ok", started, result_count=deleted)
        return {"ok": True, "deleted": deleted}

    @app.delete("/api/state/{key}")
    def delete_state(key: str, request: Request) -> dict:
        user = user_of(request)
        check(key)
        app.state.store.delete(user, key)
        return {"ok": True}

    if STATIC.is_dir():
        @app.get("/")
        @app.get("/index.html")
        def app_index() -> Response:
            text = (STATIC / "index.html").read_text()
            text = text.replace("</head>", '<meta name="marketplace-app" content="true"></head>', 1)
            return Response(text, media_type="text/html", headers={"Cache-Control": "no-store"})

        app.mount("/", StaticFiles(directory=STATIC, html=True), name="static")
    return app


app = create_app()
