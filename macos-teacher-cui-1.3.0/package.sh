#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This script must run on macOS; Apple frameworks cannot be cross-linked from Windows or Linux." >&2
  exit 2
fi

export CARGO_TARGET_DIR="$SCRIPT_DIR/target"
export CARGO_HOME="${CARGO_HOME:-$ROOT/.cargo-home}"
export MACOSX_DEPLOYMENT_TARGET="13.0"

cd "$ROOT"
if [[ -x "$ROOT/scripts/codesign-identity.sh" ]]; then
  APPLE_SIGNING_IDENTITY="$("$ROOT/scripts/codesign-identity.sh")"
  if [[ "$APPLE_SIGNING_IDENTITY" == "-" || -z "$APPLE_SIGNING_IDENTITY" ]]; then
    echo "A stable macOS signing identity is required; refusing an ad-hoc package." >&2
    exit 1
  fi
  export APPLE_SIGNING_IDENTITY
  echo "Using macOS signing identity: $APPLE_SIGNING_IDENTITY"
fi

npx tauri build \
  --config src-tauri/tauri.conf.json \
  --config macos-teacher-cui-1.3.0/tauri.macos.conf.json

echo "macOS artifacts are under: $SCRIPT_DIR/target/release/bundle"
find "$SCRIPT_DIR/target/release/bundle" -maxdepth 2 \( -name '*.app' -o -name '*.dmg' \) -print
