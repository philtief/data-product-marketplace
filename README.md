# Data Product Marketplace for Unity Catalog

A Databricks-native marketplace for ODPS data products and ODCS contracts, with local and global marketplaces and a registry.

![How the data product marketplace works: find a product on the hall plan, check its ODPS spec and ODCS contracts, request access, change it by pull request; Unity Catalog, Git and the access management system hold every record](docs/img/readme-journey.png)

## Screens

All screens show invented sample data: ten general domains, twelve business units (BU A to BU L) and about 700 products.

**Find a data product.** The hall plan: domains are halls, capabilities are aisles, products are stands; the directory lists every product with owner, certification and SLA.
![Find: the hall plan and the directory](tests/artifacts/desktop-viewport.png)

**A data product.** The ODPS product with its owner, certification and visibility, and its output ports: a table, a KPI metric view, a model and files, each with its own ODCS 3.2.0 contract.
![Product page with output ports](tests/artifacts/product.png)

**A product on another platform.** A Snowflake product registered with the same ODPS spec and ODCS contracts: the contract names its Snowflake server, CI tests it with the Data Contract CLI, and the request goes to the access management system.
![Snowflake product with its contract and server](tests/artifacts/external-product.png)

**The group view.** Every business unit against every domain hall, tiles lit by the number of global products, with the group's figures on one line.
![Group view](tests/artifacts/group-view.png)

**Marketplace KPIs.** Eight KPIs with definition, source and twelve weeks, split by business unit. The KPIs are a data product too, served by a metric view.
![Marketplace KPIs](tests/artifacts/gdo-kpis.png)

**My products.** The product owner's home: what needs them first, then every owned product with health, contract tests per port, readers and requests.
![My products](tests/artifacts/owner-home.png)

**Add an output port.** Owners change products in the app: the new port in the ODPS spec, its new ODCS contract, the checks, then a pull request.
![Add an output port](tests/artifacts/add-port.png)

**Global domain products built from parts.** Each business unit's part is checked against the group's part contract: conforms, due or fails.
![Parts and conformance](tests/artifacts/parts-conformance.png)

**For agents (`/mcp`).** Every output port exposes a structured context pack (purpose, limitations, schema, quality results, SLA and access path) over Streamable HTTP MCP.
![For agents context pack](tests/artifacts/for-agents.png)

**Human-in-the-loop agent approvals.** Agent-proposed feedback, data issues and consumer registrations wait for the signed-in person's approval in My tasks and never grant data access.
![Agent approvals in My tasks](tests/artifacts/agent-approvals.png)

## What it is

Status: reference implementation with invented data. Products, business units, groups, contracts, usage figures and request outcomes are fictional. The browser demonstrates the workflows; access requests, Git changes, quality results and Genie answers are simulated. The FastAPI server provides identity and per-user state, with an optional Lakebase backend.

Local marketplaces show a business unit's products alongside the global offering. Global domain products combine contributions from several business units or come from a domain team. A registry lists products, their ports and contracts, ownership, quality and lineage. Unity Catalog and Git remain the records for the production design described in [architecture](docs/architecture.md).

