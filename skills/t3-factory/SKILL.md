---
name: t3-factory
description: Supervise and operate the t3-factory durable workflow via the official `t3 workflow` CLI. Covers the supervisor's role (what it decides alone, what it asks the human), writing a task, launching runs, relaying the human's answers to `revision-humana`, `ampliar-alcance` and `decidir-hallazgos`, reading `final.json`, recording what happened to the PR, policies and cancelling. Use when asked to run a task through the factory, check or supervise a factory run, or configure a repo policy.
---

# Operating t3-factory

Use the official **`t3 workflow` CLI** directly. The Factory UI is for humans inspecting runs and answering review gates — agents should not go through the UI HTTP API. It listens on `127.0.0.1:${FACTORY_UI_PORT:-4319}`; on a server it is reached through an SSH tunnel to that port.

The repo scripts below run with plain Node 22+ from the t3-factory checkout (`node --experimental-strip-types scripts/<name>.ts …`); `bun run <name>` is the same thing where Bun is installed. `bun` is only needed to build the UI and run the tests.

## 0. The supervisor's role

The factory takes one clear task to a draft PR with its CI read (01 Encargo → 02 Taller → 03 Pruebas, and 04 Inspección where the policy has `review`) and stops. The **supervisor** is the agent outside the factory that launches runs, follows them, reads their result and is the human's only interlocutor. Merging, staging and production are the supervisor's side, under the repo's own rules, never the factory's.

**Decides alone**
- Launch a run the human asked for (one task, one run), and follow it with `t3 workflow list/show`.
- Read `final.json` and report it (section 7). Run `outcomes sync` and record its own decisions (section 8).
- Recover a run hit by infrastructure (a provider timeout, a crashed T3 server, a network error), saying so in the report. First look at its state: a run that is `paused` on a failed step (often with no `final.json`) is resumed with `t3 workflow resume <runId>` on the paused run itself, which may be the `pre-check`, `implementation`, `validation` or `review` child rather than the root; it is never launched again beside it. Only a run that stopped in `preflight` (no `worktreePath` in `final.json`) may be launched again once, with a new `--key`. Once it reached the Taller, its branch exists at least locally (the factory never deletes it) and a new run of the same task derives the same branch and stops on it: ask the human before cleaning up the old worktree and branch, or relaunch with a new `label`. A stop caused by the task, the plan, the checks or CI is not retried blindly.
- Cancel a run the human asked to stop, or a duplicate it launched by mistake.

**Asks the human, always**
- Every `revision-humana` blocker. The supervisor relays the question and the human's answer (section 4); it never picks an option itself, not even when the Tech Lead and the advisor agree.
- Every finding in `decidir-hallazgos` (section 4c). Accepting one is always the human's word, never the supervisor's.
- What to do with a returned task (`fueraDeAlcance`): refine it with the human, then launch the result as new runs (section 7).
- Anything `final.json` puts in `motivosAprobacion` (paths that need a human approval), and any merge the repo's rules do not already allow the supervisor to do.
- Changing a policy (any file in the lookup order of section 1): it runs commands and moves risk floors.

**Never**
- Merges because `listoParaMerge` is true. It is necessary, not sufficient: the repo's own review process (reviews, verifiers, risk levels) still applies on top, and the supervisor follows it.
- Applies `changes.patch`, pushes to the factory's branch while a run is live, or edits the run's artifacts. `final.json` is never rewritten; what happens later goes to `outcomes.jsonl`.
- Pastes task text, decisions or notes into a PR of a repo whose policy does not set `prTemplate`: the factory keeps them out on purpose (the repo may be public). With `prTemplate: true` the factory already fills the repo's PR template, decisions included; the supervisor edits it only to add what the run could not know (reviews, the human's approval).

## Writing a task

The Tech Lead plans from the task text alone (plus the repo and what the task cites), so the brief carries what a new colleague would need:

