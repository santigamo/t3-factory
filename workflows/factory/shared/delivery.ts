// What the PR says about the work, once it is done: the plan's text with the Taller's corrections, where it
// left the plan and what it tried. Pure: the root workflow folds it after every pass of the Taller.
import { hasHeading, PR_SECTION_MAX_CHARS, PR_SUMMARY_MAX_CHARS } from "./pr-template.ts";
import { describeFindings, textFindings } from "./publish-guard.ts";

const MAX_DEVIATIONS = 10;
const MAX_TESTS = 12;
const clean = (t, max) => String(t ?? "").replace(/\s+/g, " ").trim().slice(0, max);

function problemOf(texto, max) {
  if (!texto) return "texto vacío";
  if (texto.length > max) return `demasiado largo (${texto.length} > ${max})`;
  if (hasHeading(texto)) return "lleva encabezados";
  const leaks = textFindings(texto, "texto", { prose: true });
  return leaks.length ? `no es publicable: ${describeFindings(leaks)}` : null;
}

export const initialDelivery = (pr) => ({ ...(pr ? { pr } : {}), desvios: [], pruebas: [], avisos: [] });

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
  const pr = { ...next.pr };
  const refuse = (what, why) => next.avisos.push(`La corrección de la descripción del PR (${what}) no se usó: ${why}. Compárala con los desvíos.`);
  if (fix.resumen !== undefined) {
    const texto = String(fix.resumen).trim();
    const why = problemOf(texto, PR_SUMMARY_MAX_CHARS);
    if (why) refuse("resumen", why);
    else pr.resumen = texto;
  }
  for (const s of fix.secciones || []) {
    const titulo = String(s.titulo).trim();
    const i = (pr.secciones || []).findIndex((x) => x.titulo.trim() === titulo);
    const texto = String(s.texto).trim();
    const why = i < 0 ? "esa sección no existe" : problemOf(texto, PR_SECTION_MAX_CHARS + 100);
    if (why) refuse(titulo, why);
    else pr.secciones = pr.secciones.map((x, j) => (j === i ? { ...x, texto } : x));
  }
  next.pr = pr;
  return next;
}

// One line of the PR: never a leak, and never a notice to somebody whose name it happens to have.
function line(text) {
  return textFindings(text, "", { prose: true }).length ? null : text.replace(/(^|[^\w`])@(?=[\w-])/g, "$1@\u200b");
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
