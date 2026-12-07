"""Generic public checks; private release patterns stay in the exporting repository."""
from pathlib import Path

from leak_scan import load_public_map, scan_directory

ROOT = Path(__file__).resolve().parents[1]


def test_no_leaks():
    cfg = load_public_map(Path(__file__).with_name("forbidden_public.txt"))
    findings = scan_directory(ROOT, cfg)
    assert not findings, "\n".join(finding.format() for finding in findings[:30])


def test_github_links_allow_only_known_owners_and_this_projects_repositories():
    from leak_scan import scan_urls

    cfg = load_public_map(Path(__file__).with_name("forbidden_public.txt"))
    allowed = [
        "https://github.com/philtief/data-product-marketplace",
        "https://github.com/philtief/dpm-example-bu-a-data-products/pull/1",
        "https://github.com/bitol-io/open-data-contract-standard",
    ]
    prefix = "https" + "://github.com/"
    flagged = [
        prefix + "philtief/another-repository",
        prefix + "someone/dpm-example-bu-a-data-products",
    ]
    assert [scan_urls(url, "README.md", cfg) for url in allowed] == [[], [], []]
    assert all(scan_urls(url, "README.md", cfg) for url in flagged)


def test_readme_links_are_not_protocol_relative():
    assert "](//" not in (ROOT / "README.md").read_text()
