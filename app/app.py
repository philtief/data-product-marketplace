"""Data Marketplace prototype as a Databricks App.

Serves the static prototype from ``static/`` and stores each user's app state
(watches, stars, drafts, saved views, request log) under ``/api/state``. In a
deployed Databricks App with a Lakebase resource the state lives in Lakebase
Postgres through a small ``psycopg_pool.ConnectionPool``, with explicit
``user_id = %s`` filters on every statement backed by forced row-level security
and a lock around one-time schema setup. Without the Lakebase resource (local
runs, tests) state lives in memory.

Identity and access:
- Users are identified by ``X-Forwarded-User`` (falling back to
  ``X-Forwarded-Email`` only when ``X-Forwarded-User`` is absent).
- Fail closed: when running in Databricks Apps (``DATABRICKS_APP_NAME`` or
  ``DATABRICKS_APP_PORT`` set) and neither header is present, every
  ``/api/state`` route (and ``/api/me`` without an OBO token) returns 401.
  Local runs keep the fixed local user ``local.user@example.com``.
- ``GET /api/me`` returns the signed-in user's id and display name, using
  on-behalf-of-user access via the Databricks SDK when
  ``X-Forwarded-Access-Token`` is present and header identity otherwise.
- Each user is capped at 200 keys and 256 KiB UTF-8 per value (413 on excess).

The prototype's catalogue data is invented.
"""
from __future__ import annotations

from collections.abc import Callable
from contextlib import asynccontextmanager, contextmanager
import os
import threading
import time
from pathlib import Path
from typing import Any, Protocol

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

STATIC = Path(os.getenv("MKT_STATIC_DIR", Path(__file__).parent / "static"))
KEY_PREFIX = "mkt."
MAX_KEY = 200
MAX_KEYS = 200
MAX_VALUE = 256 * 1024
LOCAL_USER = "local.user@example.com"


class TooManyKeysError(Exception):
    """Raised when a user tries to store more than MAX_KEYS distinct keys."""


class Store(Protocol):
    kind: str

    def items(self, user: str) -> dict[str, str]: ...
    def put(self, user: str, key: str, value: str) -> None: ...
    def delete(self, user: str, key: str) -> None: ...
    def delete_all(self, user: str) -> int: ...


class MemoryStore:
    kind = "memory"

    def __init__(self) -> None:
        self._data: dict[str, dict[str, str]] = {}
        self._lock = threading.Lock()

    def items(self, user: str) -> dict[str, str]:
        with self._lock:
            return dict(self._data.get(user, {}))

    def put(self, user: str, key: str, value: str) -> None:
        with self._lock:
            bucket = self._data.setdefault(user, {})
            if key not in bucket and len(bucket) >= MAX_KEYS:
                raise TooManyKeysError(f"At most {MAX_KEYS} keys per user")
            bucket[key] = value

    def delete(self, user: str, key: str) -> None:
        with self._lock:
            self._data.get(user, {}).pop(key, None)

    def delete_all(self, user: str) -> int:
        with self._lock:
            return len(self._data.pop(user, {}))


# Row-level security limits every statement to the signed-in user's rows as a backstop
# behind the explicit WHERE user_id = %s filters. The app's service principal owns the
# table, so FORCE makes the policy apply to the owner too.
_SCHEMA = (
    "CREATE SCHEMA IF NOT EXISTS marketplace",
    """CREATE TABLE IF NOT EXISTS marketplace.app_state (
        user_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, key))""",
    "ALTER TABLE marketplace.app_state ENABLE ROW LEVEL SECURITY",
    "ALTER TABLE marketplace.app_state FORCE ROW LEVEL SECURITY",
    """DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'marketplace'
                       AND tablename = 'app_state' AND policyname = 'own_rows') THEN
            CREATE POLICY own_rows ON marketplace.app_state
                USING (user_id = current_setting('mkt.user', true))
                WITH CHECK (user_id = current_setting('mkt.user', true));
        END IF; END $$""",
)


