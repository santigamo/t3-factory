#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T3_HOME="${T3CODE_HOME:-${T3_HOME:-$HOME/.t3}}"
BACKUP=false

for arg in "$@"; do
  case "$arg" in
    --backup) BACKUP=true ;;
    *)
      echo "Usage: $0 [--backup]" >&2
      exit 2
      ;;
  esac
done

check_cmd() {
  local cmd="$1" required="$2"
  if command -v "$cmd" >/dev/null 2>&1; then
    echo "  [ok] $cmd ($(command -v "$cmd"))"
  elif [ "$required" = "yes" ]; then
    echo "  [MISSING] $cmd (required)" >&2
    MISSING=1
  else
    echo "  [warn] $cmd not found (optional)"
  fi
}

MISSING=0
echo "Checking dependencies:"
check_cmd git yes
check_cmd node yes
check_cmd python3 yes
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "  [MISSING] node >= 22 required for --experimental-strip-types (found v$(node -p 'process.versions.node' 2>/dev/null || echo unknown))" >&2
  MISSING=1
else
  echo "  [ok] node v$(node -p 'process.versions.node')"
fi
check_cmd t3 no
check_cmd gh no
check_cmd bun no
check_cmd bd no
if [ -f "$T3_HOME/userdata/statev2.sqlite" ]; then
  echo "  [ok] $T3_HOME/userdata/statev2.sqlite"
else
  echo "  [warn] $T3_HOME/userdata/statev2.sqlite not found (open T3 Code once before launching Factory UI)"
fi
if [ "$MISSING" -ne 0 ]; then
  echo "Install missing required tools and re-run." >&2
  exit 1
fi

safe_link() {
  local src="$1" dst="$2"
  if [ -L "$dst" ]; then
    ln -sfn "$src" "$dst"
  elif [ -e "$dst" ]; then
    if [ "$BACKUP" = true ]; then
      local bak="${dst}.bak.$(date +%Y%m%d%H%M%S)"
      mv "$dst" "$bak"
      echo "  [backup] moved $dst -> $bak"
      ln -s "$src" "$dst"
    else
      echo "  [ERROR] $dst exists and is not a symlink (re-run with --backup to move it safely)." >&2
      exit 1
    fi
  else
    ln -s "$src" "$dst"
  fi
  echo "  [link] $dst -> $src"
}

mkdir -p "$T3_HOME/workflows" "$T3_HOME/apps" "$T3_HOME/factory/policies"

# Preserve existing repo-specific policies before replacing real directories
OLD_POLICIES="$T3_HOME/workflows/factory/policies"
if [ -d "$OLD_POLICIES" ] && [ ! -L "$T3_HOME/workflows/factory" ]; then
  for f in "$OLD_POLICIES"/*.json; do
    [ -e "$f" ] || continue
    base="$(basename "$f")"
    [ "$base" = "example.json" ] && continue
    if [ ! -e "$T3_HOME/factory/policies/$base" ]; then
      cp "$f" "$T3_HOME/factory/policies/$base"
      echo "  [migrate] $base -> $T3_HOME/factory/policies/$base"
    fi
  done
fi

echo "Linking into $T3_HOME:"
safe_link "$ROOT/workflows/factory.ts" "$T3_HOME/workflows/factory.ts"
safe_link "$ROOT/workflows/factory" "$T3_HOME/workflows/factory"
safe_link "$ROOT/apps/factory-ui" "$T3_HOME/apps/factory-ui"

echo ""
echo "Done. Notes:"
echo "  - Repo-specific policies live in <repo>/.t3/factory.policy.json"
echo "    or $T3_HOME/factory/policies/<repo-name>.json (preserved across updates)."
echo "  - Restart the T3 server after 'git pull' when internal modules under workflows/factory/ change."
echo "  - Build the UI once: bun run ui:build"
echo "  - Start the UI:      bun run ui"
echo "  - Check a policy:    bun run policy:check <repo-or-file.json>"
