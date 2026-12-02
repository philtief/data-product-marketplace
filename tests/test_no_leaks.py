"""Generic public checks; private release patterns stay in the exporting repository."""
from pathlib import Path

from leak_scan import load_public_map, scan_directory

ROOT = Path(__file__).resolve().parents[1]


def test_no_leaks():
    cfg = load_public_map(Path(__file__).with_name("forbidden_public.txt"))
    findings = scan_directory(ROOT, cfg)
    assert not findings, "\n".join(finding.format() for finding in findings[:30])
