"""Offline integrity checks for the sample marketplace and its static entry points."""

import json
import re
from collections import Counter
from pathlib import Path
from urllib.parse import urlparse

import pytest
from jsonschema.validators import validator_for


ROOT = Path(__file__).resolve().parents[1]
PROTOTYPE = ROOT / "prototype"


@pytest.fixture(scope="module")
def data():
    source = (PROTOTYPE / "data.js").read_text()
    assert source.startswith("window.MKT_DATA = ")
    assert source.rstrip().endswith(";")
    return json.loads(source.removeprefix("window.MKT_DATA = ").rstrip()[:-1])


def test_data_is_single_json_assignment(data):
    assert {"bus", "domains", "products", "contracts", "lineage_edges", "policies", "budgets", "use_cases"} <= data.keys()
    assert len(data["bus"]) == 12
    assert len(data["domains"]) == 10
    assert sum(len(d["capabilities"]) for d in data["domains"]) == 30  # 10 invented domains with three capabilities each
    assert 680 <= len(data["products"]) <= 760
    assert 600 <= sum(p["registry"]["publication"] == "local" for p in data["products"]) <= 680
    assert 25 <= sum(p["registry"]["publication"] == "global" and p["registry"]["owner_kind"] == "bu" for p in data["products"]) <= 40
    assert 40 <= sum(p["registry"]["owner_kind"] == "domain" for p in data["products"]) <= 50


def test_product_identity_and_stand_integrity(data):
    domains = {d["hall"]: d for d in data["domains"]}
    ids, stands = set(), set()
    spec_keys = {"id", "name", "version", "status", "type", "domain", "tenant", "description", "team", "support", "outputPorts"}
    registry_keys = {"aisle", "stand", "publication", "certification", "platform", "registration", "health", "use", "releases", "request_destination"}
    for product in data["products"]:
        spec, registry = product["spec"], product["registry"]
        assert set(product) == {"spec", "registry"}
        assert spec_keys <= spec.keys()
        assert registry_keys <= registry.keys()
        if registry["registration"] == "external":
            assert "listing_groups" in registry
            assert "browse_groups" not in registry and "catalog" not in registry
        else:
            assert "browse_groups" in registry and "catalog" in registry
        assert spec["apiVersion"] == "v1.1.0" and spec["kind"] == "DataProduct"
        assert re.fullmatch(r"[a-z][a-z0-9_]*", spec["id"])
        assert spec["id"] not in ids
        ids.add(spec["id"])
        assert spec["domain"] in domains
        assert registry["aisle"] in {0, *[c["aisle"] for c in domains[spec["domain"]]["capabilities"]]}
        stand = (spec["domain"], registry["aisle"], registry["stand"])
        assert stand not in stands
        stands.add(stand)
        assert spec["outputPorts"]
        assert {"purpose", "usage", "limitations"} <= spec["description"].keys()
    flagship = next(p for p in data["products"] if p["spec"]["id"] == "motor_claims_notification")
    assert (flagship["spec"]["domain"], flagship["registry"]["aisle"], flagship["registry"]["stand"], flagship["spec"]["tenant"]) == ("C1", 3, 1, "BU-A")
    assert flagship["registry"]["publication"] == "global" and flagship["registry"]["registry_entry"]


def test_realistic_uneven_distribution_and_stand_numbers(data):
    products = data["products"]
    counts = Counter((p["spec"]["domain"], p["registry"]["aisle"]) for p in products)
    assert sum(count >= 40 for count in counts.values()) >= 5
    assert any(p["registry"]["stand"] > 99 for p in products)
    assert len({(d["hall"], c["aisle"]) for d in data["domains"] for c in d["capabilities"]} - counts.keys()) >= 1
    locals_by_bu = Counter(p["spec"]["tenant"] for p in products if p["registry"]["publication"] == "local")
    assert set(locals_by_bu) == {bu["id"] for bu in data["bus"]}
    assert all(20 <= count <= 90 for count in locals_by_bu.values())
    for location, count in counts.items():
        assert sorted(p["registry"]["stand"] for p in products if (p["spec"]["domain"], p["registry"]["aisle"]) == location) == list(range(1, count + 1))
    assert data["budgets"] == {"domains": {"used": 40, "limit": 300}, "governed_tags": {"used": 343, "limit": 1000}}
    assert (PROTOTYPE / "data.js").stat().st_size < 4_400_000  # source locations, group part contracts and their CI conformance results


def test_domain_ownership_parts_and_inputs(data):
    owners = {owner["hall"]: owner for owner in data["global_domain_owners"]}
    products = {p["spec"]["id"]: p for p in data["products"]}
    for product in products.values():
        assert product["registry"]["owner_kind"] in {"bu", "domain"}
        if product["registry"]["owner_kind"] == "bu":
            if product["registry"]["publication"] == "global":
                assert product["registry"]["registry_entry"] is True
                assert "listed" in product["spec"]["description"]["purpose"].lower()
            continue
        assert product["spec"]["tenant"] == "GROUP" and product["registry"]["aisle"] == 0
        assert product["registry"]["publication"] == "global"
        assert product["registry"]["browse_groups"] == ["all_account_users"]
        assert product["registry"]["catalog"].startswith("global_")
        expected_groups = {owners[product["spec"]["domain"]]["group"]}
        if product["spec"]["id"] == "marketplace_kpis":
            expected_groups.add("group_data_office")
        assert product["spec"]["team"]["name"] in expected_groups
        if product["registry"]["build"] == "parts":
            assert 3 <= len(product["registry"]["parts"]) <= 8
            for part in product["registry"]["parts"]:
                assert {"bu", "part_schema", "contract_id", "version", "status", "last_delivery", "sla", "source_product"} <= part.keys()
                assert part["contract_id"] in data["contracts"]
                assert part["version"] == data["contracts"][part["contract_id"]]["doc"]["version"]
                assert part["status"] in {"delivered", "late", "missing"}
                assert products[part["source_product"]]["spec"]["tenant"] == part["bu"]
        else:
            assert product["registry"]["build"] == "domain_team" and product["spec"].get("inputPorts", [])
    domain_kpis = [port for p in products.values() if p["registry"]["owner_kind"] == "domain" for port in p["spec"]["outputPorts"] if extension(port, "portKind") == "metric_view"]
    assert len(domain_kpis) >= 8


def test_group_claims_flagship_parts_and_lineage(data):
    group = next(p for p in data["products"] if p["spec"]["id"] == "claims_notification_group")
    assert (group["spec"]["domain"], group["registry"]["aisle"], group["registry"]["stand"]) == ("C1", 0, 1)
    assert group["spec"]["team"]["name"] == "global_claims_domain_owners"
    assert [(part["bu"], part["status"]) for part in group["registry"]["parts"]] == [("BU-A", "delivered"), ("BU-B", "delivered"), ("BU-D", "late"), ("BU-F", "missing")]
    assert group["registry"]["parts"][0]["source_product"] == "motor_claims_notification"
    for part in group["registry"]["parts"]:
        assert any(e["from"] == part["source_product"] and e["to"] == group["spec"]["id"] for e in data["lineage_edges"])
    question = next(e for e in data["ask_examples"] if "not delivered their part" in e["question"])
    assert "BU F" in question["answer"] and "C1·00·01" in question["answer"]
    assert group["spec"]["id"] in question["citations"]


