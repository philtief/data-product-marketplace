#!/usr/bin/env bash
# Usage: PROFILE=my-profile [EXPECTED_HOST=chosen-workspace] ./deploy.sh
set -euo pipefail
PROFILE=${PROFILE:-DEFAULT}
APP=${APP_NAME:-data-product-marketplace}
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
STATIC_DIR="${STATIC_DIR:-$ROOT/prototype}"
PROTOTYPE_ROOT="$(cd "$STATIC_DIR/.." && pwd)"
export MKT_DATA_SOURCE="${MKT_DATA_SOURCE:-seed}"
export MKT_REGISTRY_SCHEMA="${MKT_REGISTRY_SCHEMA:-dpm_e2e.registry}"
export WAREHOUSE_ID="${WAREHOUSE_ID:-}"
export STATE_STORE="${STATE_STORE:-lakebase}"
if [ "$MKT_DATA_SOURCE" = registry ] && [ -z "$WAREHOUSE_ID" ]; then
  echo "Registry mode requires WAREHOUSE_ID." >&2
  exit 1
fi
case "$STATE_STORE" in
  lakebase|none) ;;
  *) echo "STATE_STORE must be lakebase or none." >&2; exit 1 ;;
esac

(cd "$PROTOTYPE_ROOT" && PYTHONDONTWRITEBYTECODE=1 uvx --offline --with jsonschema --with pyyaml --with fastapi --with httpx --with pydantic --with databricks-sdk --with 'mcp==2.3.0' pytest -q -o cache_dir=/tmp/dpm-pytest-cache tests/)
(cd "$HERE" && PYTHONDONTWRITEBYTECODE=1 uvx --offline --with fastapi --with httpx --with pydantic --with databricks-sdk --with 'mcp==2.3.0' pytest -q -o cache_dir=/tmp/dpm-pytest-cache tests/)

if [ -n "${EXPECTED_HOST:-}" ]; then
  ACTUAL_HOST="$(databricks auth describe --profile "$PROFILE" -o json | python3 -c '
import json, sys
data = json.load(sys.stdin)
details = data.get("details") or {}
configuration = details.get("configuration") or {}
value = configuration.get("host") or {}
host = data.get("host") or details.get("host") or (value.get("value") if isinstance(value, dict) else value) or ""
print(host.strip().rstrip("/"))
')"
  if [ "$ACTUAL_HOST" != "${EXPECTED_HOST%/}" ]; then
    echo "Refusing to deploy: selected profile does not match EXPECTED_HOST." >&2
    exit 1
  fi
fi

BUILD="$HERE/.build"
rm -rf "$BUILD"
mkdir -p "$BUILD/static"
cp "$HERE/app.py" "$HERE/app.yaml" "$HERE/requirements.txt" "$BUILD/"
if [ -f "$ROOT/tools/github_pr.py" ]; then
  cp "$ROOT/tools/github_pr.py" "$BUILD/github_pr.py"
fi
rsync -a --exclude README.md "$STATIC_DIR/" "$BUILD/static/"
cp "$HERE/web/state-sync.js" "$BUILD/static/"
python3 - "$BUILD/static/index.html" "$BUILD/app.yaml" <<'PY'
from pathlib import Path
import json
import os
import sys
path = Path(sys.argv[1])
text = path.read_text()
tag = '<script src="state-sync.js"></script>'
if tag not in text:
    index = text.find("<script")
    assert index >= 0, "index.html has no script tag"
    path.write_text(text[:index] + tag + "\n  " + text[index:])
config = Path(sys.argv[2])
text = config.read_text()
if os.environ["STATE_STORE"] == "none":
    text = text.replace("  - name: MKT_POSTGRES_ENDPOINT\n    valueFrom: state-store\n", "")
    if os.environ["MKT_DATA_SOURCE"] != "registry":
        text = text.replace("env:\n", "env: []\n", 1)
if os.environ["MKT_DATA_SOURCE"] == "registry":
    for key in ("MKT_DATA_SOURCE", "MKT_REGISTRY_SCHEMA"):
        text += "\n  - name: " + key + "\n    value: " + json.dumps(os.environ[key]) + "\n"
    text += "  - name: DATABRICKS_WAREHOUSE_ID\n    valueFrom: sql-warehouse\n"
