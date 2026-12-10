#!/usr/bin/env python3
"""ODCS Contract Quality Threshold & Dimensional Breakdown Evaluator.

Evaluates data quality rules carrying optional ``threshold`` constraints
(``maxFailedRows`` or ``maxFailedPercent``) and optional ``dimensionColumn``
grouping (``GROUP BY <dim>``). Emits strictly aggregate metrics (counts and
percentages) and refuses any raw failing row samples to protect PII.
"""
from __future__ import annotations

import argparse
import json
import re
from typing import Any

_IDENT_PART = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_FORBIDDEN_SAMPLE_KEYS = frozenset({
    "sample_rows", "failing_rows", "raw_records", "raw_rows", "rows",
    "email", "user_email", "customer_name", "ssn", "iban", "phone",
})


def _quote_ident(name: str) -> str:
    parts = [p.strip() for p in name.strip().split(".") if p.strip()]
    if not parts or any(not _IDENT_PART.match(p) for p in parts):
        raise ValueError(f"Unsafe SQL identifier: {name!r}")
    return ".".join(f"`{p}`" for p in parts)


def _extract_threshold(rule: dict[str, Any]) -> tuple[int | None, float | None]:
    cfg = rule.get("threshold") if isinstance(rule.get("threshold"), dict) else {}
    raw_rows = cfg.get("maxFailedRows", rule.get("maxFailedRows"))
    raw_pct = cfg.get("maxFailedPercent", rule.get("maxFailedPercent"))
    max_rows = int(raw_rows) if raw_rows is not None else None
    max_pct = float(raw_pct) if raw_pct is not None else None
    if max_rows is not None and max_rows < 0:
        raise ValueError("maxFailedRows must be >= 0")
    if max_pct is not None and (max_pct < 0.0 or max_pct > 100.0):
        raise ValueError("maxFailedPercent must be between 0 and 100")
    return max_rows, max_pct


def _classify(total_count: int, failed_count: int, max_rows: int | None, max_pct: float | None) -> tuple[str, float, float]:
    if total_count < 0 or failed_count < 0 or failed_count > total_count:
        raise ValueError(f"Invalid counts: failed={failed_count}, total={total_count}")
    if total_count == 0:
        return "passed", 100.0, 0.0
    failed_pct = round((failed_count / total_count) * 100.0, 4)
    pass_rate = round(((total_count - failed_count) / total_count) * 100.0, 4)
    if failed_count == 0:
        return "passed", pass_rate, failed_pct
    within_rows = max_rows is not None and failed_count <= max_rows
    within_pct = max_pct is not None and failed_pct <= max_pct
    if max_rows is not None and max_pct is not None:
        ok = within_rows and within_pct
    elif max_rows is not None:
        ok = within_rows
    elif max_pct is not None:
        ok = within_pct
    else:
        ok = False
    return ("passed_within_threshold" if ok else "failed"), pass_rate, failed_pct


def evaluate_rule_with_threshold(
    rule: dict[str, Any],
    *,
    total_count: int,
    failed_count: int,
    dimension_breakdown: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Evaluate a single ODCS quality rule against optional failure thresholds.

    Never accepts or emits raw failing rows.
    """
    bad_rule_keys = _FORBIDDEN_SAMPLE_KEYS.intersection(k.lower() for k in rule.keys())
    if bad_rule_keys:
        raise ValueError(f"Forbidden raw sample keys in rule: {sorted(bad_rule_keys)}")

    max_rows, max_pct = _extract_threshold(rule)
    status, pass_rate, failed_pct = _classify(int(total_count), int(failed_count), max_rows, max_pct)

    groups_out: list[dict[str, Any]] = []
    if dimension_breakdown:
        for grp in dimension_breakdown:
            bad = _FORBIDDEN_SAMPLE_KEYS.intersection(k.lower() for k in grp.keys())
            if bad:
                raise ValueError(f"Forbidden raw row/PII keys in dimension breakdown: {sorted(bad)}")
            g_tot = int(grp.get("total_count", 0))
            g_fail = int(grp.get("failed_count", 0))
            g_status, g_pass, g_fpct = _classify(g_tot, g_fail, max_rows, max_pct)
            groups_out.append({
                "dimension_value": str(grp.get("dimension_value") or "NULL"),
                "total_count": g_tot,
                "failed_count": g_fail,
                "pass_rate": g_pass,
                "failed_percent": g_fpct,
                "status": g_status,
            })

    return {
        "rule_id": str(rule.get("id") or rule.get("dimension") or "rule"),
        "dimension": str(rule.get("dimension") or "quality"),
        "status": status,
        "total_count": int(total_count),
        "failed_count": int(failed_count),
        "pass_rate": pass_rate,
        "failed_percent": failed_pct,
        "threshold": {
            **({"maxFailedRows": max_rows} if max_rows is not None else {}),
            **({"maxFailedPercent": max_pct} if max_pct is not None else {}),
        },
        **({"dimension_column": str(rule.get("dimensionColumn")), "dimension_breakdown": groups_out} if groups_out else {}),
    }


def build_dimensional_dq_sql(
    table_securable: str,
    *,
    fail_predicate: str,
    dimension_column: str | None = None,
) -> str:
    """Return aggregate-only SQL computing total & failed counts (optionally grouped by dimension)."""
    tbl = _quote_ident(table_securable)
    pred = fail_predicate.strip()
    if not pred or ";" in pred:
        raise ValueError("fail_predicate must be a single SQL boolean expression without semicolons")
    if dimension_column:
        dim = _quote_ident(dimension_column)
        return (
            f"SELECT CAST({dim} AS STRING) AS dimension_value, "
            f"COUNT(*) AS total_count, "
            f"SUM(CASE WHEN ({pred}) THEN 1 ELSE 0 END) AS failed_count "
            f"FROM {tbl} "
            f"GROUP BY {dim} "
            f"ORDER BY failed_count DESC, dimension_value ASC"
        )
    return (
        f"SELECT COUNT(*) AS total_count, "
        f"SUM(CASE WHEN ({pred}) THEN 1 ELSE 0 END) AS failed_count "
        f"FROM {tbl}"
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Evaluate ODCS quality thresholds from JSON metrics.")
    parser.add_argument("--total", type=int, required=True)
    parser.add_argument("--failed", type=int, required=True)
    parser.add_argument("--max-failed-rows", type=int)
    parser.add_argument("--max-failed-percent", type=float)
    parser.add_argument("--rule-id", default="rule")
    args = parser.parse_args(argv)
    rule: dict[str, Any] = {"id": args.rule_id, "threshold": {}}
    if args.max_failed_rows is not None:
        rule["threshold"]["maxFailedRows"] = args.max_failed_rows
    if args.max_failed_percent is not None:
        rule["threshold"]["maxFailedPercent"] = args.max_failed_percent
    print(json.dumps(evaluate_rule_with_threshold(rule, total_count=args.total, failed_count=args.failed), indent=2))
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
