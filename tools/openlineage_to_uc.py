#!/usr/bin/env python3
"""Stateless OpenLineage RunEvent -> Unity Catalog External Lineage Adapter.

Translates standard OpenLineage ``RunEvent`` JSON documents (from dbt, Airflow,
Flink, Spark, or custom orchestrators, including ``columnLineage`` facets) into
Unity Catalog GA External Metadata and External Lineage REST payloads:
  - ``POST /api/2.0/lineage-tracking/external-metadata``
  - ``POST /api/2.0/lineage-tracking/external-lineage``

Usage:
    python tools/openlineage_to_uc.py --event sample_run_event.json --dry-run
    python tools/openlineage_to_uc.py --event sample_run_event.json --apply
"""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from typing import Any

_UC_THREE_PART = re.compile(r"^[A-Za-z0-9_]+\.[A-Za-z0-9_]+\.[A-Za-z0-9_]+$")

_SYSTEM_TYPE_MAP = {
    "snowflake": "SNOWFLAKE",
    "bigquery": "BIGQUERY",
    "postgres": "POSTGRESQL",
    "postgresql": "POSTGRESQL",
    "mssql": "SQLSERVER",
    "sqlserver": "SQLSERVER",
    "kafka": "KAFKA",
    "s3": "S3",
    "gcs": "GCS",
    "abfs": "ADLS",
    "dbt": "DBT",
    "airflow": "AIRFLOW",
    "flink": "FLINK",
}


def _detect_system_type(namespace: str) -> str:
    ns = (namespace or "").lower()
    if "databricks" in ns or ns.startswith("dbfs://") or ns.startswith("uc://"):
        return "DATABRICKS"
    for key, val in _SYSTEM_TYPE_MAP.items():
        if key in ns:
            return val
    return "CUSTOM"


def _is_uc_table(namespace: str, name: str) -> bool:
    return _detect_system_type(namespace) == "DATABRICKS" and bool(_UC_THREE_PART.match(name.strip()))


def _external_meta_name(namespace: str, name: str) -> str:
    clean_ns = re.sub(r"[^A-Za-z0-9_]+", "_", namespace.split("://")[-1]).strip("_")[:40]
    clean_name = re.sub(r"[^A-Za-z0-9_]+", "_", name).strip("_")[:80]
    return f"{clean_ns}_{clean_name}" if clean_ns else clean_name


def _dataset_ref(ds: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any] | None]:
    """Return ``(uc_lineage_entity_ref, optional_external_metadata_create_body)``."""
    ns = str(ds.get("namespace") or "").strip()
    name = str(ds.get("name") or "").strip()
    if not name:
        raise ValueError("OpenLineage dataset missing 'name'")
    if _is_uc_table(ns, name):
        return {"table": {"name": name}}, None

    sys_type = _detect_system_type(ns)
    ext_name = _external_meta_name(ns, name)
    schema_facet = (ds.get("facets") or {}).get("schema") or {}
    cols = [str(f["name"]) for f in schema_facet.get("fields") or [] if isinstance(f, dict) and f.get("name")]
    ext_body = {
        "name": ext_name,
        "system_type": sys_type,
        "entity_type": "TABLE" if sys_type != "KAFKA" else "TOPIC",
        "url": f"{ns.rstrip('/')}/{name}" if "://" in ns else f"external://{sys_type.lower()}/{name}",
        "description": f"Imported from OpenLineage ({ns} / {name})",
        **({"columns": cols} if cols else {}),
    }
    return {"external_metadata": {"name": ext_name}}, ext_body


