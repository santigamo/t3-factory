// What the factory asks a person, as T3's own questions (`ask`): they show in T3's «Needs you», on the phone too, and
// can be answered from there, with `t3 workflow signal` or from the factory's page.
//
// One question per doubt, all open at once. Their names are `<grupo>.<id>`; once answered, a step called `<grupo>`
// keeps the answers together, in the shape the rest of the run reads.
export const ASK_TIMEOUT = "2 days";
export const ASK_HOURS = 48;
export const STOP = "Parar el run";
export const OWN = "Otra respuesta";
export const FINDING_CHOICES = { arreglar: "Arreglar", aceptar: "Aceptar así", dejar: "Dejar abierto" };
export const SCOPE_CHOICES = { ampliar: "Ampliar y seguir", parar: "No ampliar y parar" };
export const VERDICT_CHOICES = { implementar: "Implementar igualmente", cerrar: "Cerrar como ya resuelto", parar: STOP };
// Words and an id that mean something to the factory wherever they come back: a doubt of the plan cannot use them.
export const RESERVED_CHOICES = [STOP, OWN, VERDICT_CHOICES.cerrar, VERDICT_CHOICES.implementar, SCOPE_CHOICES.parar];
export const VERDICT_ID = "veredicto";
// The kinds T3 lets people filter their questions by, by workflow.
export const ASKS = { "pre-check": { plan: "Dudas del plan" }, implementation: { alcance: "Ampliar el alcance" }, review: { hallazgo: "Fallos de la inspección" } };

const isPlain = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v) => (typeof v === "string" ? v.trim() : "");

// The ids come from a model: only what is safe in a step's name, and never the same twice.
export function questionNames(grupo, ids) {
  const used = new Set();
  return ids.map((id, i) => {
    const slug = String(id).replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || String(i + 1);
    let name = slug;
    for (let k = 2; used.has(name); k++) name = `${slug}-${k}`;
    used.add(name);
    return `${grupo}.${name}`;
  });
}

// T3 gives an answer one free text, `reason`. Plain words are the note. A program can send an object instead, as
// JSON, when the note is not all it has to say; words that only look like one stay a note.
const FIELDS = ["nota", "respuesta", "abre", "calidad", "enviadaPor"];
export function readReason(reason) {
  const raw = text(reason);
  if (raw.startsWith("{")) {
    try {
      const v = JSON.parse(raw);
      if (isPlain(v) && Object.keys(v).length && Object.keys(v).every((k) => FIELDS.includes(k))) {
        return {
          nota: text(v.nota),
          ...(text(v.respuesta) ? { respuesta: text(v.respuesta) } : {}),
          ...(Array.isArray(v.abre) ? { abre: v.abre.filter((x) => typeof x === "string") } : {}),
          ...(text(v.calidad) ? { calidad: text(v.calidad) } : {}),
          ...(text(v.enviadaPor) ? { enviadaPor: text(v.enviadaPor).slice(0, 120) } : {}),
        };
      }
    } catch {
      // Words, then.
    }
  }
  return { nota: raw };
}

// The other way round, for whoever sends one: words when the note is all there is.
export function writeReason(parts) {
  const said = Object.fromEntries(Object.entries(parts).filter(([k, v]) => FIELDS.includes(k) && (Array.isArray(v) ? v.length : text(v))));
  const keys = Object.keys(said);
  if (!keys.length) return undefined;
  if (keys.length === 1 && (keys[0] === "nota" || keys[0] === "respuesta") && !text(said[keys[0]]).startsWith("{")) return text(said[keys[0]]);
  return JSON.stringify(said);
}

// `choices`: text or { value, description?, requireReason? }. Two that read the same would be one button.
const uniqueChoices = (choices) => choices.filter((c, i) => choices.findIndex((x) => (x.value ?? x) === (c.value ?? c)) === i);

// One question. Null when nobody answered in time.
function* askOne({ T3, Option }, { name, title, kind, choices, body, data }) {
  const answer = yield* T3.ask(name, { title, kind, choices: uniqueChoices(choices), data: { body, factory: data }, timeout: ASK_TIMEOUT });
  if (Option.isNone(answer)) return null;
  const { choice, reason, answeredBy } = answer.value;
  const read = readReason(reason);
  // The name T3 gives an answer sent from a terminal says nothing of who it was.
  return { choice, ...read, quien: read.enviadaPor || (answeredBy === "t3 workflow signal" ? null : answeredBy) || null };
}

// Every question of a group at once; the answers in the order they were given. `parar(choice)`: why that answer ends
// the run, or null. It ends right there, whatever is still open: T3 closes the rest.
export function* askGroup(ctx, { grupo, rootRunId, kind, preguntas, parar = () => null }) {
  const { T3, Effect } = ctx;
  const names = questionNames(grupo, preguntas.map((p) => p.id));
  return yield* Effect.all(
    preguntas.map((p, i) =>
      Effect.gen(function* () {
        const data = { version: 1, rootRunId, grupo, id: String(p.id), indice: i + 1, total: preguntas.length, horas: ASK_HOURS, ...(p.data || {}) };
        const answer = yield* askOne(ctx, { ...p, name: names[i], kind, data });
        const why = answer ? parar(answer.choice) : null;
        if (why) return yield* T3.stop(why);
        return answer;
      }),
    ),
    { concurrency: "unbounded" },
  );
}