def test_all_input_contract_references_resolve(data):
    for product in data["products"]:
        for port in product["spec"].get("inputPorts", []):
            assert port["contractId"] in data["contracts"]
        for port in product["spec"]["outputPorts"]:
            assert all(ref["id"] in data["contracts"] and ref["version"] == data["contracts"][ref["id"]]["doc"]["version"] for ref in port.get("inputContracts", []))


def test_generator_preserves_examples_and_is_deterministic(data):
    from gen_data import build_data

    assert build_data() == data
    assert (PROTOTYPE / "data.js").read_text() == "window.MKT_DATA = " + json.dumps(build_data(), ensure_ascii=False, separators=(",", ":")) + ";\n"
    seed = json.loads((ROOT / "tests" / "data_seed.json").read_text())
    products = {p["spec"]["id"]: p for p in data["products"]}
    for original in seed["products"]:
        spec = products[original["id"]]["spec"]
        assert spec["id"] == original["id"] and spec["name"] == original["name"]
    flagship = products["motor_claims_notification"]["spec"]
    original = next(p for p in seed["products"] if p["id"] == flagship["id"])
    assert flagship["inputPorts"] == original["inputPorts"]
    assert len(flagship["outputPorts"]) == len(original["outputPorts"])
    for port, orig_port in zip(flagship["outputPorts"], original["outputPorts"]):
        for key in ("id", "name", "version", "contractId"):
            assert port[key] == orig_port[key]
        for key in ("kind", "securable", "suffix"):
            assert extension(port, {"kind": "portKind"}.get(key, key)) == orig_port[key]
        contract = data["contracts"][port["contractId"]]["doc"]
        orig_contract = seed["contracts"][port["contractId"]]
        for key in ("id", "name", "version", "status"):
            assert contract[key] == orig_contract[key]
        assert [p["name"] for schema in contract["schema"] for p in schema["properties"]] == [p["name"] for schema in orig_contract["schema"] for p in schema["properties"]]
    assert all(edge in data["lineage_edges"] for edge in seed["lineage_edges"])


def test_port_contracts_and_kpi_semantics(data):
    contracts = data["contracts"]
    for entry in contracts.values():
        contract = entry["doc"]
        assert contract["apiVersion"] == "v3.2.0"
        assert contract["kind"] == "DataContract"
        assert len(contract["schema"][0]["properties"]) >= 3
    for product in data["products"]:
        for port in product["spec"]["outputPorts"]:
            assert port["contractId"] in contracts
            contract = contracts[port["contractId"]]["doc"]
            assert port["version"] == contract["version"]
            if extension(port, "portKind") == "metric_view":
                assert contract["apiVersion"] == "v3.2.0"
                properties = [prop for schema in contract["schema"] for prop in schema["properties"]]
                assert {"measure", "dimension"} <= {prop.get("semanticType") for prop in properties}
                assert all(prop.get("transformLogic") for prop in properties if prop.get("semanticType") == "measure")


def test_lineage_references_and_reconciliation(data):
    products = {p["spec"]["id"] for p in data["products"]}
    nodes = products | {n["id"] for n in data["lineage_nodes"]}
    nodes |= {f"{p['spec']['id']}/{port['id']}" for p in data["products"] for port in p["spec"]["outputPorts"]}
    for edge in data["lineage_edges"]:
        assert edge["from"] in nodes, edge
        assert edge["to"] in nodes, edge
        assert edge["level"] in {"product", "port"}
        assert edge["declared"] or edge["observed"]
    flagship = [e for e in data["lineage_edges"] if any(v.startswith("motor_claims_notification") for v in (e["from"], e["to"]))]
    assert any(e["observed"] and not e["declared"] for e in flagship)
    assert any(e["declared"] and not e["observed"] for e in flagship)
    connected = {e["to"].split("/")[0] for e in data["lineage_edges"]} & {e["from"].split("/")[0] for e in data["lineage_edges"]}
    assert len(connected & products) >= 31


def test_browse_groups_respect_bu_boundary(data):
    for product in data["products"]:
        registry = product["registry"]
        if registry["registration"] == "external":
            groups = registry["listing_groups"]
            assert "browse_groups" not in registry
            if registry["publication"] == "local":
                bu_slug = product["spec"]["tenant"].lower().replace("-", "_")
                assert groups and all(g.startswith(bu_slug + "_") for g in groups)
                assert registry["visibility"] == "restricted"
            else:
                assert groups == ["all_account_users"]
                assert registry["visibility"] == "group"
            continue
        if registry["publication"] == "local":
            bu_slug = product["spec"]["tenant"].lower().replace("-", "_")
            if product["spec"]["status"] == "draft":
                assert registry["browse_groups"] == [product["spec"]["team"]["name"]]
                assert product["spec"]["team"]["name"].startswith(bu_slug + "_")
            elif registry["visibility"] == "restricted":
                assert registry["restricted_groups"]
                assert registry["browse_groups"] == registry["restricted_groups"]
                assert all(g.startswith(bu_slug + "_") for g in registry["browse_groups"])
            else:
                assert registry["browse_groups"] == [bu_slug + "_users"]
        else:
            assert "all_account_users" in registry["browse_groups"]
            assert registry["visibility"] == "group"


def test_policy_counts_match_the_contracts(data):
    products = [p for p in data["products"] if p["registry"]["publication"] == "global"]
    contracts = data["contracts"]
    missing_terms = {
        p["spec"]["id"] for p in products
        if any(
            not any(term["url"].startswith("glossary://term/TERM-") for term in prop.get("authoritativeDefinitions", []))
            for port in p["spec"]["outputPorts"] for schema in contracts[port["contractId"]]["doc"]["schema"] for prop in schema["properties"]
        )
    }
    missing_slas = {
        p["spec"]["id"] for p in products
        if any(not contracts[port["contractId"]]["doc"].get("slaProperties", []) for port in p["spec"]["outputPorts"] if extension(port, "portKind") in {"table", "view"})
    }
    expected = {"GP-03": missing_terms, "GP-04": missing_slas}
    for policy in data["policies"]:
        assert policy["checked"] == len(products)
        assert policy["passing"] + policy["failing"] == policy["checked"]
        assert policy["failing"] == len(policy["failing_product_ids"])
        if policy["id"] in expected:
            assert set(policy["failing_product_ids"]) == expected[policy["id"]]


@pytest.mark.parametrize("filename", ["index.html", "styles.css", "app.js", "architecture.html"])
def test_no_external_runtime_urls(filename):
    source = (PROTOTYPE / filename).read_text()
    for url in re.findall(r"(?<![\w:])(?:https?:)?//[^\s\"'<>`)}]+", source):
        parsed = urlparse(url if not url.startswith("//") else "https:" + url)
        assert parsed.hostname and parsed.hostname.endswith(".example"), (filename, url)
    assert not re.search(r"@import\s+[^;]*(?:https?:|//)", source)


