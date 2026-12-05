"""Compatibility entry point for the deterministic Node/Playwright browser suite."""
import subprocess
import sys
from pathlib import Path

raise SystemExit(subprocess.call([
    "node", str(Path(__file__).with_suffix(".mjs")), *sys.argv[1:]
]))