class LakebaseStore:
    """Lakebase Postgres through the app's postgres resource, with a pooled connection and OAuth token refresh."""

    kind = "lakebase"
    _TOKEN_TTL = 45 * 60

    def __init__(self, endpoint: str, pool: Any | None = None) -> None:
        self._endpoint = endpoint
        self._token: str | None = None
        self._token_at = 0.0
        self._token_lock = threading.Lock()
        self._pool_lock = threading.Lock()
        self._schema_lock = threading.Lock()
        self._pool = pool
        self._ready = False

    def _password(self) -> str:
        with self._token_lock:
            if self._token is None or time.monotonic() - self._token_at > self._TOKEN_TTL:
                from databricks.sdk import WorkspaceClient

                credential = WorkspaceClient().postgres.generate_database_credential(endpoint=self._endpoint)
                if not credential.token:
                    raise RuntimeError("Lakebase returned no token")
                self._token, self._token_at = credential.token, time.monotonic()
            return self._token

    def _connect_kwargs(self) -> dict[str, Any]:
        return {
            "host": os.environ["PGHOST"],
            "dbname": os.environ["PGDATABASE"],
            "user": os.environ["PGUSER"],
            "port": int(os.getenv("PGPORT", "5432")),
            "sslmode": os.getenv("PGSSLMODE", "require"),
            "password": self._password(),
            "connect_timeout": 10,
        }

    def _get_pool(self) -> Any:
        if self._pool is None:
            with self._pool_lock:
                if self._pool is None:
                    from psycopg_pool import ConnectionPool

                    self._pool = ConnectionPool(
                        kwargs=self._connect_kwargs,
                        min_size=0,
                        max_size=4,
                        max_lifetime=self._TOKEN_TTL,
                        max_idle=240,
                        timeout=10,
                        check=ConnectionPool.check_connection,
                        open=True,
                    )
        return self._pool

    def _ensure_schema(self, connection: Any) -> None:
        if self._ready:
            return
        with self._schema_lock:
            if self._ready:
                return
            with connection.cursor() as cursor:
                for statement in _SCHEMA:
                    cursor.execute(statement)
            connection.commit()
            self._ready = True

    @contextmanager
    def _connection(self):
        with self._get_pool().connection() as connection:
            self._ensure_schema(connection)
            yield connection

    def close(self) -> None:
        with self._pool_lock:
            if self._pool is not None:
                close = getattr(self._pool, "close", None)
                if callable(close):
                    close()
                self._pool = None

    def _run(self, user: str, sql: str, params: tuple = ()) -> list[tuple]:
        with self._connection() as connection, connection.cursor() as cursor:
            cursor.execute("SELECT set_config('mkt.user', %s, true)", (user,))
            cursor.execute(sql, params)
            rows = cursor.fetchall() if cursor.description else []
            connection.commit()
            return rows

    def items(self, user: str) -> dict[str, str]:
        return dict(
            self._run(
                user,
                "SELECT key, value FROM marketplace.app_state WHERE user_id = %s",
                (user,),
            )
        )

    def put(self, user: str, key: str, value: str) -> None:
        with self._connection() as connection, connection.cursor() as cursor:
            cursor.execute("SELECT set_config('mkt.user', %s, true)", (user,))
            cursor.execute(
                "SELECT COUNT(*) FROM marketplace.app_state WHERE user_id = %s AND key <> %s",
                (user, key),
            )
            rows = cursor.fetchall() if cursor.description else []
            if rows and rows[0][0] >= MAX_KEYS:
                raise TooManyKeysError(f"At most {MAX_KEYS} keys per user")
            cursor.execute(
                """INSERT INTO marketplace.app_state (user_id, key, value) VALUES (%s, %s, %s)
                   ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
                   WHERE marketplace.app_state.user_id = %s""",
                (user, key, value, user),
            )
            connection.commit()

    def delete(self, user: str, key: str) -> None:
        self._run(
            user,
            "DELETE FROM marketplace.app_state WHERE user_id = %s AND key = %s",
            (user, key),
        )

    def delete_all(self, user: str) -> int:
        return len(
            self._run(
                user,
                "DELETE FROM marketplace.app_state WHERE user_id = %s RETURNING key",
                (user,),
            )
        )


def make_store() -> Store:
    endpoint = os.getenv("MKT_POSTGRES_ENDPOINT")
    if endpoint and os.getenv("PGHOST"):
        return LakebaseStore(endpoint)
    return MemoryStore()