def test_shell_and_all_routes_are_present():
    html = (PROTOTYPE / "index.html").read_text()
    js = (PROTOTYPE / "app.js").read_text()
    assert "Prototype with invented sample data. No real products, figures or people." in html
    for route in ("mine", "kpis", "find", "group", "bu", "product", "graph", "governance", "guide", "about"):
        assert re.search(rf"\b{route}:\s*render", js), f"Missing route: {route}"
    for filename in ("app.js", "data.js", "styles.css", "fonts.css"):
        assert filename in html or filename in (PROTOTYPE / "styles.css").read_text()


def test_css_has_no_banned_patterns():
    css = (PROTOTYPE / "styles.css").read_text()
    assert not re.search(r"background-clip\s*:\s*text|backdrop-filter\s*:", css)
    for shadow in re.findall(r"box-shadow\s*:\s*([^;}]+)", css):
        for layer in re.split(r",\s*(?![^()]*\))", shadow):
            values = re.findall(r"(-?[\d.]+)(?:px|rem)\b", layer)
            if len(values) >= 3:
                assert float(values[2]) > 0, layer
    for value, unit in re.findall(r"border-left\s*:\s*([\d.]+)(px|rem)", css):
        assert float(value) * (16 if unit == "rem" else 1) <= 1
    assert "prefers-reduced-motion" in css
    assert "::selection" in css
    assert ":focus-visible" in css


def test_font_families_use_only_supplied_faces():
    css = (PROTOTYPE / "styles.css").read_text()
    allowed = {"Fira Sans", "Fira Sans Condensed", "Fira Mono", "sans-serif", "monospace", "serif"}
    for stack in re.findall(r"font-family\s*:\s*([^;}]+)", css):
        assert {f.strip().strip("\"'") for f in stack.split(",")} <= allowed


def test_acrylic_palette_shapes_and_elevation_are_tokens():
    css = (PROTOTYPE / "styles.css").read_text()
    # A stock neutral or a missing family value breaks the shared acrylic material.
    for raw in re.findall(r"#[\da-fA-F]{3,8}\b", css):
        value = raw[1:]
        if len(value) in (3, 4):
            value = "".join(channel * 2 for channel in value)
        if len(value) not in (6, 8):
            continue
        red, green, blue = (int(value[i : i + 2], 16) for i in (0, 2, 4))
        assert red != green or green != blue or red in (0, 255), raw
    for family in "abcde":
        for suffix in ("", "-tint", "-ink"):
            assert re.search(rf"--hall-{family}{suffix}\s*:", css), (family, suffix)
    for token, radius in {
        "control": 8, "small": 6, "panel": 12, "popover": 14,
        "node": 10, "tile": 6,
    }.items():
        assert re.search(rf"--radius-{token}\s*:\s*{radius}px\b", css), token
    assert re.search(r"--lift\s*:[^;]*0 1px 2px[^;]*0 8px 24px", css)


def test_certification_has_one_shared_stamp_grammar():
    css = (PROTOTYPE / "certification.css").read_text()
    for tier in ("gold", "silver", "bronze", "none"):
        assert f".certification--{tier}" in css
    assert re.search(r"\.certification--gold\s*\{[^}]*background:\s*var\(--petrol\)", css)
    assert re.search(r"\.certification--silver\s*\{[^}]*border:\s*3px double", css)
    assert re.search(r"\.certification--bronze\s*\{[^}]*border-style:\s*solid", css)
    assert re.search(r"\.certification--none\s*\{[^}]*border-style:\s*dashed", css)
    assert '@import url("certification.css")' in (PROTOTYPE / "styles.css").read_text()
    for image in ("anatomy.html", "journey.html"):
        assert '<link rel="stylesheet" href="../certification.css">' in (PROTOTYPE / "readme-art" / image).read_text()


def test_selected_rows_have_no_side_bar_and_small_text_has_a_floor():
    css = (PROTOTYPE / "styles.css").read_text()
    assert "inset 3px 0 0" not in css
    selected = re.search(r"\.directory-row\.is-selected\s*\{([^}]+)\}", css)[1]
    assert "var(--lit-wash)" in selected and "var(--lit-ring)" in selected
    for size, unit in re.findall(r"font-size:\s*([\d.]+)(px|rem)\b", css):
        assert float(size) * (16 if unit == "rem" else 1) >= 12, (size, unit)
    assert "#c2ced1" not in (PROTOTYPE / "index.html").read_text()


def test_hover_and_focus_do_not_apply_lit_selection_colours():
    css = (PROTOTYPE / "styles.css").read_text()
    for selectors, declarations in re.findall(r"([^{}]+)\{([^{}]*)\}", css):
        if re.search(r":(?:hover|focus(?:-visible|-within)?)\b", selectors):
            assert not re.search(r"var\(--lit(?:-[\w-]+)?\)", declarations), selectors.strip()


def test_architecture_has_native_sources_and_fixed_canvas():
    source = (PROTOTYPE / "architecture.html").read_text()
    for label in ("group_registry", "Unity Catalog", "Genie Agent", "Access management", "Entra ID", "OpenSharing", "CI and release", "Group repository + one per BU"):
        assert label in source
    css = (PROTOTYPE / "styles.css").read_text()
    assert "1600px" in css and "900px" in css


def test_requests_route_is_present():
    js = (PROTOTYPE / "app.js").read_text()
    html = (PROTOTYPE / "index.html").read_text()
    assert re.search(r"\brequests:\s*render", js)
    assert 'href="#/requests"' in html


def test_local_storage_keys_have_marketplace_prefix():
    js = (PROTOTYPE / "app.js").read_text()
    keys = re.findall(r"localStorage\.(?:getItem|setItem|removeItem)\(\s*[\"']([^\"']+)", js)
    assert keys, "The prototype must persist its app state."
    assert all(key.startswith("mkt.") for key in keys), keys
    assert "localStorage.clear(" not in js


def test_app_explains_state_store_and_access_decisions():
    source = (PROTOTYPE / "index.html").read_text() + (PROTOTYPE / "app.js").read_text() + (PROTOTYPE / "architecture.html").read_text()
    assert "optional Lakebase" in source
    assert "The app keeps this list of the requests you raised here. Access management decides." in source
    assert "Access requests to approve live in the access management system." in source
    assert not re.search(r"\bno api\b", source, re.IGNORECASE)


def test_architecture_includes_app_state_store():
    source = (PROTOTYPE / "architecture.html").read_text()
    for label in ("State store", "Lakebase", "watches", "drafts", "saved_views", "request_log", "keeps its own state", "OAuth token, no stored password"):
        assert label in source


def test_stand_codes_have_no_hyphen_separators():
    for filename in ("index.html", "app.js", "data.js", "architecture.html"):
        assert not re.search(r"[A-E][1-4]-\d\d-\d\d", (PROTOTYPE / filename).read_text()), filename


def test_internal_design_document_is_not_served():
    assert not (PROTOTYPE / "DESIGN.md").exists()


def test_hall_and_aisle_counts_are_computed_not_hard_coded():
    source = (PROTOTYPE / "app.js").read_text()
    assert "120 aisles" not in source and "60 aisles" not in source


