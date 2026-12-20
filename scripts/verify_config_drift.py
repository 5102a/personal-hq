"""Alias entry point for the KR3.4 config drift check command.

The canonical implementation lives in scripts/check_config_drift.py; this
wrapper only forwards CLI arguments so both names behave identically and stay
read-only, offline and fail-closed.
"""
import sys
from pathlib import Path


sys.path.insert(0, str(Path(__file__).resolve().parent))

from check_config_drift import main


if __name__ == "__main__":
    sys.exit(main())