def _make_user_client(token: str) -> Any:
    from databricks.sdk import WorkspaceClient
    from databricks.sdk.config import Config

    host = os.getenv("DATABRICKS_HOST") or Config().host
    return WorkspaceClient(host=host, token=token, auth_type="pat")


class Value(BaseModel):
    value: str


def create_app(
    store: Store | None = None,
    user_client: Callable[[str], Any] | None = None,
) -> FastAPI:
    resolved_store = store or make_store()
    make_user_client = user_client or _make_user_client

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        yield
        close = getattr(_app.state.store, "close", None)
        if callable(close):
            close()

    app = FastAPI(title="Data Marketplace prototype", docs_url=None, redoc_url=None, lifespan=lifespan)
    app.state.store = resolved_store

    def in_databricks_apps() -> bool:
        return bool(os.getenv("DATABRICKS_APP_NAME") or os.getenv("DATABRICKS_APP_PORT"))

    def header_identity(request: Request) -> str | None:
        # Databricks Apps sets X-Forwarded-User (stable IdP id); fall back to email only if absent.
        forwarded_user = (request.headers.get("x-forwarded-user") or "").strip()
        if forwarded_user:
            return forwarded_user
        forwarded_email = (request.headers.get("x-forwarded-email") or "").strip()
        if forwarded_email:
            return forwarded_email
        return None

    def user_of(request: Request) -> str:
        uid = header_identity(request)
        if uid:
            return uid
        if in_databricks_apps():
            raise HTTPException(status_code=401, detail="Missing user identity header")
        return LOCAL_USER

    def check(key: str) -> None:
        if not key.startswith(KEY_PREFIX) or len(key) > MAX_KEY:
            raise HTTPException(
                status_code=400,
                detail=f"Keys start with '{KEY_PREFIX}' and have at most {MAX_KEY} characters",
            )

    @app.get("/api/health")
    def health() -> dict:
        return {"status": "ok", "store": app.state.store.kind}

    @app.get("/api/me")
    def get_me(request: Request) -> dict:
        token = (request.headers.get("x-forwarded-access-token") or "").strip()
        if token:
            try:
                current = make_user_client(token).current_user.me()
                uid = str(
                    getattr(current, "id", None)
                    or getattr(current, "user_name", None)
                    or header_identity(request)
                    or ""
                ).strip()
                display_name = (
                    getattr(current, "display_name", None)
                    or getattr(current, "user_name", None)
                    or uid
                )
                if uid:
                    return {"id": uid, "display_name": display_name, "source": "obo"}
            except Exception:
                pass
        uid = user_of(request)
        display_name = (
            (request.headers.get("x-forwarded-preferred-username") or "").strip()
            or (request.headers.get("x-forwarded-email") or "").strip()
            or uid
        )
        source = "header" if header_identity(request) else "local"
        return {"id": uid, "display_name": display_name, "source": source}

    @app.get("/api/state")
    def get_state(request: Request) -> JSONResponse:
        user = user_of(request)
        try:
            items = app.state.store.items(user)
        except Exception as error:  # the page falls back to the browser's storage
            return JSONResponse({"store": app.state.store.kind, "error": type(error).__name__}, status_code=503)
        return JSONResponse({"store": app.state.store.kind, "items": items})

    @app.put("/api/state/{key}")
    def put_state(key: str, body: Value, request: Request) -> dict:
        user = user_of(request)
        check(key)
        if len(body.value.encode("utf-8")) > MAX_VALUE:
            raise HTTPException(status_code=413, detail=f"Values may be at most {MAX_VALUE} bytes (UTF-8)")
        try:
            app.state.store.put(user, key, body.value)
        except TooManyKeysError as error:
            raise HTTPException(status_code=413, detail=str(error)) from error
        return {"ok": True}

    @app.delete("/api/state")
    def delete_all_state(request: Request) -> dict:
        # The user's own deletion; the same call runs for users removed from the identity provider.
        return {"ok": True, "deleted": app.state.store.delete_all(user_of(request))}

    @app.delete("/api/state/{key}")
    def delete_state(key: str, request: Request) -> dict:
        user = user_of(request)
        check(key)
        app.state.store.delete(user, key)
        return {"ok": True}

    if STATIC.is_dir():
        app.mount("/", StaticFiles(directory=STATIC, html=True), name="static")
    return app


app = create_app()
