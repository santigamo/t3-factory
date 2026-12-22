// What the PR says about the work, once it is done: the plan's text with the Taller's corrections, where it
// left the plan and what it tried. Pure: the root workflow folds it after every pass of the Taller.
import { hasHeading, PR_SECTION_MAX_CHARS, PR_SUMMARY_MAX_CHARS } from "./pr-template.ts";
import { describeFindings, textFindings } from "./publish-guard.ts";

const MAX_DEVIATIONS = 10;
const MAX_TESTS = 12;
export const HIDDEN = "[no se muestra: puede llevar un dato sensible]";
// Looked at whole, and only then cut: half a secret no longer looks like one.
const clean = (t, max) => {
  const whole = String(t ?? "").replace(/\s+/g, " ").trim();
  return textFindings(whole, "", { prose: true }).length ? HIDDEN : whole.slice(0, max);
};

function problemOf(texto, max) {
  if (!texto) return "texto vacío";
  if (texto.length > max) return `demasiado largo (${texto.length} > ${max})`;
  if (hasHeading(texto)) return "lleva encabezados";
  const leaks = textFindings(texto, "texto", { prose: true });
  return leaks.length ? `no es publicable: ${describeFindings(leaks)}` : null;
}

export const initialDelivery = (pr) => ({ ...(pr ? { pr, prPlan: pr } : {}), desvios: [], pruebas: [], avisos: [] });

// A correction that cannot be published is left out and said: it never stops the PR.
export function foldDelivery(prev, worker) {
  const next = { ...prev, desvios: [...prev.desvios], pruebas: [...prev.pruebas], avisos: [...prev.avisos] };
  for (const d of worker?.desvios || []) {
    const one = { plan: clean(d.plan, 300), hecho: clean(d.hecho, 300), motivo: clean(d.motivo, 300) };
    if (one.hecho && !next.desvios.some((x) => x.plan === one.plan && x.hecho === one.hecho)) next.desvios.push(one);
  }
  next.pruebas = [...new Set([...next.pruebas, ...(worker?.pruebasEjecutadas || []).map((p) => clean(p, 200)).filter(Boolean)])];
  const fix = worker?.pr;
  if (!fix || !next.pr) return next;
  let pr = next.pr;
  const refuse = (what, why) => next.avisos.push(`La corrección de la descripción del PR (${what}) no se usó: ${why}. Compárala con los desvíos.`);
  if (fix.resumen !== undefined) {
    const texto = String(fix.resumen).trim();
    const why = problemOf(texto, PR_SUMMARY_MAX_CHARS);
    if (why) refuse("resumen", why);
    else pr = { ...pr, resumen: texto };
  }
  for (const s of fix.secciones || []) {
    const titulo = String(s.titulo).trim();
    const i = (pr.secciones || []).findIndex((x) => x.titulo.trim() === titulo);
    const texto = String(s.texto).trim();
    const why = i < 0 ? "esa sección no existe" : problemOf(texto, PR_SECTION_MAX_CHARS + 100);
    if (why) refuse(titulo, why);
    else pr = { ...pr, secciones: pr.secciones.map((x, j) => (j === i ? { ...x, texto } : x)) };
  }
  next.pr = pr;
  return next;
}

// One line of the PR: never a leak, and never a notice to somebody whose name it happens to have.
function line(text) {
  return text.includes(HIDDEN) || textFindings(text, "", { prose: true }).length ? null : text.replace(/(^|[^\w`])@(?=[\w-])/g, "$1@\u200b");
}

// Only for a body that may carry decisions (the repo's template): why it changed belongs there.
export function deliveryBlocks({ desvios = [], pruebas = [] }) {
  const changes = desvios.slice(0, MAX_DEVIATIONS).map((d) => line(`${d.plan ? `${d.plan} → ` : ""}${d.hecho}${d.motivo ? `. ${d.motivo}` : ""}`));
  const tests = pruebas.slice(0, MAX_TESTS).map(line);
  const list = (items) => items.filter(Boolean).map((l) => `- ${l}`).join("\n");
  // One that cannot be shown is still a change: say how many are missing.
  const hidden = changes.filter((l) => l === null).length + Math.max(0, desvios.length - MAX_DEVIATIONS);
  return {
    desvios: desvios.length ? `**Changed from the plan**\n\n${[list(changes), hidden ? `- ${hidden} more, not shown here` : ""].filter(Boolean).join("\n")}` : "",
    pruebas: tests.some(Boolean) ? `Run by the implementer:\n\n${list(tests)}` : "",
  };
}

// The Taller's report when it worked in several turns (it asked for more files and went on): the last one rules,
// but what the earlier ones ran, changed from the plan or corrected is not lost.
export function mergeReports(prev, next) {
  const sections = new Map([...(prev?.pr?.secciones || []), ...(next?.pr?.secciones || [])].map((s) => [String(s.titulo).trim(), s]));
  const pr = { ...prev?.pr, ...next?.pr, ...(sections.size ? { secciones: [...sections.values()] } : {}) };
  const desvios = [...(prev?.desvios || []), ...(next?.desvios || [])];
  return {
    ...next,
    pruebasEjecutadas: [...new Set([...(prev?.pruebasEjecutadas || []), ...(next?.pruebasEjecutadas || [])])],
    ...(desvios.length ? { desvios } : {}),
    ...(Object.keys(pr).length ? { pr } : {}),
  };
}

// For a text a person still has to read: whole if it fits, and cut only where that cannot leave half a secret.
export function cutSafely(t, max) {
  const whole = String(t ?? "").trim();
  return whole.length > max && textFindings(whole, "", { prose: true }).length ? HIDDEN : whole.slice(0, max);
}

// The text to publish. Pieces that are fine alone can look like a secret together, and what the Taller added must
// never stop the PR: first without its lists, then with the text of the plan. `leaks` is the caller's guard.
export function publishableText({ pr, prPlan = null, desvios = [], pruebas = [] }, build, leaks) {
  const tries = [
    { pr, entrega: { desvios, pruebas } },
    { pr, entrega: null, aviso: "Los desvíos y las pruebas del implementador no salen en el PR: con ellos el texto no era publicable." },
    ...(prPlan ? [{ pr: prPlan, entrega: null, aviso: "La descripción del PR es la del plan, sin las correcciones del implementador: con ellas no era publicable. Compárala con los desvíos." }] : []),
  ].map((t) => ({ ...t, body: build(t.pr, t.entrega) }));
  // None is: the first one, and the guard stops it as any other text.
  return tries.find((t) => !leaks(t.pr, t.body).length) || tries[0];
}
