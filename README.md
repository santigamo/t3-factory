<p align="center">
  <img src="docs/images/banner.png" alt="t3-factory: agents build, checks verify, you decide" width="100%">
</p>

# t3-factory

A durable, policy-driven software factory built on [T3 Code](https://t3.codes/) workflow primitives. A read-only Tech Lead agent plans each task, a worker agent implements it in an isolated git worktree, deterministic checks verify the result, and the factory opens a draft PR and waits for its CI. When there is a real doubt, the run stops and asks you. Runs survive a T3 restart and pick up where they left off, and a local dashboard shows each one step by step.

```mermaid
flowchart TD
  T([Task]) --> E
  subgraph E["01 Encargo · plan"]
    direction LR
    TL["Tech Lead plans<br/>(read-only)"] --> P["Policy sets risk<br/>and checks"] --> Q{"Real doubt?"}
    Q -- yes --> A["Advisor gives<br/>a second opinion"] --> H[/"You decide"/]
  end
  E --> W
  subgraph W["02 Taller · build"]
    direction LR
    WT["Isolated worktree"] --> I["Agent implements"]
  end
  W --> V
  subgraph V["03 Pruebas · verify"]
    direction LR
    D["Diff stays in scope"] --> C["Lint, typecheck, tests"] --> F["Tree intact"] --> PR["Draft PR"] --> CI["CI green"]
  end
  V --> R([Draft PR ready for you])
```

## Screenshots

**A run from start to finish.** Every stage and step with its status, time, model and what it would cost at API prices; check logs and diffs open on demand.

![A completed run: three stages, 3/3 checks, 1m 54s](docs/images/run-completed.png)

**When the run needs you.** The question, what the Tech Lead and the advisor recommend, and side questions answered in a separate thread without touching the run.

![Human review: one decision with three options and a side question](docs/images/human-review.png)

## Status

Implemented (Stages 01–04):

1. **`preflight` (`pre-check`)** — Read-only Tech Lead analysis, deterministic handoff linter (`verify-handoff`), strict fail-closed policy engine (`apply-policy`), Forge PR overlap check (`detect-pr-conflicts`, supports `github` or `none`), parallel blocker advisor, and human review gate with stable option IDs.
2. **`implementation`** — Isolated git worktree owned by `rootRunId + branch` (supports `resumeWorktree` for rework loops) and scoped worker execution (`implement`). The worker has one order for the plan's quick checks (`scripts/taller-check.ts <rootRunId>`: several at once, what fails tried again alone, only the failures printed); the full one is left to `validation`, and when the plan does not ask for it and the policy sets `ciRunsFullCheck`, the worker is told not to run it by parts either.
3. **`validation` (local)** — Deterministic diff & scope verifier (`verify-diff`, separates `diffBase` and `expectedHead`), complete review patch capture (`changes.patch`, including untracked files), non-shell check runner (`checks`: scripts validated against `baseSha:package.json`, `pnpm --filter <pkg> <action>`, and structured `argv` checks with canonical symlink/dangling-ancestor containment), and post-check fingerprint re-verification. With `cleanup` in the policy, an agent first trims the change itself (never its tests), and its work stays only if it did not touch anything else, made the change no bigger and the checks still pass: otherwise it is undone whole. Then **`draft-pr`** commits exactly the verified paths (repo hooks off: the repo's checks already ran), pushes without force and opens a draft PR with the Tech Lead's title and summary. With `protection` in the policy, and only when the plan asks for a negative test, **`probar-trozos`** then undoes the change part by part in copies of the worktree while CI runs, to see which parts no test of the change misses (the reviewers get them as facts; it blocks nothing). Then **`wait-ci`** lets T3 watch the PR (no tokens while waiting) and reads the checks on that exact commit, requiring the base branch's required checks (rulesets and branch protection) and counting any red check. Every part is idempotent, so a replay after a crash reuses the commit, the push or the open PR.

4. **`review`** (only with `review` in the repo's policy) — A panel of read-only agents, all started at once and blind to each other, reads the published commit; a deterministic filter drops findings that cite code that is not there and a verifier checks the serious ones in the code. What stays open blocks the merge. With `fixRounds: 1` the confirmed ones go back to the Taller once, onto the same branch and PR, and a second pass looks at that fix; what touches the design or nobody could check waits for a person first.

A failed local check is sorted without reading its log (every tool prints differently). If the machine could not run it (the wrapper's infrastructure exit codes, or a program that does not start), or it timed out after a long run, the run **pauses** and `t3 workflow resume` runs the checks again. Anything else is retried once: passing on the retry is a warning (a flaky or slow test). Failing twice sends the run **back to the Taller once**, in the same worktree, with the end of the log: the worker, who knows its change, either fixes it or says the failure is not its doing (`checkAjeno`) without touching anything. Pruebas runs again; a fix that still fails stops the run, a failure the worker judged foreign pauses it. A structured check with its own `cwd` is never wrapped.

The run ends with `artifacts/final.json`, written by the factory on every way out (finished or stopped) and never rewritten: the PR and its commit, the CI verdict with failing checks, risk, decisions, warnings, the factory and policy versions, and deterministic signals for measuring runs later (plan fixed by the lint, human review, CI green on the first try). `listoParaMerge` is true only with green CI, no rule asking for a human approval on the files that really changed and, where the policy asks for a review, a complete and clean one of that very commit; `bloqueosMerge` says why not. It is the contract for whoever supervises runs (an agent outside the factory); merging, staging and production stay with that supervisor.

When the Tech Lead finds that a task should not be attempted as it is, it returns it instead of planning it: `fueraDeAlcance` in `final.json` with a reason from a closed list (`ambigua`, `epica`, `consulta`, `no_verificable`, `fuera_del_repo`), why, what would make it doable and, for an epic, the 2 to 6 runs it splits into. The run stops in Encargo without asking anyone and the UI shows it as returned (*devuelto*), not as a failure; the supervisor decides what to do with it. If a few decisions would be enough, the verdict is `revisar` and the human review asks them.

What happens to the PR afterwards goes to `outcomes.jsonl` in the run's folder, append-only:

```bash
bun run outcomes sync [rootRunId…]   # read each PR on GitHub (0 tokens): merged as delivered or with extra commits, closed, reverted
bun run outcomes record <rootRunId> --decision approve|request_changes|close|defer [--reason scope|bug|design|tests|ci_flake|superseded|duplicate|other] [--note "…"] [--actor supervisor|human]
bun run outcomes show <rootRunId>
bun run outcomes index                # rebuild the global index (sync and record do it too)
```

"Merged as delivered" comes from GitHub, never from the supervisor's word: the PR's head right before the merge must be the factory's commit. Commits someone added after the factory's are logged too (sha, author, date, subject).

### Data kept for later analysis

T3 Code compacts its event log about a day later, and a deleted thread takes its conversation along. So the factory freezes each run's data next to its artifacts before waiting on the human review, right after the workshop and at every exit; cancelling from the UI freezes too, and `outcomes sync` freezes every run first (for runs cancelled from elsewhere, crashed or held). It is best effort and runs in child processes: it never changes how a run ends nor blocks the T3 server.

- `artifacts/metrics.json`: per-turn metrics of every agent step (tokens, cache, context, tools, speed, models) and run totals by model. Each freeze merges into the last: a value once captured is never replaced by a missing one.
- `artifacts/conversations/*.jsonl`: every item of each agent thread (messages, reasoning, tool calls and output), secrets redacted and very long strings cut.
- `<runs>/index.jsonl` (`~/.t3/factory-runs/index.jsonl`): one line per run (outcome, PR, CI, signals, tokens, what happened to the PR, last decision), rebuilt from the runs' own files.

```bash
bun run outcomes link <rootRunId> --pr <n|url>   # a PR finished and opened by hand counts as this run's result
bun run freeze <rootRunId…> | --all   # freeze by hand, then rebuild the index
```

All of it stays on this machine under `~/.t3/factory-runs/` (folders `0700`, files `0600`); nothing is published.

Nothing inside 01–04 is left as planned: 05 (staging) and 06 (production) are drawn in `workflows/factory/topology.json` but belong to the supervisor.

## Layout

```text
t3-factory/
├── package.json                    # Root test & syntax check scripts
├── workflows/
│   ├── factory.ts                  # Main composition & runStage helper
│   └── factory/
│       ├── schemas.ts              # Schema composer (uses T3's global Schema)
│       ├── env.d.ts                # Ambient T3 runtime globals
│       ├── topology.json           # Stage/step catalog for React Flow UI
│       ├── policies/
│       │   └── example.json        # Generic policy template
│       ├── shared/
│       │   ├── paths.ts            # Single T3_HOME resolver (T3CODE_HOME || T3_HOME || ~/.t3)
│       │   ├── git.ts              # Shared shell-free git helpers
│       │   ├── glob.ts             # Path normalization & glob matching
│       │   ├── forge.ts            # Minimal Forge port (github via gh | none)
│       │   ├── schemas.ts          # Common schemas
│       │   ├── final.ts            # final.json: the run's contract for the supervisor
│       │   ├── outcomes.ts         # outcomes.jsonl: what happened to the PR, decisions
│       │   ├── archive.ts          # Freezes metrics and conversations at close (via archive.py)
│       │   ├── runs-index.ts       # Global index of runs (index.jsonl)
│       │   └── telemetry.ts        # Replay-safe events, iteration-scoped redacted artifacts
│       └── stages/
│           ├── preflight/
│           ├── implementation/
│           ├── validation/
│           └── review/
├── apps/
│   └── factory-ui/                 # Local SQLite-backed dashboard: task list, run trace, human review
│                                   # (archive.py freezes a run's metrics and conversations)
├── tests/                          # Unit tests (bun test)
└── scripts/
    └── install.sh                  # Safe symlink installer (--backup) + dep check
```

## Requirements & Compatibility

- **OS:** POSIX (macOS / Linux). Uses process-group kill (`process.kill(-pid)`) and `/dev/null` for untracked diffs.
- **T3 Code:** tested against `t3 v0.1.17` (`T3.workflow`, `T3.invoke`, `T3.step`, `T3.agent`, `T3.wait`, `T3.stop`, `Effect`, `Schema`, `Option`). Note that `apps/factory-ui/server.py` reads T3's local `statev2.sqlite` schema in read-only mode; T3 schema upgrades may require UI reader updates.
- **Tools:** `git`, `node` (>= 22, `--experimental-strip-types`), `python3` (stdlib only). Optional: `gh` (for PR conflicts unless `forge: "none"`), `bun` (for UI build & unit tests), `bd` (for optional Beads picker in the UI).

## Install & Update

```bash
git clone https://github.com/santigamo/t3-factory.git
cd t3-factory
./scripts/install.sh              # pass --backup if ~/.t3/workflows/factory or apps/factory-ui are real dirs
```

- Uses `T3CODE_HOME` (or `T3_HOME`, defaulting to `~/.t3`) consistently across `install.sh`, workflows, and `server.py`.
- Existing repo-specific policies in `~/.t3/workflows/factory/policies/` are migrated to `$T3_HOME/factory/policies/` when replacing a real directory.
- **Updates:** after `git pull`, **restart the T3 server** whenever internal modules under `workflows/factory/` change (T3 hot-reloads `factory.ts`, not cached nested imports). The manifest records both `workflowHash` and `factoryCommit`.

Policy lookup order:
1. `<repo>/.t3/factory.policy.json`
2. `$T3_HOME/factory/policies/<repo-name>.json`
3. `$T3_HOME/workflows/factory/policies/<repo-name>.json`
4. **Zero-config inference** (`inferRepoPolicy` — detects `baseBranch`, `forge`, lockfile, `package.json` scripts or Python `pyproject.toml` tools, and conventional R2 directories; still fails closed with `allowNoChecks: false` when zero checks are found)

## Repository Policies (Zero Config + Override)

Zero config means no file is required to get started when your repo already has standard scripts (`check:fast`, `check`, `typecheck`, `lint`, `test`, or Python `ruff`/`pytest`). It **never** disables safety checks — if no checks are detected, the run stops before spending tokens.

```bash
bun run policy:check /path/to/repo     # inspect inferred or explicit policy & fail if unconfigured
bun run policy:init /path/to/repo      # write .t3/factory.policy.json pre-filled from detection
```

See [`workflows/factory/policies/example.json`](workflows/factory/policies/example.json) for a complete, test-validated template covering every supported field.

- **Why it is needed:** the factory itself is repo-agnostic. Without a policy, it does not know your base branch, forge (`github` vs `none`), test commands, high-risk directories, or which models to assign per role/risk — and it intentionally fails closed (`allowNoChecks: false`) instead of reporting a green run with zero checks.
- **What it provides:**
  - Deterministic risk floor (`riskRules[].risk`: `1 | 2` — can raise the Tech Lead's suggestion, never lower it).
  - Required checks (`defaultChecks`, `fullCheck`, per-rule `checks`, and shell-free `structuredChecks` with `argv` only).
  - Guardrails (`requiresNegativeTest`, `requiresFullCheck`). A risk-2 rule asks for a negative test unless it sets `requiresNegativeTest: false`; a risk 2 raised only by the Tech Lead asks for one only when the plan touches code (content such as `.md` or `.html` is exempt). A change of dependencies alone is exempt from that default, also when a review level asks: every path in the plan is a lockfile or a `package.json` (prose aside), and the real diff changes no other field of the manifest than `dependencies`, `devDependencies`, `peerDependencies`, `optionalDependencies`, `overrides` or `resolutions`. Touching `scripts`, say, asks for the test again and stops in Pruebas. Risk, full check and review stay as they were, and a rule that sets `requiresNegativeTest: true` still asks. A plan that requires a negative test but allows no test file stops in Encargo (`viabilidad`), before the Taller runs. When a rule requires the full check, checks the full check provably runs (followed through `package.json` script references, stopping at any `cd`) are dropped so nothing runs twice.
  - Role & risk model routing (`models.techLead`, `models.advisor`, `workerByRisk["1" | "2"]`). `models.advisorFallbacks` (1 to 3 models) are asked in order when the advisor does not answer (out of quota, down, too slow), about blockers and about widening the plan: the first that answers counts as the advisor (for the blockers, `advice.json` says who it was and who it stood in for: `asesor`, `sustituye`). When nobody answers, a blocker is left with the Tech Lead's pick alone and a widening goes to a person.
  - Repo-specific Tech Lead guidance (`contextHints`) without hardcoding trackers, wikis, or conventions into the factory.
  - Human approval before merge: a risk rule with `requiresHumanApproval: true` (its `reason` is the motive) blocks `listoParaMerge` when the real diff touches its paths, not only when the plan did.
  - Heavy checks: `checkWrapper` (`{ argv, commands?, infraExitCodes?, timeoutMs? }`) runs the listed checks (by default the full check only) as `<argv…> <check…>`, e.g. through a script that takes a machine-wide lock. `argv[0]` must be an absolute program, never a shell; its `infraExitCodes` (say a lock not released in time) count as infrastructure, not as a red check.
  - Widening the scope: `scopeExpansion` (absent: a worker that needs a file outside the plan stops the run; `{}`: defaults) lets it ask instead. Small edits to files matching `autoMatch` (test files by default; add generated files or module docs) enter alone, up to `maxLinesPerFile` (30) and `maxFiles` (3). Dropping or skipping tests and assertions never passes alone, as far as a text comparison can tell. Anything else goes to the read-only advisor (`advisor: false` sends it to a person), which widens only on a clear "direct consequence". A person decides (wait `ampliar-alcance`, 2 days) when the path enters a new risk-2 or approval rule, is a protected file (manifests, lockfiles, CI, tool config, agent instructions), was closed by whoever launched the run, or the advisor is not sure. After each turn the real diff is measured: an approval of the judge or the advisor that no longer fits what was approved is decided again on the real diff; a person approves the path itself. What the worker edits outside the plan without asking goes the same way instead of stopping the run (more than 30 such files do stop it). Every file added is in `final.json` (`ampliaciones`) and in the PR body, and its checks join the run's. The judge looks at size and form, not meaning: read those edits first in the review.
  - Review (04): `review` (absent: the run ends with CI green) sends the published commit to a panel of read-only agents. `levels` `"1"` and `"2"` are required and `"0"` optional; each has `seats` (`{ id, model, lenses }`), and a lens is a built-in (`decisiones`, `datos`, `confianza`, `reversion`, `fallos`, `estructura`, `reglas`, `seguridad`) or a file: absolute, or inside the repo and then read from the base commit, never from the PR. The first six are guides in `stages/review/lenses/<id>.md`, read when the factory loads (restart T3 after changing one). A seat can mix them with the repo's own, which is how a project adds its rules: `"lenses": ["datos", "docs/review/accounting.md"]`. A lens written for another procedure may leave something to a reviewer the factory does not have: read it before using it alone. The Tech Lead proposes the level; risk 2, a path in a level's `match` or a diff over level 0's `maxLines` raise it. Reviewers do not see each other. Findings that cite code that is not there are dropped, `verifier` checks blockers and majors in the code, reading the design the task or the decisions cite (as it was in the base commit when it is in the repo) and whether the data can bring that case, and a serious finding closes only if it is false or no more than a minor (`rebajados`, listed in the report, also when fixing it would touch the design: a minor never asks or blocks). What stays open, a reviewer that never answered or one that says it left files unread blocks `listoParaMerge`. Use models from different providers across seats: they miss different things. `fixRounds` (0 by default: 04 only reports) set to `1` gives it one round back: confirmed findings that need no design change are sent to the Taller in the same worktree, the serious ones that touch the design or could not be checked are first decided by a person (wait `decidir-hallazgos`, 2 days: fix (and, in `abre`, the files or folders outside the plan the fix may touch: they come in without asking again, also closed ones, but never protected files), accept with a reason or leave open; a confirmed one the verifier relates to one that was accepted is not sent, it stays open; no answer leaves them open and the rest goes on), and the fix becomes a second commit on the same PR with checks and CI again. The second pass sends that commit alone to the seats that found what was sent to fix, minors aside (the whole panel and change if the fix raised the level) and asks the verifier whether each finding is really fixed. There is never a third pass: what is still open blocks, and `enVuelta` says whether it is new, the round did not fix it or it was never sent. `agreedMinors` (absent: none; 2 to 8) lets minors go along with a round that is happening anyway: when at least that many reviewers saw the same one and the verifier confirms it in the code as real and local, the Taller fixes it too. It never starts a round, and one that is not fixed goes back to being a minor. What is the same as something already decided (a fix, an acceptance, an open one) stays out, and without `checkMinors` only the first 40 are compared. An incomplete review does not go back. A round that fails before reaching the PR leaves the reviewed delivery as it was, with its findings open. `security` (`{ model, match, level, lenses }`; only `model` is required) adds a security reviewer to the panel from `level` (2) up, and at any level when the change touches a path in `match` (by default the usual ones in any repo: auth, sessions, permissions, tokens, webhooks, uploads, migrations, CI, containers), with the built-in lens `seguridad` or your own files. `checkMinors: true` sends the minors to the verifier too (all of them, without the severity each reviewer gave): a false one is dropped, one it calls serious counts and blocks like any other, and the ones several reviewers saw come already merged, so `agreedMinors` needs no extra agent. Without a clear word a minor stays a minor. `trial: true` in a seat puts a model to the test: its findings are checked and count like the rest, but it gets one try, never looks at a fix, and if it fails the review is not incomplete. `fallbacks` in a seat or in `security` (1 to 3 models, not for one on trial) take its place with the same lenses when it does not answer, instead of a second try: what they find is recorded as theirs (`model`, `sustituye`). Each level needs at least one seat that is not on trial. `secondOpinion` (`{ models, max }`, 6 findings per run by default, up to 24) has somebody of another provider judge a sample of the verifier's findings again, blind, serious ones first and then minors from each reviewer in turn. Each finding goes to the first of `models` whose maker did not find it, nor the same failure under another id; the verifier's own maker is not allowed in the list, a maker with a finding the verifier said nothing of judges nothing in that run, and a model whose maker the factory does not know is refused. It runs after the verifier, 10 minutes at most, and its answer changes nothing in the run. Every first pass writes `artifacts/revisores.json`: one row per finding as each reviewer gave it, with its severity then and now, its kind (a fixed list: `alcance`, `datos`, `seguridad`, `despliegue`, `fallos`, `estructura`, `tests`, `reglas`, `otro`), whose duplicate it is, the version of the factory, and both opinions with whether they agree (on it being true and on it being serious, nothing else). It also has a hash of the text each lens had (`huellasLentes`), so reviews made with the same guides can be told apart from the rest across versions. It is what a comparison of reviewers is made from. `negativeTest: true` in a level asks the changes reviewed at it for a negative test: the worker is told when the plan already points to that level, and if it is missing when the review starts it is one more confirmed finding (`N1`), found without a model. It is not asked of docs, of a change of tests alone, or of paths whose risk-2 rules opt out (`requiresNegativeTest: false`).
  - Cleanup: `cleanup` (absent: none) is `{ model, minLines, timeout }`; it runs once, before the checks, when the change adds at least `minLines` (30) of its own code, and never on a fix.
  - What the tests protect: `protection` (absent: nobody looks) is `{ runners, minutes?, parallel? }`. A runner says how to run given test files, `{ match, cwd?, argv }`: the first whose `match` takes a changed test runs it from `cwd` as `<argv…> <files…>` (never a shell). Every hunk of production code, and every added `if` that leaves (`return`, `throw`…), is undone alone in a light copy (dependencies by links) and the changed tests run; it stops after `minutes` (3) with `parallel` (2) copies (1 if two runs of the tests get in each other's way: a port, a database). Files the tests of the change do not even load are said apart (`sinCargar`). A repo package used through its build has no build in the copy, and then it says it could not look. A part nobody misses is a fact for the reviewers, not a finding: refactors have them. With it the worker only watches its negative test fail once, instead of breaking the code by hand.
  - Parked PRs: `parkedPrDays` (absent: every overlap is asked). When the only doubt of a plan is that open drafts without activity for that many days touch its files, and the advisor picks "in parallel" with high confidence, the run goes on without asking; `decisionesAsesor` in `final.json` says so.
  - Live PRs: `activePrConflicts` (`"ask"` by default). With `"advisor"` the same goes for PRs somebody is working on, when the advisor also judges that there was no need to ask; the other files of that PR stay closed, and only a person can open one. `activePrAskPaths` (globs, e.g. migrations, contracts or the lockfile) keeps the question when the plan and that PR both touch one of those areas, even in different files, or when the PR has too many files (100) to see them all, with or without this list. A clash is noticed only when both change at least one file in common.
  - Pull requests: `prTitlePattern` (regex the PR title must match, checked before the worker runs), `ciTimeout` (`"45 minutes"` by default) and `ciRequiredChecks` (checks to wait for besides the base branch's required ones). `ciRunsFullCheck: true` declares that the PR's CI, on drafts too, runs everything in `fullCheck`: only then is the worker told to leave it alone when the plan does not ask for it. A red CI stops the run, so set it only where the checks outside the plan rarely fail. `prTemplate: true` makes the PR body follow the repo's pull request template (`.github/pull_request_template.md` and GitHub's other default places, read from the base branch): the Tech Lead fills every `##` section in order, the plan lint rejects a missing, reordered or empty section, and draft-pr adds the checks it ran under the section the Tech Lead names. The sections may carry decisions, so it is meant for private repos; without it, or without a template, the body is the default one (summary, files, checks). The text is written with the plan, so the implementer corrects what its work made untrue; with the template the body also says where it left the plan and what it ran (`desvios` and `pruebasEjecutadas` in `final.json`, always).
- **How to configure a repo:** copy `workflows/factory/policies/example.json` to `<repo>/.t3/factory.policy.json` (versioned with the repo) or `$T3_HOME/factory/policies/<repo-name>.json` (local/private), adjust `baseBranch`, `forge`, `defaultChecks`, `fullCheck`, `riskRules`, and models, then verify with `bun test` (or `validatePolicy` in `workflows/factory/stages/preflight/apply-policy.ts`).

## For AI Agents

Whatever a run asks a person is a T3 question (`ask`), one per doubt or finding: it shows under «Needs you» in T3 Code, on the phone too, and can be answered there, from the factory's page or with `scripts/runs.ts answer`. The run's last step, `resumen-uso`, has its tokens and what they would cost at API prices, and its tags the repo and the task (`repo:…`, `tarea:…`).

See [`skills/t3-factory/SKILL.md`](skills/t3-factory/SKILL.md) for a concise guide to operating the factory directly via the `t3 workflow` CLI (checking/initializing policies, launching runs, inspecting artifacts, and answering `revision-humana`).

## Build & Run UI

```bash
cd apps/factory-ui
bun install && bun run build
python3 server.py                 # listens on http://127.0.0.1:4319
```

Three levels: the task list (what waits for you, what runs, what finished; each run with its tokens in, the cache share, tokens out and output speed, split by model on hover), one run as stages and steps that open on demand (each step says what it does and what came out; its numbers, diffs, check logs and raw data one click further; a *Estadísticas* tab adds up time, tokens, speed and cost per step), and the human review inside its step. A run opens with its brief exactly as it was sent, from second 0 and with who launched it (`launchedBy`): the first lines in place and the whole text in the side panel, with formatting or as plain text. The Tech Lead's reading of it (the ficha) sits below. The workflow graph is a secondary tab.

**Cost.** What each agent step would cost at API prices, taken once a day (every hour while it fails) from OpenRouter's public catalogue (`apps/factory-ui/prices.py`; kept with their history in `<runs>/prices.json`, so an older run keeps its price; `FACTORY_UI_PRICES=off` never asks). Nothing about your runs is sent. With a subscription nobody pays it; it is for comparing. A model without a price, or a turn whose tokens were not recorded, says «sin dato»; a sum with something missing says «≥».

**Decisions.** The Tech Lead writes each blocker for the person deciding, not the implementer: a one-line product question, how things are today (`hoy`), and what each option changes for the customer or operator (`efectos`), with the technical detail folded away. The handoff lint rejects blockers without them and warns when code names leak into the plain part. Icons mark what the Tech Lead and the advisor pick (the advisor never sees the Tech Lead's pick). Besides the options you can write your own answer (not for PR-conflict blockers, whose options drive the flow); the worker treats it as binding, within the plan's paths.

**Side questions.** In the review, *Preguntar sobre esto* starts a separate T3 thread in the run's project (`t3 thread start`) with the task, plan, blocker and advisor note as context, and shows the reply under the blocker. The run and the Tech Lead's thread are untouched. The thread uses the project's default model and T3's normal permissions; the prompt tells it to only read and answer. Questions are kept in `$T3_HOME/factory/questions/<rootRunId>.json`.

## Trust Model

- `.t3/factory.policy.json` and global policy files execute commands (`checks` and `structuredChecks`). Treat policy files as **trusted code**; review changes to policy files carefully (note that while shell binaries like `sh`/`bash` are blocked in `structuredChecks`, trusted binaries like `node`/`python` can still execute code).
- The UI server only accepts local requests (Host and Origin checks) and JSON bodies on POST, so a web page cannot start runs or side-question threads through it.
- The factory publishes (commit, branch, PR title and body) to repos that may be public. Before anything leaves the machine it stops on sensitive files (`.env*`, keys, `.beads/`) and on secret shapes or local paths in the added lines, the title, the body and the branch. By default the PR body carries only the summary (the Tech Lead's, corrected by the implementer where the work made it untrue), the files and the checks; no decisions, notes or task text are added to it, but a model writes that summary, so read it. With `prTemplate: true` it does carry decisions: the template's sections, why the scope was widened, where the work left the plan and what the implementer ran.
- Artifact files under `$T3_HOME/factory-runs/<rootRunId>/` are created with mode `0o700`/`0o600` and recursively redacted. **Do not apply or commit `changes.patch`** directly — it is a redacted review artifact.

## Development & Tests

```bash
bun test
bun run check:syntax
```

## License

MIT
