#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T3_HOME="${T3_HOME:-$HOME/.t3}"

mkdir -p "$T3_HOME/workflows" "$T3_HOME/apps"

ln -sfn "$ROOT/workflows/factory.ts" "$T3_HOME/workflows/factory.ts"
ln -sfn "$ROOT/workflows/factory" "$T3_HOME/workflows/factory"
ln -sfn "$ROOT/apps/factory-ui" "$T3_HOME/apps/factory-ui"

echo "Linked:"
echo "  $T3_HOME/workflows/factory.ts -> $ROOT/workflows/factory.ts"
echo "  $T3_HOME/workflows/factory    -> $ROOT/workflows/factory"
echo "  $T3_HOME/apps/factory-ui      -> $ROOT/apps/factory-ui"
echo ""
echo "Note: add repo-specific policies in <repo>/.t3/factory.policy.json"
echo "      or $ROOT/workflows/factory/policies/<repo-name>.json (gitignored)."
