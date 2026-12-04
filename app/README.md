# Data Marketplace app server

The FastAPI server serves the prototype from `static/` and persists per-user app state (`mkt.*` keys: watches, stars, drafts, saved views, request log). It uses Lakebase Postgres when the `state-store` resource is attached (`MKT_POSTGRES_ENDPOINT` and `PGHOST`), or memory for local runs and tests.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/context-pack/{product_id}/{port_id}` | Returns the output port's context pack as compact JSON, with `Cache-Control: no-store`. |
| `GET` | `/api/agent-audit` | Returns `{"entries": [...]}` containing only the caller's MCP tool calls from the last 500 calls held by this process. |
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

`/mcp` serves Streamable HTTP through the official Python MCP SDK, pinned to `mcp==2.3.0`. It exposes nine read tools:

| Tool | Arguments | Returns |
| --- | --- | --- |
| `search_products` | `query`, optional `domain`, `business_unit`, `platform`, `limit` | Matching visible product metadata. Filters use identifiers; `limit` defaults to 20 and accepts 1 to 100. |
| `get_product` | `product_id` | The published spec and registry metadata. |
| `get_port_contract` | `product_id`, `port_id` | That output port's contract and latest registry results. |
| `get_context_pack` | `product_id`, `port_id` | The context pack described below. |
| `get_graph` | `product_id`, optional `depth` | Visible product and service nodes with lineage edges. Depth defaults to 1 and accepts 0 to 5. Port edges retain `from_port` or `to_port` beside their product endpoints. |
| `get_quality` | `product_id` | Each output port's quality rules, latest results and SLA properties, plus product health. |
| `get_access_path` | `product_id`, `port_id` | Request mode, destination, contract version, location and the information the requester must supply. |
| `list_domains` | None | The published domain taxonomy. |
| `list_terms` | Optional `query` | Authoritative term links from visible products and their output contracts. |

Tools return metadata. They cannot send requests, approve access, grant privileges or execute a supplied query. Product descriptions remain fields in the returned data; they never become tool descriptions or executable instructions. Unknown products, output ports and contracts return tool errors; searches with no matches return empty lists.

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
