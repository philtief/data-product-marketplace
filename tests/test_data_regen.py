"""The checked-in sample must match the public seed and generator exactly."""
from pathlib import Path
import os
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]


def test_data_regeneration():
    path = ROOT / "prototype/data.js"
    before = path.read_bytes()
    subprocess.run([sys.executable, str(ROOT / "tests/gen_data.py")], cwd=ROOT, env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}, check=True, capture_output=True)
    assert path.read_bytes() == before
