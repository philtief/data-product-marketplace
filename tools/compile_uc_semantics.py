#!/usr/bin/env python3
"""Deterministic post-merge CI/CD compiler: Git ODPS/ODCS contracts -> Unity Catalog & Genie Ontology.

Reads validated ODPS 1.1.0 (`odps.yaml`) and ODCS 3.2.0 (`contracts/*.odcs.yaml`)
files from a data product repository and produces idempotent Unity Catalog DDL
(table/view comments, column comments, governed tags), UC Metric View v1.1 YAML
specs, and a Genie Ontology context bundle.

Unidirectional by design: Git stays the sole source of truth. Run in `--dry-run`
mode (default) to inspect or diff SQL plans in CI, or with `--apply --warehouse-id`
in a post-merge release job on `main`.
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

try:
    from policy_linter import load_domain_defaults, resolve_effective_contract
except ImportError:  # pragma: no cover
    from tools.policy_linter import load_domain_defaults, resolve_effective_contract

IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_-]{0,127}$")
MAX_COMMENT_LEN = 1024
MAX_TAG_VAL_LEN = 255
CLASSIFICATION_RANK = {"public": 1, "internal": 2, "confidential": 3, "restricted": 4}
PORT_TYPE_TO_KIND = {
    "tables": "table",
    "views": "view",
    "metricViews": "metric_view",
    "files": "volume",
    "models": "model",
    "functions": "function",
    "vectorIndexes": "vector_index",
    "mcpServices": "mcp_service",
    "shares": "share",
    "topics": "topic",
}
SQL_PORT_KINDS = frozenset({"table", "view", "metric_view"})
ACTIVE_STATUSES = frozenset({"active", "deprecated"})


@dataclass
class CompilationResult:
    statements: list[str] = field(default_factory=list)
    compiled_ports: list[dict[str, Any]] = field(default_factory=list)
    skipped: list[dict[str, Any]] = field(default_factory=list)
    metric_views: dict[str, dict[str, Any]] = field(default_factory=dict)
    ontology: dict[str, Any] = field(default_factory=dict)
    validation_errors: list[str] = field(default_factory=list)


def validate_identifier(segment: str, label: str) -> str:
    cleaned = str(segment or "").strip()
    if not IDENT_RE.fullmatch(cleaned):
        raise ValueError(f"Invalid {label} identifier: {segment!r}")
    return cleaned


def quote_ident(segment: str, label: str) -> str:
    return f"`{validate_identifier(segment, label)}`"


def quote_fqn(fqn: str) -> tuple[str, list[str]]:
    parts = [part.strip().strip("`") for part in str(fqn or "").split(".") if part.strip()]
    if len(parts) != 3:
        raise ValueError(f"Expected 3-level Unity Catalog identifier (catalog.schema.object), got: {fqn!r}")
    validated = [validate_identifier(part, label) for part, label in zip(parts, ("catalog", "schema", "object"), strict=True)]
    return ".".join(f"`{part}`" for part in validated), validated


def sql_string(text: str, max_len: int = MAX_COMMENT_LEN) -> str:
    normalized = re.sub(r"[\r\n\t]+", " ", str(text or ""))
    normalized = re.sub(r"\s{2,}", " ", normalized).strip()
    if len(normalized) > max_len:
        normalized = normalized[: max_len - 1].rstrip() + "…"
    return "'" + normalized.replace("\\", "\\\\").replace("'", "\\'") + "'"


def _custom_props(record: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for item in record.get("customProperties", []) or []:
        if isinstance(item, dict) and item.get("property"):
            out[str(item["property"])] = item.get("value")
    return out


def _extract_terms(definitions: list[dict[str, Any]] | None) -> list[dict[str, str]]:
    terms = []
    for item in definitions or []:
        if not isinstance(item, dict):
            continue
        url = str(item.get("url") or "").strip()
        if not url:
            continue
        parts = [p for p in url.rstrip("/").split("/") if p]
        if len(parts) >= 2 and re.fullmatch(r"v\d+(?:\.\d+)*", parts[-1], re.IGNORECASE):
            term_id = parts[-2]
        else:
            term_id = parts[-1] if parts else url
        desc = str(item.get("description") or "").strip()
        terms.append({"id": term_id, "name": desc or term_id, "url": url})
    return terms


def _highest_classification(doc: dict[str, Any]) -> str | None:
    best: str | None = None
    best_rank = 0
    for table in doc.get("schema", []) or []:
        for prop in table.get("properties", []) or []:
            cls = str(prop.get("classification") or "").strip().lower()
            rank = CLASSIFICATION_RANK.get(cls, 0)
            if rank > best_rank:
                best_rank = rank
                best = cls
    return best


def _sla_summary(doc: dict[str, Any]) -> str:
    parts = []
    for item in doc.get("slaProperties", []) or []:
        if not isinstance(item, dict):
            continue
        prop = str(item.get("property") or "").strip()
        val = item.get("value")
        unit = str(item.get("unit") or "").strip()
        if prop and val is not None:
            parts.append(f"{prop}={val}{(' ' + unit) if unit else ''}")
    return ", ".join(parts)


def _object_comment(spec: dict[str, Any], port: dict[str, Any], doc: dict[str, Any],
                    repo_name: str, commit: str) -> str:
    desc = spec.get("description") or {}
    c_desc = doc.get("description") or {}
    segments: list[str] = []
    purpose = str(desc.get("purpose") or "").strip()
    if purpose:
        segments.append(purpose)
    usage = str(c_desc.get("usage") or desc.get("usage") or "").strip()
    if usage:
        segments.append(f"Usage: {usage}")
    limitations = str(c_desc.get("limitations") or desc.get("limitations") or "").strip()
    if limitations:
        segments.append(f"Limitations: {limitations}")
    owner = str((spec.get("team") or {}).get("name") or "").strip()
    if owner:
        segments.append(f"Owner: {owner}.")
    sla = _sla_summary(doc)
    if sla:
        segments.append(f"SLA: {sla}.")
    stamp = f"[source: {repo_name}@{commit} product:{spec.get('id')} port:{port.get('id')} contract:{doc.get('id')}@{doc.get('version')}]"
    # Reserve space for the provenance stamp so it is never truncated away.
    body = " ".join(segments)
    budget = MAX_COMMENT_LEN - len(stamp) - 1
    if len(body) > budget:
        body = body[: max(0, budget - 1)].rstrip() + "…"
    return f"{body} {stamp}".strip()


def _column_comment(prop: dict[str, Any]) -> str:
    parts: list[str] = []
    desc = str(prop.get("description") or "").strip()
    if desc:
        parts.append(desc)
    bname = str(prop.get("businessName") or "").strip()
    if bname:
        parts.append(f"Business name: {bname}.")
    raw_syn = prop.get("synonyms")
    if isinstance(raw_syn, list) and raw_syn:
        parts.append("Synonyms: " + ", ".join(str(s).strip() for s in raw_syn if str(s).strip()) + ".")
    elif isinstance(raw_syn, str) and raw_syn.strip():
        parts.append(f"Synonyms: {raw_syn.strip()}.")
    formula = str(prop.get("transformLogic") or "").strip()
    if formula:
        parts.append(f"Formula: {formula}.")
    terms = _extract_terms(prop.get("authoritativeDefinitions"))
    if terms:
        formatted = ", ".join(f"{t['name']} ({t['id']})" if t["name"] != t["id"] else t["id"] for t in terms)
        parts.append(f"Terms: {formatted}.")
    return " ".join(parts)


def _format_tags(tags: dict[str, str]) -> str:
    pairs = []
    for key in sorted(tags):
        val = str(tags[key] or "").strip()
        if not val:
            continue
        # Validate tag key segments (allows dotted keys like system.certification_status).
        for seg in key.split("."):
            validate_identifier(seg, "tag key")
        pairs.append(f"{sql_string(key, MAX_TAG_VAL_LEN)} = {sql_string(val, MAX_TAG_VAL_LEN)}")
    return ", ".join(pairs)


def _resolve_fqn(port: dict[str, Any], doc: dict[str, Any], catalog_override: str | None) -> str:
    props = _custom_props(port)
    raw = str(props.get("securable") or props.get("location") or "").strip()
    if not raw:
        server = next(iter(doc.get("servers") or []), {})
        first_schema = next(iter(doc.get("schema") or []), {})
        raw = ".".join(
            str(v).strip()
            for v in (
                server.get("catalog") or server.get("database") or server.get("project"),
                server.get("schema") or server.get("dataset"),
                first_schema.get("physicalName") or first_schema.get("name"),
            )
            if v
        )
    if catalog_override and raw:
        parts = [p.strip().strip("`") for p in raw.split(".") if p.strip()]
        if len(parts) == 3:
            parts[0] = catalog_override
            raw = ".".join(parts)
    return raw


def _compile_metric_view(spec: dict[str, Any], port: dict[str, Any], doc: dict[str, Any],
                         fqn_parts: list[str], source_table: str | None) -> tuple[dict[str, Any], list[str]]:
    errors: list[str] = []
    dimensions: list[dict[str, Any]] = []
    measures: list[dict[str, Any]] = []
    first_schema = next(iter(doc.get("schema") or []), {})
    for prop in first_schema.get("properties") or []:
        if not isinstance(prop, dict):
            continue
        col = str(prop.get("name") or "").strip()
        sem = str(prop.get("semanticType") or "").strip().lower()
        if sem not in {"measure", "dimension"}:
            continue
        try:
            validate_identifier(col, "metric column")
        except ValueError as err:
            errors.append(f"{spec['id']}/{port['id']}: {err}")
            continue
        p_props = _custom_props(prop)
        expr = str(prop.get("transformLogic") or p_props.get("expression") or "").strip()
        if not expr:
            errors.append(f"{spec['id']}/{port['id']}: {sem} '{col}' is missing transformLogic expression")
            continue
        entry: dict[str, Any] = {"name": col, "expr": expr}
        comment = _column_comment(prop)
        if comment:
            entry["comment"] = comment
        if sem == "dimension":
            dimensions.append(entry)
        else:
            measures.append(entry)
    if not measures:
        errors.append(f"{spec['id']}/{port['id']}: metric_view contract must declare at least one measure")
    if not dimensions:
        errors.append(f"{spec['id']}/{port['id']}: metric_view contract must declare at least one dimension")
    mv_spec = {
        "version": "1.1",
        "comment": str((doc.get("description") or {}).get("usage") or (spec.get("description") or {}).get("purpose") or "").strip(),
        "source": source_table or f"{fqn_parts[0]}.{fqn_parts[1]}.{fqn_parts[2]}_source",
        "dimensions": dimensions,
        "measures": measures,
    }
    return mv_spec, errors


def _validate_existing_metric_view(mv_path: Path, expected: dict[str, Any], label: str) -> list[str]:
    errors: list[str] = []
    loaded = yaml.safe_load(mv_path.read_text(encoding="utf-8")) or {}
    if not isinstance(loaded, dict):
        return [f"{label}: {mv_path} is not a YAML mapping"]
    for section in ("dimensions", "measures"):
        actual_map = {
            str(item.get("name")): str(item.get("expr") or "").strip()
            for item in (loaded.get(section) or [])
            if isinstance(item, dict) and item.get("name")
        }
        for item in expected.get(section) or []:
            name, expr = item["name"], item["expr"]
            if name not in actual_map:
                errors.append(f"{label}: {mv_path.name} missing {section[:-1]} '{name}'")
            elif actual_map[name] != expr:
                errors.append(
                    f"{label}: {mv_path.name} {section[:-1]} '{name}' expr drift "
                    f"(metric view={actual_map[name]!r} vs contract={expr!r})"
                )
    return errors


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


def _git_info(repo_root: Path) -> tuple[str, str]:
    repo_name = repo_root.resolve().name
    commit = "unknown"
    try:
        out = subprocess.check_output(
            ["git", "-C", str(repo_root), "rev-parse", "--short", "HEAD"],
            stderr=subprocess.DEVNULL, text=True,
        ).strip()
        if out:
            commit = out
    except Exception:
        pass
    return repo_name, commit


def _git_changed_files(repo_root: Path, base_ref: str) -> set[Path]:
    ref = str(base_ref or "").strip()
    if not ref or ref.startswith("-") or not re.fullmatch(r"[A-Za-z0-9._/~^-]+", ref):
        raise ValueError(f"Unsafe git ref for --git-diff: {base_ref!r}")
    out = subprocess.check_output(
        ["git", "-C", str(repo_root), "diff", "--name-only", f"{ref}...HEAD", "--"],
        text=True,
    )
    return {(repo_root / line.strip()).resolve() for line in out.splitlines() if line.strip()}


def compile_repository(
    repo_root: Path,
    *,
    repo_name: str | None = None,
    commit: str | None = None,
    catalog_override: str | None = None,
    changed_files: set[Path] | None = None,
    include_non_active: bool = False,
    include_system_certification: bool = False,
    metric_view_dir: Path | None = None,
) -> CompilationResult:
    root = repo_root.resolve()
    detected_repo, detected_commit = _git_info(root)
    resolved_repo = repo_name or detected_repo
    resolved_commit = commit or detected_commit
    result = CompilationResult()
    ontology_products: list[dict[str, Any]] = []
    glossary_index: dict[str, dict[str, Any]] = {}
    domain_defaults_map = load_domain_defaults(root)

    odps_files = sorted(
        p for p in root.rglob("odps.yaml")
        if not any(part.startswith(".") for part in p.relative_to(root).parts)
    )
    resolved_changed = {p.resolve() for p in changed_files} if changed_files is not None else None

    for odps_path in odps_files:
        product_dir = odps_path.parent
        if resolved_changed is not None:
            dir_changed = any(
                p == odps_path.resolve() or product_dir.resolve() in p.parents
                for p in resolved_changed
            )
            if not dir_changed:
                continue

        spec = yaml.safe_load(odps_path.read_text(encoding="utf-8"))
        if not isinstance(spec, dict) or spec.get("kind") != "DataProduct":
            result.validation_errors.append(f"{odps_path}: not a valid ODPS DataProduct document")
            continue

        product_id = str(spec.get("id") or "").strip()
        status = str(spec.get("status") or "active").strip().lower()
        if not include_non_active and status not in ACTIVE_STATUSES:
            result.skipped.append({"product_id": product_id, "port_id": None, "reason": f"status:{status}"})
            continue

        contracts = _load_contracts_in_dir(product_dir)
        spec_props = _custom_props(spec)
        certification = str(spec_props.get("certification") or "").strip().lower()
        first_table_fqn: str | None = None
        for p in spec.get("outputPorts") or []:
            if not isinstance(p, dict):
                continue
            pp = _custom_props(p)
            p_kind = str(pp.get("portKind") or PORT_TYPE_TO_KIND.get(str(p.get("type")), p.get("type") or "")).strip().lower()
            p_doc = contracts.get(str(p.get("contractId") or p.get("id") or "")) or contracts.get(str(p.get("id") or ""))
            if p_kind in {"table", "view"} and p_doc is not None:
                p_server = next(iter(p_doc.get("servers") or []), {})
                if str(pp.get("platform") or p_server.get("type") or "databricks").strip().lower() == "databricks":
                    try:
                        _, p_parts = quote_fqn(_resolve_fqn(p, p_doc, catalog_override))
                        first_table_fqn = ".".join(p_parts)
                        break
                    except ValueError:
                        pass
        ontology_ports: list[dict[str, Any]] = []

        for port in spec.get("outputPorts") or []:
            if not isinstance(port, dict):
                continue
            port_id = str(port.get("id") or "").strip()
            p_props = _custom_props(port)
            contract_id = str(port.get("contractId") or port_id)
            raw_doc = contracts.get(contract_id) or contracts.get(port_id)
            if raw_doc is None:
                result.validation_errors.append(
                    f"{product_id}/{port_id}: missing ODCS contract '{contract_id}' in {product_dir / 'contracts'}"
                )
                continue
            dom_defaults = domain_defaults_map.get(str(spec.get("domain") or "").strip()) or domain_defaults_map.get("*")
            doc, inherited_from = resolve_effective_contract(spec, port, raw_doc, dom_defaults)

            server = next(iter(doc.get("servers") or []), {})
            platform = str(p_props.get("platform") or server.get("type") or "databricks").strip().lower()
            if platform != "databricks":
                result.skipped.append({
                    "product_id": product_id, "port_id": port_id,
                    "reason": f"external_platform:{platform}",
                })
                continue

            kind = str(p_props.get("portKind") or PORT_TYPE_TO_KIND.get(str(port.get("type")), port.get("type") or "")).strip().lower()
            if kind not in SQL_PORT_KINDS:
                result.skipped.append({
                    "product_id": product_id, "port_id": port_id,
                    "reason": f"non_sql_port:{kind}",
                })
                continue

            raw_fqn = _resolve_fqn(port, doc, catalog_override)
            try:
                quoted_fqn, fqn_parts = quote_fqn(raw_fqn)
            except ValueError as err:
                result.validation_errors.append(f"{product_id}/{port_id}: {err}")
                continue

            if kind == "table" and first_table_fqn is None:
                first_table_fqn = ".".join(fqn_parts)

            obj_keyword = "VIEW" if kind == "view" else "TABLE"
            obj_comment = _object_comment(spec, port, doc, resolved_repo, resolved_commit)
            result.statements.append(f"COMMENT ON {obj_keyword} {quoted_fqn} IS {sql_string(obj_comment)};")

            tags: dict[str, str] = {
                "data_product_id": product_id,
                "data_product_domain": str(spec.get("domain") or ""),
                "data_product_bu": str(spec.get("tenant") or ""),
                "data_product_owner": str((spec.get("team") or {}).get("name") or ""),
                "data_product_status": status,
                "data_product_port": port_id,
                "data_contract_id": str(doc.get("id") or contract_id),
                "data_contract_version": str(doc.get("version") or port.get("version") or ""),
            }
            highest_cls = _highest_classification(doc)
            if highest_cls:
                tags["data_classification"] = highest_cls
            port_cert = str(p_props.get("certification") or certification).strip().lower()
            if port_cert and port_cert != "none":
                tags["certification_level"] = port_cert
                if include_system_certification:
                    tags["system.certification_status"] = "certified"

            try:
                formatted_tags = _format_tags(tags)
            except ValueError as err:
                result.validation_errors.append(f"{product_id}/{port_id}: {err}")
                continue
            if formatted_tags:
                result.statements.append(f"ALTER {obj_keyword} {quoted_fqn} SET TAGS ({formatted_tags});")

            first_schema = next(iter(doc.get("schema") or []), {})
            ontology_columns: list[dict[str, Any]] = []
            for prop in first_schema.get("properties") or []:
                if not isinstance(prop, dict):
                    continue
                col_name = str(prop.get("name") or "").strip()
                try:
                    quoted_col = quote_ident(col_name, "column")
                except ValueError as err:
                    result.validation_errors.append(f"{product_id}/{port_id}: {err}")
                    continue

                terms = _extract_terms(prop.get("authoritativeDefinitions"))
                for t in terms:
                    glossary_index.setdefault(t["id"], {"id": t["id"], "name": t["name"], "url": t["url"], "columns": []})
                    glossary_index[t["id"]]["columns"].append({
                        "product_id": product_id, "port_id": port_id,
                        "fqn": ".".join(fqn_parts), "column": col_name,
                    })

                col_comment = _column_comment(prop)
                if kind == "table" and col_comment:
                    result.statements.append(
                        f"ALTER TABLE {quoted_fqn} ALTER COLUMN {quoted_col} COMMENT {sql_string(col_comment)};"
                    )
                col_tags: dict[str, str] = {}
                cls = str(prop.get("classification") or "").strip().lower()
                if cls:
                    col_tags["classification"] = cls
                primary_term = next((t["id"] for t in terms if t["id"].startswith("TERM-")), terms[0]["id"] if terms else "")
                if primary_term:
                    col_tags["glossary_term"] = primary_term
                if kind == "table" and col_tags:
                    result.statements.append(
                        f"ALTER TABLE {quoted_fqn} ALTER COLUMN {quoted_col} SET TAGS ({_format_tags(col_tags)});"
                    )

                ontology_columns.append({
                    "name": col_name,
                    "logical_type": prop.get("logicalType"),
                    **({"semantic_type": prop["semanticType"]} if prop.get("semanticType") else {}),
                    **({"transform_logic": prop["transformLogic"]} if prop.get("transformLogic") else {}),
                    **({"classification": cls} if cls else {}),
                    **({"synonyms": prop["synonyms"]} if prop.get("synonyms") else {}),
                    "terms": [t["id"] for t in terms],
                })

            mv_key = f"{product_id}__{port_id}"
            if kind == "metric_view":
                mv_spec, mv_errors = _compile_metric_view(spec, port, doc, fqn_parts, first_table_fqn)
                result.validation_errors.extend(mv_errors)
                result.metric_views[mv_key] = mv_spec
                if metric_view_dir is not None and metric_view_dir.is_dir():
                    for candidate in (metric_view_dir / f"{mv_key}.yaml", metric_view_dir / f"{port_id}.yaml"):
                        if candidate.is_file():
                            result.validation_errors.extend(
                                _validate_existing_metric_view(candidate, mv_spec, f"{product_id}/{port_id}")
                            )
                            break

            result.compiled_ports.append({
                "product_id": product_id,
                "port_id": port_id,
                "kind": kind,
                "fqn": ".".join(fqn_parts),
                "contract_id": str(doc.get("id") or contract_id),
                "contract_version": str(doc.get("version") or ""),
            })
            ontology_ports.append({
                "port_id": port_id,
                "name": port.get("name"),
                "kind": kind,
                "fqn": ".".join(fqn_parts),
                "contract_id": str(doc.get("id") or contract_id),
                "contract_version": str(doc.get("version") or ""),
                "columns": ontology_columns,
                "relationships": first_schema.get("relationships") or doc.get("relationships") or [],
                "context": doc.get("context") or {},
                **({"inherited_from": inherited_from} if inherited_from else {}),
            })

        if ontology_ports:
            ontology_products.append({
                "product_id": product_id,
                "name": spec.get("name"),
                "domain": spec.get("domain"),
                "business_unit": spec.get("tenant"),
                "owner": (spec.get("team") or {}).get("name"),
                "status": status,
                "description": spec.get("description") or {},
                "ports": ontology_ports,
            })

    result.ontology = {
        "schema_version": "1.0",
        "source": {"repository": resolved_repo, "commit": resolved_commit},
        "products": ontology_products,
        "glossary_terms": [glossary_index[k] for k in sorted(glossary_index)],
        "metric_views": result.metric_views,
    }
    return result


def apply_statements(statements: list[str], warehouse_id: str, client: Any | None = None) -> int:
    if not statements:
        return 0
    if client is None:
        from databricks.sdk import WorkspaceClient
        client = WorkspaceClient()
    executed = 0
    for idx, stmt in enumerate(statements, start=1):
        resp = client.statement_execution.execute_statement(
            warehouse_id=warehouse_id,
            statement=stmt,
            wait_timeout="50s",
        )
        state = str(getattr(getattr(resp, "status", None), "state", "") or "").upper()
        if "SUCCEEDED" not in state:
            err = getattr(getattr(resp, "status", None), "error", None)
            msg = getattr(err, "message", None) or str(err or state)
            raise RuntimeError(f"Statement {idx}/{len(statements)} failed ({state}): {msg}\nSQL: {stmt}")
        executed += 1
    return executed


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Compile Git ODPS/ODCS contracts into deterministic Unity Catalog DDL and Genie Ontology artifacts."
    )
    parser.add_argument("--repo-root", type=Path, default=Path("."), help="Path to data product repository root")
    parser.add_argument("--repo-name", help="Override repository name stamped into UC comments")
    parser.add_argument("--commit", help="Override commit SHA stamped into UC comments")
    parser.add_argument("--catalog-override", help="Override target Unity Catalog name for staging/E2E runs")
    parser.add_argument("--changed-files", nargs="*", type=Path, help="Only compile products touched by these files")
    parser.add_argument("--git-diff", help="Only compile products changed since this Git base ref")
    parser.add_argument("--include-non-active", action="store_true", help="Include draft/proposed/retired products")
    parser.add_argument("--include-system-certification", action="store_true",
                        help="Emit system.certification_status='certified' for certified products")
    parser.add_argument("--metric-view-dir", type=Path, help="Verify checked-in Metric View YAML files against contracts")
    parser.add_argument("--emit-metric-views", type=Path, help="Write compiled UC Metric View v1.1 YAML files here")
    parser.add_argument("--emit-ontology", type=Path, help="Write Genie Ontology context bundle JSON here")
    parser.add_argument("--format", choices=("sql", "json"), default="sql", help="Output format for dry-run")
    parser.add_argument("--dry-run", action="store_true", help="Print plan without executing SQL (default)")
    parser.add_argument("--apply", action="store_true", help="Execute compiled DDL via Databricks SQL Warehouse")
    parser.add_argument("--warehouse-id", help="Databricks SQL Warehouse ID (required with --apply)")
    args = parser.parse_args(argv)

    if args.apply and args.dry_run:
        parser.error("Cannot specify both --dry-run and --apply")
    if args.apply and not args.warehouse_id:
        parser.error("--warehouse-id is required when using --apply")

    changed: set[Path] | None = None
    if args.changed_files:
        changed = {(args.repo_root / p if not p.is_absolute() else p).resolve() for p in args.changed_files}
    elif args.git_diff:
        changed = _git_changed_files(args.repo_root, args.git_diff)

    compiled = compile_repository(
        args.repo_root,
        repo_name=args.repo_name,
        commit=args.commit,
        catalog_override=args.catalog_override,
        changed_files=changed,
        include_non_active=args.include_non_active,
        include_system_certification=args.include_system_certification,
        metric_view_dir=args.metric_view_dir,
    )

    if compiled.validation_errors:
        for err in compiled.validation_errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1

    if args.emit_metric_views:
        args.emit_metric_views.mkdir(parents=True, exist_ok=True)
        for key, mv_spec in sorted(compiled.metric_views.items()):
            (args.emit_metric_views / f"{key}.yaml").write_text(
                yaml.safe_dump(mv_spec, sort_keys=False), encoding="utf-8"
            )

    if args.emit_ontology:
        args.emit_ontology.parent.mkdir(parents=True, exist_ok=True)
        args.emit_ontology.write_text(
            json.dumps(compiled.ontology, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )

    if args.apply:
        count = apply_statements(compiled.statements, args.warehouse_id)
        print(f"Applied {count} Unity Catalog statements across {len(compiled.compiled_ports)} ports "
              f"(skipped {len(compiled.skipped)}).")
        return 0

    if args.format == "json":
        print(json.dumps({
            "compiled_ports": compiled.compiled_ports,
            "skipped": compiled.skipped,
            "statements": compiled.statements,
            "metric_views": compiled.metric_views,
        }, indent=2, ensure_ascii=False))
    else:
        for stmt in compiled.statements:
            print(stmt)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