def test_visibility_and_draft_rules(data):
    user_groups = set(data["meta"]["user"]["groups"])
    restricted = [p for p in data["products"] if p["registry"]["visibility"] == "restricted"]
    drafts = [p for p in data["products"] if p["spec"]["status"] == "draft"]
    assert all(p["registry"]["visibility"] in {"bu", "restricted", "group"} for p in data["products"])
    assert 12 <= len(restricted) <= 20
    for product in restricted:
        assert product["registry"]["publication"] == "local"
        if product["registry"]["registration"] == "external":
            assert product["registry"]["listing_groups"]
            assert "catalog" not in product["registry"]
        else:
            assert product["registry"]["restricted_groups"]
            assert product["registry"]["catalog"].endswith("_restricted")
    assert 10 <= len(drafts) <= 16
    assert all(p["registry"]["publication"] == "local" for p in drafts)
    visible_drafts = [p for p in drafts if p["spec"]["team"]["name"] in user_groups]
    hidden_user_bu_drafts = [p for p in drafts if p["spec"]["tenant"] in data["meta"]["user"]["bus"] and p["spec"]["team"]["name"] not in user_groups]
    assert len(visible_drafts) >= 2
    assert len(hidden_user_bu_drafts) >= 2


def test_output_port_request_modes(data):
    modes = Counter()
    for product in data["products"]:
        for port in product["spec"]["outputPorts"]:
            mode = extension(port, "requestMode")
            assert mode in {"request", "external", "disabled", "hidden"}
            modes[mode] += 1
            if mode == "external":
                req_url = extension(port, "requestUrl")
                assert req_url
                if product["registry"]["registration"] == "external":
                    parsed = urlparse(req_url)
                    assert parsed.hostname and parsed.hostname.endswith(".example")
                    assert f"product={product['spec']['id']}" in parsed.query
                    assert f"port={port['id']}" in parsed.query
                    assert f"platform={product['registry']['platform']}" in parsed.query
                else:
                    assert "{" in req_url and "}" in req_url
                    parsed = urlparse(req_url.split("{")[0])
                    assert parsed.hostname and parsed.hostname.endswith(".example")
            if mode == "disabled":
                assert extension(port, "requestNote")
    assert set(modes) == {"request", "external", "disabled", "hidden"}
    showcase = next(p for p in data["products"] if p["spec"]["id"] == "claims_service_group")
    assert {extension(port, "requestMode") for port in showcase["spec"]["outputPorts"]} == {"request", "external", "disabled", "hidden"}


def test_stars_and_per_column_quality(data):
    for product in data["products"]:
        assert isinstance(product["registry"]["stars"], int) and product["registry"]["stars"] >= 0
    flagship = next(p for p in data["products"] if p["spec"]["id"] == "motor_claims_notification")
    assert flagship["registry"]["stars"] > 0
    for contract in data["contracts"].values():
        results = contract["registry"]["property_results"]
        for schema in contract["doc"]["schema"]:
            for prop in schema["properties"]:
                assert results[prop["name"]] in {"pass", "fail", "no_rule"}
    notif_results = data["contracts"]["motor_claims_notification-notifications"]["registry"]["property_results"]
    assert sum(value == "fail" for value in notif_results.values()) >= 2


def test_tasks_route_and_data(data):
    js = (PROTOTYPE / "app.js").read_text()
    html = (PROTOTYPE / "index.html").read_text()
    assert re.search(r"\btasks:\s*render", js)
    assert 'href="#/tasks"' in html
    user_groups = set(data["meta"]["user"]["groups"])
    mine = [t for t in data["tasks"] if t["group"] in user_groups]
    others = [t for t in data["tasks"] if t["group"] not in user_groups]
    assert {t["kind"] for t in mine} == {"pr_review", "bu_part", "sla_breach", "contract_check", "deprecation"}
    assert len(others) >= 1


def test_governance_coverage_and_analyses(data):
    cov = data["coverage"]
    assert len(cov["by_bu"]) == 12
    assert len(cov["unmanaged_tables"]) == 5
    assert cov["uncovered_terms"]["total"] >= len(cov["uncovered_terms"]["top"]) == 5
    assert len(cov["zero_result_searches"]) == 5
    analyses = {a["id"]: a for a in data["analyses"]}
    assert {"access_review", "duplicate_products", "use_without_request", "weekly_governance"} <= analyses.keys()
    for analysis in analyses.values():
        assert analysis["last_run"]
        assert len(analysis["findings"]) >= 1


def test_media_queries_are_descending_and_unused_fonts_removed():
    css = (PROTOTYPE / "styles.css").read_text()
    widths = [int(m) for m in re.findall(r"@media\s*\(\s*max-width:\s*(\d+)px\s*\)", css)]
    assert widths == sorted(widths, reverse=True), f"max-width media queries out of order: {widths}"
    fonts_css = (PROTOTYPE / "fonts.css").read_text()
    for unused in ("fira-sans-700-latin.woff2", "fira-sans-700-latin-ext.woff2", "fira-mono-500-latin.woff2", "fira-mono-500-latin-ext.woff2"):
        assert not (PROTOTYPE / "assets" / "fonts" / unused).exists()
        assert unused not in fonts_css



def extension(document, name):
    return next((item["value"] for item in document.get("customProperties", []) if item.get("vendor") == "data-marketplace" and item["property"] == name), None)


@pytest.fixture(scope="module")
def validators():
    result = {}
    for name in ("odps-json-schema-v1.1.0", "odcs-json-schema-v3.2.0"):
        schema = json.loads((ROOT / "tests" / "schemas" / (name + ".json")).read_text())
        validator = validator_for(schema)
        validator.check_schema(schema)
        result[name] = validator(schema)
    return result


def test_every_odps_spec_validates(data, validators):
    validator = validators["odps-json-schema-v1.1.0"]
    for product in data["products"]:
        spec = product["spec"]
        error = next(validator.iter_errors(spec), None)
        assert error is None, f"Product {spec['id']}: {error.json_path}: {error.message}"


def test_every_odcs_doc_validates(data, validators):
    for cid, contract in data["contracts"].items():
        doc = contract["doc"]
        assert doc["apiVersion"] == "v3.2.0", cid
        validator = validators["odcs-json-schema-v3.2.0"]
        error = next(validator.iter_errors(doc), None)
        assert error is None, f"Contract {cid}: {error.json_path}: {error.message}"


def test_odcs_320_template_and_version_copy(data, validators):
    seed = json.loads((ROOT / "tests" / "data_seed.json").read_text())
    assert {doc["apiVersion"] for doc in seed["contracts"].values()} == {"v3.2.0"}
    template = data["contract_template"]
    assert template["doc"]["apiVersion"] == "v3.2.0"
    assert not list(validators["odcs-json-schema-v3.2.0"].iter_errors(template["doc"]))
    assert {"id", "name", "version", "status", "description.purpose", "team.name", "servers", "schema"} <= set(template["mandatory_fields"])
    repo = next(repo for repo in data["repositories"] if repo["id"] == "group-data-products")
    assert template["source"] == {"repository": repo["id"], "path": "templates/odcs-v3.2.0.yaml", "commit": repo["head_commit"]}
    for file in [PROTOTYPE / name for name in ("app.js", "index.html", "architecture.html")] + list((PROTOTYPE / "readme-art").glob("*")):
        if file.suffix in {".js", ".html", ".css", ".svg"}:
            assert "3.1.0" not in file.read_text(), file


