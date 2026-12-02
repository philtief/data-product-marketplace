# Prototype conventions

Open `index.html` directly or serve this directory with a local HTTP server. `data.js` is one JSON assignment to `window.MKT_DATA`; `tests/gen_data.py` rebuilds it from the public seed without network access.

Products contain a schema-valid ODPS `spec` and a separate `registry` record. Contracts use `doc` and `registry`. Keep live-document fields and UI metadata separate. Standard extensions use `customProperties` with the `data-marketplace` vendor key.

Domains are halls, capabilities are aisles, and a product's domain, aisle and stand form its middle-dot code. Aisle 00 holds domain-owned products. Keep the flagship at `C1·03·01` when changing the invented data.

All browser state keys begin with `mkt.`. Watches, stars, drafts, saved views and request history stay in local storage in the static prototype. The Databricks App deployment adds `state-sync.js` for server persistence and signed-in identity. The browser role switch demonstrates visibility with fixtures.

The prototype has no external runtime dependencies. Keep fonts local and route simulated links to example hosts. Run the integrity suite and browser smoke after changes; review regenerated captures for clipping and text overflow.
