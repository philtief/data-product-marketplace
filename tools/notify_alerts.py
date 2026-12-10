#!/usr/bin/env python3
"""Downstream Lineage Alert Fan-Out & HMAC-Signed Webhook Dispatcher.

Scans new critical data-quality failures, SLA breaches, and open incidents,
walks 1-2 hops downstream across ``lineage_edges`` (strictly respecting
recipient visibility so private local product names are never leaked),
deduplicates alerts per ``(webhook_id, event_key, day_bucket)``, and signs
every payload with HMAC-SHA256 (``X-Marketplace-Signature: sha256=<hex>``).

Usage:
    python tools/notify_alerts.py --events events.json --subscriptions subs.json --dry-run
"""
from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import urllib.request
from collections import deque
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any


def sign_webhook_payload(secret: str, payload_bytes: bytes) -> str:
    """Return ``sha256=<hex>`` HMAC signature over the UTF-8 request body."""
    digest = hmac.new(secret.encode("utf-8"), payload_bytes, hashlib.sha256).hexdigest()
    return f"sha256={digest}"


def verify_webhook_signature(secret: str, payload_bytes: bytes, signature: str) -> bool:
    expected = sign_webhook_payload(secret, payload_bytes)
    return hmac.compare_digest(expected, signature.strip())


def _downstream_products(
    root_product: str,
    lineage_edges: list[dict[str, Any]],
    *,
    max_hops: int = 2,
) -> dict[str, int]:
    """BFS downstream from ``root_product`` up to ``max_hops`` returning ``{product_id: hop}``."""
    adj: dict[str, set[str]] = {}
    for edge in lineage_edges:
        src = str(edge.get("from") or edge.get("from_product") or "").split("/")[0]
        dst = str(edge.get("to") or edge.get("to_product") or "").split("/")[0]
        if src and dst and src != dst:
            adj.setdefault(src, set()).add(dst)

    visited: dict[str, int] = {}
    queue: deque[tuple[str, int]] = deque([(root_product, 0)])
    while queue:
        cur, depth = queue.popleft()
        if depth >= max_hops:
            continue
        for nxt in sorted(adj.get(cur, set())):
            if nxt == root_product or nxt in visited:
                continue
            visited[nxt] = depth + 1
            queue.append((nxt, depth + 1))
    return visited


def _format_payload(kind: str, body: dict[str, Any]) -> dict[str, Any]:
    if kind == "slack":
        lines = [
            f"*[{body['severity'].upper()}]* {body['title']}",
            f"Source: `{body['source_product']}`" + (f" / `{body['port_id']}`" if body.get("port_id") else ""),
            f"Summary: {body['summary']}",
        ]
        if body.get("impacted_products"):
            lines.append("Impacted downstream: " + ", ".join(
                f"`{p['product_id']}` (hop {p['hop']})" for p in body["impacted_products"]
            ))
        if body.get("masked_downstream_count"):
            lines.append(f"Hidden downstream dependents: {body['masked_downstream_count']}")
        return {"text": "\n".join(lines), "metadata": body}
    if kind == "teams":
        return {
            "@type": "MessageCard",
            "summary": body["title"],
            "themeColor": "B3261E" if body["severity"] == "critical" else "9A6700",
            "title": f"[{body['severity'].upper()}] {body['title']}",
            "text": body["summary"],
            "sections": [{"facts": [
                {"name": "Source product", "value": body["source_product"]},
                {"name": "Impacted downstream", "value": ", ".join(p["product_id"] for p in body["impacted_products"]) or "Direct owner"},
            ]}],
        }
    return body


