#!/usr/bin/env python3
"""Shared, offline leak scanner. The caller supplies its forbidden patterns."""
from __future__ import annotations

import argparse
import copy
from dataclasses import dataclass
from functools import lru_cache
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
from typing import Any
from urllib.parse import urlsplit

BINARY_EXTENSIONS = {".woff2"}
GRAMMAR_SKIP_NAMES = {"LICENSE", "MANIFEST.json", "OFL.txt", "forbidden_public.txt", "test_no_leaks.py"}

GRAMMAR_RULES: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("dup-the", re.compile(r"\bthe\s+the\b", re.IGNORECASE)),
    ("a-the", re.compile(r"\ba\s+the\b", re.IGNORECASE)),
    ("an-bu", re.compile(r"\ban\s+BU\b", re.IGNORECASE)),
    ("a-an", re.compile(r"\ba\s+an\b", re.IGNORECASE)),
    ("repeated-word", re.compile(r"\b(the|and|of|to|for|from|with|is|are)\s+\1\b", re.IGNORECASE)),
    (
        "lower-sentence-start",
        re.compile(r"(?<=[.!?]\s)(?:the group|the platform|the access management system)\b"),
    ),
)

URL_RE = re.compile(r"https?://[^\s)\"'<>`\\]+", re.IGNORECASE)
PUBLIC_HOSTS = {
    "docs.databricks.com", "www.databricks.com", "learn.microsoft.com",
    "opendataproducts.org", "bitol-io.github.io", "scripts.sil.org",
    "www.apache.org", "json-schema.org", "262.ecma-international.org",
    "docs.oracle.com", "en.wikipedia.org", "www.w3.org", "127.0.0.1", "localhost",
}
PUBLIC_GITHUB_OWNERS = {"databrickslabs", "databricks-solutions", "bitol-io", "opendataproducts", "datacontract", "mozilla"}
# This project and its example contract repositories, under the maintainer's account.
PROJECT_REPOSITORIES = re.compile(r"philtief/(?:data-product-marketplace|dpm-example-[a-z0-9-]+)")


def load_public_map(path: Path) -> dict[str, Any]:
    """The public list has category, case flag and regex, separated by tabs."""
    cfg: dict[str, Any] = {"decisions": {}, "forbidden": {}, "check_urls": True}
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        category, case, regex = line.split("\t", 2)
        cfg["forbidden"].setdefault(category, []).append({"re": regex, "cs": case == "cs"})
    cfg["allowed_urls"] = {"tests/schemas/odcs-json-schema-v3.2.0.json": ["https://" + "my-catalog-service.com"]}
    cfg["allowed_literals"] = {
        "tests/schemas/odcs-json-schema-" + version + ".json": ["dbc-abcdefgh-1234." + "cloud.databricks.com"]
        for version in ("v3.1.0", "v3.2.0")
    }
    cfg["ignore_dirs"] = {".git", "__pycache__", ".pytest_cache", ".venv", ".build", ".databricks"}
    return cfg


def scan_urls(text: str, rel_path: str, cfg: dict[str, Any]) -> list[Finding]:
    findings = []
    for line_number, line in enumerate(text.splitlines(), 1):
        for match in URL_RE.finditer(line):
            url = match.group().rstrip(".,;")
            try:
                parsed = urlsplit(re.sub(r"\$\{[^}]*\}", "0", url))
                host = (parsed.hostname or "").lower()
                allowed = host in PUBLIC_HOSTS or host in {"example.com", "example.org"} or host.endswith((".example", ".example.com", ".example.org"))
                if host == "github.com":
                    segments = parsed.path.split("/")
                    allowed = (segments[1:2] in [[owner] for owner in PUBLIC_GITHUB_OWNERS]
                               or bool(PROJECT_REPOSITORIES.fullmatch("/".join(segments[1:3]))))
                allowed = allowed or url in cfg.get("allowed_urls", {}).get(rel_path, [])
                allowed = allowed and not parsed.username and not parsed.password
            except ValueError:
                allowed = False
            if not allowed:
                findings.append(Finding(rel_path, line_number, "secrets", "url-host", url))
    return findings


@dataclass(frozen=True, order=True)
class Finding:
    file: str
    line: int
    category: str
    rule: str
    match: str

    def format(self) -> str:
        snippet = self.match.replace("\n", "\\n")
        if len(snippet) > 100:
            snippet = snippet[:97] + "..."
        return f"{self.file}:{self.line}:{self.category}:{self.rule}:{snippet}"


