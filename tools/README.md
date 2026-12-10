# Unity Catalog & Genie Ontology Compiler (`compile_uc_semantics.py`)

Unidirectional, deterministic post-merge compiler that translates validated ODPS 1.1.0 (`odps.yaml`) and ODCS 3.2.0 (`contracts/*.odcs.yaml`) files from Git into:

1. **Unity Catalog comments & governed tags** (`COMMENT ON TABLE/VIEW`, `ALTER TABLE ... ALTER COLUMN ... COMMENT`, `SET TAGS` for product identity, domain, owner, BU, contract version, classification, glossary terms, and optional `system.certification_status`).
2. **Unity Catalog Metric View v1.1 YAML specs** (`--emit-metric-views`) derived from ODCS `metric_view` output ports, plus drift verification (`--metric-view-dir`) ensuring checked-in Metric Views match contract `measure` and `dimension` expressions.
3. **Genie Ontology context bundle** (`--emit-ontology`) aggregating products, tables, columns, synonyms, glossary terms, relationships, and metric definitions with Git commit provenance.

Git stays the sole source of truth: the web app never writes back to Unity Catalog. External platforms (Snowflake, BigQuery, PostgreSQL, SQL Server, Kafka) and non-SQL ports (volumes, models, functions) are skipped cleanly with explicit reasons.

## Quick start

```bash
# Dry-run SQL plan against any BU or Group data product repository
python tools/compile_uc_semantics.py \
  --repo-root /path/to/bu-data-products \
  --dry-run

# Incremental post-merge apply on Databricks SQL Warehouse
python tools/compile_uc_semantics.py \
  --repo-root . \
  --git-diff "$BASE_SHA" \
  --apply \
  --warehouse-id "$DATABRICKS_WAREHOUSE_ID" \
  --emit-metric-views build/metric-views \
  --emit-ontology build/genie-ontology.json
```

See [`workflows/compile-uc-semantics.yml`](workflows/compile-uc-semantics.yml) for a ready-to-use GitHub Actions workflow triggered on merge to `main`.
