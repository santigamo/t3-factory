// What each reviewer looks for. A seat names built-in lenses by id, or files the repo's policy points at
// (its own standards): a path inside the repo is read from the base commit, never from the PR.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gitTry } from "../../shared/git.ts";
import { normalizeRelPath } from "../../shared/glob.ts";

export const BUILTIN_LENSES = {
  decisiones:
    "Decisiones y alcance. ¿Hace lo que pide la tarea, entero y nada más? ¿Hay decisiones de producto, contrato o arquitectura que nadie tomó? ¿Contradice una decisión humana ya dada?",
  datos:
    "Datos y ciclo de vida. ¿Los datos siguen siendo correctos tras editar, copiar, borrar, reintentar o caerse a medias? ¿Unidades, signos, nulos, duplicados, zonas horarias y redondeos? Rehaz a mano al menos un cálculo que el cambio toque.",
  confianza:
    "Fronteras de confianza. ¿Qué se cree el servidor de quien llama? ¿Puede alguien ver o cambiar lo que no es suyo? ¿Entradas sin validar, permisos, secretos, inyección?",
  reversion:
    "Despliegue y vuelta atrás. ¿Se puede publicar en cualquier orden, apagar y revertir? ¿Convive con la versión anterior, con datos ya escritos y con quien consume el contrato?",
  fallos:
    "Fallos, límites y coste. ¿Qué pasa si falla una dependencia, tarda o devuelve algo vacío? ¿Hay errores que se callan, bucles sin límite, un fallo pequeño que para el conjunto entero?",
  estructura:
    "Código que queda. ¿Duplica algo que ya existe, mezcla responsabilidades o hace crecer lo que ya era grande? ¿Los tests fallarían si volviera el error, o repiten lo que calcula el código?",
  seguridad:
    "Seguridad. Ponte en el lugar de quien quiere abusar del cambio y sigue cada entrada hasta donde hace daño.\n" +
    "- Entradas: lista todo lo que llega de fuera (peticiones, webhooks, archivos, variables, contenido guardado por otros) y dónde acaba. ¿Inyección en SQL, shell, HTML, rutas, plantillas, expresiones regulares o en el prompt de un modelo?\n" +
    "- Quién puede: en cada ruta, acción o consulta nueva o cambiada, ¿se comprueba la sesión y también que el recurso es de esa persona u organización? ¿Se comprueba en el servidor y en todos los caminos, también tareas en segundo plano y endpoints hermanos? Prueba a cambiar un id.\n" +
    "- Secretos y datos personales: ¿salen en logs, errores, URLs, respuestas, telemetría, el repo o el navegador? ¿Se comparan en tiempo constante y caducan los tokens?\n" +
    "- Peticiones hacia fuera y redirecciones: ¿elige el destino quien llama? ¿Webhooks sin firma o que se pueden repetir?\n" +
    "- Abuso: ¿se puede hacer sin límite algo caro o que cuesta dinero? ¿Dos peticiones a la vez se saltan una comprobación?\n" +
    "- Configuración: permisos más anchos de lo necesario en CI, nube, contenedores, CORS o cookies; dependencias nuevas y scripts que se ejecutan al instalar.\n" +
    "- Al fallar, ¿se queda abierto o cerrado?\n" +
    "Un hallazgo dice quién ataca, qué envía y qué consigue. Sin un camino completo en el código no es un hallazgo.",
  reglas:
    "Reglas escritas del repo (AGENTS.md y las que enlaza, en la rama base). Cita la regla literal que se incumple.",
};

export const isLensFile = (l) => /[/.]/.test(l);

// Lens files the policy names and cannot be read: worth stopping for before any work is paid. Those of
// the repo are looked up in the base branch as this machine last saw it.
export function missingLenses(review, projectDir = "", baseBranch = "main") {
  const files = Object.values(review?.levels || {}).flatMap((l) => l.seats.flatMap((s) => s.lenses)).concat(review?.security?.lenses || []);
  // The branch the worktree will start from: origin's when there is one, even if the local is ahead.
  const remote = files.length > 0 && projectDir && gitTry(projectDir, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${baseBranch}`]).ok;
  const ref = remote ? `origin/${baseBranch}` : baseBranch;
  return [...new Set(files)].filter((l) => !readLens(projectDir, ref, l)?.trim());
}

// Text of a lens, or null when it cannot be read.
export function readLens(projectDir, baseSha, lens) {
  if (!isLensFile(lens)) return Object.hasOwn(BUILTIN_LENSES, lens) ? BUILTIN_LENSES[lens] : null;
  if (lens.startsWith("/") || lens.startsWith("~/")) {
    const p = lens.startsWith("~/") ? join(homedir(), lens.slice(2)) : lens;
    try {
      return existsSync(p) ? readFileSync(p, "utf8") : null;
    } catch {
      return null;
    }
  }
  const n = normalizeRelPath(lens);
  if (!n.ok) return null;
  const res = gitTry(projectDir, ["cat-file", "blob", `${baseSha}:${n.path}`]);
  return res.ok ? res.stdout : null;
}