def test_table_contracts_keep_their_semantics_after_version_upgrade(data):
    flagship = next(p for p in data["products"] if p["spec"]["id"] == "motor_claims_notification")
    for port in flagship["spec"]["outputPorts"]:
        props = [prop for obj in data["contracts"][port["contractId"]]["doc"]["schema"] for prop in obj["properties"]]
        if extension(port, "portKind") == "metric_view":
            assert {"dimension", "measure"} <= {prop.get("semanticType") for prop in props}
        else:
            assert not any("semanticType" in prop for prop in props)


def test_documents_exclude_registry_fields_and_use_standard_extensions(data):
    for product in data["products"]:
        spec = product["spec"]
        assert not {"health", "visibility", "use", "stars", "browse_groups", "releases", "open_prs"} & spec.keys()
        assert "name" in spec["team"] and "owner_group" not in spec["team"]
        assert all(member.get("username") or member.get("name") for member in spec["team"]["members"])
        assert isinstance(spec["support"], list)
        for port in spec["outputPorts"]:
            assert "type" in port
            assert not {"kind", "securable", "share_regions", "request_mode", "request_url", "request_note", "suffix"} & port.keys()
            assert extension(port, "portKind") and extension(port, "platform") and extension(port, "location")
            if product["registry"]["registration"] == "external":
                assert extension(port, "securable") is None
            else:
                assert extension(port, "securable")
    for contract in data["contracts"].values():
        assert set(contract) == {"doc", "registry"}
        doc = contract["doc"]
        assert not {"owner_group", "terms_of_use", "ci", "classification", "property_results", "preview", "quality"} & doc.keys()
        assert doc["team"]["name"] and doc["description"]["usage"]
        for schema in doc["schema"]:
            rules = schema.get("quality", []) + [rule for prop in schema["properties"] for rule in prop.get("quality", [])]
            for rule in rules:
                if rule.get("type") == "sql":
                    assert rule["query"].startswith("SELECT ")
                    assert any(key.startswith("mustBe") for key in rule)
            if doc["apiVersion"] == "v3.2.0":
                assert all(term["type"] in {"businessDefinition", "glossary"} for prop in schema["properties"] for term in prop.get("authoritativeDefinitions", []))


def test_quality_results_agree_across_columns_ci_dimensions_and_latest_run(data):
    for cid, contract in data["contracts"].items():
        registry = contract["registry"]
        failed_columns = "fail" in registry["property_results"].values()
        failed_dimensions = "failed" in registry["quality_results"].values()
        if failed_columns:
            assert failed_dimensions and registry["ci"]["status"] == "failed", cid
        if failed_dimensions:
            assert registry["ci"]["status"] == "failed", cid
    for product in data["products"]:
        expected = all(data["contracts"][port["contractId"]]["registry"]["ci"]["status"] == "passed" for port in product["spec"]["outputPorts"])
        assert product["registry"]["quality_history"][-1]["passed"] == expected, product["spec"]["id"]
    notifications = data["contracts"]["motor_claims_notification-notifications"]
    properties = [prop for schema in notifications["doc"]["schema"] for prop in schema["properties"]]
    failed = [name for name, result in notifications["registry"]["property_results"].items() if result == "fail"]
    task = next(task for task in data["tasks"] if task["kind"] == "contract_check" and task["product"] == "motor_claims_notification")
    assert f"{len(failed)} of {len(properties)} columns failing" in task["summary"]
    assert all(name in task["summary"] for name in failed)
    assert [policy["id"] for policy in data["policies"]] == [f"GP-{number:02}" for number in range(1, 7)]


def _extract_js_json(js, name):
    match = re.search(rf"const {name} = (\[[\s\S]*?\n  \]);", js)
    assert match, f"Missing {name} definition in app.js"
    return json.loads(match.group(1))


def test_no_fabric_link_in_app():
    js = (PROTOTYPE / "app.js").read_text()
    assert "fabric" not in js.lower()
    assert "publish/fabric" not in js.lower()


def test_scope_picker_replaces_per_bu_buttons():
    html = (PROTOTYPE / "index.html").read_text()
    assert 'id="scope-trigger"' in html
    assert 'aria-haspopup="listbox"' in html
    assert "data-scope=" not in html
    assert "scope-switch" not in html


def test_guide_intros_workflows_and_tour_targets():
    html = (PROTOTYPE / "index.html").read_text()
    js = (PROTOTYPE / "app.js").read_text()
    assert 'href="#/guide"' in html
    assert html.index('href="#/guide"') < html.index('href="#/about"')
    assert 'href="#/mine"' in html and 'href="#/kpis"' in html
    assert 'id="persona-trigger"' in html and 'aria-haspopup="menu"' in html
    role_personas = _extract_js_json(js, "personas")
    assert [p["id"] for p in role_personas] == ["owner", "gdo"]
    assert all(p.get("label") and p.get("home") for p in role_personas)
    sections = _extract_js_json(js, "guidePersonas")
    tours = _extract_js_json(js, "guideTours")
    assert [s["id"] for s in sections] == ["owner", "gdo"]
    assert all(section.get("title") and section.get("items") for section in sections)
    owner_tours = [t for t in tours if t.get("persona") == "owner"]
    gdo_tours = [t for t in tours if t.get("persona") == "gdo"]
    assert len(owner_tours) == 3 and len(gdo_tours) == 2
    assert [t["code"] for t in tours] == ["S1", "S2", "S3", "S4", "S5"]
    for tour in tours:
        assert tour.get("id") and tour.get("title") and tour.get("story") and tour.get("see")
        assert tour.get("steps")
        for step in tour["steps"]:
            assert isinstance(step.get("target"), str) and step["target"].strip(), (tour["id"], step)
            assert isinstance(step.get("text"), str) and step["text"].strip(), (tour["id"], step)


def test_every_contract_has_matching_odcs_server(data):
    contracts = data["contracts"]
    for cid, contract in contracts.items():
        servers = contract["doc"].get("servers")
        assert isinstance(servers, list) and len(servers) >= 1, f"Contract {cid} missing ODCS servers"
        srv = servers[0]
        assert srv.get("server") == "prod" and srv.get("type")
        for host_field in ("account", "host"):
            if srv.get(host_field):
                host = srv[host_field].split(":")[0]
                assert host.endswith(".example"), (cid, host_field, srv[host_field])
    for product in data["products"]:
        prod_platform = product["registry"]["platform"]
        for port in product["spec"]["outputPorts"]:
            port_platform = extension(port, "platform")
            assert port_platform == prod_platform
            srv = contracts[port["contractId"]]["doc"]["servers"][0]
            assert srv["type"] == port_platform, (product["spec"]["id"], port["id"], srv["type"], port_platform)