def translate_run_event(event: dict[str, Any]) -> dict[str, Any]:
    """Translate an OpenLineage RunEvent into Unity Catalog External Lineage API calls."""
    if not isinstance(event, dict):
        raise ValueError("RunEvent must be a JSON object")
    inputs = event.get("inputs") or []
    outputs = event.get("outputs") or []
    job = event.get("job") or {}
    job_ns = str(job.get("namespace") or "orchestrator")
    job_name = str(job.get("name") or "unnamed_job")

    external_metadata_by_name: dict[str, dict[str, Any]] = {}
    lineage_relationships: list[dict[str, Any]] = []

    input_refs: dict[tuple[str, str], dict[str, Any]] = {}
    for inp in inputs:
        ref, ext = _dataset_ref(inp)
        if ext:
            external_metadata_by_name[ext["name"]] = ext
        input_refs[(str(inp.get("namespace") or ""), str(inp.get("name") or ""))] = ref

    for out in outputs:
        out_ref, out_ext = _dataset_ref(out)
        if out_ext:
            external_metadata_by_name[out_ext["name"]] = out_ext

        # Extract column-level mappings from OpenLineage columnLineage facet when present
        col_facet = ((out.get("facets") or {}).get("columnLineage") or {}).get("fields") or {}
        col_pairs_by_input: dict[tuple[str, str], list[dict[str, str]]] = {}
        for target_col, spec in col_facet.items():
            for inp_field in (spec or {}).get("inputFields") or []:
                key = (str(inp_field.get("namespace") or ""), str(inp_field.get("name") or ""))
                src_col = str(inp_field.get("field") or "").strip()
                if src_col:
                    col_pairs_by_input.setdefault(key, []).append({"source": src_col, "target": str(target_col)})

        for inp_key, inp_ref in input_refs.items():
            rel: dict[str, Any] = {
                "source": inp_ref,
                "target": out_ref,
                "properties": {
                    "openlineage_job_namespace": job_ns,
                    "openlineage_job_name": job_name,
                    "event_type": str(event.get("eventType") or "COMPLETE"),
                },
            }
            if inp_key in col_pairs_by_input:
                rel["columns"] = col_pairs_by_input[inp_key]
            lineage_relationships.append(rel)

    return {
        "job": {"namespace": job_ns, "name": job_name},
        "external_metadata_requests": [
            {"endpoint": "/api/2.0/lineage-tracking/external-metadata", "body": body}
            for body in external_metadata_by_name.values()
        ],
        "external_lineage_requests": [
            {"endpoint": "/api/2.0/lineage-tracking/external-lineage", "body": rel}
            for rel in lineage_relationships
        ],
    }


def _is_already_exists(exc: Exception) -> bool:
    code = str(getattr(exc, "error_code", "") or "").upper()
    msg = str(exc).upper()
    return "ALREADY_EXISTS" in code or "ALREADY_EXISTS" in msg or "RESOURCE_ALREADY_EXISTS" in msg


def push_to_uc(plan: dict[str, Any], *, client: Any = None, dry_run: bool = True) -> dict[str, Any]:
    """Apply translated payloads idempotently to Unity Catalog or return a dry-run summary."""
    meta_reqs = plan.get("external_metadata_requests") or []
    edge_reqs = plan.get("external_lineage_requests") or []
    if dry_run:
        return {
            "mode": "dry_run",
            "external_metadata_count": len(meta_reqs),
            "external_lineage_count": len(edge_reqs),
            "plan": plan,
        }
    if client is None:
        from databricks.sdk import WorkspaceClient
        client = WorkspaceClient()
    ext_meta_api = getattr(client, "external_metadata", None)
    ext_lin_api = getattr(client, "external_lineage", None)
    meta_skipped = 0
    edge_skipped = 0
    for req in meta_reqs:
        body = req["body"]
        try:
            if ext_meta_api is not None and hasattr(ext_meta_api, "create_external_metadata"):
                from databricks.sdk.service.catalog import ExternalMetadata
                ext_meta_api.create_external_metadata(ExternalMetadata.from_dict(body))
            else:
                client.api_client.do("POST", req["endpoint"], body=body)
        except Exception as exc:
            if _is_already_exists(exc):
                meta_skipped += 1
                if ext_meta_api is not None and hasattr(ext_meta_api, "update_external_metadata") and body.get("name"):
                    from databricks.sdk.service.catalog import ExternalMetadata
                    ext_meta_api.update_external_metadata(
                        name=body["name"],
                        external_metadata=ExternalMetadata.from_dict(body),
                        update_mask="description,columns,properties,url",
                    )
            else:
                raise
    for req in edge_reqs:
        body = req["body"]
        try:
            if ext_lin_api is not None and hasattr(ext_lin_api, "create_external_lineage_relationship"):
                from databricks.sdk.service.catalog import CreateRequestExternalLineage
                ext_lin_api.create_external_lineage_relationship(CreateRequestExternalLineage.from_dict(body))
            else:
                client.api_client.do("POST", req["endpoint"], body=body)
        except Exception as exc:
            if _is_already_exists(exc):
                edge_skipped += 1
            else:
                raise
    return {
        "mode": "applied",
        "external_metadata_count": len(meta_reqs),
        "external_lineage_count": len(edge_reqs),
        "external_metadata_existing": meta_skipped,
        "external_lineage_existing": edge_skipped,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Translate OpenLineage RunEvent JSON to Unity Catalog External Lineage.")
    parser.add_argument("--event", type=Path, required=True, help="Path to OpenLineage RunEvent JSON")
    parser.add_argument("--apply", action="store_true", help="Post payloads to Unity Catalog (default: dry-run)")
    args = parser.parse_args(argv)
    event = json.loads(args.event.read_text(encoding="utf-8"))
    plan = translate_run_event(event)
    result = push_to_uc(plan, dry_run=not args.apply)
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