- **Branch name:** pass `label` (`^[a-z0-9][a-z0-9._-]{2,48}$`, case-insensitive) to choose it: `feat/<label>` (`fix/<label>` for `kind: "review-fixes"` or when the Tech Lead's `ficha.tipo` is `fix`; the same name under the other prefix counts as taken), with `.` and `_` turned into `-`. `label` wins over the first line. Without it, a first line `# Task <id>: <title>` (`<id>` letters and digits only) gives `feat/<id>-<title slug, 32 chars>`, a tracker id such as `abc-4kvx` in the first line gives `feat/abc-4kvx`, and otherwise `feat/task-<hash>`.
- **What and why:** the change, who notices it and where it comes from (ticket, design doc and section). The Tech Lead never infers `porQue` or `origen`.
- **Acceptance criteria** that can be checked inside the repo (tests, checks, a reproducible command). Criteria only checkable elsewhere get the task returned as `no_verificable`.
- **Scope hints:** the folders it should touch and the ones it must not. The policy's risk floors, checks, negative tests and worker are chosen from the plan's `allowedPaths`, which the diff verifier then enforces; the human-approval rules are not matched against the plan at all, only against the real diff, in `final.json`.
- **One decision per run.** Several deliverables are an epic: split them first, or the Tech Lead returns the task as `epica` with its parts.
- Design docs outside the repo can be cited by absolute path; the Tech Lead reads them, the PR never quotes them.

## 1. Check or initialize the repo policy first

The factory is zero-config for repos with standard scripts (`check:fast`, `check`, `typecheck`, `lint`, `test`, or Python `ruff`/`pytest`), and **fail-closed** when no checks are found.

```bash
# Inspect effective policy (explicit file or zero-config inference). Exits 1 if unconfigured/invalid.
node --experimental-strip-types scripts/policy-check.ts --json /abs/path/to/repo

# Optional: scaffold <repo>/.t3/factory.policy.json pre-filled from detection (never overwrites without --force)
node --experimental-strip-types scripts/policy-init.ts /abs/path/to/repo
```

Policy lookup order:
1. `<repo>/.t3/factory.policy.json`
2. `$T3_HOME/factory/policies/<repo-name>.json` (`$T3_HOME` is `$T3CODE_HOME`, else `$T3_HOME`, else `~/.t3`)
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
- Optional overrides in `--input`: `baseSha`, `prNumber`, `kind` (`"new"` | `"review-fixes"`), `label`, `techLeadModel`, `advisorModel`, `stayClearPaths` (paths only a person can open during the run, see 4b).
- `decisionesPrevias` in `--input`: what the human already decided about an open PR on the same files, e.g. `[{"id":"pr-conflict","prs":[198],"opcion":"parallel","nota":""}]` (`enqueue`, `stack` or `parallel`). It holds only for the PRs named, the last entry about each one: if another one touches those files, or two entries do not agree, it is a question again (the advisor may settle the rest only if what you sent is `parallel`). `stack` needs a single PR, from the same repo. Send it only when the human said it for this task or said it holds from now on; never deduce it from another run.
- Pass `launchedBy` (who launched it, e.g. `"supervisor"`): the UI shows it next to the brief, which it shows whole from second 0.
- Optional `beadMeta` (`{ id, issueType, priority, labels, parent: { id, title } | null, hasAcceptanceCriteria }`, from `bd show <id> --json`) shows the task's tracker facts in the UI from second 0. The Factory UI adds it when you launch from a loaded bead.
- Stage 01 returns a `ficha` (tipo, impacto, objetivo, porQue, origen) so a human can tell what the task is and why. `origen` and `porQue` are `null` when the task doesn't state them; they are never inferred.

## 3. Monitor & inspect

After launching, wait with one command instead of reading the run again and again (from the t3-factory checkout, 0 tokens, read-only):

```bash
node --experimental-strip-types scripts/runs.ts wait <rootRunId>     # until somebody has to act; 60 minutes by default (--timeout)
node --experimental-strip-types scripts/runs.ts status <rootRunId>   # the same answer, now
```

Run `wait` in the background if your shell cuts long commands. It prints one JSON. `estado` is `en_marcha`, `espera_persona`, `pausado`, `terminado`, `detenido` or `cancelado`, and `siguiente` says what to do:
- `espera_persona`: `pregunta.dudas` lists each open question (`wait`, `id`, `pregunta`, `opciones`, and `conMotivo`: the options T3 takes only with a reason), with the files to read before asking the human (sections 4, 4b, 4c).
- `pausado`: `detalle` says why and `reanudar` is the command, once the cause is gone.
- `terminado` or `detenido`: `final` sums up `final.json` (section 7).

Exit code 3 means the time ran out with the run still going (`agotado: true`): call it again. Right after answering, pass the `clave` you answered with `--skip`, or it may come back with the same one; if some of its questions are still open, `clave` is another one and it does come back.

For anything it does not tell:

```bash
t3 workflow list
t3 workflow show <runId>
t3 workflow questions
```

Redacted run artifacts live under `$T3_HOME/factory-runs/<rootRunId>/` (`manifest.json`, `events.jsonl`, `artifacts/handoff.json`, `blockers.json`, `policy.json`, `advice.json`, `final.json`, `worker.json`, `diff.json`, `changes.patch`, `checks/`).

**Warning:** `changes.patch` is redacted for review — **never apply or commit it directly.** Inspect the real git worktree reported in `checkout.json` / `implementation` step output instead.

## How to answer a question

Every doubt is a question of T3's own: the human can also answer it in T3 Code, on the phone too, under «Needs you». So check it is still open before you ask them, and never answer one they are already answering. To send what they told you, one call per question, from the t3-factory checkout:

```bash
node --experimental-strip-types scripts/runs.ts answer <rootRunId> --wait <dudas[].wait> --choice "<one of opciones, verbatim>" [--note "<their condition or reason>"]
```

- It refuses a question that is not open and an option that is not there, and says in `quedan` which ones are left.
- Their own words instead of an option: `--own "<their answer>"` in place of `--choice`, only when «Otra respuesta» is among the options.
- `--note="…"`, with `=`, when their words start with two dashes.
- `--open <path>` (repeatable) only when fixing a finding (4c). `--quality necesario|resoluble_agente|incorrecto`, only when the human says it of a doubt of the plan: it is data for measuring the factory later.
- With `t3 workflow signal`, the value is `{"choice":"…","reason":"…"}`, `--run` is `pregunta.run`, `--wait` is `dudas[].wait` and `reason` is the note in plain words. Only «Delivered.» means that it counted: T3 gives no error for a question already answered or closed.
- **Never** answer without the human's explicit answer.

## 4. Relay `revision-humana`

The review opens when the Tech Lead's verdict is not `implementar` (`revisar` or `yaResuelto`) or when there is any blocker: its own (product, data, security or scope decisions it cannot take) or a synthetic PR one (an open PR touches the same files, or `gh` could not check). A plan whose only doubt is another PR on the same files goes on in parallel without asking when the advisor is sure, if the policy allows it: `parkedPrDays` for drafts nobody touches, `activePrConflicts: "advisor"` for live PRs (there the advisor must also see no reason to ask, and `activePrAskPaths` keeps some areas for a person): tell the human afterwards (`decisionesAsesor` in `final.json`). The wait lasts **2 days**; after that the run stops.

1. **Find it** with `runs status`: one question per blocker, `revision-humana.<id>`, and `revision-humana.veredicto` (whether to go on) when the verdict is `yaResuelto` or there are no blockers.
2. **Read the blockers** in `$T3_HOME/factory-runs/<rootRunId>/artifacts/blockers.json`: the full list the review asks about, PR blockers included (`handoff.json` only has the Tech Lead's, and is written before the PR check). Each has `id`, `pregunta` (a product question), `hoy` (how things are today), `opciones` with their `efectos` (what each changes for the customer or operator), `recomendada` (the Tech Lead's pick; for the PR blockers, the factory's default option, nobody's recommendation), `contexto` (technical detail) and, for PR blockers only, `optionIds`. Read the verdict in `handoff.json` (`veredicto`).
   - `advice.json` has the advisor's pick per blocker (`blockerId`, `opcionRecomendada`, `confianza`, `explicacion`), made without seeing the Tech Lead's. It is a second opinion only when `ok === true` and `sustituida` is not set: otherwise `opcionRecomendada` is the Tech Lead's pick copied in (the advisor failed, or proposed something outside the options, kept in `opcionPropuesta`). Never present that as two agreeing. With `sustituye`, the advisor did not answer and `asesor` took its place (policy `models.advisorFallbacks`): unless `sustituida` is set too, it is a real second opinion: say whose.
   - `yaResuelto`: the Tech Lead thinks the task is already done, usually with no blockers and no paths. Ask the human whether to close it or stop; going on is only offered when the plan has files to touch.
3. **Ask the human** in their words: the question, today's situation, each option with its effect, and who recommends what. Do not add a recommendation of your own unless asked, and do not shorten options into jargon.
4. **Send exactly their answer** to each question. Put any condition they add in `--note`: the worker treats it as binding, within the plan's paths. If the answer needs paths outside the plan, say so to the human: a note does not widen the plan. Unless the repo's policy has `scopeExpansion` (then the worker can ask for them, see 4b), it is «Parar el run» and a new run.

The run goes on when all of them are answered. «Parar el run» or «Cerrar como ya resuelto» in any of them ends it there. A doubt about another PR takes only its own options. What was decided at launch (`decisionesPrevias`) is not asked again and cannot be changed here.

## 4b. Relay `ampliar-alcance`

In repos whose policy sets `scopeExpansion`; in the others, only when a fix touches a protected file inside a zone opened in 4c. The worker needs a file outside the plan and the factory will not add it alone: it brings new risk, the file is protected, the launcher closed it, or the advisor doubts. Files it already edited without asking come here too (`razon` starts with «ya editado sin pedirlo»). Most requests never get here (small test edits and clear consequences go on by themselves). It waits **2 days**, then the run stops.

Read `artifacts/ampliacion-pendiente.json`: `archivos` (`path`, `motivo` from the worker, `razon` it needs a person, `diff`: the real one if the file was already edited, else the proposed one). It is a single question for all of them, `ampliar-alcance.decision` (`ampliar-alcance-2.decision`, `-3`): «Ampliar y seguir» or «No ampliar y parar», which stops the run as blocked.

`--note` is binding for the worker, but only when `admiteNota` is `true`: otherwise the files are already edited, the worker has no turns left and nobody would read it, so approve as is or stop.

To close paths when launching, add `"stayClearPaths": ["infra/", "…"]` to the input: the Tech Lead cannot plan them and only a person can open them. The Tech Lead's own `stayClearPaths` are softer: a request may override them.

## 4c. Relay `decidir-hallazgos`

Only in repos whose policy sets `review.fixRounds: 1`. The PR is open with its CI read, and the review found serious things it will not send to fix alone: they touch the design (`tocaDiseno: true`) or the verifier could not settle them. Minors never ask, whatever they touch: they are in the report. It waits **2 days**; without an answer those stay open, the rest is fixed anyway and the run goes on.

Read `artifacts/hallazgos-pendientes.json`: `hallazgos` (`id`, `titulo`, `archivo`, `linea`, `escenario`, `comprobacion`, `arreglo`) and `seArreglanSolos` (ids that go back to the Taller without asking). There is one question per finding, `decidir-hallazgos.<id>`. Explain each one to the human by its consequence, then send their decision:

```bash
node --experimental-strip-types scripts/runs.ts answer <rootRunId> --wait decidir-hallazgos.H2 --choice "Arreglar" --note "keep the public API" --open packages/db/
```

- «Arreglar»: goes to the Taller; the note is binding for it.
- `--open`, only with «Arreglar»: the files or folders outside the plan that the human lets this fix touch. The note opens nothing by itself, whatever it says. It works on paths the launcher or the Tech Lead closed; manifests, CI, tool config and agent instructions are still asked for. Send only what the human said, as narrow as they said it. A path that does not start with a name (`**`, `*.ts`, an absolute one) is ignored and told in `avisos`.
- «Aceptar así»: stays as it is and stops blocking. It needs the human's reason in `--note`.
- «Dejar abierto»: stays open and blocks the merge. So does a question nobody answers in the 2 days, but the run waits for it: answer them all.

## 5. Cancel or resume

```bash
t3 workflow cancel <runId> --reason "short reason" --json
t3 workflow resume <runId>
```

## 6. Trust & safety boundaries

- `.t3/factory.policy.json` executes commands (`checks` and `structuredChecks`). Treat policy edits like CI config edits and review them carefully.
- After editing internal modules under `workflows/factory/`, run `bun run check:syntax && bun test` and restart the T3 server if changes are not picked up automatically.

## 7. Read `final.json`

Every run that finishes or stops writes `$T3_HOME/factory-runs/<rootRunId>/artifacts/final.json` (a round back from the review writes it in `iter-2/final.json` and leaves the same report here). The factory writes it once and never rewrites it. A run that was **cancelled** or is **paused** on a failed step has none: read `t3 workflow show <runId>` instead. Report from it, not from memory of the run:

| `estado` | What it means | What the supervisor does |
|---|---|---|
| `ci_passed` | Draft PR open, CI green on the published commit | Check `listoParaMerge` and `bloqueosMerge`, then follow the repo's review process before any merge |
| `pr_ready` | Draft PR open, the repo runs no CI on it | Review by hand; never treat it as green |
| `committed_local` | `forge: "none"`: local commit, no push or PR | Report the branch and worktree |
| `local_validation_passed` | Checks passed but nothing published (a plan from before PR texts existed) | Report it; relaunch if the human wants a PR |
| `stopped` | Stopped at `stopStage` with `stopReason` | See below |

On `stopped`:
- **`fueraDeAlcance` set** (stage `preflight`): the Tech Lead returned the task. `motivo` is one of `ambigua`, `epica`, `consulta`, `no_verificable`, `fuera_del_repo`; `explicacion` says why, `siguientePaso` what would make it doable and, for `epica`, `partes` lists 2 to 6 runs. Take it to the human as a returned task, not as a failure, refine it with them and launch the agreed parts as new runs. A `consulta` is answered directly, without the factory.
- **Stage `preflight`, no `fueraDeAlcance`:** read `stopReason`. Stopped by the human (`parado por revisión humana`), closed as already done (`ticket cerrado como ya resuelto`), queued after a PR conflict (`encolado tras revisión de conflictos PR`: launch it again once that PR is merged, or once `gh` works), an invalid review, the plan's lint or the policy (feasibility, scope).
- **Paused, not stopped,** in `validation`: a check could not run (infrastructure: the wrapper's lock, a program that would not start), timed out after a long run, or kept failing after the Taller judged it not its change's doing and left the worktree untouched (`checkAjeno: true` and its reasons in `worker-2.json`). There is no `final.json` yet; read the reason in `t3 workflow show`, the logs under `checks/`, and `t3 workflow resume <runId>` on the paused `validation` child once the machine is free. A run can stay paused for good if nobody looks: the supervisor follows paused runs like running ones. If a resumed run pauses again on the same check, it is not the machine: cancel it and take the log to the human (a change that breaks a file it did not touch looks like this).
- **Stage `implementation`:** the worker failed (a provider error or timeout) or reported itself blocked. `worktreePath` points at the worktree. A worktree left out of scope or dirty is caught later, in `validation`.
- **Stage `validation`:** a check, the diff verifier, the publish guard (secrets, local paths) or CI stopped it. When a PR was opened, `pr` is set and `ci.verdict` says why: `failing` (`ci.failing` lists each red check with its name, workflow, state and URL; the ones in `senales.ciRepetidos` already ran twice), `timeout` (still pending when the wait ended; `ci.missing` names required checks that never showed up, and `ci.json` has every check), `closed` (the PR was closed or merged during the wait) or `moved` (someone pushed another commit to the branch).

- **Stage `review`:** the review itself broke. The PR and its CI are fine (`pr`, `ci`), but nobody reviewed it: do it by hand before merging. A `review` child paused on `preparar-inspeccion` could not read a lens or the policy: fix that and resume.

`arregloChecks` is set when a check failed twice and the Taller went back once to fix it or judge it (`ajeno: true` when it said the failure is not its doing; `ajeno: false` with `tocoWorktree: true` when it said so but changed files anyway) (its logs are the `checks/a2-*` ones); `senales.checksInestables` lists checks that failed and passed on their retry, and `senales.ciRepetidos` the CI checks the factory ran again for being red: with the CI green in the end, tell the human, a flaky test wants its own task.

`sinSubir` (`worktree`, `archivos`, `total`) is work that never got to the PR: say it, with the folder, before calling the run finished. It goes with `vuelta.estado: "fallida"` in a run that ends as `completed` (its result starts with `aviso`), or with a stop. `inspeccion` is what 04 found on the published commit, only in repos whose policy sets `review` (otherwise `null`). `veredicto`: `limpia`, `con_hallazgos`, or `incompleta` (a reviewer did not answer, nor its second try or whoever took its place or left files unread, `asientos` says which; or the worktree changed meanwhile: a review with a hole is not a review). `confirmados` are blockers and majors a second agent checked in the code; `sinComprobar` are serious ones it could not settle; both block the merge. `tocaDiseno: true` means the fix changes a contract, the data model, permissions or a product decision, or that the failure was already there and fixing it goes beyond what the task lets touch: take it to the human before anyone fixes it. `rebajados` came as serious and the verifier confirmed them as minors (plus the ones with `opcional: true`, minors that went with the round and were not fixed): tell the human they exist, first the ones with `tocaDiseno: true` (nobody was asked about them). After a round back, `enVuelta` says where each open one comes from: `nuevo` (the second pass found it, usually in the fix or missed the first time), `sin_arreglar` (it was sent and the fix did not solve it) or `sin_enviar`; `bloqueosMerge` counts them apart. The plain minors of the first pass are only in its own `review.json`. `review.json` also has the minors (unchecked, unless the policy sets `review.checkMinors`: then the ones with `tocaDiseno` were) and what was dropped, with why; one dropped because the design asks for it quotes the sentence and says where it is (in a file of the repo, look at it in the base commit, never in the PR): if it does not, or the quote is not there, tell the human. `aceptados` are the ones the human left as they are, with their reason in `nota`; `resueltos`, the ones the round back fixed and the verifier checked. The report is about `inspeccion.commitSha` only: a later commit needs its own review.

`vuelta` is the round back to the Taller (`null`: there was none). A first pass that ended `incompleta` sends back what it confirmed all the same; then the whole panel, without the ones on trial, reads the whole change again, and if whoever was missing still does not answer the report stays `incompleta`: cover that seat by hand before merging. `vuelta.opcionales` are minors that went along because several reviewers saw them (policy `review.agreedMinors`): one the Taller left out is in `rebajados` and blocks nothing. With `vuelta.estado: "hecha"` the fix is a second commit on the same PR and the whole report is about it. With `"fallida"` in a run that finished, the fix never reached the PR (`motivo` says why): the report is about the commit that was reviewed, its findings are still open and the worktree may hold a half-done fix (`git status` and `git log origin/<branch>..` before touching it). With `"fallida"` in a `stopped` run, the fix was pushed and then something failed: the PR carries it (or may carry it, when the network failed during the push: look at the branch).

`ampliaciones` lists the files added to the plan during the run: `path`, `motivo`, `por` (`juez`: automatic, `asesor`, `humano`), `razon` and the human's `nota`. The automatic ones passed on size and form, not on meaning: name them to whoever reviews the PR.

`limpieza` is what the cleanup before the checks did (`null`: the policy has none): `aplicada` (with its files), `descartada` (it overstepped, `motivo` says how), `deshecha` (a check failed with it), `sin_cambios` or `omitida`. In the last four the PR has the worker's code as it was.

`tipo` is the kind of failure, said by the verifier, and `llegoComo` the severity the reviewer gave when the verifier gave another: a minor can come out serious (policy `review.checkMinors`) and then it blocks. A seat with `aPrueba: true` is a model being tried out: say if it failed, but it does not make the review incomplete. `sustituye` in a seat: that model did not answer and `model` looked in its place (policy `fallbacks`); do not change the policy by hand for that. `artifacts/revisores.json` has every finding of the first pass as each reviewer gave it and, with `review.secondOpinion`, what a model of another provider said of some of them (`segunda`, `coincide`). It is for comparing reviewers, not for deciding this PR: do not act on a disagreement by yourself, tell the human.

A finding with id `N1` comes from the factory, not from a reviewer: the review level asks for a negative test and the change has none.

Other fields worth reporting: `pr` (number, URL, branch, commit), `ci` (`verdict`, `failing`, `missing`, `required`), `riesgo`, `decisiones` (with `propia` for the human's own answers), `avisos`, `changedPaths` and `senales` (plan fixed by the lint, human review, CI green on the first try).

There is one round back at most, and only with `fixRounds: 1`. Fixing what is open after it (or without it) is not a new iteration of the same run: ask the human whether it is a new run or a fix by hand.

## 8. After the run: what happened to the PR

From the t3-factory checkout:

```bash
node --experimental-strip-types scripts/outcomes.ts sync [rootRunId…]   # reads each PR on GitHub (0 tokens); also freezes every run's data first
node --experimental-strip-types scripts/outcomes.ts record <rootRunId> --decision approve|request_changes|close|defer \
  [--reason scope|bug|design|tests|ci_flake|superseded|duplicate|other] [--note "…"] [--actor supervisor|human] [--pr <n>]
node --experimental-strip-types scripts/outcomes.ts link <rootRunId> --pr <n|url> [--note "…"] [--actor supervisor|human]
node --experimental-strip-types scripts/outcomes.ts show <rootRunId>
```

- Run `sync` after any merge, close or revert of a factory PR. "Merged as delivered" comes from GitHub (the PR head right before the merge is the factory's commit), never from the supervisor's word.
- `record` the decisions taken on the PR: `--actor human` when the human decided, `--actor supervisor` (the default) when the supervisor did under the repo's rules. `--reason` is required with `close` and `request_changes`. It only works on runs with a PR, their own or linked (the last one, or `--pr <n>`). Keep `--note` free of private data.
- `link` when a run stopped and its work was finished by hand in a PR the factory did not open: from then on `sync`, `record` and the index count that PR as the run's result, (when the run stopped, even with a PR of its own) with `finishedBy: "supervisor"` and, once merged, `merged_finished_by_supervisor` (never as delivered by the factory). The PR must be in the run's repo and belong to no other run.
- Run data (`metrics.json`, `conversations/`, the global `index.jsonl`) is frozen by the factory at every exit; `node --experimental-strip-types scripts/outcomes.ts freeze <rootRunId>` only if a run was killed outside it.