def test_external_platform_products_and_scenarios(data):
    external = [p for p in data["products"] if p["registry"]["registration"] == "external"]
    native = [p for p in data["products"] if p["registry"]["registration"] == "native"]
    assert len(external) >= 6
    assert len(external) + len(native) == len(data["products"])
    assert all(p["registry"]["platform"] == "databricks" for p in native)

    external_platforms = {p["registry"]["platform"] for p in external}
    assert len(external_platforms) >= 5
    assert {"snowflake", "bigquery", "postgres", "sqlserver", "kafka"} <= external_platforms

    for product in external:
        reg = product["registry"]
        assert "catalog" not in reg
        assert "browse_groups" not in reg
        assert reg["listing_groups"]
        if reg["visibility"] == "group":
            assert reg["listing_groups"] == ["all_account_users"]
        else:
            bu_slug = product["spec"]["tenant"].lower().replace("-", "_")
            assert all(g.startswith(bu_slug + "_") for g in reg["listing_groups"])
        for port in product["spec"]["outputPorts"]:
            assert extension(port, "securable") is None
            assert extension(port, "location")
            assert extension(port, "requestMode") == "external"

    assert any(
        extension(port, "portKind") == "topic" and port["type"] == "topics" and p["registry"]["platform"] == "kafka"
        for p in external for port in p["spec"]["outputPorts"]
    ), "Expected at least one Kafka topic port"
    assert any(len(p["spec"]["outputPorts"]) >= 2 for p in external), "Expected at least one multi-port external product"
    assert any(
        data["contracts"][port["contractId"]]["registry"]["ci"]["status"] == "failed"
        for p in external for port in p["spec"]["outputPorts"]
    ), "Expected at least one external product with a failing contract test"
    assert any(p["registry"]["visibility"] == "restricted" for p in external), "Expected a restricted external product"

    by_id = {p["spec"]["id"]: p for p in data["products"]}
    ext_edges = [e for e in data["lineage_edges"] if e.get("external")]
    assert any(
        by_id.get(e["from"].split("/")[0], {}).get("registry", {}).get("registration") == "external"
        and by_id.get(e["to"].split("/")[0], {}).get("registry", {}).get("registration") == "native"
        for e in ext_edges
    ), "Expected an external lineage edge from an external product into a Databricks product"

    analyses = {a["id"]: a for a in data["analyses"]}
    assert "external_contract_tests" in analyses
    assert analyses["external_contract_tests"]["name"] == "External products without a passing contract test in the last 7 days"
    expected_ids = {
        p["spec"]["id"]
        for p in external
        for port in p["spec"]["outputPorts"]
        if data["contracts"][port["contractId"]]["registry"]["ci"]["status"] != "passed"
        or data["contracts"][port["contractId"]]["registry"]["ci"]["checked_at"][:10] < "2026-11-23"
    }
    assert {f["product"] for f in analyses["external_contract_tests"]["findings"]} == expected_ids


def test_use_port_rule_omits_databricks_links_for_external_platforms(data):
    import subprocess

    js = (PROTOTYPE / "app.js").read_text()
    match = re.search(r"const usePortRules = (\{[\s\S]*?\n  \});", js)
    assert match, "Missing usePortRules table in prototype/app.js"
    rules = json.loads(match.group(1))
    forbidden_terms = ("sql editor", "notebook", "genie", "power bi", "sql/editor", "notebooks", "publish/power-bi")
    assert {"databricks", "snowflake", "bigquery", "postgres", "sqlserver", "kafka"} <= rules.keys()
    for platform, rule in rules.items():
        if platform == "databricks":
            continue
        blob = json.dumps(rule).lower()
        for term in forbidden_terms:
            assert term not in blob, (platform, term)
        assert rule.get("openLabel") and rule.get("openUrl")
        assert "datacontract test --server prod" in rule.get("testCommand", "")

    fn_match = re.search(r"function buildUsePort\(port, contract, workspaceUrl\) \{[\s\S]*?\n  \}", js)
    assert fn_match, "Missing buildUsePort helper in prototype/app.js"
    script = (
        f"const usePortRules = {match.group(1)};\n"
        f"{fn_match.group(0)}\n"
        "const input = JSON.parse(require('fs').readFileSync(0, 'utf8'));\n"
        "const out = input.map(({port, contract}) => buildUsePort(port, contract, 'https://adb-bu-a.example'));\n"
        "process.stdout.write(JSON.stringify(out));\n"
    )
    ext_inputs = []
    for p in data["products"]:
        if p["registry"]["registration"] != "external":
            continue
        for port in p["spec"]["outputPorts"]:
            ext_inputs.append({
                "port": {
                    "id": port["id"],
                    "platform": extension(port, "platform"),
                    "location": extension(port, "location"),
                    "securable": extension(port, "securable"),
                },
                "contract": data["contracts"][port["contractId"]]["doc"],
            })
    proc = subprocess.run(["node", "-e", script], input=json.dumps(ext_inputs), text=True, capture_output=True, check=True)
    rendered = json.loads(proc.stdout)
    assert len(rendered) == len(ext_inputs) >= 6
    for item, src in zip(rendered, ext_inputs):
        assert item["platform"] != "databricks"
        assert len(item["links"]) == 1
        link = item["links"][0]
        parsed = urlparse(link["href"])
        assert parsed.hostname and parsed.hostname.endswith(".example"), link
        for term in forbidden_terms:
            assert term not in link["label"].lower() and term not in link["href"].lower(), (item, term)
        assert item["snippet"] and src["port"]["location"] in item["snippet"]
        assert item["testCommand"] == f"datacontract test --server prod {src['contract']['id']}.yaml"