for opt_key in ("MKT_REGISTRY_ROLLUPS", "MKT_DATA_OFFICE_GROUPS", "MKT_VECTOR_SEARCH_INDEX", "MKT_GITHUB_ORG", "MKT_GITHUB_ALLOWED_REPOS"):
    val = os.environ.get(opt_key, "").strip()
    if val:
        if "env: []" in text:
            text = text.replace("env: []\n", "env:\n", 1)
        text += "  - name: " + opt_key + "\n    value: " + json.dumps(val) + "\n"
config.write_text(text)
PY

cd "$HERE"
BUNDLE_DIR="$HERE"
SOURCE_SUFFIX=/.build
if [ "$STATE_STORE" = none ]; then
  # A separate bundle owns no state resources and cannot remove the default store.
  python3 - "$BUILD/databricks.yml" "$APP" <<'PY'
import json
import sys
with open(sys.argv[1], "w") as out:
    json.dump({"bundle": {"name": sys.argv[2] + "-stateless"},
               "sync": {"include": ["app.py", "github_pr.py", "app.yaml", "requirements.txt", "static/**"]},
               "targets": {"dev": {"default": True}}}, out, indent=2)
    out.write("\n")
PY
  BUNDLE_DIR="$BUILD"
  SOURCE_SUFFIX=
fi
if [ -f "$ROOT/tests/leak_scan.py" ]; then
  python3 "$ROOT/tests/leak_scan.py" "$BUILD"
fi
cd "$BUNDLE_DIR"
databricks bundle validate --strict --profile "$PROFILE" -t dev >/dev/null
databricks bundle deploy --profile "$PROFILE" -t dev
FILES="$(databricks bundle validate --strict --profile "$PROFILE" -t dev -o json | python3 -c 'import json,sys; print(json.load(sys.stdin)["workspace"]["file_path"])')"
APP_CONFIG="$(python3 - "$APP" <<'PY'
import json
import os
import sys
project = "projects/data-product-marketplace/branches/production"
app = {
    "name": sys.argv[1],
    "description": "Reference marketplace with invented ODPS products and ODCS contracts",
    "resources": [],
}
if os.environ["STATE_STORE"] != "none":
    app["resources"].append({"name": "state-store", "postgres": {
        "branch": project,
        "database": project + "/databases/databricks-postgres",
        "permission": "CAN_CONNECT_AND_CREATE",
    }})
if os.environ["MKT_DATA_SOURCE"] == "registry":
    # The Apps API now rejects default scopes listed explicitly (iam.current-user:read); they apply anyway.
    app["user_api_scopes"] = ["sql"]
    app["resources"].append({"name": "sql-warehouse", "sql_warehouse": {
        "id": os.environ["WAREHOUSE_ID"], "permission": "CAN_USE"}})
json.dump(app, sys.stdout)
PY
)"
if ! databricks apps get "$APP" --profile "$PROFILE" >/dev/null 2>&1; then
  databricks apps create --profile "$PROFILE" --no-wait --json "$APP_CONFIG" >/dev/null
elif [ "$MKT_DATA_SOURCE" = registry ] || [ "$STATE_STORE" = none ]; then
  UPDATE_CONFIG="$(printf '%s' "$APP_CONFIG" | python3 -c '
import json, sys
app = json.load(sys.stdin)
json.dump({key: app[key] for key in ("user_api_scopes", "resources") if key in app}, sys.stdout)
')"
  databricks apps update "$APP" --profile "$PROFILE" --json "$UPDATE_CONFIG" >/dev/null
fi
# A new app starts its compute by itself; wait for it instead of starting it twice.
for _ in $(seq 60); do
  STATE="$(databricks apps get "$APP" --profile "$PROFILE" -o json | python3 -c 'import json,sys; print((json.load(sys.stdin).get("compute_status") or {}).get("state"))')"
  [ "$STATE" = STARTING ] || break
  sleep 10
done
if [ "$STATE" != ACTIVE ]; then
  databricks apps start "$APP" --profile "$PROFILE" >/dev/null
fi
databricks apps deploy "$APP" --source-code-path "$FILES$SOURCE_SUFFIX" --profile "$PROFILE" >/dev/null
databricks apps get "$APP" --profile "$PROFILE" -o json | python3 -c 'import json,sys; print(json.load(sys.stdin)["url"])'
