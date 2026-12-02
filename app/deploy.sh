#!/usr/bin/env bash
# Usage: PROFILE=my-profile [EXPECTED_HOST=chosen-workspace] ./deploy.sh
set -euo pipefail
PROFILE=${PROFILE:-DEFAULT}
APP=data-product-marketplace
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"

(cd "$ROOT" && PYTHONDONTWRITEBYTECODE=1 uvx --offline --with jsonschema pytest -q tests/)
(cd "$HERE" && PYTHONDONTWRITEBYTECODE=1 uvx --offline --with fastapi --with httpx pytest -q tests/)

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
rsync -a --exclude README.md "$ROOT/prototype/" "$BUILD/static/"
cp "$HERE/web/state-sync.js" "$BUILD/static/"
python3 - "$BUILD/static/index.html" <<'PY'
from pathlib import Path
import sys
path = Path(sys.argv[1])
text = path.read_text()
tag = '<script src="state-sync.js"></script>'
if tag not in text:
    index = text.find("<script")
    assert index >= 0, "index.html has no script tag"
    path.write_text(text[:index] + tag + "\n  " + text[index:])
PY

cd "$HERE"
databricks bundle validate --profile "$PROFILE" -t dev >/dev/null
databricks bundle deploy --profile "$PROFILE" -t dev
FILES="$(databricks bundle validate --profile "$PROFILE" -t dev -o json | python3 -c 'import json,sys; print(json.load(sys.stdin)["workspace"]["file_path"])')"
if ! databricks apps get "$APP" --profile "$PROFILE" >/dev/null 2>&1; then
  CREATE="$(mktemp "$HERE/.app-create.XXXXXX")"
  trap 'rm -f "$CREATE"' EXIT
  python3 - "$APP" >"$CREATE" <<'PY'
import json
import sys
project = "projects/data-product-marketplace/branches/production"
json.dump({
    "name": sys.argv[1],
    "description": "Reference marketplace with invented ODPS products and ODCS contracts",
    "user_api_scopes": ["iam.current-user:read"],
    "resources": [{"name": "state-store", "postgres": {
        "branch": project,
        "database": project + "/databases/databricks-postgres",
        "permission": "CAN_CONNECT_AND_CREATE",
    }}],
}, sys.stdout)
PY
  databricks apps create --profile "$PROFILE" --no-wait --json "@$CREATE" >/dev/null
fi
STATE="$(databricks apps get "$APP" --profile "$PROFILE" -o json | python3 -c 'import json,sys; print((json.load(sys.stdin).get("compute_status") or {}).get("state"))')"
if [ "$STATE" != ACTIVE ]; then
  databricks apps start "$APP" --profile "$PROFILE" >/dev/null
fi
databricks apps deploy "$APP" --source-code-path "$FILES/.build" --profile "$PROFILE" >/dev/null
databricks apps get "$APP" --profile "$PROFILE" -o json | python3 -c 'import json,sys; print(json.load(sys.stdin)["url"])'
