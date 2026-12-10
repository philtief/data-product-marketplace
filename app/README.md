# Data Marketplace app server

The FastAPI server serves the prototype from `static/` and persists per-user app state (`mkt.*` keys: watches, stars, drafts, saved views, request log). It uses Lakebase Postgres when the `state-store` resource is attached (`MKT_POSTGRES_ENDPOINT` and `PGHOST`), or memory for local runs and tests.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/mcp` (`/mcp/`) | Stateless Streamable HTTP MCP endpoint exposing 16 tools (12 reads, `get_write_status`, 3 human-gated writes), with server instructions and `Accept` header normalization for Unity Gateway HTTP proxies. |
| `GET` | `/api/context-pack/{product_id}/{port_id}` | Returns the output port's context pack as compact JSON, with `Cache-Control: no-store`. |
| `GET` | `/api/agent-writes` | Returns visible approved writes and the caller's own pending/rejected writes, with `can_hide` and `owner_triage` flags. |
| `POST` | `/api/agent-writes/{write_id}/approve` | Approves a pending write created on behalf of the caller (only `on_behalf_of` may decide). |
| `POST` | `/api/agent-writes/{write_id}/reject` | Rejects a pending write created on behalf of the caller. |
| `POST` | `/api/agent-writes/{write_id}/hide` | Hides an approved feedback item (permitted for the named caller or product owner). |
| `GET` | `/api/agent-audit` | Queries durable append-only audit logs (`marketplace.agent_audit` in Lakebase Postgres, or memory locally) for MCP tool calls, write decisions and state deletions. Supports `from`, `to`, `tool`, `action_type`, `product_id`, `outcome`, `limit` (1..10,000), `cursor`, `format=json\|csv`, `download=1`, plus `scope=all` / `caller` for authenticated Data Office members (`MKT_DATA_OFFICE_GROUPS`). |
| `GET` | `/api/health` | Returns `{"status": "ok", "store": "<lakebase\|memory>"}`. Open for platform health checks. |
| `GET` | `/api/me` | Returns `{"id", "display_name", "source"}` for the signed-in user. Calls Databricks `current_user.me()` on behalf of the user when `X-Forwarded-Access-Token` is present; falls back to header identity otherwise. |
| `GET` | `/api/state` | Returns `{"store", "items"}` for the signed-in user. Returns `503` if the backing store fails so the browser can continue with local storage. |
| `PUT` | `/api/state/{key}` | Stores `{"value": "..."}` under `key`. Keys must start with `mkt.` and have at most 200 characters (`400` otherwise). Each user is capped at 200 keys and 256 KiB UTF-8 per value (`413` on excess). |
| `DELETE` | `/api/state/{key}` | Deletes a single key for the signed-in user. |
| `DELETE` | `/api/state` | Deletes all state for the signed-in user and returns `{"ok": true, "deleted": <count>}`. |

## Identity headers

- `X-Forwarded-User` is the primary stable user identifier set by the Databricks Apps proxy.
- `X-Forwarded-Email` is the fallback when `X-Forwarded-User` is absent.
- `X-Forwarded-Access-Token` is forwarded to `WorkspaceClient(..., auth_type="pat").current_user.me()` on `GET /api/me` (app scope `iam.current-user:read`).
- When either `DATABRICKS_APP_NAME` or `DATABRICKS_APP_PORT` is set and both identity headers are absent, every `/api/state` route (and `/api/me` without an OBO token) returns `401`.
- Local runs without either environment variable use `local.user@example.com` for requests without identity headers.

## Storage and browser sync

Every SQL statement on `marketplace.app_state` filters explicitly by `user_id = %s` in addition to forced Postgres row-level security (`current_setting('mkt.user', true)`). Connections use a small `psycopg_pool.ConnectionPool` (`min_size=0`, `max_size=4`) with a lock around one-time schema setup and OAuth token refresh.

Browser sync (`web/state-sync.js`) treats the server as authoritative on load, removing local-only `mkt.*` keys so deletions stay deleted. It tracks the signed-in user under `mkt.__user` to clear previous users' local keys on switch and applies a 3-second timeout with asynchronous catch-up sync. Writes above 60 KiB omit `keepalive`; failures appear in `.mkt-state-store`.

## Deployment

Select an authenticated CLI profile with `PROFILE=my-profile ./deploy.sh`. The script defaults to `DEFAULT` when the variable is omitted. If `EXPECTED_HOST` is set, the script checks that the profile targets that exact host before deploying. It creates the app with `iam.current-user:read` and attaches the bundle's Lakebase database as `state-store`.

The bundle uses the `dev` target and a Lakebase endpoint that suspends after five idle minutes. Review the project, app permissions and resource grants in your workspace before deployment.

Override `APP_NAME` for another app and `STATIC_DIR` for another public prototype directory. With `STATE_STORE=none`, the script removes the state resource reference, deploys a separate `<app-name>-stateless` bundle without Lakebase resources, and uses the server's memory store. This leaves the default bundle's state project under its existing ownership. Memory state is lost when the server restarts.

## Registry mode

Set `MKT_DATA_SOURCE=registry`, `MKT_REGISTRY_SCHEMA` and `WAREHOUSE_ID` when deploying:

```bash
PROFILE=my-profile EXPECTED_HOST=https://workspace.example \
APP_NAME=dpm-e2e STATE_STORE=none \
MKT_DATA_SOURCE=registry MKT_REGISTRY_SCHEMA=dpm_e2e.registry \
WAREHOUSE_ID=your-warehouse STATIC_DIR=/path/to/public-tree/prototype ./deploy.sh
```

The script configures the app's `sql` user scope and `sql-warehouse` resource with `CAN_USE`, including when updating an existing app. The runtime receives `DATABRICKS_WAREHOUSE_ID` through that resource. The signed-in user needs access to the warehouse and registry tables. The built app is scanned before deployment.

`GET /data.js` supplies products, ports, contracts, repositories, CI and contract-test results from the registry. Usage, stars, KPI history and other display metadata remain sample data. `GET /api/registry/status` reports the mode, schema, table counts and refresh timestamps. Queries use the forwarded user token; failed registry queries return `503`. The app caches snapshots per user for 60 seconds and sends `Cache-Control: no-store` on these responses.

## For agents: MCP

`/mcp` (and `/mcp/`) serves stateless Streamable HTTP through the official Python MCP SDK, pinned to `mcp==2.3.0`. On `initialize`, the server returns `instructions` telling agents to inspect published contracts (`search_products`, `get_context_pack`) before querying SQL. An outermost ASGI middleware accepts `/mcp/` trailing slashes and normalizes `Accept` headers for Unity Gateway HTTP proxies.

It exposes 16 tools (twelve reads, one status lookup and three human-gated writes):

| Tool | Kind | Arguments | Returns / behaviour |
| --- | --- | --- | --- |
| `search_products` | Read | `query`, optional `domain`, `business_unit`, `platform`, `limit` | Matching visible product metadata (`limit` defaults to 20, 1 to 100). |
| `search_columns` | Read | `query`, optional `domain`, `business_unit`, `semantic_type`, `classification`, `limit` | Matching visible output port columns by name, business name, synonyms, formula, description or glossary term. |
| `get_product` | Read | `product_id` | The published spec and registry metadata. |
| `get_port_contract` | Read | `product_id`, `port_id` | That output port's contract and latest registry results. |
| `get_context_pack` | Read | `product_id`, `port_id` | Compact 16 KiB context pack (schema, formulas, quality, SLA, sample query, sources). |
| `get_graph` | Read | `product_id`, optional `depth` | Visible product and service nodes with lineage edges (`depth` 0 to 5, default 1). |
| `get_quality` | Read | `product_id` | Output port quality rules, latest results, SLA properties and product health. |
| `get_access_path` | Read | `product_id`, `port_id` | Request mode, destination, contract version, location and required requester fields. |
| `list_domains` | Read | None | The published domain taxonomy. |
| `list_terms` | Read | Optional `query` | Authoritative term links from visible products and output contracts. |
| `get_term_context` | Read | `term_query`, optional `limit` | Reverse lookup from glossary term ID, name or URL to all visible bound products, ports, columns, formulas and quality status (within 16 KiB). |
| `root_cause_analysis` | Read | `product_id`, optional `port_id`, `max_depth` | Upstream lineage, contract failures, SLA breaches, BU part conformance and approved data issues, masking invisible upstream products (within 16 KiB). |
| `get_write_status` | Read | `write_id` | Status and details of a write proposed on behalf of the signed-in caller. |
| `post_feedback` | Write (gated) | `product_id`, `kind` (`feedback`, `usage_note`, `question`), `message`, optional `port_id`, `client_name` | Creates a `pending` note for the signed-in person to approve in My tasks (`#/tasks`). |
| `report_data_issue` | Write (gated) | `product_id`, `port_id`, `summary`, optional `rule_id`, `sample_evidence`, `client_name` | Creates a `pending` port issue for owner triage. Rejects email addresses and credentials in `sample_evidence`. |
| `register_agent_consumer` | Write (gated) | `product_id`, `port_id`, `consumer_name`, `purpose`, optional `service_principal`, `output_description`, `client_name` | Proposes recording an external agent as a consumer on the port's Use tab. Grants no data access. |

