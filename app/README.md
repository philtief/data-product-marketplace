# Data Marketplace app server

The FastAPI server serves the prototype from `static/` and persists per-user app state (`mkt.*` keys: watches, stars, drafts, saved views, request log). It uses Lakebase Postgres when the `state-store` resource is attached (`MKT_POSTGRES_ENDPOINT` and `PGHOST`), or memory for local runs and tests.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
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

## Tests

Run the offline test suite from `app/`:

```bash
uvx --offline --with fastapi --with httpx --with pydantic pytest -q tests/
```
