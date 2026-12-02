import re
import xml.etree.ElementTree as ET
from pathlib import Path

PROTOTYPE = Path(__file__).resolve().parents[1] / "prototype"
FAVICON = PROTOTYPE / "assets" / "favicon.svg"
SVG = "{http://www.w3.org/2000/svg}"
PALETTE = {"#1b3139", "#ff3621", "#f9f7f4", "#e4ded3", "#ffffff"}


def test_favicon_is_a_self_contained_svg_in_the_databricks_palette():
    source = FAVICON.read_text()
    root = ET.fromstring(source)
    assert root.tag == SVG + "svg"
    assert root.get("viewBox") == "0 0 32 32"
    assert not list(root.iter(SVG + "text")), "Tab icons cannot rely on fonts."
    assert not list(root.iter(SVG + "image"))
    assert not re.search(r"https?:|url\(", source.replace('xmlns="http://www.w3.org/2000/svg"', ""))
    colours = {value.lower() for value in re.findall(r"#[0-9a-fA-F]{6}\b", source)}
    assert colours and colours <= PALETTE, colours
    assert root.find(SVG + "title") is not None


def test_pages_link_the_favicon():
    for page in ("index.html", "architecture.html"):
        html = (PROTOTYPE / page).read_text()
        assert '<link rel="icon" href="assets/favicon.svg" type="image/svg+xml">' in html, page
        assert 'href="data:,"' not in html, page
