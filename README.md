# t3-factory

A durable, policy-driven software factory built on [T3 Code](https://t3.codes/) workflow primitives, with a live React Flow dashboard.

## Status

Currently implemented and validated end-to-end (Stages 01–03 local):

1. **`preflight` (`pre-check`)** — Read-only Tech Lead analysis, deterministic handoff linter (`verify-handoff`), repo policy engine (`apply-policy`), open PR overlap detection (`detect-pr-conflicts`), parallel blocker advisor, and human review gate.
2. **`implementation`** — Isolated git worktree creation (`prepare-worktree`) and scoped worker execution (`implement`) with strict `allowedPaths` / `stayClearPaths`.
3. **`validation` (local)** — Deterministic diff & scope verifier (`verify-diff`), complete `changes.patch` capture (including untracked files), non-shell check runner (`checks` supporting npm/pnpm/bun scripts, `pnpm --filter <pkg> <action>`, and structured `argv` checks with canonical symlink containment), and post-check fingerprint re-verification.

Planned stations declared in `workflows/factory/topology.json`:
- `validation` delivery (`cleanup`, `draft-pr`, `wait-ci`)
- `review` (independent blind review panel + `04 -> 02` rework loop)
- `staging` and manual `release`

## Layout

```text
t3-factory/
├── workflows/
│   ├── factory.ts                  # Main composition & default model config
│   └── factory/
│       ├── schemas.ts              # Shared Effect schemas (uses T3's global Schema)
│       ├── topology.json           # Stage/step catalog for React Flow UI
│       ├── policies/
│       │   └── example.json        # Policy template (repo policies are gitignored)
│       ├── shared/
│       │   ├── glob.ts             # Path normalization & glob matching
│       │   └── telemetry.ts        # Replay-safe events, redacted artifacts, manifest
│       └── stages/
│           ├── preflight/
│           ├── implementation/
│           └── validation/
├── apps/
│   └── factory-ui/                 # Local SQLite-backed live dashboard (React Flow + Vite)
└── scripts/
    └── install.sh                  # Symlinks workflows and UI into ~/.t3/
```

## Install

```bash
git clone https://github.com/santigamo/t3-factory.git
cd t3-factory
chmod +x scripts/install.sh
./scripts/install.sh
```

> Repo-specific policies are loaded in order from:
> 1. `<repo>/.t3/factory.policy.json`
> 2. `~/.t3/workflows/factory/policies/<repo-name>.json`
> 3. Built-in safe defaults

Start the UI locally:

```bash
cd apps/factory-ui
bun install && bun run build
python3 server.py
```

## Design Goals

- **Repo-agnostic core:** project-specific rules, risk floors, checks, and worker models live in policy JSON, never in workflow code.
- **Deterministic safety gates:** zero-token verification for scope, symlinks, diffs, local commits, deleted exports, markdown links, and checks.
- **Replay-safe telemetry:** redacted artifacts, patch snapshots (including untracked files), and deduplicated `events.jsonl` under `~/.t3/factory-runs/<rootRunId>/`.

## License

MIT