@lru_cache(maxsize=32)
def _parse_yaml(text: str) -> Any:
    """Use an installed PyYAML or its cached offline uv environment."""
    try:
        import yaml  # type: ignore[import-untyped]

        return yaml.safe_load(text)
    except ModuleNotFoundError:
        out = subprocess.check_output(
            [
                "uvx", "--offline", "--with", "pyyaml", "python",
                "-c",
                "import json, sys, yaml; print(json.dumps(yaml.safe_load(sys.stdin)))",
            ],
            input=text,
            text=True,
        )
        return json.loads(out)


def load_yaml(path: Path) -> Any:
    return copy.deepcopy(_parse_yaml(path.read_text(encoding="utf-8")))


def eval_when(expr: str | None, decisions: dict[str, bool]) -> bool:
    """Evaluate a simple decision condition ('key' or 'not key')."""
    if not expr:
        return True
    cleaned = str(expr).strip()
    if cleaned.startswith("not "):
        key = cleaned[4:].strip()
        if key not in decisions:
            raise KeyError(f"Unknown decision key in when='{expr}': {key}")
        return not bool(decisions[key])
    if cleaned not in decisions:
        raise KeyError(f"Unknown decision key in when='{expr}': {cleaned}")
    return bool(decisions[cleaned])


def get_decisions(cfg: dict[str, Any], overrides: dict[str, bool] | None = None) -> dict[str, bool]:
    base = dict(cfg.get("decisions") or cfg.get("decisions_pending") or {})
    if overrides:
        base.update(overrides)
    return {k: bool(v) for k, v in base.items()}


def load_map(map_path: Path, overrides: dict[str, bool] | None = None) -> dict[str, Any]:
    cfg = load_yaml(map_path)
    cfg["decisions"] = get_decisions(cfg, overrides)
    return cfg


def compile_forbidden(
    cfg: dict[str, Any],
    categories: set[str] | None = None,
) -> list[dict[str, Any]]:
    decisions = get_decisions(cfg)
    compiled: list[dict[str, Any]] = []
    forbidden_map = cfg.get("forbidden") or {}
    for category, entries in forbidden_map.items():
        if categories is not None and category not in categories:
            continue
        for idx, entry in enumerate(entries or [], start=1):
            if not eval_when(entry.get("when"), decisions):
                continue
            flags = 0 if entry.get("cs") else re.IGNORECASE
            compiled.append(
                {
                    "category": category,
                    "id": f"{category}[{idx}]",
                    "raw": entry["re"],
                    "regex": re.compile(entry["re"], flags),
                    "note": entry.get("note", ""),
                }
            )
    return compiled


def _is_allowed(line: str, start: int, end: int, allow_after_scan: list[str]) -> bool:
    for allowed in allow_after_scan:
        if not allowed or allowed not in line:
            continue
        pos = line.find(allowed)
        while pos != -1:
            if pos <= start and end <= pos + len(allowed):
                return True
            pos = line.find(allowed, pos + 1)
    return False


def scan_text(
    text: str,
    rel_path: str,
    compiled_patterns: list[dict[str, Any]],
    allow_after_scan: list[str],
) -> list[Finding]:
    findings: list[Finding] = []
    for line_no, line in enumerate(text.splitlines(), start=1):
        for pat in compiled_patterns:
            for m in pat["regex"].finditer(line):
                if _is_allowed(line, m.start(), m.end(), allow_after_scan):
                    continue
                findings.append(
                    Finding(
                        file=rel_path,
                        line=line_no,
                        category=pat["category"],
                        rule=pat["id"],
                        match=m.group(0),
                    )
                )
    return findings


def _walk_json_strings(obj: Any, path_prefix: str = "$") -> list[tuple[str, str]]:
    out: list[tuple[str, str]] = []
    stack: list[tuple[str, Any]] = [(path_prefix, obj)]
    while stack:
        cur_path, value = stack.pop()
        if isinstance(value, str):
            out.append((cur_path, value))
        elif isinstance(value, dict):
            for k, v in value.items():
                if isinstance(k, str):
                    out.append((f"{cur_path}.<key:{k}>", k))
                stack.append((f"{cur_path}.{k}", v))
        elif isinstance(value, list):
            for i, item in enumerate(value):
                stack.append((f"{cur_path}[{i}]", item))
    return out


def scan_json_payload(
    payload: Any,
    rel_path: str,
    compiled_patterns: list[dict[str, Any]],
    allow_after_scan: list[str],
) -> list[Finding]:
    findings: list[Finding] = []
    for json_path, text in _walk_json_strings(payload):
        for pat in compiled_patterns:
            for m in pat["regex"].finditer(text):
                if _is_allowed(text, m.start(), m.end(), allow_after_scan):
                    continue
                findings.append(
                    Finding(
                        file=f"{rel_path}({json_path})",
                        line=0,
                        category=pat["category"],
                        rule=pat["id"],
                        match=m.group(0),
                    )
                )
    return findings


