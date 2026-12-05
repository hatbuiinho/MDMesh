#!/usr/bin/env bash
# macOS / Linux entry point for the enrollment menu and direct modes such as --reenroll.
set -euo pipefail
set +x
ROOT=$(cd "$(dirname "$0")/.." && pwd)
exec python3 "$ROOT/scripts/enroll-device-adb.py" "$@"
