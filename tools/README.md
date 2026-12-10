# Contract, Registry & Ecosystem Tools

Standalone, deterministic CLI tools for federated ODPS 1.1.0 (`odps.yaml`) and ODCS 3.2.0 (`contracts/*.odcs.yaml`) data product repositories, `group_registry` rollups, alerting, GitHub PR automation, and OpenLineage translation. Git stays the sole source of truth for contracts; the web app never writes back to Unity Catalog.

## 1. Unity Catalog & Genie Ontology Compiler (`compile_uc_semantics.py`)

Post-merge compiler translating merged contracts (with inherited governance/SLA defaults resolved) into Unity Catalog comments & governed tags, UC Metric View v1.1 YAML specs (`--emit-metric-views`, drift check `--metric-view-dir`), and a Genie Ontology context bundle (`--emit-ontology`). See [`workflows/compile-uc-semantics.yml`](workflows/compile-uc-semantics.yml).

```bash
python tools/compile_uc_semantics.py --repo-root /path/to/bu-data-products --dry-run
```

## 2. Contract Inheritance & Policy-as-Code Tier Linter (`policy_linter.py`)

Resolves governance/SLA/terms inheritance across **Domain (`domain-defaults.yaml`) → Product (`contractDefaults`) → Port ODCS** (never inheriting physical schema columns or port-specific SQL quality rules) and lints active products against declarative Bronze / Silver / Gold rules ([`policies.example.yaml`](policies.example.yaml)).

```bash
python tools/policy_linter.py --repo-root /path/to/bu-data-products --policies tools/policies.example.yaml
```

## 3. Live Lineage Rollup & Drift Detection (`rollup_lineage.py`)

Rolls up `system.access.table_lineage` & `column_lineage` (1–395d) onto registered ports, flags drift (`aligned`, `observed_not_declared`, `declared_not_seen_90d`), and maintains the `is_account_group_member`-masked view `v_lineage_edges`.

```bash
python tools/rollup_lineage.py --registry-schema group_registry --window-days 90 --dry-run
```

## 4. Live Observability Rollup (`rollup_observability.py`)

Computes live weekly snapshots for `group_registry` (`product_usage_weekly` strictly BU/group-aggregated with zero person-level identifiers, `product_cost_weekly`, `uc_dq_monitoring` from `system.data_quality_monitoring.table_results`, and `kpi_weekly` with configurable targets). Enable in the Databricks App with `MKT_DATA_SOURCE=registry` and `MKT_REGISTRY_ROLLUPS=1`.

```bash
python tools/rollup_observability.py --registry-schema group_registry --dry-run
```

## 5. Contract Quality Thresholds & Dimensional Breakdown (`contract_thresholds.py`)

Evaluates ODCS quality rules with optional `maxFailedRows` / `maxFailedPercent` thresholds (`passed`, `passed_within_threshold`, `failed`) and optional `GROUP BY <dimensionColumn>` aggregate breakdowns (strictly rejecting raw failing rows / PII).

## 6. Downstream Lineage Alert Fan-Out (`notify_alerts.py`)

Walks 1–2 hops downstream from critical DQ failures, SLA breaches, and incidents, preserves visibility masking, deduplicates alerts (immediate for critical breaches, max 1 digest/day for routine watches), and signs Slack / Teams / Generic webhooks with HMAC-SHA256 (`X-Marketplace-Signature`).

## 7. GitHub Draft PR Helper (`github_pr.py`)

Creates Draft PRs strictly on `mkt/` branches against allowlisted repositories (zero pushes to `main`); invoked by `POST /api/prs/propose` and by human approval of the MCP `propose_contract_pr` tool in `My tasks`.

## 8. OpenLineage-to-Unity-Catalog Adapter (`openlineage_to_uc.py`)

Stateless translator turning OpenLineage `RunEvent` JSON (including `columnLineage` facets from dbt, Airflow, Flink, or Spark) into Unity Catalog GA `/api/2.0/lineage-tracking/external-metadata` and `/external-lineage` payloads.

```bash
python tools/openlineage_to_uc.py --event run_event.json --dry-run
```