def grammar_lint_text(text: str, rel_path: str) -> list[Finding]:
    findings: list[Finding] = []
    lines = text.splitlines()
    for line_no, line in enumerate(lines, start=1):
        for rule_id, regex in GRAMMAR_RULES:
            for m in regex.finditer(line):
                findings.append(
                    Finding(
                        file=rel_path,
                        line=line_no,
                        category="grammar",
                        rule=rule_id,
                        match=m.group(0),
                    )
                )
    if rel_path.endswith(".md"):
        in_code = False
        pending_heading: tuple[int, int, str] | None = None  # (line_no, level, text)
        for line_no, line in enumerate(lines, start=1):
            stripped = line.strip()
            if stripped.startswith("```"):
                in_code = not in_code
                if pending_heading is not None:
                    pending_heading = None
                continue
            if in_code:
                continue
            hm = re.match(r"^(#{1,6})\s+(.+)$", stripped)
            if hm:
                level = len(hm.group(1))
                if pending_heading is not None and level <= pending_heading[1]:
                    findings.append(
                        Finding(
                            file=rel_path,
                            line=pending_heading[0],
                            category="grammar",
                            rule="empty-heading",
                            match=pending_heading[2],
                        )
                    )
                pending_heading = (line_no, level, stripped)
            elif stripped:
                pending_heading = None
        if pending_heading is not None:
            findings.append(
                Finding(
                    file=rel_path,
                    line=pending_heading[0],
                    category="grammar",
                    rule="empty-heading",
                    match=pending_heading[2],
                )
            )
    return findings


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def scan_directory(
    root: Path,
    cfg: dict[str, Any],
    *,
    categories: set[str] | None = None,
    check_grammar: bool = True,
    source_root: Path | None = None,
) -> list[Finding]:
    """Scan every file, directory name, JSON payload and PNG provenance under root."""
    if root.is_symlink() or not root.is_dir():
        return [Finding(str(root), 0, "filesystem", "missing-tree", "Expected a real directory")]
    root = root.resolve()
    compiled = compile_forbidden(cfg, categories=categories)
    allow_after_scan = list(cfg.get("allow_after_scan") or [])
    findings: list[Finding] = []
    check_urls = cfg.get("check_urls", "secrets" in cfg.get("forbidden", {})) and (categories is None or "secrets" in categories)
    try:
        manifest = json.loads((root / "MANIFEST.json").read_text(encoding="utf-8"))
        receipt = json.loads((root / "tests/artifacts/provenance.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        manifest, receipt = {}, {}

    source_png_hashes: dict[str, str] = {}
    if source_root is not None:
        design_dir = source_root.resolve() / "design"
        if design_dir.is_dir():
            for png in sorted(design_dir.rglob("*.png")):
                source_png_hashes[_sha256(png)] = png.relative_to(source_root.resolve()).as_posix()

    for path in sorted(root.rglob("*")):
        rel = path.relative_to(root).as_posix()
        if {"__pycache__", ".pytest_cache"}.intersection(path.relative_to(root).parts) or path.suffix.lower() == ".pyc":
            findings.append(Finding(rel, 0, "filesystem", "runtime-cache", rel))
            continue
        if any(part in cfg.get("ignore_dirs", set()) for part in path.relative_to(root).parts):
            continue
        if path.is_symlink():
            findings.append(Finding(rel, 0, "filesystem", "symlink", rel))
            continue
        # Scan directory and file names themselves.
        for pat in compiled:
            for m in pat["regex"].finditer(rel):
                if _is_allowed(rel, m.start(), m.end(), allow_after_scan):
                    continue
                findings.append(
                    Finding(
                        file=rel,
                        line=0,
                        category=pat["category"],
                        rule=f"path:{pat['id']}",
                        match=m.group(0),
                    )
                )
        if path.is_dir():
            continue

        suffix = path.suffix.lower()
        if suffix == ".png":
            digest = _sha256(path)
            entry = manifest.get("files", {}).get(rel, {})
            valid = (
                receipt.get("build_id") == manifest.get("build_id")
                and receipt.get("captures", {}).get(rel) == digest
                and entry.get("kind") == "smoke"
                and entry.get("output_sha256") == digest
                and (root / "tests/browser_smoke.cjs").is_file()
                and receipt.get("runner_sha256") == _sha256(root / "tests/browser_smoke.cjs")
            )
            if not valid:
                findings.append(Finding(rel, 0, "binary", "unproven-png", rel))
            if not (rel.startswith("tests/artifacts/") or rel.startswith("docs/img/")):
                findings.append(
                    Finding(
                        file=rel,
                        line=0,
                        category="binary",
                        rule="unexpected-png-location",
                        match=rel,
                    )
                )
            if source_png_hashes:
                if digest in source_png_hashes:
                    findings.append(
                        Finding(
                            file=rel,
                            line=0,
                            category="binary",
                            rule="copied-source-png",
                            match=f"matches {source_png_hashes[digest]}",
                        )
                    )
            continue

        if suffix in BINARY_EXTENSIONS:
            continue

        try:
            text = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            findings.append(Finding(rel, 0, "binary", "unknown-binary", rel))
            continue
        allowed = allow_after_scan + list(cfg.get("allowed_urls", {}).get(rel, [])) + list(cfg.get("allowed_literals", {}).get(rel, []))
        findings.extend(scan_text(text, rel, compiled, allowed))
        if check_urls:
            findings.extend(scan_urls(text, rel, cfg))

        # Decode JSON strings in data.js and data_seed.json so unicode escapes cannot hide terms.
        if rel == "prototype/data.js":
            body = text.removeprefix("window.MKT_DATA = ").rstrip()
            if body.endswith(";"):
                body = body[:-1]
            try:
                payload = json.loads(body)
            except json.JSONDecodeError as exc:
                findings.append(
                    Finding(file=rel, line=1, category="json", rule="invalid-json", match=str(exc))
                )
            else:
                decoded = "\n".join(value for _, value in _walk_json_strings(payload))
                findings.extend(scan_text(decoded, rel + "(decoded)", compiled, allowed))
                if check_urls:
                    findings.extend(scan_urls(decoded, rel, cfg))
                if check_grammar:
                    findings.extend(grammar_lint_text(decoded, rel + "(decoded)"))
        elif suffix == ".json":
            try:
                payload = json.loads(text)
            except json.JSONDecodeError as exc:
                findings.append(
                    Finding(file=rel, line=1, category="json", rule="invalid-json", match=str(exc))
                )
            else:
                decoded = "\n".join(value for _, value in _walk_json_strings(payload))
                findings.extend(scan_text(decoded, rel + "(decoded)", compiled, allowed))
                if check_urls:
                    findings.extend(scan_urls(decoded, rel, cfg))

        if (
            check_grammar
            and path.name not in GRAMMAR_SKIP_NAMES
            and not rel.startswith("tests/schemas/")
            and rel not in {"prototype/data.js", "tests/data_seed.json"}
        ):
            findings.extend(grammar_lint_text(text, rel))

    return sorted(set(findings))


def main(argv: list[str] | None = None, *, default_map: Path | None = None, default_source: Path | None = None, directory_scanner=scan_directory) -> int:
    parser = argparse.ArgumentParser(description="Scan a scrubbed public output tree for leaks and grammar defects.")
    parser.add_argument("target", type=Path, help="Output directory to scan")
    parser.add_argument(
        "--map",
        dest="map_path",
        type=Path,
        default=default_map,
        help="Path to anon_map.yaml",
    )
    parser.add_argument(
        "--source-root",
        type=Path,
        default=default_source,
        help="Customer source root (used to reject copied source PNGs)",
    )
    parser.add_argument(
        "--category",
        choices=("all", "customer", "competitor", "internal", "secrets", "grammar"),
        default="all",
    )
    args = parser.parse_args(argv)

    cfg = load_map(args.map_path) if args.map_path else load_public_map(Path(__file__).with_name("forbidden_public.txt"))
    cat_map: dict[str, set[str] | None] = {
        "all": None,
        "customer": {"customer"} | {key for key in cfg.get("forbidden", {}) if key.endswith("_if_replaced")},
        "competitor": {"competitor"},
        "internal": {key for key in cfg.get("forbidden", {}) if key.startswith("internal")},
        "secrets": {"secrets"},
        "grammar": set(),
    }
    check_grammar = args.category in {"all", "grammar"}
    if args.category == "grammar":
        # Grammar-only run: empty forbidden list.
        cfg_grammar = dict(cfg)
        cfg_grammar["forbidden"] = {}
        findings = directory_scanner(args.target, cfg_grammar, check_grammar=True, source_root=None)
    else:
        findings = directory_scanner(
            args.target,
            cfg,
            categories=cat_map[args.category],
            check_grammar=check_grammar,
            source_root=args.source_root if args.category in {"all", "customer"} else None,
        )

    for finding in findings:
        print(finding.format())
    if findings:
        print(f"FAIL: {len(findings)} scan finding(s) in {args.target}", file=sys.stderr)
        return 1
    print(f"PASS: 0 scan findings in {args.target}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
