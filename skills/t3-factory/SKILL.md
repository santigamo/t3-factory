---
name: t3-factory
description: Operate the t3-factory durable workflow via the official `t3 workflow` CLI — check/init repo policies, launch runs, inspect progress/artifacts, answer `revision-humana`, and cancel runs safely. Use when asked to run a task through the factory, check a factory run, or configure a repo policy.
---

# Operating t3-factory

Use the official **`t3 workflow` CLI** directly. The Factory UI (`http://127.0.0.1:4319`) is for humans inspecting graphs and answering review gates — agents should not go through the UI HTTP API.

## 1. Check or initialize the repo policy first

The factory is zero-config for repos with standard scripts (`check:fast`, `check`, `typecheck`, `lint`, `test`, or Python `ruff`/`pytest`), and **fail-closed** when no checks are found.

```bash
# Inspect effective policy (explicit file or zero-config inference). Exits 1 if unconfigured/invalid.
bun run policy:check --json /abs/path/to/repo

# Optional: scaffold <repo>/.t3/factory.policy.json pre-filled from detection (never overwrites without --force)
bun run policy:init /abs/path/to/repo
```

Policy lookup order:
1. `<repo>/.t3/factory.policy.json`
2. `$T3_HOME/factory/policies/<repo-name>.json`
3. `$T3_HOME/workflows/factory/policies/<repo-name>.json`
4. Zero-config inference (`source: "inferred"`)

## 2. Launch a run

Pass a unique idempotency `--key` and a JSON `--input` with absolute `project` path and full `task` description (plus optional `label`, `prNumber`, `baseSha`, `kind`).

```bash
t3 workflow start factory \
  --key "my-task-v1" \
  --input '{"project":"/abs/path/to/repo","task":"# Task title\n\nFull brief and acceptance criteria..."}' \
  --json
```

Notes:
- Reusing the same `--key` returns the existing run instead of starting a duplicate.
- Optional overrides in `--input`: `baseSha`, `prNumber`, `kind` (`"new"` | `"review-fixes"`), `label`, `techLeadModel`, `advisorModel`.
- Optional `beadMeta` (`{ id, issueType, priority, labels, parent: { id, title } | null, hasAcceptanceCriteria }`, from `bd show <id> --json`) shows the task's tracker facts in the UI from second 0. The Factory UI adds it when you launch from a loaded bead.
- Stage 01 returns a `ficha` (tipo, impacto, objetivo, porQue, origen) so a human can tell what the task is and why. `origen` and `porQue` are `null` when the task doesn't state them; they are never inferred.

## 3. Monitor & inspect

```bash
t3 workflow list
t3 workflow show <runId>
t3 workflow questions
```

Redacted run artifacts live under `$T3_HOME/factory-runs/<rootRunId>/` (`manifest.json`, `events.jsonl`, `artifacts/handoff.json`, `policy.json`, `advice.json`, `worker.json`, `diff.json`, `changes.patch`, `checks/`).

**Warning:** `changes.patch` is redacted for review — **never apply or commit it directly.** Inspect the real git worktree reported in `checkout.json` / `implementation` step output instead.

## 4. Answer `revision-humana`

When a `pre-check` child run waits on `revision-humana`, target the **`pre-check` child run ID** (not the parent `factory` run ID):

```bash
t3 workflow signal \
  --run <preCheckChildRunId> \
  --wait revision-humana \
  '{"accion":"implementar","decisiones":[{"id":"b1","respuesta":"<exact label from opciones>","nota":"..."}]}'
```

- Valid `accion`: `"implementar"`, `"parar"`, or `"cerrar"` (only when `veredicto === "yaResuelto"`).
- When a blocker includes `optionIds` (e.g. `pr-conflict` / `pr-conflict-unknown`), include `"optionId": "<id>"` and make sure `"respuesta"` matches that option's exact `label`.
- **Never** auto-approve real product, security, scope, or data-integrity blockers without explicit human direction.

## 5. Cancel or resume

```bash
t3 workflow cancel <runId> --reason "short reason" --json
t3 workflow resume <runId>
```

## 6. Trust & safety boundaries

- `.t3/factory.policy.json` executes commands (`checks` and `structuredChecks`). Treat policy edits like CI config edits and review them carefully.
- After editing internal modules under `workflows/factory/`, run `bun run check:syntax && bun test` and restart the T3 server if changes are not picked up automatically.
