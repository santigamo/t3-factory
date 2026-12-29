#!/usr/bin/env node
// The quick checks of a run's plan, for the worker in its worktree (0 tokens): all at once, waits for them and prints
// only what failed. The full check is not here: Pruebas runs it right after the Taller.
//
//   node --experimental-strip-types scripts/taller-check.ts <rootRunId>
//
// Exit: 0 all green, 1 something failed, 2 wrong usage or no plan.
import { join } from "node:path";
import { readRunJson } from "../workflows/factory/shared/final.ts";
import { getRunDir, scopedArtifactPath } from "../workflows/factory/shared/telemetry.ts";
import { failureOf, quickChecks, runTallerChecks } from "../workflows/factory/stages/validation/checks.ts";

const fin = (code, text) => {
  (code === 2 ? console.error : console.log)(text);
  process.exit(code);
};
const [rootRunId, ...rest] = process.argv.slice(2);
if (!rootRunId || rest.length) fin(2, "Uso: taller-check <rootRunId>");

// The latest of each: a fix round writes its own, and a plan widened during the work is the one that counts.
const read = (...names) => {
  for (const iteration of [2, 1]) {
    for (const name of names) {
      const v = readRunJson(rootRunId, join("artifacts", scopedArtifactPath(name, { iteration })));
      if (v) return { v, iteration };
    }
  }
  return { v: null, iteration: 1 };
};
const { v: politica } = read("policy-ampliada.json", "policy.json");
// Every round writes its checkout; the plan stays the first one unless it was widened again.
const { v: checkout, iteration } = read("checkout.json");
if (!politica || !checkout?.path) fin(2, `No encuentro el plan y el worktree del run ${rootRunId}.`);
if (!quickChecks(politica).length && !politica.structuredChecks?.length) fin(0, "El plan no tiene checks rápidos: el completo lo pasa la factory después.");

const prefix = `taller-${new Date().toISOString().replace(/\D/g, "").slice(8, 14)}-`;
const { ok, results } = await runTallerChecks(checkout.path, politica, { rootRunId, baseSha: checkout.baseSha, logPrefix: prefix, iteration });
const secs = (r) => `${Math.round(r.durationMs / 1000)} s`;
const lines = results.map((r) => `${r.ok ? "✓" : "✗"} ${r.command} (${secs(r)}${r.timedOut ? ", sin acabar a tiempo" : ""})`);
for (const r of results.filter((x) => !x.ok)) lines.push(`\n--- ${r.command}: final de la salida ---\n${failureOf(r).log || "(sin salida)"}`);
if (!ok) lines.push(`\nSalida entera en ${join(getRunDir(rootRunId) || "", "artifacts", scopedArtifactPath(`checks/${prefix}*`, { iteration }))}`);
fin(ok ? 0 : 1, lines.join("\n"));
