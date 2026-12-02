# Data Product Marketplace for Unity Catalog

A Databricks-native marketplace for ODPS data products and ODCS contracts, with local and global marketplaces and a registry.

![Each business unit runs a local marketplace, global domains offer the group's harmonized products, and a registry lists every product, all on Unity Catalog and Git](docs/img/readme-vision.png)

Status: reference implementation with invented data. Products, business units, groups, contracts, usage figures and request outcomes are fictional. The browser demonstrates the workflows; access requests, Git changes, quality results and Genie answers are simulated. The FastAPI server provides identity and per-user state, with an optional Lakebase backend.

Local marketplaces show a business unit's products alongside the global offering. Global domain products combine contributions from several business units or come from a domain team. A registry lists products, their ports and contracts, ownership, quality and lineage. Unity Catalog and Git remain the records for the production design described in [architecture](docs/architecture.md).

![One data product with four output ports, each with its own ODCS contract, the products it is built from and the groups that read it](docs/img/readme-anatomy.png)

Each output port of a product has its own ODCS contract, quality results and access request: a table, a metric view for KPIs, a model or agent, a volume of files. Products built on Snowflake, BigQuery, PostgreSQL, SQL Server or Kafka join with the same ODPS spec and contracts; CI tests each contract against its platform with the open-source [Data Contract CLI](https://github.com/datacontract/datacontract-cli), and requests go to the access management system.

![Find, check, request and change a product; each step ends in Unity Catalog, Git or the access management system](docs/img/readme-journey.png)

The app has two personas. A product owner starts on My products, with the failed tests, breaches and reviews that need them first, and finds, requests and changes products from there. The group data office starts on Marketplace KPIs and the Group view, which lays out every business unit against every domain hall.

![Marketplace hall plan](docs/img/desktop-viewport.png)

The sample has 10 general domains and 30 capabilities in five families. Domain products occupy aisle 00; the flagship claims product keeps stand `C1·03·01`.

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

## Tests

With cached Python dependencies and an installed Playwright and Chromium:

```bash
uvx --offline --with jsonschema --with fastapi --with httpx pytest -q
node tests/browser_smoke.cjs
```

The smoke test writes every capture under `tests/artifacts/`, selects images for `docs/img/`, and records their hashes and build provenance. It checks file and HTTP origins, keyboard interactions, mobile layouts, request and editor flows, and external requests. `PLAYWRIGHT_MODULE` and `PROTOTYPE_BROWSER` can point at local installations. Downloads are not part of the smoke test.

The [capability map](docs/capabilities.md) separates the reference views from production integrations. [Build plan](docs/build-plan.md), [design](docs/design.md) and [prototype conventions](prototype/README.md) describe how to extend it.

## Licence

The code uses the [Databricks License](LICENSE), whose permitted use is connected to Databricks Services. Font and schema licences are listed in [third-party notices](THIRD_PARTY_NOTICES.md).
