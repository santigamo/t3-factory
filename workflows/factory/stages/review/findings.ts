// What the panel's findings must survive before anyone acts on them (0 tokens).
import { gitTry } from "../../shared/git.ts";
import { normalizeRelPath, readOpened } from "../../shared/glob.ts";
import { isContentPath } from "../preflight/apply-policy.ts";
import { TEST_FILE_RE } from "../validation/verify-diff.ts";
import { FACTORY_SEAT, makerOf } from "./config.ts";

export const VERIFY_BATCH = 6;
export const MAX_MINORS = 40;

// The kinds of failure a finding can be, the same for every reviewer: said by the verifier, not by who found it.
export const PROBLEM_TYPES = {
  alcance: "no hace lo pedido, hace de más o toma una decisión que nadie tomó",
  datos: "cálculos, unidades, nulos, duplicados o datos que quedan mal",
  seguridad: "permisos, entradas sin validar, secretos o acceso a lo ajeno",
  despliegue: "orden de publicación, migraciones, vuelta atrás o compatibilidad",
  fallos: "errores callados, límites, concurrencia, coste o rendimiento",
  estructura: "duplicación, responsabilidades mezcladas o código difícil de mantener",
  tests: "falta una prueba o la que hay no vería el fallo",
  reglas: "incumple una regla escrita del repo o la documentación no dice la verdad",
  otro: "ninguno de los anteriores",
};
const problemType = (t) => (Object.hasOwn(PROBLEM_TYPES, String(t || "").trim().toLowerCase()) ? String(t).trim().toLowerCase() : null);

// The one finding the factory makes by itself: the level asks for a negative test and the change has none.
export const NEGATIVE_TEST_ID = "N1";
export function missingNegativeTest(nivel, changedPaths) {
  return {
    id: NEGATIVE_TEST_ID,
    asiento: FACTORY_SEAT,
    severidad: "major",
    titulo: `Falta la prueba negativa que pide el nivel ${nivel}`,
    archivo: changedPaths.find((p) => !isContentPath(p) && !TEST_FILE_RE.test(p)) || changedPaths[0],
    linea: 1,
    cita: "",
    escenario: "Nada en el cambio demuestra que el caso prohibido se rechaza, así que si esa protección se rompe más adelante ningún test avisa.",
    origen: "introducido",
    arreglo: "Añade un test que compruebe que el caso inválido o prohibido se rechaza y que falle si se quita la protección, y decláralo en `pruebaNegativa` (archivo de test y título literal).",
    tocaDiseno: false,
    comprobacion: "Comprobado sin modelo: el implementador no declaró ninguna prueba negativa válida en el diff.",
  };
}
const squash = (s) => String(s || "").replace(/\s+/g, " ").trim();
export const isSerious = (h) => h.severidad === "blocker" || h.severidad === "major";

// Files as they are in a commit: what was published, whatever a reviewer did to the worktree since.
// null only when the commit has no such file. Any other failure throws: "could not read" must never
// look like "is not there", which would drop a real finding.
export function commitReader(cwd) {
  const cache = new Map();
  const cat = (args) => gitTry(cwd, ["cat-file", ...args], 30000, 200 * 1024 * 1024);
  return (sha, path) => {
    const key = `${sha}:${path}`;
    if (!cache.has(key)) {
      const res = cat(["blob", key]);
      if (!res.ok && !(res.status === 128 && cat(["-e", `${sha}^{commit}`]).ok)) throw new Error(`No se pudo leer ${path} en ${sha.slice(0, 12)}: ${String(res.stderr).slice(0, 200)}`);
      cache.set(key, res.ok ? squash(res.stdout) : null);
    }
    return cache.get(key);
  };
}

