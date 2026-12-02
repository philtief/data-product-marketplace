"""Tests for the app server: state per user, identity headers, fail-closed auth, limits,
Lakebase SQL filters and pooling, OBO /api/me, deploy guards, and state-sync.js behavior.
"""
from __future__ import annotations

from contextlib import contextmanager
import importlib
import json
import shutil
import subprocess
import sys
import threading
import time
import types
from pathlib import Path

from fastapi.testclient import TestClient
import pytest

APP_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(APP_DIR))
import app as server  # noqa: E402

A = {"x-forwarded-email": "a@example.com"}
B = {"x-forwarded-email": "b@example.com"}


def client(store=None, user_client=None):
    return TestClient(server.create_app(store or server.MemoryStore(), user_client=user_client))


def test_health_names_the_store():
    assert client().get("/api/health").json() == {"status": "ok", "store": "memory"}


def test_state_round_trip():
    c = client()
    assert c.put("/api/state/mkt.watch.motor", json={"value": "1"}, headers=A).status_code == 200
    assert c.get("/api/state", headers=A).json()["items"] == {"mkt.watch.motor": "1"}
    assert c.delete("/api/state/mkt.watch.motor", headers=A).status_code == 200
    assert c.get("/api/state", headers=A).json()["items"] == {}


def test_users_never_see_each_others_state():
    c = client()
    c.put("/api/state/mkt.draft.x", json={"value": "secret"}, headers=A)
    assert c.get("/api/state", headers=B).json()["items"] == {}


def test_keys_must_carry_the_prefix():
    c = client()
    assert c.put("/api/state/other", json={"value": "1"}, headers=A).status_code == 400
    assert c.put("/api/state/mkt." + "x" * 300, json={"value": "1"}, headers=A).status_code == 400


def test_large_values_are_refused():
    c = client()
    big = "x" * (server.MAX_VALUE + 1)
    assert c.put("/api/state/mkt.draft.big", json={"value": big}, headers=A).status_code == 413