### Governance, human-in-the-loop writes and Unity Gateway

- **No separate agent registry.** Every MCP call runs on behalf of the signed-in caller (`X-Forwarded-User` for authorization, `X-Forwarded-Email` for display attribution in `on_behalf_of_label`, optional `client_name` in `source_client`).
- **Human approval gate.** All write tools only insert a `pending` row into `marketplace.agent_writes` (Lakebase Postgres with `SELECT ... FOR UPDATE` row locking, or memory locally). Only the named `on_behalf_of` person may approve or reject in My tasks (`#/tasks`). Product owners can triage approved issues and hide approved feedback.
- **Rate limits.** Per-caller defaults are 60 calls/minute (`MKT_AGENT_RPM`) and 50 writes/day (`MKT_AGENT_WRITES_PER_DAY`).
- **Unity Gateway MCP Service (Genie One / AI Playground).** Register `/mcp` behind a Unity Catalog HTTP connection and a Unity Gateway MCP Service (`<catalog>.<schema>.marketplace_mcp`). When using a shared M2M connection, set `include_tool_selectors` to the twelve read-only tools so Unity Gateway blocks write tools (`-32003`); use direct OBO or U2M per-user auth when write approvals are needed.

Tools never execute arbitrary SQL, send access requests or grant privileges. Product descriptions remain data fields; they never become tool descriptions or executable instructions. Unknown products, output ports and contracts return tool errors; searches with no matches return empty lists.

