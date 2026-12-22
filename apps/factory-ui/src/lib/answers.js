// The answers a form sends: one per open question of the group, in the words T3 offers. They are the ones of
// workflows/factory/shared/questions.ts (a test keeps both the same).
export const STOP = "Parar el run";
export const OWN = "Otra respuesta";
export const CLOSE = "Cerrar como ya resuelto";
export const GO_ON = "Implementar igualmente";
export const FINDING = { arreglar: "Arreglar", aceptar: "Aceptar así", dejar: "Dejar abierto" };
export const SCOPE = { ampliar: "Ampliar y seguir", parar: "No ampliar y parar" };

const text = (v) => String(v || "").trim();
// T3 shows it as it is: plain words when the note is all there is, an object only when there is more to say.
export const reason = (parts) => {
  const said = Object.fromEntries(Object.entries(parts).filter(([, v]) => (Array.isArray(v) ? v.length : text(v))));
  const keys = Object.keys(said);
  if (!keys.length) return {};
  const plain = keys.length === 1 && (keys[0] === "nota" || keys[0] === "respuesta") && !text(said[keys[0]]).startsWith("{");
  return { reason: plain ? text(said[keys[0]]) : JSON.stringify(said) };
};

export const openGroup = (run, group) => (run?.openWaits || []).find((w) => w.name === group) || null;

export function scopeAnswers(questions, accion, nota) {
  return (questions || []).slice(0, 1).map((q) => ({ wait: q.wait, choice: SCOPE[accion], ...reason({ nota }) }));
}

export function findingAnswers(questions, choice) {
  return (questions || []).flatMap((q) => {
    const c = choice[q.id];
    if (!c?.accion) return [];
    return [{ wait: q.wait, choice: FINDING[c.accion], ...(c.accion === "dejar" ? {} : reason({ nota: c.nota, abre: c.accion === "arreglar" ? c.abre : [] })) }];
  });
}

export const canClose = (questions) => (questions || []).find((q) => q.factory?.veredicto);

// `accion`: implementar, cerrar or parar. The last two end the run with a single answer.
export function reviewAnswers(questions, accion, decisions) {
  const list = questions || [];
  // By what it asks: a doubt can be called anything.
  const verdict = canClose(list);
  if (accion === "parar") return list.slice(0, 1).map((q) => ({ wait: q.wait, choice: STOP }));
  if (accion === "cerrar") return verdict ? [{ wait: verdict.wait, choice: CLOSE }] : [];
  return list.map((q) => {
    if (q === verdict) return { wait: q.wait, choice: GO_ON };
    const d = decisions[q.id] || {};
    return { wait: q.wait, choice: d.custom ? OWN : d.choice, ...reason({ respuesta: d.custom ? d.choice : "", nota: d.note, calidad: d.calidad }) };
  });
}

export async function sendAnswers(body) {
  const res = await fetch("/api/answers", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const d = await res.json();
  if (!res.ok) throw new Error(d.error || "Error enviando la respuesta");
}