def test_kpis_data_and_marketplace_kpis_product(data, validators):
    assert data["meta"]["user"]["role"] == "Product owner, BU A"
    kpis = data["kpis"]
    assert kpis["product_id"] == "marketplace_kpis"
    assert len(kpis["weeks"]) == 12
    expected_ids = [
        "products_listed",
        "ports_under_contract",
        "contract_tests_passing",
        "certified_products",
        "sla_met",
        "reuse",
        "searches_without_result",
        "time_to_access",
    ]
    assert [item["id"] for item in kpis["items"]] == expected_ids
    bu_ids = {bu["id"] for bu in data["bus"]}
    for item in kpis["items"]:
        assert item.get("name") and item.get("definition") and item.get("source")
        assert len(item["group_series"]) == 12
        assert set(item["by_bu"].keys()) == bu_ids
        for oid, series in item["by_bu"].items():
            assert len(series) == 12, (item["id"], oid)
    by_id = {item["id"]: item for item in kpis["items"]}
    assert by_id["time_to_access"].get("note") == "Needs the access management system data. Sample values."

    products = data["products"]
    contracts = data["contracts"]
    active = [p for p in products if p["spec"]["status"] == "active"]
    # Exact agreement with products and contracts
    assert by_id["products_listed"]["group_series"][-1] == len(products)
    for oid in bu_ids:
        assert by_id["products_listed"]["by_bu"][oid][-1] == sum(1 for p in products if p["spec"]["tenant"] == oid)

    expected_cert = round(100.0 * sum(1 for p in active if p["registry"]["certification"] != "none") / len(active), 1)
    assert by_id["certified_products"]["group_series"][-1] == expected_cert
    for oid in bu_ids:
        bu_active = [p for p in active if p["spec"]["tenant"] == oid]
        assert by_id["certified_products"]["by_bu"][oid][-1] == round(100.0 * sum(1 for p in bu_active if p["registry"]["certification"] != "none") / len(bu_active), 1)

    total_ports = sum(len(p["spec"]["outputPorts"]) for p in products)
    valid_ports = sum(1 for p in products for port in p["spec"]["outputPorts"] if port["contractId"] in contracts)
    assert by_id["ports_under_contract"]["group_series"][-1] == round(100.0 * valid_ports / total_ports, 1)
    for oid in bu_ids:
        bu_ports = [port for p in products if p["spec"]["tenant"] == oid for port in p["spec"]["outputPorts"]]
        assert by_id["ports_under_contract"]["by_bu"][oid][-1] == round(100.0 * sum(1 for port in bu_ports if port["contractId"] in contracts) / len(bu_ports), 1)

    # Marketplace KPIs product and ODCS 3.2.0 metric view contract
    mk = next(p for p in products if p["spec"]["id"] == "marketplace_kpis")
    assert mk["spec"]["name"] == "Marketplace KPIs"
    assert mk["spec"]["domain"].startswith("E")
    assert mk["spec"]["team"]["name"] == "group_data_office"
    assert mk["registry"]["publication"] == "global"
    ports = {port["id"]: port for port in mk["spec"]["outputPorts"]}
    assert {"marketplace_kpis", "kpi_history"} <= ports.keys()
    assert extension(ports["marketplace_kpis"], "portKind") == "metric_view"
    assert extension(ports["kpi_history"], "portKind") == "table"
    mv_doc = contracts[ports["marketplace_kpis"]["contractId"]]["doc"]
    assert mv_doc["apiVersion"] == "v3.2.0"
    assert next(validators["odcs-json-schema-v3.2.0"].iter_errors(mv_doc), None) is None
    props = [prop for schema in mv_doc["schema"] for prop in schema["properties"]]
    measures = [prop["name"] for prop in props if prop.get("semanticType") == "measure"]
    dimensions = [prop["name"] for prop in props if prop.get("semanticType") == "dimension"]
    assert len(measures) == 8 and set(measures) == set(expected_ids)
    assert {"week", "bu", "region", "domain"} <= set(dimensions)


def test_owned_products_run_as_and_weekly_usage(data):
    user_groups = set(data["meta"]["user"]["groups"])
    owned = [p for p in data["products"] if p["spec"]["team"]["name"] in user_groups]
    assert len(owned) == 3
    for product in owned:
        run_as = extension(product["spec"], "runAs")
        assert isinstance(run_as, str) and run_as.startswith("sp_"), product["spec"]["id"]
    for product in data["products"]:
        assert extension(product["spec"], "runAs"), product["spec"]["id"]
        if product["spec"]["status"] == "active":
            use = product["registry"]["use"]
            assert isinstance(use.get("weekly_queries"), list) and len(use["weekly_queries"]) == 12, product["spec"]["id"]
            assert all(isinstance(v, int) and v >= 0 for v in use["weekly_queries"]), product["spec"]["id"]
            assert isinstance(use.get("requests_30d"), int) and use["requests_30d"] >= 0, product["spec"]["id"]


def test_group_tower_night_set_and_render_group():
    css = (PROTOTYPE / "styles.css").read_text(encoding="utf-8")
    css_no_comments = re.sub(r"/\*[\s\S]*?\*/", "", css)
    expected_tokens = {
        "--tower-ground": "#08262b",
        "--tower-panel": "#0e3b43",
        "--tower-rule": "#1f4d55",
        "--tower-ink": "#e6efee",
        "--tower-secondary": "#9fb7b4",
    }
    for token, value in expected_tokens.items():
        assert re.search(rf"{re.escape(token)}\s*:\s*{re.escape(value)}\b", css_no_comments, re.I), (token, value)

    # Walk top-level and @media-nested rules; every rule using --tower-* must belong solely to .group-view
    def iter_rules(text):
        i, n = 0, len(text)
        while i < n:
            while i < n and text[i].isspace():
                i += 1
            if i >= n:
                break
            brace = text.find("{", i)
            if brace == -1:
                break
            header = text[i:brace].strip()
            depth, j = 1, brace + 1
            while j < n and depth > 0:
                if text[j] == "{":
                    depth += 1
                elif text[j] == "}":
                    depth -= 1
                j += 1
            body = text[brace + 1 : j - 1]
            if header.startswith("@"):
                yield from iter_rules(body)
            else:
                yield header, body
            i = j

    def split_selectors(selector_list):
        parts, buf, depth = [], [], 0
        for ch in selector_list:
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth = max(0, depth - 1)
            if ch == "," and depth == 0:
                part = "".join(buf).strip()
                if part:
                    parts.append(part)
                buf = []
            else:
                buf.append(ch)
        part = "".join(buf).strip()
        if part:
            parts.append(part)
        return parts

    tower_rules = 0
    for selector_list, body in iter_rules(css_no_comments):
        selectors = split_selectors(selector_list)
        if "--tower-" in body:
            tower_rules += 1
            for sel in selectors:
                assert ".group-view" in sel, f"Night-set token leaked outside Group view selector: {sel}"
        if any(".group-view" in sel for sel in selectors):
            for shadow in re.findall(r"box-shadow\s*:\s*([^;]+)", body, re.I):
                assert all(re.search(r"\.is-(?:row-|col-)?selected\b", sel) for sel in selectors), (
                    f"Only selected Group plates and keylines may use rings: {selector_list}"
                )
                if shadow.strip() != "var(--lit-ring)":
                    for layer in shadow.split(","):
                        assert layer.strip().startswith("inset "), f"Depth shadow forbidden on Group view: {shadow}"
                        lengths = re.findall(r"-?\d+(?:\.\d+)?(?:px)?", layer.split("var(")[0])
                        assert len(lengths) in (3, 4) and float(lengths[2].removesuffix("px")) == 0, shadow
            assert "gradient(" not in body.lower(), f"Gradient forbidden on Group view: {selector_list}"
    assert tower_rules >= 10

    js = (PROTOTYPE / "app.js").read_text(encoding="utf-8")
    fn_match = re.search(r"function renderGroup\(\) \{[\s\S]*?\n  \}", js)
    assert fn_match, "Missing renderGroup in prototype/app.js"
    body = fn_match.group(0)
    assert 'id="group-matrix"' in body
    assert 'id="registry-figures"' in body
    assert "data-matrix-hall" in body
    assert "data-matrix-bu" in body

    design_md = (ROOT / "docs" / "design.md").read_text(encoding="utf-8")
    full_design = re.search(r"^Full:\s*(\S+)", design_md, re.M)
    if full_design:
        design_md = (ROOT / full_design[1]).read_text(encoding="utf-8")
    assert "### Night set" in design_md
    assert "The Tower Rule" in design_md
    for token in expected_tokens:
        assert token.lstrip("-") in design_md