Registry tools and the REST context-pack route use the same builder as `/data.js`. Each call reads with its caller's `X-Forwarded-Access-Token`, including the existing 60-second cache per token. Missing tokens and registry failures remain errors. Seed mode reads the same sample `data.js` served to the browser. The transport is stateless, so a connection cannot carry another caller's registry snapshot. In Databricks Apps, callers need OAuth and CAN USE on the app; the app trusts the identity and token headers supplied by the Apps proxy. Missing identity headers fail closed. Local runs use the existing local identity.

`build_context_pack(data, product_id, port_id)` and the prototype's `window.MKT_CONTEXT_PACK(data, productId, portId)` produce the same JSON. A pack includes product and port identity, purpose, usage, limitations, schema, relationships, authoritative definitions, quality rules and latest results, SLA state, terms of use, access requirements, a sample query and the spec and contract's repository, path and commit. Context blocks are retained at product, output-port, contract, schema and property levels. SQL samples use documented columns and the published location; metric views use `MEASURE`. Non-SQL ports return `sample_query: null` unless their contract supplies a sample. Contract samples can use a `sampleQuery` custom property or a verified statement's `sql` custom property.

Packs fit within 16 KiB of compact UTF-8 JSON, including the MCP text result and the REST response body. When needed, the builder shortens column descriptions to 160 characters, then removes their remaining text, then omits optional columns from the end of the schema. Required fields and primary keys remain. `truncated` reports the number of descriptions shortened and optional columns omitted. Identity, access, quality, context and source metadata remain whole. If those fields still exceed the budget, the tool returns an error and REST returns `413`.

Every tool call, including an unknown tool or invalid arguments, writes one JSON line to stdout with UTC time, caller, tool name, SHA-256 argument hash, result count and duration in milliseconds. The audit contains no raw arguments or tokens. The process also keeps the last 500 entries in memory; `/api/agent-audit` filters them by the caller's stable identity, with the existing email fallback. This buffer resets when the process restarts.

After starting the local server, a Python client can read a pack:

```python
import asyncio

from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client


async def main():
    async with streamable_http_client("http://127.0.0.1:8000/mcp") as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            result = await session.call_tool(
                "get_context_pack",
                arguments={"product_id": "motor_claims_notification", "port_id": "notifications"},
            )
            print(result.structured_content)


asyncio.run(main())
```

On Ports and contracts, each port's **For agents** section shows a readable summary, the MCP tool names and a keyboard-accessible JSON disclosure. The `/mcp` endpoint is available when the prototype runs through this app server.

## Tests

Run the offline test suite from `app/`:

```bash
uvx --offline --with fastapi --with httpx --with pydantic --with databricks-sdk --with 'mcp==2.3.0' pytest -q tests/
```
