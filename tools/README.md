# Contract & Registry Tools

Standalone, deterministic CLI tools for federated ODPS 1.1.0 (`odps.yaml`) and ODCS 3.2.0 (`contracts/*.odcs.yaml`) data product repositories and `group_registry` rollups. Git stays the sole source of truth for contracts; the web app never writes back to Unity Catalog.

## 1. Unity Catalog & Genie Ontology Compiler (`compile_uc_semantics.py`)

Post-merge compiler translating merged contracts (with inherited governance/SLA defaults resolved) into:

1. **Unity Catalog comments & governed tags** (`COMMENT ON TABLE/VIEW`, `ALTER TABLE ... ALTER COLUMN ... COMMENT`, `SET TAGS` for product identity, domain, owner, BU, contract version, classification, glossary terms, and optional `system.certification_status`).
2. **Unity Catalog Metric View v1.1 YAML specs** (`--emit-metric-views`) derived from ODCS `metric_view` output ports, plus drift verification (`--metric-view-dir`).
3. **Genie Ontology context bundle** (`--emit-ontology`) aggregating products, tables, columns, synonyms, glossary terms, relationships, inherited defaults, and metric definitions with Git commit provenance.

```bash
python tools/compile_uc_semantics.py \
  --repo-root /path/to/bu-data-products \
  --dry-run
```

See [`workflows/compile-uc-semantics.yml`](workflows/compile-uc-semantics.yml) for a GitHub Actions workflow triggered on merge to `main`.

## 2. Contract Inheritance & Policy-as-Code Tier Linter (`policy_linter.py`)

Resolves governance/SLA/terms inheritance across **Domain (`domain-defaults.yaml`) → Product (`contractDefaults`) → Port ODCS** (never inheriting physical schema columns or port-specific SQL quality rules) and lints active products against declarative Bronze / Silver / Gold certification rules ([`policies.example.yaml`](policies.example.yaml)).

```bash
python tools/policy_linter.py \
  --repo-root /path/to/bu-data-products \
  --policies tools/policies.example.yaml
```

## 3. Live Lineage Rollup & Drift Detection (`rollup_lineage.py`)

Rolls up observed Unity Catalog lineage (`system.access.table_lineage` & `system.access.column_lineage`, configurable 1–395 day window) onto registered product ports, flags drift (`aligned`, `observed_not_declared`, `declared_not_seen_90d`), and maintains the masked view `v_lineage_edges` so inaccessible local products stay masked without leaking private names or columns.

```bash
python tools/rollup_lineage.py --registry-schema group_registry --window-days 90 --dry-run
```

## 4. Live Observability Rollup (`rollup_observability.py`)

Computes live weekly snapshots for `group_registry` (`product_usage_weekly`, `product_cost_weekly`, `uc_dq_monitoring`, `kpi_weekly`):

- **Usage** aggregated strictly at BU and reader-group level from `system.access.audit` (zero person-level columns ever queried or stored), flagging `unused_90d`.
- **Cost** mapped from tagged `system.billing.usage` (`NULL` when untagged).
- **UC Data Quality Monitoring** pulled from `system.data_quality_monitoring.table_results` and displayed beside ODCS CI checks (`UC Monitor` vs `ODCS CI`).
- **Governance KPIs** with configurable target thresholds.

Enable live rollup tables in the Databricks App by setting `MKT_DATA_SOURCE=registry` and `MKT_REGISTRY_ROLLUPS=1`.

```bash
python tools/rollup_observability.py --registry-schema group_registry --dry-run
```