// The path as the repo knows it: reviewers also write it absolute, with "./" or with a diff's a/ and b/.
export function repoPath(raw, { read, commitSha, baseSha, previo = null, worktree = "" }) {
  let p = String(raw || "").trim();
  if (worktree && p.startsWith(`${worktree}/`)) p = p.slice(worktree.length + 1);
  p = p.replace(/^(?:\.\/)+/, "");
  const n = normalizeRelPath(p);
  if (!n.ok || n.path.endsWith("/")) return null;
  const there = (x) => [commitSha, baseSha, previo].some((sha) => sha && read(sha, x) !== null);
  const bare = n.path.replace(/^[ab]\//, "");
  return bare !== n.path && !there(n.path) && there(bare) ? bare : n.path;
}

// A finding that cites code that is not there is dropped: the reviewer did not read what it says it read.
// Code the change removed counts too, in the files it touched: what is missing can be the failure. On a
// second pass, also what the fix removed from the commit reviewed first (`previo`).
export function citationProblem(h, ctx) {
  const { read, baseSha, commitSha, changedPaths, previo = null } = ctx;
  const path = repoPath(h.archivo, ctx);
  if (!path) return "ruta inválida";
  const sources = [read(commitSha, path), ...(changedPaths.includes(path) ? [baseSha, previo].filter(Boolean).map((sha) => read(sha, path)) : [])].filter((t) => t !== null);
  if (!sources.length) return "el archivo no existe";
  const cita = squash(h.cita);
  if (cita.length < 8) return "sin cita del código";
  // Copied from a diff with its marks, one per line: the code is the same.
  const bare = squash(String(h.cita).split(/\r?\n/).map((l) => l.replace(/^\s*[+-]/, "")).join("\n"));
  if (!sources.some((t) => t.includes(cita) || (bare.length >= 8 && t.includes(bare)))) return "la cita no está en el archivo";
  if (squash(h.escenario).length < 30) return "sin escenario de fallo";
  return null;
}

const cut = (s, n) => (String(s || "").length > n ? `${String(s).slice(0, n - 1)}…` : String(s || ""));

// Every seat's findings in one list with ids. The seat is kept for the report but never shown to the
// verifier. Pure: a replay gets the same ids.
export function numberFindings(seats, prefix = "H") {
  return seats
    .flatMap((s) => (s.hallazgos || []).map((h) => ({ h, asiento: s.id })))
    .map(({ h, asiento }, i) => ({ ...h, id: `${prefix}${i + 1}`, asiento }));
}

// It was already in the base. It counts only when the verifier says that with it the task is not done.
const INHERITED = "ya estaba en la base y el cambio no depende de ello";
const isInherited = (h) => h.origen === "heredado";
const staysOut = (h, v) => isInherited(h) && !(v?.veredicto === "confirmado" && v.incumpleTarea === true);

// Which ones are dropped and why: [{ id, motivo }]. Reads git, so it runs once, inside a step. An inherited one goes
// on only if the verifier will look at it (`checkMinors`: at the minors too).
export function dropReasons(items, ctx, { checkMinors = false } = {}) {
  return items
    .map((h) => ({ id: h.id, motivo: isInherited(h) && !isSerious(h) && !checkMinors ? INHERITED : citationProblem(h, ctx) }))
    .filter((d) => d.motivo);
}

export function splitFindings(items, drops) {
  const why = new Map(drops.map((d) => [d.id, d.motivo]));
  const short = items.map((h) => ({ ...h, titulo: cut(h.titulo, 160), cita: cut(h.cita, 240), escenario: cut(h.escenario, 700), arreglo: cut(h.arreglo, 300) }));
  return { hallazgos: short.filter((h) => !why.has(h.id)), descartados: short.filter((h) => why.has(h.id)).map((h) => ({ ...h, motivo: why.get(h.id) })) };
}

const NOTHING_RE = /^(?:ningun[oa]?|nada|none|nothing|no aplica|n\/?a|-|todos? (?:le[ií]d|revisad)\w*)(?:\s*$|\s*[.,;:(–—-])/i;
const BUT_RE = /\b(?:salvo|excepto|menos|except|but|pero)\b|\w\/\w|\w\.[a-z]{1,5}\b/i;
// Nobody needs to read these, and the brief says so.
const UNREADABLE_RE = /(?:^|[\s/`"'])(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|[\w-]+\.lock|go\.sum|[^\s/]+\.(?:png|jpe?g|gif|webp|ico|pdf|woff2?|ttf|zip|gz|parquet|wasm|snap))(?=$|[\s`"',;:).])/i;

// What a seat says it did not read, without empty answers in words, lockfiles and binaries.
export function unreadParts(list) {
  return (list || [])
    .map((x) => squash(x))
    .filter((x) => {
      if (!x || UNREADABLE_RE.test(x)) return false;
      const m = NOTHING_RE.exec(x);
      return !m || BUT_RE.test(x.slice(m[0].length));
    })
    .map((x) => cut(x, 200));
}

export function batches(list, size = VERIFY_BATCH) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

const RANK = { blocker: 2, major: 1, minor: 0 };

// Judged twice is not judged.
function saidOnce(verdicts) {
  const byId = new Map();
  for (const v of verdicts) byId.set(v.id, byId.has(v.id) ? null : v);
  return byId;
}

// The finding another one joins keeps its id and takes the design flag, every seat and the text of the most serious
// of the two: the Taller and whoever checks the fix read only one, and a minor's would leave the worst out. All the
// others stay named in it.
const ALSO = " · También: ";
// What does not fit is taken from the text, never from the names.
function withNames(text, others) {
  const names = others.map((o) => ALSO + o).join("");
  return cut(text, Math.max(300, 1500 - names.length)) + names;
}
function absorb(into, dup) {
  const cutAt = (h) => {
    const [base, ...rest] = String(h.escenario || "").split(ALSO);
    return { base, others: rest };
  };
  const name = (h) => `${h.titulo} (${h.archivo}:${h.linea})`;
  const [mine, its] = [cutAt(into), cutAt(dup)];
  const worse = RANK[dup.severidad] > RANK[into.severidad];
  const others = [...mine.others, name(worse ? into : dup), ...its.others];
  if (worse) {
    for (const k of ["severidad", "titulo", "archivo", "linea", "cita", "arreglo", "comprobacion", "tipo", "llegoComo"]) {
      if (dup[k] === undefined) delete into[k];
      else into[k] = dup[k];
    }
  }
  into.escenario = withNames(worse ? its.base : mine.base, others);
  into.tocaDiseno = into.tocaDiseno === true || dup.tocaDiseno === true;
  into.tambien = [...new Set([...(into.tambien || []), dup.asiento, ...(dup.tambien || [])])].filter((a) => a !== into.asiento);
  // One of them came as serious, though the one that gives the text did not.
  if (isSerious(into)) delete into.rebajado;
  else if (dup.rebajado || isSerious({ severidad: dup.llegoComo })) into.rebajado = true;
}

// The verifier's word on each serious finding. No word, or a contradictory one, keeps it open: it closes
// only on an explicit "falso" or when the verifier confirms it as a mere minor (listed as `rebajado`, with its
// design flag: it neither asks nor blocks). A minor is looked at only when the policy asks (`checkMinors`): said
// false it goes, said serious it counts as one, and without a clear word it stays a minor nobody checked.
export function mergeVerdicts(hallazgos, verdicts) {
  const byId = saidOnce(verdicts);
  const out = { confirmados: [], sinComprobar: [], menores: [], descartados: [], duplicados: [] };
  for (const h of hallazgos) {
    const v = byId.get(h.id);
    const contradiction = v?.veredicto === "falso" && v.duplicadoDe && v.duplicadoDe !== h.id;
    if (staysOut(h, v)) {
      out.descartados.push({ ...h, motivo: cut([INHERITED, v?.motivo].filter(Boolean).join(". Según el verificador: "), 500) });
      continue;
    }
    if (!isSerious(h) && (contradiction || !["falso", "confirmado"].includes(v?.veredicto))) {
      out.menores.push(h);
      continue;
    }
    const comprobacion = cut(v?.motivo, 500);
    // "False" and "same as another" at once is what a model says of a real duplicate: it does not close it.
    if (contradiction) {
      out.sinComprobar.push({ ...h, comprobacion: `el verificador lo dio por falso y por duplicado de ${v.duplicadoDe} a la vez: ${comprobacion}` });
    } else if (v?.veredicto === "falso") out.descartados.push({ ...h, motivo: comprobacion });
    else if (v?.veredicto === "confirmado") {
      const tipo = problemType(v.tipo);
      out.confirmados.push({ ...h, severidad: v.severidad, tocaDiseno: v.tocaDiseno === true, comprobacion, ...(v.severidad !== h.severidad ? { llegoComo: h.severidad } : {}), ...(tipo ? { tipo } : {}) });
    } else out.sinComprobar.push({ ...h, comprobacion: comprobacion || "el verificador no se pronunció" });
  }
  // Duplicates join the finding at the end of their chain, among the ones that stay open; a cycle keeps
  // its first id.
  const open = new Map(out.confirmados.map((h) => [h.id, h]));
  const rootOf = (id) => {
    const path = [id];
    for (;;) {
      const next = byId.get(path.at(-1))?.duplicadoDe;
      if (!next || !open.has(next)) return path.at(-1);
      const at = path.indexOf(next);
      if (at >= 0) return path.slice(at).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))[0];
      path.push(next);
    }
  };
  for (const dup of [...out.confirmados]) {
    const root = rootOf(dup.id);
    if (root === dup.id) continue;
    absorb(open.get(root), dup);
    out.duplicados.push({ id: dup.id, de: root });
  }
  const merged = new Set(out.duplicados.map((d) => d.id));
  const alive = out.confirmados.filter((h) => !merged.has(h.id)).sort((a, b) => RANK[b.severidad] - RANK[a.severidad]);
  // Only now: a minor that is the same as a serious one leaves with it its seat and its design flag.
  out.confirmados = alive.filter(isSerious);
  out.menores.push(...alive.filter((h) => !isSerious(h)).map((h) => (isSerious({ severidad: h.llegoComo }) ? { ...h, rebajado: true } : h)));
  return out;
}

// Where a finding still open after the round back comes from: found on the fix ("nuevo"), sent and not fixed
// ("sin_arreglar") or never sent ("sin_enviar"). It is not the same to whoever reads the report.
export const fromRound = (list, enVuelta) => list.map((h) => ({ ...h, enVuelta }));

// The second pass may see again a failure the first one found: it is that one, not a new one. Said of a doubt, it
// settles it; said of one that passed for fixed, it opens it again (only if still serious). Never an optional minor:
// a serious failure must not go by its name.
export function joinPrevious(previos, nuevo, verdicts) {
  const says = saidOnce(verdicts);
  const old = new Map([...previos.confirmados, ...previos.sinComprobar, ...previos.resueltos].map((h) => [h.id, { ...h }]));
  const fixed = new Set(previos.resueltos.map((h) => h.id));
  const seen = new Set();
  const duplicados = [...nuevo.duplicados];
  const isNew = (h) => {
    const into = isSerious(h) || h.rebajado ? old.get(says.get(h.id)?.duplicadoDe) : null;
    if (!into || into.opcional || (fixed.has(into.id) && !seen.has(into.id) && !isSerious(h))) return true;
    absorb(into, h);
    if (isSerious(h)) {
      // The worst one comes first: the next ones do not write over what was seen of it.
      if (!seen.has(into.id)) into.comprobacion = h.comprobacion;
      seen.add(into.id);
    }
    duplicados.push({ id: h.id, de: into.id });
    return false;
  };
  const confirmados = nuevo.confirmados.filter(isNew);
  const menores = nuevo.menores.filter(isNew);
  const now = (list) => list.map((h) => old.get(h.id));
  const back = (list) => now(list.filter((h) => seen.has(h.id)));
  const rest = (list) => now(list.filter((h) => !seen.has(h.id)));
  return {
    ...nuevo,
    confirmados: [...now(previos.confirmados), ...back(previos.sinComprobar), ...fromRound(back(previos.resueltos), "sin_arreglar"), ...confirmados],
    sinComprobar: [...rest(previos.sinComprobar), ...nuevo.sinComprobar],
    menores,
    resueltos: rest(previos.resueltos),
    duplicados,
  };
}

// limpia: every seat answered and read it all (one on trial may fail), nobody touched the tree and nothing serious is
// open.
export function reviewVerdict({ asientos, confirmados, sinComprobar, arbolIntacto }) {
  if (asientos.some((a) => !a.aPrueba && (!a.ok || a.sinRevisar.length)) || !arbolIntacto) return "incompleta";
  return confirmados.length || sinComprobar.length ? "con_hallazgos" : "limpia";
}

// 04 -> 02. What goes back to the Taller by itself: confirmed in the code and fixable without touching the
// design. The rest of what is open is for a person.
export const forTaller = (r) => r.confirmados.filter((h) => !h.tocaDiseno);
export const forPerson = (r) => [...r.confirmados.filter((h) => h.tocaDiseno), ...r.sinComprobar];

// The person's word on each finding. Without one (nobody answered, a missing id, an acceptance without a
// reason) it stays open: silence never closes a finding. And what would go to fix by itself does not if somebody said
// it is the same as one the person accepted (`same`): it stays open, for them to settle, unless they asked for it.
export function applyDecisions(result, decisiones, same = (a, b) => a === b) {
  // Two answers for one finding contradict each other: as none.
  const byId = new Map();
  for (const d of decisiones || []) byId.set(d.id, byId.has(d.id) ? null : { accion: d.accion, nota: String(d.nota || "").trim(), abre: d.abre });
  // Never read out of the note: only what the answer says it opens.
  const orden = (id, d) => {
    const { abre, noAbre } = readOpened(d?.abre);
    return { id, nota: d?.nota || "", ...(abre.length ? { abre } : {}), ...(noAbre.length ? { noAbre } : {}) };
  };
  const arreglar = [];
  const aceptados = [];
  for (const h of forPerson(result)) {
    const d = byId.get(h.id);
    if (d?.accion === "arreglar") arreglar.push(orden(h.id, d));
    else if (d?.accion === "aceptar" && d.nota) aceptados.push({ ...h, nota: d.nota });
  }
  const all = [...(result.aceptados || []), ...aceptados];
  const asked = (h) => byId.get(h.id)?.accion === "arreglar";
  const clash = new Map(forTaller(result).filter((h) => !asked(h)).map((h) => [h.id, all.find((a) => same(a.id, h.id))?.id]));
  arreglar.unshift(...forTaller(result).filter((h) => !clash.get(h.id)).map((h) => orden(h.id, asked(h) ? byId.get(h.id) : null)));
  const gone = new Set(aceptados.map((h) => h.id));
  const next = {
    ...result,
    confirmados: result.confirmados
      .filter((h) => !gone.has(h.id))
      .map((h) => (clash.get(h.id) ? { ...h, comprobacion: `${h.comprobacion || ""} No se ha enviado a arreglar: la persona aceptó ${clash.get(h.id)}, y el verificador los relaciona.`.trim() } : h)),
    sinComprobar: result.sinComprobar.filter((h) => !gone.has(h.id)),
    aceptados: all,
    arreglar,
  };
  return { ...next, veredicto: reviewVerdict(next) };
}

// Minors several reviewers saw by themselves, for a round back that is happening anyway (policy
// `review.agreedMinors`: how many of them). The verifier says which are the same failure; what decides is here:
// real, local, not something already decided, and of enough different seats. An id in two groups spoils both: it
// was judged twice; and so does one that was not among them, taken out for something decided. One finding per group, the others' words added to it.
export function agreedMinors(menores, grupos, min) {
  const byId = new Map(menores.map((h) => [h.id, h]));
  const times = new Map();
  for (const id of (grupos || []).flatMap((g) => [...new Set(g.ids)])) times.set(id, (times.get(id) || 0) + 1);
  const out = [];
  for (const g of grupos || []) {
    if (g.ids.some((id) => times.get(id) > 1 || !byId.has(id))) continue;
    const all = [...new Set(g.ids)].map((id) => byId.get(id));
    const seats = [...new Set(all.flatMap((h) => [h.asiento, ...(h.tambien || [])]))];
    if (g.cierto !== true || g.tocaDiseno !== false || g.igualQue !== null || seats.length < min) continue;
    const [first, ...rest] = all.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
    out.push({
      ...first,
      escenario: withNames(first.escenario, rest.map((h) => `${h.titulo} (${h.archivo}:${h.linea})`)),
      tambien: seats.filter((s) => s !== first.asiento),
      juntos: rest.map((h) => h.id),
      comprobacion: cut(g.motivo, 500),
      opcional: true,
    });
  }
  return out;
}

// A model writes the id of the other finding by hand: " h2 " is H2, and "null" is none. One that does not exist is left
// as it came: it says nothing of any other, but a "false" with it is still not a clear one.
export function cleanRefs(verdicts, ids) {
  const known = new Set(ids);
  return verdicts.map((v) => {
    const raw = String(v.duplicadoDe ?? "").trim();
    const id = raw.toUpperCase();
    return { ...v, duplicadoDe: known.has(id) ? id : ["", "NULL", "NONE", "NINGUNO"].includes(id) ? null : raw };
  });
}

// Which findings somebody said are the same, whatever else was said of them: also a doubt, a false one or a pair that
// could not be merged. Only among the ones that exist (`ids`). `same(a, b)`.
export function related(verdicts, ids) {
  const known = new Set(ids);
  const up = new Map();
  const top = (id) => {
    while (up.has(id)) id = up.get(id);
    return id;
  };
  for (const v of verdicts) {
    if (!known.has(v.duplicadoDe)) continue;
    const [a, b] = [top(v.id), top(v.duplicadoDe)];
    if (a !== b) up.set(a, b);
  }
  return (a, b) => top(a) === top(b);
}

// The same when the verifier already looked at every minor: they come merged and with its word (`tocaDiseno` is only
// there when it spoke), so nobody has to be asked again. One that has to do with something already decided stays out:
// a person may have said to leave it.
export function agreedChecked(menores, duplicados, min, { same, decididos }) {
  return menores
    .filter((h) => h.tocaDiseno === false && 1 + (h.tambien || []).length >= min && !decididos.some((d) => same(d.id, h.id)))
    .map((h) => ({ ...h, juntos: duplicados.filter((d) => d.de === h.id).map((d) => d.id), opcional: true }));
}

// What somebody else judges again, to know how far the verifier can be trusted: serious ones first, then the
// minors, one of each seat in turn so that no reviewer fills the sample. Never by who makes a model that found it or
// found the same (`verdicts` says which are), and the policy keeps the verifier's own out. `todos` are all the
// findings, also the ones nobody judged: with one of those of its own a maker is left out, because it could be any of
// the others. [{ model, items }]
export function secondOpinionLots(items, seats, second, { verdicts, todos }) {
  if (!second) return [];
  const same = related(verdicts, todos.map((h) => h.id));
  const said = saidOnce(verdicts);
  const judged = (h) => Boolean(said.get(h.id));
  const modelOf = new Map(seats.map((s) => [s.id, s.model.model]));
  const nth = new Map();
  const turn = items.map((h) => {
    const n = nth.get(h.asiento) || 0;
    nth.set(h.asiento, n + 1);
    return { h, n };
  });
  const sample = turn.sort((a, b) => Number(isSerious(b.h)) - Number(isSerious(a.h)) || a.n - b.n).map((x) => x.h);
  const lots = second.models.map((model) => ({ model, items: [] }));
  let left = second.max;
  for (const h of sample) {
    const makers = new Set(todos.filter((x) => same(x.id, h.id) || !judged(x) || !judged(h)).map((x) => makerOf(modelOf.get(x.asiento))));
    const lot = left > 0 && lots.find((l) => !makers.has(makerOf(l.model.model)));
    if (!lot) continue;
    lot.items.push(h);
    left -= 1;
  }
  return lots.flatMap((l) => batches(l.items).map((batch) => ({ model: l.model, items: batch })));
}

// One row per finding as each reviewer gave it, before anything is merged: what a comparison of reviewers is made
// from. Nothing in the run reads it.
export function reviewRecord({ factoryCommit, plan, asientos, items, drops, verdicts, duplicados, segundas, commitSha }) {
  const seat = new Map(plan.seats.map((s) => [s.id, s]));
  const said = saidOnce(verdicts);
  const again = saidOnce(segundas.flatMap((s) => s.veredictos));
  const byWhom = new Map(segundas.flatMap((s) => s.ids.map((id) => [id, s.modelo.model])));
  const dropped = new Map(drops.map((d) => [d.id, d.motivo]));
  const root = new Map(duplicados.map((d) => [d.id, d.de]));
  const word = (v, id) => {
    if (!v) return { veredicto: "sin_comprobar", severidad: null, tipo: null, tocaDiseno: null, duplicadoDe: null, motivo: null };
    const twoThings = v.veredicto === "falso" && v.duplicadoDe && v.duplicadoDe !== id;
    const yes = v.veredicto === "confirmado";
    return { veredicto: twoThings ? "sin_comprobar" : v.veredicto, severidad: yes ? v.severidad : null, tipo: problemType(v.tipo), tocaDiseno: yes ? v.tocaDiseno : null, duplicadoDe: v.duplicadoDe || null, motivo: cut(v.motivo, 500) };
  };
  const clear = (w) => w.veredicto === "falso" || w.veredicto === "confirmado";
  return {
    version: 1,
    // The factory that did this review: another one may be installed while the run waits.
    factoryCommit,
    commitSha,
    nivel: plan.nivel,
    verificador: plan.verifier,
    // The text each lens had: the same hash is the same guide, in another version of the factory too.
    huellasLentes: plan.lensHashes || {},
    asientos: asientos.map(({ model: _, ...a }) => ({ ...a, modelo: seat.get(a.id)?.model || null, lentes: seat.get(a.id)?.lenses || [] })),
    segundaOpinion: segundas.map(({ modelo, ids, error }) => ({ modelo, ids, ok: !error, error })),
    hallazgos: items.map((h) => {
      const primera = word(said.get(h.id), h.id);
      const segunda = again.has(h.id) ? word(again.get(h.id), h.id) : null;
      return {
        id: h.id,
        asiento: h.asiento,
        titulo: cut(h.titulo, 160),
        archivo: h.archivo,
        linea: h.linea,
        llegoComo: h.severidad,
        origen: h.origen,
        ...(dropped.has(h.id) ? { ...word(null), veredicto: "descartado", motivo: dropped.get(h.id) } : staysOut(h, said.get(h.id)) ? { ...primera, veredicto: "descartado", severidad: null } : primera),
        mismoQue: root.get(h.id) || null,
        segunda: segunda && {
          modelo: byWhom.get(h.id),
          ...segunda,
          // Whether both say it is true and, if so, whether both call it serious; nothing about its kind or whose
          // duplicate it is, which are above. null: one of them did not say.
          coincide: clear(primera) && clear(segunda) ? primera.veredicto === segunda.veredicto && (primera.veredicto === "falso" || isSerious(primera) === isSerious(segunda)) : null,
        },
      };
    }),
  };
}

// The second pass on what was sent to fix: only an explicit "resuelto", said once, closes a finding. An optional
// one that was not fixed goes back to being a minor: it blocked nothing before.
export function mergeFixes(arreglados, respuestas) {
  const out = { resueltos: [], confirmados: [], sinComprobar: [], menores: [] };
  for (const { nota, ...h } of arreglados) {
    const r = respuestas.filter((x) => x.id === h.id);
    const comprobacion = r.length === 1 ? cut(r[0].motivo, 500) : "nadie comprobó el arreglo";
    if (r.length === 1 && r[0].estado === "resuelto") out.resueltos.push({ ...h, comprobacion });
    else if (h.opcional) out.menores.push({ ...h, comprobacion, enVuelta: "sin_arreglar" });
    else if (r.length === 1 && r[0].estado === "no_resuelto") out.confirmados.push({ ...h, comprobacion });
    else out.sinComprobar.push({ ...h, comprobacion });
  }
  return out;
}
