"""Offline checks for the three README explanatory artwork pages."""

import json
import re
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[1]
PROTOTYPE = ROOT / "prototype"
ART_DIR = PROTOTYPE / "readme-art"
PAGES = {
    "vision.html": "One marketplace for every BU and the whole group",
    "anatomy.html": "A data product is more than a table",
    "journey.html": "Find it, check it, request it, change it",
}
ALL_FILES = [*PAGES.keys(), "art.css"]


@pytest.fixture(scope="module")
def data():
    source = (PROTOTYPE / "data.js").read_text()
    assert source.startswith("window.MKT_DATA = ")
    assert source.rstrip().endswith(";")
    return json.loads(source.removeprefix("window.MKT_DATA = ").rstrip()[:-1])


def test_readme_art_files_exist():
    for filename in ALL_FILES:
        assert (ART_DIR / filename).is_file(), f"Missing {filename}"


@pytest.mark.parametrize("filename", list(PAGES))
def test_readme_art_loads_only_local_assets_and_no_external_urls(filename):
    source = (ART_DIR / filename).read_text()
    hrefs = re.findall(r'<link[^>]+href=["\']([^"\']+)["\']', source)
    srcs = re.findall(r'<script[^>]+src=["\']([^"\']+)["\']', source)
    expected_styles = {"data:,", "../fonts.css", "art.css"}
    if filename in {"anatomy.html", "journey.html"}:
        expected_styles.add("../certification.css")
    assert set(hrefs) == expected_styles, (filename, hrefs)
    assert srcs == ["../data.js"], (filename, srcs)
    urls = re.findall(r"(?:https?:)?//[^\s\"'<>`)}]+", source)
    non_xmlns = [u for u in urls if u != "http://www.w3.org/2000/svg"]
    assert non_xmlns == [], (filename, non_xmlns)


def test_art_css_has_no_external_urls_and_fixed_canvas():
    css = (ART_DIR / "art.css").read_text()
    assert not re.findall(r"(?:https?:)?//[^\s\"'<>`)}]+", css)
    assert not re.search(r"@import\b", css)
    assert "1600px" in css and "900px" in css
    assert "box-shadow" not in css
    assert "gradient" not in css


def test_readme_art_font_families_stay_in_fira_set():
    allowed = {"Fira Sans", "Fira Sans Condensed", "Fira Mono", "sans-serif", "monospace"}
    for filename in ALL_FILES:
        source = (ART_DIR / filename).read_text()
        for stack in re.findall(r"font-family\s*:\s*([^;}'\"]+)", source):
            families = {f.strip().strip("\"'") for f in stack.split(",") if f.strip()}
            assert families <= allowed, (filename, stack)
        for stack in re.findall(r'"font-family"\s*:\s*[\'"]([^\'"]+)[\'"]', source):
            families = {f.strip().strip("\"'") for f in stack.split(",") if f.strip()}
            assert families <= allowed, (filename, stack)


@pytest.mark.parametrize("filename,title", list(PAGES.items()))
def test_readme_art_canvas_and_verbatim_titles(filename, title):
    source = (ART_DIR / filename).read_text()
    assert 'viewBox="0 0 1600 900"' in source, filename
    assert 'width=1600' in source, filename
    assert f">{title}</h1>" in source, (filename, title)


@pytest.mark.parametrize("filename", ALL_FILES)
def test_readme_art_has_no_em_or_en_dashes(filename):
    source = (ART_DIR / filename).read_text()
    assert "\u2014" not in source, f"Em dash found in {filename}"
    assert "\u2013" not in source, f"En dash found in {filename}"
    assert "&mdash;" not in source and "&ndash;" not in source, filename
    assert "&#8212;" not in source and "&#8211;" not in source, filename
    assert "&#x2014;" not in source and "&#x2013;" not in source, filename


@pytest.mark.parametrize("filename", list(PAGES))
def test_readme_art_hardcodes_no_domain_or_bu_name_from_data(filename, data):
    source = (ART_DIR / filename).read_text()
    for domain in data["domains"]:
        assert not re.search(rf"(?<![A-Za-z]){re.escape(domain['name'])}(?![A-Za-z])", source), (filename, domain["name"])
    for bu in data["bus"]:
        assert bu["id"] not in source, (filename, bu["id"])
        assert not re.search(rf"\b{re.escape(bu['name'])}\b", source), (filename, bu["name"])


def test_readme_art_review_fixes_copy_and_no_truncation():
    vision = (ART_DIR / "vision.html").read_text()
    assert "shortTitle" not in vision
    journey = (ART_DIR / "journey.html").read_text()
    assert "Matching stands light up on the plan." in journey
    assert "Matching stands light up in every hall." not in journey
    assert journey.count("Ends in") == 4