def test_utf8_byte_size_limit_returns_413():
    c = client()
    # Each euro sign is 3 UTF-8 bytes: fewer than MAX_VALUE chars, more than MAX_VALUE bytes.
    too_many_bytes = "€" * (server.MAX_VALUE // 3 + 1)
    assert len(too_many_bytes) < server.MAX_VALUE
    assert len(too_many_bytes.encode("utf-8")) > server.MAX_VALUE
    assert c.put("/api/state/mkt.draft.utf8", json={"value": too_many_bytes}, headers=A).status_code == 413

    just_under = "€" * (server.MAX_VALUE // 3)
    assert len(just_under.encode("utf-8")) <= server.MAX_VALUE
    assert c.put("/api/state/mkt.draft.utf8", json={"value": just_under}, headers=A).status_code == 200


def test_key_cap_per_user_returns_413():
    c = client()
    for i in range(server.MAX_KEYS):
        assert c.put(f"/api/state/mkt.k{i}", json={"value": "1"}, headers=A).status_code == 200

    # Updating an existing key at the cap is allowed.
    assert c.put("/api/state/mkt.k0", json={"value": "2"}, headers=A).status_code == 200
    # Adding a new key beyond the cap returns 413.
    assert c.put("/api/state/mkt.k_overflow", json={"value": "1"}, headers=A).status_code == 413
    # The cap is per user, so user B can still store keys.
    assert c.put("/api/state/mkt.k_other", json={"value": "1"}, headers=B).status_code == 200
    # Deleting one key frees room for a new key.
    assert c.delete("/api/state/mkt.k0", headers=A).status_code == 200
    assert c.put("/api/state/mkt.k_overflow", json={"value": "1"}, headers=A).status_code == 200


def test_store_failure_returns_503_so_the_page_falls_back():
    class Broken(server.MemoryStore):
        kind = "lakebase"

        def items(self, user):
            raise ConnectionError("down")

    r = client(Broken()).get("/api/state", headers=A)
    assert r.status_code == 503 and r.json()["store"] == "lakebase"


def test_lakebase_store_is_chosen_only_with_the_resource(monkeypatch):
    monkeypatch.delenv("PGHOST", raising=False)
    monkeypatch.delenv("MKT_POSTGRES_ENDPOINT", raising=False)
    assert server.make_store().kind == "memory"
    monkeypatch.setenv("PGHOST", "host.example")
    monkeypatch.setenv("MKT_POSTGRES_ENDPOINT", "projects/p/branches/b/endpoints/e")
    assert server.make_store().kind == "lakebase"


def test_rls_policy_is_forced():
    sql = " ".join(server._SCHEMA)
    assert "FORCE ROW LEVEL SECURITY" in sql and "current_setting('mkt.user', true)" in sql


def test_static_prototype_is_served(tmp_path, monkeypatch):
    (tmp_path / "index.html").write_text("<html><footer>Prototype</footer></html>")
    monkeypatch.setenv("MKT_STATIC_DIR", str(tmp_path))
    importlib.reload(server)
    try:
        r = TestClient(server.create_app(server.MemoryStore())).get("/")
        assert r.status_code == 200 and "Prototype" in r.text
    finally:
        monkeypatch.delenv("MKT_STATIC_DIR")
        importlib.reload(server)


def test_user_can_delete_all_own_state_and_only_own():
    c = client()
    c.put("/api/state/mkt.watch.a", json={"value": "1"}, headers=A)
    c.put("/api/state/mkt.star.a", json={"value": "1"}, headers=A)
    c.put("/api/state/mkt.watch.b", json={"value": "1"}, headers=B)
    r = c.delete("/api/state", headers=A)
    assert r.status_code == 200 and r.json() == {"ok": True, "deleted": 2}
    assert c.get("/api/state", headers=A).json()["items"] == {}
    assert c.get("/api/state", headers=B).json()["items"] == {"mkt.watch.b": "1"}


# --- 8.1: Explicit user_id = %s filters on every Lakebase statement ---


class FakeCursor:
    def __init__(self, log: list[tuple[str, tuple]], fetch_map=None, delay_ddl: float = 0.0):
        self._log = log
        self._fetch_map = fetch_map or {}
        self._delay_ddl = delay_ddl
        self.description = None
        self._rows: list[tuple] = []

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def execute(self, sql: str, params: tuple = ()):
        if self._delay_ddl and ("CREATE SCHEMA" in sql or "CREATE TABLE" in sql):
            time.sleep(self._delay_ddl)
        self._log.append((sql, params))
        upper = " ".join(sql.split()).upper()
        if upper.startswith("SELECT COUNT(*)"):
            self.description = (("count",),)
            self._rows = self._fetch_map.get("count", [(0,)])
        elif upper.startswith("SELECT KEY, VALUE"):
            self.description = (("key",), ("value",))
            self._rows = self._fetch_map.get("items", [("mkt.watch.a", "1")])
        elif "RETURNING KEY" in upper:
            self.description = (("key",),)
            self._rows = self._fetch_map.get("delete_all", [("mkt.watch.a",)])
        else:
            self.description = None
            self._rows = []

    def fetchall(self):
        return list(self._rows)


class FakeConnection:
    def __init__(self, log: list[tuple[str, tuple]], fetch_map=None, delay_ddl: float = 0.0):
        self._log = log
        self._fetch_map = fetch_map
        self._delay_ddl = delay_ddl
        self.commits = 0

    def cursor(self):
        return FakeCursor(self._log, self._fetch_map, self._delay_ddl)

    def commit(self):
        self.commits += 1


class FakePool:
    def __init__(self, fetch_map=None, delay_ddl: float = 0.0):
        self.log: list[tuple[str, tuple]] = []
        self._fetch_map = fetch_map
        self._delay_ddl = delay_ddl
        self.closed = False

    @contextmanager
    def connection(self):
        yield FakeConnection(self.log, self._fetch_map, self._delay_ddl)

    def close(self):
        self.closed = True


def test_lakebase_statements_filter_by_user_id_explicitly():
    pool = FakePool()
    store = server.LakebaseStore("projects/p/branches/b/endpoints/e", pool=pool)

    assert store.items("user-123") == {"mkt.watch.a": "1"}
    store.put("user-123", "mkt.watch.b", "2")
    store.delete("user-123", "mkt.watch.b")
    assert store.delete_all("user-123") == 1

    # One-time schema statements came first, then set_config + app_state statements.
    schema_count = len(server._SCHEMA)
    assert [sql for sql, _ in pool.log[:schema_count]] == list(server._SCHEMA)

    data_calls = pool.log[schema_count:]
    state_calls = [(sql, params) for sql, params in data_calls if "marketplace.app_state" in sql]
    rls_calls = [(sql, params) for sql, params in data_calls if "set_config" in sql]

    # Four operations: items, put (count + upsert), delete, delete_all.
    assert len(rls_calls) == 4
    assert all(params == ("user-123",) for _, params in rls_calls)

    # Five SQL statements touch marketplace.app_state: SELECT items, SELECT COUNT, INSERT/UPSERT, DELETE, DELETE ALL.
    assert len(state_calls) == 5
    for sql, params in state_calls:
        normalized = " ".join(sql.split())
        assert "user_id = %s" in normalized, f"Missing explicit user_id filter in: {normalized}"
        assert "user-123" in params, f"Missing user parameter in: {params}"

    # Verify the upsert statement explicitly qualifies the ON CONFLICT DO UPDATE target with user_id = %s.
    upsert_sql, upsert_params = next((s, p) for s, p in state_calls if "INSERT INTO" in s)
    assert "ON CONFLICT (user_id, key) DO UPDATE" in " ".join(upsert_sql.split())
    assert "WHERE marketplace.app_state.user_id = %s" in " ".join(upsert_sql.split())
    assert upsert_params == ("user-123", "mkt.watch.b", "2", "user-123")


def test_lakebase_put_enforces_max_keys_per_user():
    pool = FakePool(fetch_map={"count": [(server.MAX_KEYS,)]})
    store = server.LakebaseStore("projects/p/branches/b/endpoints/e", pool=pool)

    with pytest.raises(server.TooManyKeysError):
        store.put("user-123", "mkt.overflow", "1")

    assert not any("INSERT INTO" in sql for sql, _ in pool.log)


# --- 8.2: Identity headers & fail-closed in Databricks Apps ---


def test_x_forwarded_user_takes_precedence_over_email():
    c = client()
    u1_old_email = {"x-forwarded-user": "uid-1", "x-forwarded-email": "old@example.com"}
    u1_new_email = {"x-forwarded-user": "uid-1", "x-forwarded-email": "new@example.com"}
    u2_same_email = {"x-forwarded-user": "uid-2", "x-forwarded-email": "new@example.com"}

    assert c.put("/api/state/mkt.watch.x", json={"value": "1"}, headers=u1_old_email).status_code == 200
    assert c.get("/api/state", headers=u1_new_email).json()["items"] == {"mkt.watch.x": "1"}
    assert c.get("/api/state", headers=u2_same_email).json()["items"] == {}


@pytest.mark.parametrize(
    ("env_var", "env_val"),
    [("DATABRICKS_APP_NAME", "data-product-marketplace"), ("DATABRICKS_APP_PORT", "8000")],
)
def test_fail_closed_in_databricks_apps_without_headers(monkeypatch, env_var, env_val):
    monkeypatch.delenv("DATABRICKS_APP_NAME", raising=False)
    monkeypatch.delenv("DATABRICKS_APP_PORT", raising=False)
    monkeypatch.setenv(env_var, env_val)

    c = client()
    assert c.get("/api/health").status_code == 200
    assert c.get("/api/state").status_code == 401
    assert c.put("/api/state/mkt.a", json={"value": "1"}).status_code == 401
    assert c.delete("/api/state/mkt.a").status_code == 401
    assert c.delete("/api/state").status_code == 401
    assert c.get("/api/me").status_code == 401

    # Once X-Forwarded-User is present, routes succeed.
    headers = {"x-forwarded-user": "uid-42"}
    assert c.put("/api/state/mkt.a", json={"value": "1"}, headers=headers).status_code == 200
    assert c.get("/api/state", headers=headers).json()["items"] == {"mkt.a": "1"}
    assert c.delete("/api/state/mkt.a", headers=headers).status_code == 200
    assert c.delete("/api/state", headers=headers).status_code == 200


def test_local_run_keeps_fixed_local_user(monkeypatch):
    monkeypatch.delenv("DATABRICKS_APP_NAME", raising=False)
    monkeypatch.delenv("DATABRICKS_APP_PORT", raising=False)

    c = client()
    assert c.put("/api/state/mkt.local", json={"value": "yes"}).status_code == 200
    assert c.get("/api/state").json()["items"] == {"mkt.local": "yes"}
    assert c.get("/api/me").json() == {
        "id": server.LOCAL_USER,
        "display_name": server.LOCAL_USER,
        "source": "local",
    }


# --- 8.6: ConnectionPool and locked one-time schema setup ---


def test_lakebase_schema_setup_runs_once_under_concurrency():
    pool = FakePool(delay_ddl=0.01)
    store = server.LakebaseStore("projects/p/branches/b/endpoints/e", pool=pool)
    barrier = threading.Barrier(6)
    errors: list[Exception] = []

    def worker(i: int):
        try:
            barrier.wait()
            store.items(f"user-{i}")
        except Exception as exc:  # pragma: no cover
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(6)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert not errors
    schema_creates = [sql for sql, _ in pool.log if sql == server._SCHEMA[0]]
    assert len(schema_creates) == 1


def test_lakebase_constructs_psycopg_connection_pool(monkeypatch):
    created: list[dict] = []
    fake_pool_instance = FakePool()

    class StubConnectionPool:
        @staticmethod
        def check_connection(conn):
            return None

        def __init__(self, **kwargs):
            created.append(kwargs)

        def connection(self):
            return fake_pool_instance.connection()

        def close(self):
            fake_pool_instance.close()

    stub_module = types.ModuleType("psycopg_pool")
    stub_module.ConnectionPool = StubConnectionPool
    monkeypatch.setitem(sys.modules, "psycopg_pool", stub_module)
    monkeypatch.setenv("PGHOST", "pg.example")
    monkeypatch.setenv("PGDATABASE", "databricks_postgres")
    monkeypatch.setenv("PGUSER", "sp-client")

    store = server.LakebaseStore("projects/p/branches/b/endpoints/e")
    monkeypatch.setattr(store, "_password", lambda: "tok-pg")

    assert store.items("user-1") == {"mkt.watch.a": "1"}
    assert len(created) == 1
    assert callable(created[0]["kwargs"])
    assert created[0]["kwargs"]()["password"] == "tok-pg"
    assert created[0]["min_size"] == 0
    assert created[0]["max_size"] <= 8
    assert created[0]["open"] is True

    store.close()
    assert fake_pool_instance.closed


def test_requirements_includes_psycopg_pool():
    req = (APP_DIR / "requirements.txt").read_text()
    assert "psycopg_pool" in req


# --- 8.11: GET /api/me with OBO fake client ---


def test_me_uses_obo_client_when_forwarded_access_token_present():
    seen_tokens: list[str] = []

    class FakeCurrentUser:
        def me(self):
            return types.SimpleNamespace(
                id="987654321",
                user_name="ada@example.com",
                display_name="Ada Lovelace",
            )

    def fake_factory(token: str):
        seen_tokens.append(token)
        return types.SimpleNamespace(current_user=FakeCurrentUser())

    c = client(user_client=fake_factory)
    r = c.get(
        "/api/me",
        headers={
            "x-forwarded-access-token": "obo-tok",
            "x-forwarded-user": "header-uid",
            "x-forwarded-email": "ada@example.com",
        },
    )
    assert r.status_code == 200
    assert seen_tokens == ["obo-tok"]
    assert r.json() == {"id": "987654321", "display_name": "Ada Lovelace", "source": "obo"}


def test_me_uses_header_identity_without_access_token():
    called = False

    def fake_factory(token: str):  # pragma: no cover
        nonlocal called
        called = True
        raise AssertionError("SDK should not be called without x-forwarded-access-token")

    c = client(user_client=fake_factory)
    r = c.get(
        "/api/me",
        headers={
            "x-forwarded-user": "uid-77",
            "x-forwarded-email": "bob@example.com",
        },
    )
    assert r.status_code == 200
    assert not called
    assert r.json() == {"id": "uid-77", "display_name": "bob@example.com", "source": "header"}


def test_me_falls_back_to_header_when_obo_fails(monkeypatch):
    monkeypatch.setenv("DATABRICKS_APP_NAME", "data-product-marketplace")

    class BrokenCurrentUser:
        def me(self):
            raise RuntimeError("scope unavailable")

    def fake_factory(_token: str):
        return types.SimpleNamespace(current_user=BrokenCurrentUser())

    c = client(user_client=fake_factory)
    # With identity headers present, falls back to header identity.
    r = c.get(
        "/api/me",
        headers={"x-forwarded-access-token": "tok", "x-forwarded-user": "uid-9", "x-forwarded-email": "u@example.com"},
    )
    assert r.status_code == 200
    assert r.json() == {"id": "uid-9", "display_name": "u@example.com", "source": "header"}

    # Without identity headers in Databricks Apps, fails closed with 401.
    r2 = c.get("/api/me", headers={"x-forwarded-access-token": "tok"})
    assert r2.status_code == 401


# --- 8.9 & 8.11: deploy.sh checks (static + bash syntax, never executed) ---


def test_deploy_script_guards_host_and_requests_user_scope():
    script = (APP_DIR / "deploy.sh").read_text()
    assert 'if [ -n "${EXPECTED_HOST:-}" ]; then' in script
    assert 'databricks auth describe --profile "$PROFILE" -o json' in script
    assert '"user_api_scopes": ["iam.current-user:read"]' in script
    assert '"name": "state-store"' in script

    res = subprocess.run(["bash", "-n", str(APP_DIR / "deploy.sh")], capture_output=True, text=True, check=False)
    assert res.returncode == 0, res.stderr

    # Verify the inline JSON host parser in deploy.sh handles all CLI auth describe shapes.
    start = script.index("python3 -c '") + len("python3 -c '")
    end = script.index("')\"", start)
    parser_code = script[start:end]
    samples = [
        ({"host": "https://workspace.example/"}, "https://workspace.example"),
        ({"details": {"host": "https://workspace.example"}}, "https://workspace.example"),
        (
            {"details": {"configuration": {"host": {"value": "https://workspace.example/"}}}},
            "https://workspace.example",
        ),
        ({}, ""),
    ]
    for payload, expected in samples:
        out = subprocess.run(
            [sys.executable, "-c", parser_code],
            input=json.dumps(payload),
            capture_output=True,
            text=True,
            check=True,
        )
        assert out.stdout.strip() == expected


# --- 8.3, 8.4, 8.5: web/state-sync.js behavior tested in Node ---


def _run_state_sync_js(scenario_js: str) -> dict:
    if not shutil.which("node"):  # pragma: no cover
        pytest.skip("node not available")
    sync_js_path = APP_DIR / "web" / "state-sync.js"
    harness = f"""
const fs = require("fs");
const vm = require("vm");
const code = fs.readFileSync({json.dumps(str(sync_js_path))}, "utf8");

function makeStorage(initial) {{
  const map = new Map(Object.entries(initial || {{}}));
  function Storage() {{}}
  Storage.prototype.getItem = function (k) {{ return map.has(String(k)) ? map.get(String(k)) : null; }};
  Storage.prototype.setItem = function (k, v) {{ map.set(String(k), String(v)); }};
  Storage.prototype.removeItem = function (k) {{ map.delete(String(k)); }};
  Storage.prototype.key = function (i) {{ return Array.from(map.keys())[i] ?? null; }};
  Object.defineProperty(Storage.prototype, "length", {{ get() {{ return map.size; }} }});
  const inst = new Storage();
  return {{ Storage, storage: inst, snapshot: () => Object.fromEntries(map.entries()) }};
}}

function makeDom() {{
  const listeners = {{}};
  const children = [];
  function makeEl(tag) {{
    const attrs = {{}};
    return {{
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      attrs,
      setAttribute(k, v) {{ attrs[k] = String(v); }},
      removeAttribute(k) {{ delete attrs[k]; }},
      getAttribute(k) {{ return attrs[k] ?? null; }},
      appendChild(el) {{ children.push(el); return el; }},
    }};
  }}
  const footer = makeEl("footer");
  const document = {{
    readyState: "loading",
    body: makeEl("body"),
    createElement: makeEl,
    querySelector(sel) {{ return sel === "footer" ? footer : null; }},
    addEventListener(ev, fn) {{ (listeners[ev] ||= []).push(fn); }},
    fireDOMContentLoaded() {{
      this.readyState = "complete";
      (listeners.DOMContentLoaded || []).forEach((fn) => fn());
    }},
  }};
  return {{ document, footer, children }};
}}

(async () => {{
  {scenario_js}
}})().then((out) => {{
  process.stdout.write(JSON.stringify(out));
}}).catch((err) => {{
  console.error(err);
  process.exit(1);
}});
"""
    res = subprocess.run(["node", "-e", harness], capture_output=True, text=True, check=False)
    assert res.returncode == 0, res.stderr
    return json.loads(res.stdout)


def test_state_sync_server_authoritative_and_user_switch():
    out = _run_state_sync_js(
        """
  // Scenario 1: same user reloads after deleting mkt.watch.deleted on another device.
  const s1 = makeStorage({
    "mkt.__user": "user-a",
    "mkt.watch.keep": "1",
    "mkt.watch.deleted": "1",
    "unrelated": "stay",
  });
  const dom1 = makeDom();
  const fetches1 = [];
  class Xhr1 {
    open(m, u) { this.url = u; }
    send() {
      if (this.url === "api/me") { this.status = 200; this.responseText = JSON.stringify({ id: "user-a", display_name: "A" }); }
      else { this.status = 200; this.responseText = JSON.stringify({ store: "lakebase", items: { "mkt.watch.keep": "1", "mkt.star.new": "1" } }); }
    }
  }
  const win1 = { localStorage: s1.storage };
  vm.runInNewContext(code, {
    window: win1,
    document: dom1.document,
    Storage: s1.Storage,
    XMLHttpRequest: Xhr1,
    TextEncoder,
    fetch: (url, opts) => { fetches1.push({ url, opts }); return Promise.resolve({ ok: true, status: 200 }); },
  });

  // Scenario 2: different user B signs in on the same browser; A's local keys must be cleared.
  const s2 = makeStorage({
    "mkt.__user": "user-a",
    "mkt.drafts": '{"secret":"A"}',
    "mkt.star.a": "1",
    "unrelated": "stay",
  });
  const dom2 = makeDom();
  const fetches2 = [];
  class Xhr2 {
    open(m, u) { this.url = u; }
    send() {
      if (this.url === "api/me") { this.status = 200; this.responseText = JSON.stringify({ id: "user-b", display_name: "B" }); }
      else { this.status = 200; this.responseText = JSON.stringify({ store: "lakebase", items: { "mkt.star.b": "1" } }); }
    }
  }
  const win2 = { localStorage: s2.storage };
  vm.runInNewContext(code, {
    window: win2,
    document: dom2.document,
    Storage: s2.Storage,
    XMLHttpRequest: Xhr2,
    TextEncoder,
    fetch: (url, opts) => { fetches2.push({ url, opts }); return Promise.resolve({ ok: true, status: 200 }); },
  });

  return {
    snap1: s1.snapshot(),
    fetches1,
    snap2: s2.snapshot(),
    fetches2,
  };
"""
    )
    # Local-only deleted key is removed; never uploaded.
    assert out["snap1"] == {
        "mkt.__user": "user-a",
        "mkt.watch.keep": "1",
        "mkt.star.new": "1",
        "unrelated": "stay",
    }
    assert out["fetches1"] == []

    # Switching from user-a to user-b clears user-a's keys and applies user-b's state with no uploads/deletes.
    assert out["snap2"] == {
        "mkt.__user": "user-b",
        "mkt.star.b": "1",
        "unrelated": "stay",
    }
    assert out["fetches2"] == []


def test_state_sync_keepalive_threshold_and_write_error_notice():
    out = _run_state_sync_js(
        """
  const s = makeStorage({ "mkt.__user": "user-a" });
  const dom = makeDom();
  const calls = [];
  let nextResponse = () => Promise.resolve({ ok: true, status: 200 });
  class Xhr {
    open(m, u) { this.url = u; }
    send() {
      if (this.url === "api/me") { this.status = 200; this.responseText = JSON.stringify({ id: "user-a" }); }
      else { this.status = 200; this.responseText = JSON.stringify({ store: "lakebase", items: {} }); }
    }
  }
  const win = { localStorage: s.storage };
  vm.runInNewContext(code, {
    window: win,
    document: dom.document,
    Storage: s.Storage,
    XMLHttpRequest: Xhr,
    TextEncoder,
    fetch: (url, opts) => { calls.push({ url, opts }); return nextResponse(); },
  });
  dom.document.fireDOMContentLoaded();
  const note = dom.children[0];
  const initialText = note.textContent;

  // Small write -> keepalive: true
  s.storage.setItem("mkt.small", "hello");
  await Promise.resolve();
  await Promise.resolve();

  // Large write (> 60 KiB) -> no keepalive
  s.storage.setItem("mkt.large", "x".repeat(61 * 1024));
  await Promise.resolve();
  await Promise.resolve();

  // Multi-byte UTF-8 write (> 60 KiB bytes, < 60k chars) -> no keepalive
  s.storage.setItem("mkt.utf8", "€".repeat(25 * 1024));
  await Promise.resolve();
  await Promise.resolve();

  // HTTP 413 failure -> non-blocking notice in .mkt-state-store
  nextResponse = () => Promise.resolve({ ok: false, status: 413 });
  s.storage.setItem("mkt.fail_http", "v");
  await Promise.resolve();
  await Promise.resolve();
  const afterHttpFail = { text: note.textContent, errAttr: note.getAttribute("data-sync-error") };

  // Network rejection -> non-blocking notice in .mkt-state-store
  nextResponse = () => Promise.reject(new Error("offline"));
  s.storage.setItem("mkt.fail_net", "v");
  await Promise.resolve();
  await Promise.resolve();
  const afterNetFail = { text: note.textContent, errAttr: note.getAttribute("data-sync-error") };

  // Successful write clears the notice
  nextResponse = () => Promise.resolve({ ok: true, status: 200 });
  s.storage.setItem("mkt.ok_again", "v");
  await Promise.resolve();
  await Promise.resolve();
  const afterRecovery = { text: note.textContent, errAttr: note.getAttribute("data-sync-error") };

  // Writing mkt.__user does not sync to server
  const countBeforeUser = calls.length;
  s.storage.setItem("mkt.__user", "user-a");

  return {
    initialText,
    keepaliveSmall: calls[0].opts.keepalive,
    keepaliveLarge: calls[1].opts.keepalive,
    keepaliveUtf8: calls[2].opts.keepalive,
    afterHttpFail,
    afterNetFail,
    afterRecovery,
    userKeySynced: calls.length !== countBeforeUser,
  };
"""
    )
    assert "Lakebase on this demo workspace" in out["initialText"]
    assert out["keepaliveSmall"] is True
    assert out.get("keepaliveLarge") is None
    assert out.get("keepaliveUtf8") is None
    assert "save failed: HTTP 413" in out["afterHttpFail"]["text"]
    assert out["afterHttpFail"]["errAttr"] == "true"
    assert "save failed: server unreachable" in out["afterNetFail"]["text"]
    assert out["afterNetFail"]["errAttr"] == "true"
    assert "save failed" not in out["afterRecovery"]["text"]
    assert out["afterRecovery"]["errAttr"] is None
    assert out["userKeySynced"] is False


def test_state_sync_3s_timeout_continues_with_local_and_syncs_afterwards():
    out = _run_state_sync_js(
        """
  const s = makeStorage({
    "mkt.__user": "user-a",
    "mkt.watch.local": "1",
  });
  const dom = makeDom();
  const timeoutsSeen = [];
  class SlowXhr {
    constructor() { this.timeout = 0; }
    open(m, u, asyncFlag) { this.url = u; this.asyncFlag = asyncFlag; }
    send() {
      timeoutsSeen.push({ url: this.url, timeout: this.timeout, asyncFlag: this.asyncFlag });
      if (this.url === "api/me") {
        this.status = 200;
        this.responseText = JSON.stringify({ id: "user-a" });
        return;
      }
      const err = new Error("timeout");
      err.name = "TimeoutError";
      throw err;
    }
  }
  let resolveStateFetch;
  const fetchCalls = [];
  const win = { localStorage: s.storage };
  vm.runInNewContext(code, {
    window: win,
    document: dom.document,
    Storage: s.Storage,
    XMLHttpRequest: SlowXhr,
    TextEncoder,
    fetch: (url, opts) => {
      fetchCalls.push(url);
      return new Promise((resolve) => {
        resolveStateFetch = () => resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ store: "lakebase", items: { "mkt.watch.server": "2" } }),
        });
      });
    },
  });
  dom.document.fireDOMContentLoaded();
  const note = dom.children[0];
  const duringTimeout = {
    store: win.MKT_STATE_STORE,
    snap: s.snapshot(),
    noteText: note.textContent,
  };

  // Let the microtask queue dispatch the asynchronous catch-up fetch.
  await Promise.resolve();
  await Promise.resolve();
  const scheduledFetches = [...fetchCalls];

  // Now the delayed server responds asynchronously.
  resolveStateFetch();
  await new Promise((r) => setTimeout(r, 10));

  const afterSync = {
    store: win.MKT_STATE_STORE,
    snap: s.snapshot(),
    noteText: note.textContent,
  };

  // Also verify strict Window engines that throw InvalidAccessError on sync xhr.timeout still work.
  const sStrict = makeStorage({ "mkt.__user": "user-a" });
  const domStrict = makeDom();
  class StrictWindowXhr {
    open(m, u) { this.url = u; }
    set timeout(_v) { throw new Error("InvalidAccessError"); }
    send() {
      if (this.url === "api/me") { this.status = 200; this.responseText = JSON.stringify({ id: "user-a" }); }
      else { this.status = 200; this.responseText = JSON.stringify({ store: "memory", items: { "mkt.k": "v" } }); }
    }
  }
  const winStrict = { localStorage: sStrict.storage };
  vm.runInNewContext(code, {
    window: winStrict,
    document: domStrict.document,
    Storage: sStrict.Storage,
    XMLHttpRequest: StrictWindowXhr,
    TextEncoder,
    fetch: () => Promise.resolve({ ok: true, status: 200 }),
  });

  return {
    timeoutsSeen,
    duringTimeout,
    scheduledFetches,
    afterSync,
    strictWindowSnap: sStrict.snapshot(),
    strictWindowStore: winStrict.MKT_STATE_STORE,
  };
"""
    )
    assert all(t["timeout"] == 3000 and t["asyncFlag"] is False for t in out["timeoutsSeen"])
    assert out["duringTimeout"]["store"] == "browser"
    assert out["duringTimeout"]["snap"] == {"mkt.__user": "user-a", "mkt.watch.local": "1"}
    assert "this browser only" in out["duringTimeout"]["noteText"]
    assert out["scheduledFetches"] == ["api/state"]

    # After async catch-up finishes, server state replaces local state and store updates to lakebase.
    assert out["afterSync"]["store"] == "lakebase"
    assert out["afterSync"]["snap"] == {"mkt.__user": "user-a", "mkt.watch.server": "2"}
    assert "Lakebase on this demo workspace" in out["afterSync"]["noteText"]

    assert out["strictWindowStore"] == "memory"
    assert out["strictWindowSnap"] == {"mkt.__user": "user-a", "mkt.k": "v"}