Each output port of a product has its own ODCS contract, quality results and access request: a table, a metric view for KPIs, a model or agent, a volume of files. Products built on Snowflake, BigQuery, PostgreSQL, SQL Server or Kafka join with the same ODPS spec and contracts; CI tests each contract against its platform with the open-source [Data Contract CLI](https://github.com/datacontract/datacontract-cli), and requests go to the access management system.

The app has two personas. A product owner starts on My products, with the failed tests, breaches and reviews that need them first, and finds, requests and changes products from there. The Data Office starts on Marketplace KPIs and the Group view, which lays out every business unit against every domain hall.

The sample has 10 general domains and 30 capabilities in five families. Domain products occupy aisle 00; the flagship claims product keeps stand `C1·03·01`.

## AI and agents: MCP, Genie Ontology and OntoBricks

Enterprises already spend years authoring ODPS data products and ODCS contracts. Instead of building a separate agent context layer from scratch, this architecture uses one Git source of truth across two complementary layers in Databricks:

```text
  Git (ODPS 1.1.0 + ODCS 3.2.0)
     ├──► CI/CD on merge ──► Unity Catalog & Genie Ontology
     │                       (tables, metric views, domains, certified tags, PK/FK, Pages)
     └──► Registry sync  ──► Marketplace /mcp ──► Unity Gateway MCP Service
                             (live CI/DQ results, cross-platform lineage, access paths, #/tasks writes)
                                         │
                                         ▼
                       Genie One · AI Playground · Coding Agents
                       (+ optional OntoBricks OWL/SHACL graph on the same contracted ports)
```

- **Native Unity Catalog and Genie Ontology.** CI/CD compiles stable contract metadata (tables, metric views, domains, certifications and keys) into Unity Catalog so Genie One reads governed semantics natively. Global data products assembled across business units bring harmonized schemas, globally unique IDs and clear domain ownership straight into Genie Ontology.
- **Live operational context via `/mcp` and Unity Gateway.** The app serves 16 stateless Streamable HTTP MCP tools at `/mcp` (and `/mcp/`, with server-level `instructions` guiding agents to read contracts before querying SQL). Register `/mcp` behind a Unity Gateway MCP Service pinned to the twelve read-only tools for shared agents in Genie One and AI Playground, or connect coding agents (Genie Code, Claude Code, Cursor) directly on behalf of the signed-in user (OBO).
- **Human-gated writes without an agent registry.** MCP is the interface: no agent cards or separate grant layer. Every call runs with the signed-in person's Unity Catalog visibility. Write tools propose changes that wait in **My tasks** (`#/tasks`) with attribution (`via <client> for <user>`), PII/credential guards on issue evidence, owner triage and hide controls, and zero data-access grants.
- **Optional knowledge graph ([OntoBricks](https://github.com/databrickslabs/ontobricks)).** When a domain needs formal OWL classes, SHACL validation or multi-hop entity traversal, OntoBricks binds directly to the same contracted output ports and runs side by side in Genie One.

| Category | MCP tools | Behaviour |
| --- | --- | --- |
| **Read (12)** | `search_products`, `search_columns`, `get_product`, `get_port_contract`, `get_context_pack`, `get_graph`, `get_quality`, `get_access_path`, `list_domains`, `list_terms`, `get_term_context`, `root_cause_analysis` | Read-only metadata, column and glossary reverse-lookup, upstream root-cause analysis, live DQ/SLA, lineage, access paths and compact 16 KiB context packs (`sample_query` supports SQL, metric views and `ai_query` models). |
| **Status (1)** | `get_write_status` | Reads the status of a write proposed on behalf of the signed-in person. |
| **Human-gated writes (3)** | `post_feedback`, `report_data_issue`, `register_agent_consumer` | Creates a `pending` row in Lakebase (`marketplace.agent_writes`). Nothing appears on a product until the named person approves in My tasks. |

See [For agents: MCP](app/README.md#for-agents-mcp) for the full tool reference, audit log, rate limits and Unity Gateway setup.

## Quick start

Serve the prototype with Python 3:

```bash
python3 -m http.server 8000 --bind 127.0.0.1 --directory prototype
```

Open <http://127.0.0.1:8000>. You can also open `prototype/index.html` directly. Fonts and sample data are local; the prototype needs no external services. Its state stays in browser storage.

Run the app server from `app/` after installing its requirements. Set `MKT_STATIC_DIR` to an absolute path to the prototype for a local run. The deployment script prepares the static files and adds the browser state sync script.

```bash
cd app
python3 -m pip install -r requirements.txt
MKT_STATIC_DIR="$(cd ../prototype && pwd)" python3 -m uvicorn app:app --host 127.0.0.1 --port 8000
```

For deployment, select your authenticated Databricks CLI profile explicitly:

```bash
cd app
PROFILE=my-profile ./deploy.sh
```

The bundle creates a Lakebase project that suspends after five idle minutes. Review the resources and permissions before deployment. `EXPECTED_HOST` optionally pins deployment to a workspace you choose. See [the server guide](app/README.md) for identity headers and storage behavior.

To show a registry instead of the sample data, deploy in registry mode: the app then reads the registry's Delta tables as the signed-in user through a SQL warehouse. The [server guide](app/README.md) lists the settings.

Agents read and interact with the same catalogue through the app's MCP endpoint, `/mcp`: 16 tools (twelve read-only tools including column search, glossary term reverse-lookup, upstream root-cause analysis and a per-port context pack, `get_write_status`, plus three human-gated writes for feedback, data issues and consumer registration that wait for the signed-in person's approval in My tasks and never grant data access). Server instructions and `/mcp/` compatibility work with Genie One via Unity Gateway MCP Services as well as direct OBO clients. See [For agents: MCP](app/README.md#for-agents-mcp).

## See it end to end

Data products live in federated Git repositories: each business unit owns its own repository, while a shared group repository holds group-level products, part-contract rules, pinned listings and reusable CI.

```text
  dpm-example-bu-a-data-products (BU A)  ──┐
                                           ├──► PRs call reusable CI & part-contracts in
  dpm-example-bu-b-data-products (BU B)  ──┘    dpm-example-group-data-products (Group hub)
                                                               │
                                         repositories.yaml + listings/ + merged commits
                                                               ▼
                                      Registry syncs Git & runs Databricks contract tests
                                                               │
                                                               ▼
                                          data-product-marketplace (this app & /mcp)
```

| Repository | Role | How it connects |
| --- | --- | --- |
| [Group data products](https://github.com/philtief/dpm-example-group-data-products) | Shared hub | Registers BU repos and unique `id_prefix` namespaces (`bu_a_`, `bu_b_`, `group_`) in `repositories.yaml`, defines `part-contracts/` and group `domains/`, pins BU products in `listings/`, and hosts `.github/workflows/contract-ci.yml` (`schema`, `lint`, `breaking`, `conformance`, `product-ids`). |
| [Business unit A](https://github.com/philtief/dpm-example-bu-a-data-products) | BU A products | Owns `products/<product_name>/` (ODPS + ODCS, `bu_a_*` IDs) and calls the group workflow on every PR: [#1: add a port](https://github.com/philtief/dpm-example-bu-a-data-products/pull/1), [#2: remove a required column](https://github.com/philtief/dpm-example-bu-a-data-products/pull/2), [#3: invalid contract](https://github.com/philtief/dpm-example-bu-a-data-products/pull/3). |
| [Business unit B](https://github.com/philtief/dpm-example-bu-b-data-products) | BU B products | Owns its own `products/<product_name>/` (ODPS + ODCS, `bu_b_*` IDs), checked by the same group workflow. |

For example, `bu_a_motor_claims_notification` in BU A implements a group part contract (`part-contracts/global_claims_notification_group-bu-a-part.odcs.yaml`), is pinned to its BU commit in `listings/bu-a-motor_claims_notification.yaml`, and contributes to `domains/claims/products/claims_notification_group`.
After a merge, a configured registry reads `repositories.yaml`, syncs the merged commits and CI results, and runs contract tests against data.
A post-merge compiler ([`tools/compile_uc_semantics.py`](tools/README.md)) also translates merged ODPS and ODCS contracts deterministically into Unity Catalog table/column comments, governed tags, UC Metric View v1.1 specs, and a Genie Ontology context bundle.
In registry mode, this app displays each contract with its CI and test results.
The registry code is outside this public repository; see [architecture](docs/architecture.md).

## Tests

With cached Python dependencies and an installed Playwright and Chromium:

```bash
uvx --offline --with jsonschema --with fastapi --with httpx --with 'mcp==2.3.0' pytest -q
node tests/browser_smoke.cjs
```

The smoke test writes every capture under `tests/artifacts/`, selects images for `docs/img/`, and records their hashes and build provenance. It checks file and HTTP origins, keyboard interactions, mobile layouts, request and editor flows, and external requests. `PLAYWRIGHT_MODULE` and `PROTOTYPE_BROWSER` can point at local installations. Downloads are not part of the smoke test.

The [capability map](docs/capabilities.md) separates the reference views from production integrations. [Build plan](docs/build-plan.md), [design](docs/design.md) and [prototype conventions](prototype/README.md) describe how to extend it.

## Licence

The code uses the [Databricks License](LICENSE), whose permitted use is connected to Databricks Services. Font and schema licences are listed in [third-party notices](THIRD_PARTY_NOTICES.md).