def plan_alert_fanout(
    events: list[dict[str, Any]],
    products_by_id: dict[str, dict[str, Any]],
    lineage_edges: list[dict[str, Any]],
    subscriptions: list[dict[str, Any]],
    *,
    sent_keys: set[str] | None = None,
    as_of: datetime | None = None,
    max_hops: int = 2,
) -> list[dict[str, Any]]:
    """Compute deduplicated, visibility-safe, HMAC-signed webhook deliveries."""
    now = as_of or datetime.now(UTC)
    day_bucket = now.strftime("%Y-%m-%d")
    seen = set(sent_keys or ())
    planned: list[dict[str, Any]] = []

    for ev in events:
        src_pid = str(ev.get("product_id") or "").strip()
        if not src_pid:
            continue
        severity = str(ev.get("severity") or "warning").lower()
        event_id = str(ev.get("id") or f"{src_pid}:{ev.get('kind', 'alert')}")
        downstream = _downstream_products(src_pid, lineage_edges, max_hops=max_hops)

        for sub in subscriptions:
            sub_id = str(sub.get("id") or sub.get("url") or "webhook")
            url = str(sub.get("url") or "").strip()
            if not url:
                continue
            sub_kind = str(sub.get("kind") or "generic").lower()
            watched = set(sub.get("products") or [])
            notify_downstream = bool(sub.get("notify_downstream", True))
            min_sev = str(sub.get("min_severity") or "info").lower()
            sev_rank = {"info": 0, "warning": 1, "critical": 2}
            if sev_rank.get(severity, 0) < sev_rank.get(min_sev, 0):
                continue

            # Determine which watched products are directly or transitively affected (fail closed if scope omitted)
            raw_vis = sub.get("visible_products")
            if raw_vis == "*":
                visible_scope = set(products_by_id.keys())
            elif raw_vis is not None:
                visible_scope = set(raw_vis)
            else:
                visible_scope = set()
            matched_downstream: list[dict[str, Any]] = []
            masked_count = 0
            source_visible = src_pid in visible_scope
            direct_match = source_visible and (not watched or src_pid in watched)

            if notify_downstream:
                for dst_pid, hop in sorted(downstream.items(), key=lambda kv: (kv[1], kv[0])):
                    if dst_pid not in visible_scope or dst_pid.startswith("masked:"):
                        masked_count += 1
                        continue
                    if watched and dst_pid not in watched and not direct_match:
                        continue
                    matched_downstream.append({
                        "product_id": dst_pid,
                        "hop": hop,
                        "owner": (products_by_id.get(dst_pid) or {}).get("owner", ""),
                    })

            if not direct_match and not matched_downstream:
                continue

            # Critical breaches dedupe by event_id; routine watches dedupe to max 1 digest per product/day
            dedupe_key = (
                f"{sub_id}:critical:{event_id}:{day_bucket}"
                if severity == "critical"
                else f"{sub_id}:digest:{src_pid}:{day_bucket}"
            )
            if dedupe_key in seen:
                continue
            seen.add(dedupe_key)

            safe_event_id = (
                event_id
                if source_visible
                else f"masked:{hashlib.sha256(f'{sub_id}:{event_id}'.encode('utf-8')).hexdigest()[:12]}"
            )
            canonical = {
                "event_id": safe_event_id,
                "delivery_mode": "immediate" if severity == "critical" else "daily_digest",
                "severity": severity,
                "kind": str(ev.get("kind") or "quality_failure"),
                "title": (
                    str(ev.get("title") or "Data product quality alert")
                    if source_visible
                    else "Upstream dependency alert"
                ),
                "summary": (
                    str(ev.get("summary") or "")
                    if source_visible
                    else "An upstream dependency reported a quality or SLA event affecting your downstream product(s)."
                ),
                "source_product": src_pid if source_visible else "masked:upstream",
                "port_id": ev.get("port_id") if source_visible else None,
                "impacted_products": matched_downstream,
                "masked_downstream_count": masked_count,
                "timestamp": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
            }
            payload = _format_payload(sub_kind, canonical)
            body_bytes = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
            headers = {"Content-Type": "application/json"}
            signing_key = str(sub.get("signing_key") or sub.get("secret") or "")
            if signing_key:
                headers["X-Marketplace-Signature"] = sign_webhook_payload(signing_key, body_bytes)

            planned.append({
                "subscription_id": sub_id,
                "url": url,
                "kind": sub_kind,
                "dedupe_key": dedupe_key,
                "headers": headers,
                "payload": payload,
                "body_bytes": body_bytes.decode("utf-8"),
            })
    return planned


def dispatch_webhooks(
    planned: list[dict[str, Any]],
    *,
    dry_run: bool = True,
    transport: Callable[[str, bytes, dict[str, str]], int] | None = None,
) -> list[dict[str, Any]]:
    """Deliver planned alerts (or return dry-run receipts without network I/O)."""
    results: list[dict[str, Any]] = []
    for item in planned:
        if dry_run:
            results.append({
                "subscription_id": item["subscription_id"],
                "url": item["url"],
                "dedupe_key": item["dedupe_key"],
                "status": "dry_run",
                "signed": "X-Marketplace-Signature" in item["headers"],
            })
            continue
        body = item["body_bytes"].encode("utf-8")
        if transport is not None:
            code = int(transport(item["url"], body, dict(item["headers"])))
        else:
            req = urllib.request.Request(item["url"], data=body, headers=dict(item["headers"]), method="POST")
            with urllib.request.urlopen(req, timeout=10) as resp:
                code = int(resp.status)
        results.append({
            "subscription_id": item["subscription_id"],
            "url": item["url"],
            "dedupe_key": item["dedupe_key"],
            "status": "sent" if 200 <= code < 300 else "error",
            "http_status": code,
        })
    return results


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Plan or send downstream lineage alerts via HMAC webhooks.")
    parser.add_argument("--events", type=Path, required=True)
    parser.add_argument("--subscriptions", type=Path, required=True)
    parser.add_argument("--lineage", type=Path)
    parser.add_argument("--max-hops", type=int, default=2)
    parser.add_argument("--send", action="store_true", help="Send HTTP webhooks (default: dry-run)")
    args = parser.parse_args(argv)

    events = json.loads(args.events.read_text(encoding="utf-8"))
    subs = json.loads(args.subscriptions.read_text(encoding="utf-8"))
    edges = json.loads(args.lineage.read_text(encoding="utf-8")) if args.lineage else []
    planned = plan_alert_fanout(events, {}, edges, subs, max_hops=args.max_hops)
    receipts = dispatch_webhooks(planned, dry_run=not args.send)
    print(json.dumps({"planned": len(planned), "receipts": receipts}, indent=2))
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