def test_consumers_entries_ports_and_planted_scenarios(data):
    consumers = data["consumers"]
    assert len(consumers) == 8
    products = {p["spec"]["id"]: p for p in data["products"]}
    ports_by_key = {
        (p["spec"]["id"], port["id"]): port
        for p in data["products"]
        for port in p["spec"]["outputPorts"]
    }
    valid_kinds = {"application", "API", "agent", "report", "partner feed", "stream"}
    valid_outputs = {"internal", "other_region", "outside_group"}
    valid_statuses = {"active", "proposed"}
    valid_platforms = {"databricks", "snowflake", "bigquery", "postgres", "sqlserver", "kafka"}
    required_fields = {
        "id", "name", "kind", "owner_group", "bu", "service_principal",
        "purpose", "reads", "output_to", "review_date", "status", "platform",
    }
    seen_ids = set()
    for consumer in consumers:
        assert required_fields <= consumer.keys(), consumer
        assert consumer["id"] not in seen_ids
        seen_ids.add(consumer["id"])
        assert consumer["kind"] in valid_kinds, consumer["id"]
        assert consumer["output_to"] in valid_outputs, consumer["id"]
        assert consumer["status"] in valid_statuses, consumer["id"]
        assert consumer["platform"] in valid_platforms, consumer["id"]
        assert isinstance(consumer["service_principal"], str) and consumer["service_principal"].strip(), consumer["id"]
        assert isinstance(consumer["owner_group"], str) and consumer["owner_group"].strip(), consumer["id"]
        assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", consumer["review_date"]), consumer["id"]
        assert consumer["reads"], consumer["id"]
        for read in consumer["reads"]:
            key = (read["product"], read["port"])
            assert key in ports_by_key, f"Consumer {consumer['id']} reads missing port {key}"
            port = ports_by_key[key]
            assert read["contract_version"] == data["contracts"][port["contractId"]]["doc"]["version"], consumer["id"]

    # Planted sample consumers required by Task 14.
    assert any(c["kind"] == "API" and c["platform"] == "databricks" and any(r["product"] == "motor_claims_notification" for r in c["reads"]) for c in consumers)
    assert any(c["kind"] == "agent" and any(r["product"] == "motor_claims_notification" and r["port"] == "claims_assistant" for r in c["reads"]) for c in consumers)
    assert any(
        c["kind"] == "partner feed"
        and c["output_to"] == "outside_group"
        and all(extension(ports_by_key[(r["product"], r["port"])], "outboundAllowed") is True for r in c["reads"])
        for c in consumers
    )
    assert any(c["platform"] != "databricks" and any(r["product"] == "claims_payments_ledger" for r in c["reads"]) for c in consumers)
    assert any(c["status"] == "proposed" for c in consumers)
    disallowed = [
        c for c in consumers
        if c["output_to"] == "outside_group"
        and any(extension(ports_by_key[(r["product"], r["port"])], "outboundAllowed") is False for r in c["reads"])
    ]
    assert len(disallowed) == 1 and disallowed[0]["id"] == "broker_claims_export_feed"
    assert any(c["reads"] and c["review_date"] <= "2026-12-30" and any(r["product"] == "motor_claims_notification" for r in c["reads"]) for c in consumers)
    assert products["motor_claims_notification"]["spec"]["id"] == "motor_claims_notification"


def test_ports_have_outbound_allowed_and_confidential_default(data):
    cls_rank = {"public": 0, "internal": 1, "confidential": 2, "restricted": 3}
    for product in data["products"]:
        for port in product["spec"]["outputPorts"]:
            flag = extension(port, "outboundAllowed")
            assert isinstance(flag, bool), f"{product['spec']['id']}/{port['id']} missing boolean outboundAllowed"
            doc = data["contracts"][port["contractId"]]["doc"]
            highest = max(
                (prop["classification"] for schema in doc["schema"] for prop in schema["properties"]),
                key=lambda c: cls_rank.get(c, 1),
            )
            if highest in {"confidential", "restricted"}:
                assert flag is False, f"Confidential/restricted port {product['spec']['id']}/{port['id']} must default outboundAllowed to False"


def test_consumer_service_lineage_and_governance_analyses(data):
    nodes = {n["id"]: n for n in data["lineage_nodes"]}
    edges = data["lineage_edges"]
    active_consumers = [c for c in data["consumers"] if c["status"] == "active"]
    assert len(active_consumers) == 7
    for consumer in active_consumers:
        node = nodes.get(consumer["id"])
        assert node is not None and node["kind"] == "service", consumer["id"]
        assert node.get("consumer_kind") == consumer["kind"]
        for read in consumer["reads"]:
            src = f"{read['product']}/{read['port']}"
            assert any(e["from"] == src and e["to"] == consumer["id"] and e["declared"] and e["observed"] for e in edges), (consumer["id"], src)

    analyses_by_name = {a["name"]: a for a in data["analyses"]}
    unreg = analyses_by_name["Service principals reading a product without a consumer entry"]
    assert len(unreg["findings"]) == 1
    assert unreg["findings"][0]["product"] == "policy_master"
    assert unreg["findings"][0]["service_principal"] == "sp_legacy_claims_sync"
    assert "sp_legacy_claims_sync" in unreg["findings"][0]["summary"]

    outbound = analyses_by_name["Consumers sending data outside the group from a port that does not allow it"]
    assert len(outbound["findings"]) == 1
    assert outbound["findings"][0]["product"] == "motor_claims_notification"
    assert outbound["findings"][0]["consumer"] == "broker_claims_export_feed"
    assert "Broker claims export feed" in outbound["findings"][0]["summary"]


def test_task14_section4_review_fixes(data):
    ledger = next(p for p in data["products"] if p["spec"]["id"] == "claims_payments_ledger")
    assert ledger["spec"]["type"] == "aggregate"
    open_reserves = next(port for port in ledger["spec"]["outputPorts"] if port["id"] == "open_reserves")
    assert open_reserves["type"] == "views"
    assert extension(open_reserves, "portKind") == "view"
    assert extension(open_reserves, "location") == "CLAIMS_DB.PAYMENTS.V_OPEN_RESERVES"
    contract_doc = data["contracts"][open_reserves["contractId"]]["doc"]
    assert contract_doc["schema"][0]["name"] == "V_OPEN_RESERVES"
    assert contract_doc["schema"][0]["physicalType"] == "view"
    assert contract_doc["schema"][0]["physicalName"] == "CLAIMS_DB.PAYMENTS.V_OPEN_RESERVES"

    html = (PROTOTYPE / "index.html").read_text()
    js = (PROTOTYPE / "app.js").read_text()
    assert 'id="i-view"' in html
    assert 'view: {label: "View", group: "views", icon: "view"}' in js
    assert 'p.type === "sourceAligned" ? "No input product declared. Source-aligned ports begin at the source system." : "No input product declared."' in js
    assert '"As the owner of Motor claims notification, I want to update its limitations after the daily refresh moved from 06:00 to 05:00 UTC, so that consumers plan with the right time."' in js
    assert "As a producer in BU A" not in js
    assert '"lead": "Consumers.", "text": "Services that read a product are registered as consumer entries in Git, with their owner, purpose and where their output goes. The Use tab lists them."' in js




