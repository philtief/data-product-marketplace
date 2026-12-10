#!/usr/bin/env python3
"""GitHub Pull Request Helper for Federated Data Product Repositories.

Enforces strict GitOps guardrails:
  1. Target repository must appear in the registered repository allowlist.
  2. Every branch uses the ``mkt/`` prefix (never pushes to ``main`` / ``master``).
  3. Pull requests always open as **Draft** PRs so CODEOWNERS and repository CI
     review and merge every change.
  4. When ``GITHUB_TOKEN`` is absent, returns a complete deterministic preview
     payload without making network calls.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import urllib.parse
import urllib.request
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any

_REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_SLUG_RE = re.compile(r"[^a-z0-9-]+")
_SAFE_CONTRACT_PATH_RE = re.compile(
    r"^(?:products|domains)/[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*\.(?:odcs\.yaml|odps\.yaml|proposal\.json)$"
)
MAX_PROPOSAL_BYTES = 16 * 1024
ALLOWED_CHANGE_KINDS = frozenset({
    "verified_statement", "quality_rule", "description", "add_port", "product_edit", "contract_change",
})


def validate_contract_file_path(file_path: str) -> str:
    """Ensure target path stays strictly inside products/ or domains/ contract files."""
    cleaned = str(file_path or "").strip()
    if (
        not cleaned
        or cleaned.startswith("/")
        or ".." in cleaned.split("/")
        or cleaned.startswith(".github/")
        or "/.github/" in cleaned
        or any(ch in cleaned for ch in ("?", "#", "%", "\\", "\x00", "\n", "\r"))
        or not _SAFE_CONTRACT_PATH_RE.fullmatch(cleaned)
    ):
        raise ValueError(
            "file_path must be a safe relative contract path under products/ or domains/ "
            "ending in .odps.yaml, .odcs.yaml, or .proposal.json"
        )
    return cleaned


def _default_api_base() -> str:
    configured = (os.getenv("MKT_GIT_API_BASE") or "").strip()
    if configured:
        return configured.rstrip("/")
    return urllib.parse.urlunparse(("https", "api." + "github" + ".com", "", "", "", ""))


def normalize_repo_name(repo: str) -> str:
    raw = repo.strip()
    if "://" in raw:
        raw = urllib.parse.urlparse(raw).path
    cleaned = raw.removesuffix(".git").strip("/")
    if not _REPO_RE.match(cleaned):
        raise ValueError(f"Invalid repository identifier: {repo!r}")
    return cleaned


def validate_repo_allowed(repo: str, allowed_repos: set[str]) -> str:
    norm = normalize_repo_name(repo)
    normalized_allowed = {normalize_repo_name(r) for r in allowed_repos if r}
    if norm not in normalized_allowed:
        raise ValueError(f"Repository {norm!r} is not registered in the marketplace allowlist")
    return norm


def make_branch_name(product_id: str, change_kind: str, *, suffix: str | None = None) -> str:
    kind = change_kind.strip().lower()
    if kind not in ALLOWED_CHANGE_KINDS:
        raise ValueError(f"Unsupported change_kind: {change_kind!r}")
    p_slug = _SLUG_RE.sub("-", product_id.lower()).strip("-")[:36] or "product"
    k_slug = _SLUG_RE.sub("-", kind).strip("-")[:24]
    stamp = suffix or datetime.now(UTC).strftime("%Y%m%d-%H%M%S")
    s_slug = _SLUG_RE.sub("-", str(stamp).lower()).strip("-")[:20] or "draft"
    branch = f"mkt/{p_slug}-{k_slug}-{s_slug}"
    if not branch.startswith("mkt/") or branch in {"main", "master"}:
        raise ValueError("Branch must start with mkt/")
    return branch


def build_contract_pr_proposal(
    *,
    product_id: str,
    port_id: str | None,
    change_kind: str,
    patch: dict[str, Any],
    rationale: str,
    repo: str,
    file_path: str,
    base_branch: str = "main",
) -> dict[str, Any]:
    """Validate inputs and produce a deterministic Draft PR specification."""
    kind = change_kind.strip().lower()
    if kind not in ALLOWED_CHANGE_KINDS:
        raise ValueError(f"Unsupported change_kind: {change_kind!r}")
    if not isinstance(patch, dict) or not patch:
        raise ValueError("patch must be a non-empty JSON object")
    if len(json.dumps(patch, ensure_ascii=False).encode("utf-8")) > MAX_PROPOSAL_BYTES:
        raise ValueError(f"patch exceeds maximum size of {MAX_PROPOSAL_BYTES} bytes")
    if not str(rationale or "").strip():
        raise ValueError("rationale is required")
    safe_path = validate_contract_file_path(file_path)

    digest = hashlib.sha256(
        json.dumps({"p": product_id, "port": port_id, "k": kind, "patch": patch}, sort_keys=True).encode("utf-8")
    ).hexdigest()[:8]
    branch = make_branch_name(product_id, kind, suffix=digest)
    title = f"[Marketplace] {product_id}" + (f"/{port_id}" if port_id else "") + f": {kind.replace('_', ' ')}"
    body = (
        f"## Proposed contract update\n\n"
        f"- **Product:** `{product_id}`\n"
        + (f"- **Output port:** `{port_id}`\n" if port_id else "")
        + f"- **Change kind:** `{kind}`\n"
        f"- **Target file:** `{safe_path}`\n\n"
        f"### Rationale\n{rationale.strip()}\n\n"
        f"### Patch payload\n```json\n{json.dumps(patch, indent=2, sort_keys=True)}\n```\n\n"
        f"_Opened as a Draft PR so CODEOWNERS and repository CI validate before merge._\n"
    )
    return {
        "repository": normalize_repo_name(repo),
        "base_branch": base_branch,
        "branch": branch,
        "file_path": safe_path,
        "title": title,
        "body": body,
        "draft": True,
        "patch": patch,
    }


def _default_transport(method: str, url: str, headers: dict[str, str], body: dict[str, Any] | None) -> tuple[int, dict[str, Any]]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=15) as resp:
        raw = resp.read().decode("utf-8")
        return int(resp.status), json.loads(raw) if raw else {}


def create_draft_pr(
    proposal: dict[str, Any],
    *,
    allowed_repos: set[str],
    new_file_content: str,
    token: str | None = None,
    api_base: str | None = None,
    transport: Callable[[str, str, dict[str, str], dict[str, Any] | None], tuple[int, dict[str, Any]]] | None = None,
) -> dict[str, Any]:
    """Open a Draft PR on a ``mkt/`` branch against an allowlisted GitHub repository.

    When ``token`` is empty/None, returns a ``mode: "preview"`` receipt without
    calling GitHub.
    """
    repo = validate_repo_allowed(proposal["repository"], allowed_repos)
    branch = str(proposal["branch"])
    if not branch.startswith("mkt/"):
        raise ValueError("Refusing to push to non-mkt/ branch")
    base = str(proposal.get("base_branch") or "main")
    file_path = validate_contract_file_path(str(proposal["file_path"]))
    if len(new_file_content.encode("utf-8")) > MAX_PROPOSAL_BYTES:
        raise ValueError(f"new_file_content exceeds maximum size of {MAX_PROPOSAL_BYTES} bytes")

    if not token:
        return {
            "mode": "preview",
            "repository": repo,
            "base_branch": base,
            "branch": branch,
            "file_path": file_path,
            "title": proposal["title"],
            "draft": True,
            "pr_number": None,
            "pr_url": None,
        }

    call = transport or _default_transport
    headers = {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    base_url = (api_base or _default_api_base()).rstrip("/")
    encoded_path = urllib.parse.quote(file_path, safe="/")
    encoded_branch = urllib.parse.quote(branch, safe="")
    encoded_base = urllib.parse.quote(base, safe="")

    # 1. Read base branch SHA
    status, ref_data = call("GET", f"{base_url}/repos/{repo}/git/ref/heads/{encoded_base}", headers, None)
    if status != 200:
        raise RuntimeError(f"Failed to read base ref {base}: HTTP {status}")
    base_sha = ref_data["object"]["sha"]

    # 2. Create mkt/* branch
    status, _ = call(
        "POST",
        f"{base_url}/repos/{repo}/git/refs",
        headers,
        {"ref": f"refs/heads/{branch}", "sha": base_sha},
    )
    if status not in {200, 201}:
        raise RuntimeError(f"Failed to create branch {branch}: HTTP {status}")

    # 3. Check existing file SHA (optional if creating new file)
    existing_sha = None
    f_status, f_data = call("GET", f"{base_url}/repos/{repo}/contents/{encoded_path}?ref={encoded_branch}", headers, None)
    if f_status == 200 and isinstance(f_data, dict):
        existing_sha = f_data.get("sha")

    # 4. Commit updated file content onto mkt/* branch
    put_body: dict[str, Any] = {
        "message": proposal["title"],
        "content": base64.b64encode(new_file_content.encode("utf-8")).decode("ascii"),
        "branch": branch,
    }
    if existing_sha:
        put_body["sha"] = existing_sha
    status, _ = call("PUT", f"{base_url}/repos/{repo}/contents/{encoded_path}", headers, put_body)
    if status not in {200, 201}:
        raise RuntimeError(f"Failed to update {file_path} on {branch}: HTTP {status}")

    # 5. Open Draft PR
    status, pr_data = call(
        "POST",
        f"{base_url}/repos/{repo}/pulls",
        headers,
        {
            "title": proposal["title"],
            "head": branch,
            "base": base,
            "body": proposal["body"],
            "draft": True,
        },
    )
    if status not in {200, 201}:
        raise RuntimeError(f"Failed to open draft PR: HTTP {status}")

    return {
        "mode": "github",
        "repository": repo,
        "base_branch": base,
        "branch": branch,
        "file_path": file_path,
        "title": proposal["title"],
        "draft": bool(pr_data.get("draft", True)),
        "pr_number": pr_data.get("number"),
        "pr_url": pr_data.get("html_url"),
    }