// The three questions, in words. The text is what a phone shows: it has to be enough to decide.
const lines = (...l) => l.filter(Boolean).join("\n\n");
const sentence = (s) => (s && !/[.!?…]$/.test(s.trim()) ? `${s.trim()}.` : (s || "").trim());
// T3's own list cuts long options and what each one changes: then they go in the text too, at its end.
export const OPTIONS_TITLE = "**Opciones:**";
const longChoices = (choices) => (choices.some((c) => c.value.length > 40 || (c.description || "").length > 90) ? [OPTIONS_TITLE, choices.map((c) => `- **${c.value}**${c.description ? `: ${c.description}` : ""}`).join("\n")].join("\n") : "");

export function blockerQuestion(b, advice = null) {
  const fixed = Array.isArray(b.optionIds) && b.optionIds.length > 0;
  // Copied from the Tech Lead's when the advisor failed: not a second opinion.
  const real = advice && advice.ok === true && !advice.sustituida ? advice : null;
  const choices = b.opciones.map((value, i) => {
    const description = [b.efectos?.length === b.opciones.length ? sentence(b.efectos[i]) : "", value === b.recomendada ? (fixed ? "Opción por defecto." : "La recomienda el Tech Lead.") : "", real && value === real.opcionRecomendada ? "La recomienda el asesor." : ""].filter(Boolean).join(" ");
    return description ? { value, description } : { value };
  });
  return {
    id: b.id,
    title: b.pregunta,
    choices: [...choices, ...(fixed ? [] : [{ value: OWN, description: "Escríbela tal como debe aplicarla el implementador.", requireReason: true }]), { value: STOP }],
    body: lines(b.hoy && `**Hoy:** ${b.hoy}`, b.consecuenciaSiFalla && `**Si se elige mal:** ${b.consecuenciaSiFalla}`, real?.explicacion && `**Asesor:** ${real.explicacion}`, b.contexto && `**Detalle técnico:** ${b.contexto}`, longChoices(choices)),
    data: { duda: b, ...(advice ? { asesor: advice } : {}) },
  };
}

export function verdictQuestion({ veredicto, notas = [], allowedPaths = [] }) {
  const done = veredicto === "yaResuelto";
  return {
    id: VERDICT_ID,
    title: done ? "El Tech Lead cree que esta tarea ya está hecha. ¿Qué hacemos?" : "El Tech Lead no da el plan por listo. ¿Seguimos?",
    // Without files to touch there is nothing to implement: the run would stop right after.
    choices: [...(done ? [{ value: VERDICT_CHOICES.cerrar }] : []), ...(allowedPaths.length ? [{ value: VERDICT_CHOICES.implementar }] : []), { value: STOP }],
    body: lines(...notas.slice(0, 8).map((n) => `- ${n}`)),
    data: { veredicto },
  };
}

export function findingQuestion(h) {
  return {
    id: h.id,
    title: h.titulo,
    choices: [
      { value: FINDING_CHOICES.arreglar, description: "Vuelve al Taller. Lo que escribas manda sobre cómo." },
      { value: FINDING_CHOICES.aceptar, description: "Deja de bloquear el PR. Hace falta decir por qué.", requireReason: true },
      { value: FINDING_CHOICES.dejar, description: "Sigue bloqueando el PR." },
    ],
    body: lines(
      `\`${h.archivo}:${h.linea}\` · ${h.severidad} · ${h.tocaDiseno ? "arreglarlo toca el diseño" : "no se pudo comprobar"}`,
      h.escenario,
      h.comprobacion && `**Comprobación:** ${h.comprobacion}`,
      h.arreglo && `**Arreglo propuesto:** ${h.arreglo}`,
    ),
    data: { hallazgo: h },
  };
}

// All the diffs of a question travel to every client that lists it.
const DIFFS = 40000;
export function scopeQuestion(archivos, admiteNota) {
  const each = Math.max(400, Math.floor(DIFFS / archivos.length));
  return {
    id: "decision",
    title: archivos.length === 1 ? `El Taller necesita tocar ${archivos[0].path}, que no estaba en el plan` : `El Taller necesita tocar ${archivos.length} archivos que no estaban en el plan`,
    choices: [{ value: SCOPE_CHOICES.ampliar, ...(admiteNota ? { description: "Lo que escribas manda sobre cómo." } : {}) }, { value: SCOPE_CHOICES.parar }],
    body: lines(
      ...archivos.map((a) => [`- \`${a.path}\``, a.motivo && `  - Motivo: ${a.motivo}`, a.razon && `  - Por qué se pregunta: ${a.razon}`].filter(Boolean).join("\n")),
      !admiteNota && "Ya está editado y al Taller no le quedan turnos: una nota no la leería nadie.",
    ),
    data: { admiteNota, archivos: archivos.map((a) => ({ ...a, diff: String(a.diff || "").slice(0, each) })) },
  };
}
