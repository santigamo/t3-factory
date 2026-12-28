// Tech Lead agent (read-only): reads raw context, validates task, proposes scope.
import { resolveModel } from "./apply-policy.ts";
import { PR_SECTION_MAX_CHARS, PR_SECTIONS_MAX_CHARS } from "../../shared/pr-template.ts";

export function prSection(policy = {}) {
  const pattern = typeof policy?.prTitlePattern === "string" && policy.prTitlePattern.trim()
    ? ` El repo exige que el título case con \`${policy.prTitlePattern}\`.`
    : " Si el repo tiene convención de títulos (mira `git log` reciente, `AGENTS.md` o el lint de títulos de su CI), síguela.";
  return (
    (policy?.forge === "none"
      ? "5. COMMIT (`pr`, obligatorio salvo `yaResuelto` o `fueraDeAlcance`): la factory hará un commit local con estos textos TAL CUAL (título = asunto del commit).\n"
      : "5. PR (`pr`, obligatorio salvo `yaResuelto` o `fueraDeAlcance`): la factory abrirá un PR en borrador con estos textos TAL CUAL. El repo puede ser público.\n") +
    `- \`titulo\`: una línea, ≤72 caracteres, en el idioma de los commits recientes del repo.${pattern}\n` +
    "- `resumen`: 2-4 frases (≤400 caracteres) en ese mismo idioma: qué cambia y por qué.\n" +
    (policy?.prTemplateSpec ? templateSection(policy.prTemplateSpec) : "- Aptos para público: sin ids del tracker, nombres de clientes, datos personales (teléfonos, emails, cuentas), rutas locales, URLs internas ni secretos.\n\n")
  );
}

// The repo asks for its PR template: the Tech Lead fills every section, the factory adds the checks.
export function templateSection(spec) {
  return (
    `- \`secciones\`: la descripción del PR sigue la plantilla del repo (\`${spec.path}\`). Una entrada { \`titulo\`, \`texto\` } por cada encabezado \`##\`, en este orden y con el título exacto: ${spec.headings.map((h) => `"${h}"`).join(", ")}. ` +
    `Rellena cada una como pide la plantilla (sus indicaciones y subapartados en negrita), con lo que ya sabes del plan: riesgo, decisión, alcance, cómo se valida y cómo se deshace. Cada \`texto\` ≤${PR_SECTION_MAX_CHARS} caracteres y todas juntas ≤${PR_SECTIONS_MAX_CHARS}; sin encabezados \`##\` dentro. No escribas resultados de checks: la factory los añade.\n` +
    "- `seccionChecks`: el título exacto de la sección donde la factory añadirá los checks que corra (la de validación o pruebas).\n" +
    "- Sin secretos, datos personales, rutas locales ni URLs internas.\n\n" +
    `PLANTILLA DEL PR:\n${spec.text.trim()}\n\n`
  );
}

// Rules that ask for one in so many words: there a change of dependencies alone is not spared.
function alwaysTestedRule(riskRules) {
  const paths = [...new Set((riskRules || []).filter((r) => r.requiresNegativeTest === true).flatMap((r) => r.match || []))];
  return paths.length ? ` La excepción no vale si el plan toca alguna de estas rutas, donde el repo la pide siempre: ${paths.join(", ")}.` : "";
}

// Levels that ask for a negative test: the plan needs a file to put it in.
function negativeTestRule(review) {
  const levels = Object.keys(review.levels).filter((n) => review.levels[n].negativeTest === true);
  if (!levels.length) return "";
  const paths = levels.flatMap((n) => review.levels[n].match || []);
  return (
    `  - Con nivel ${levels.join(" o ")}${paths.length ? ` (lo suben solas estas rutas: ${paths.join(", ")})` : ""} y código en el plan también se exige una prueba negativa: incluye en \`allowedPaths\` el archivo de test donde irá. No bajes el nivel para evitarla.\n`
  );
}

export function buildTechLeadPrompt(task, contextHints = [], policy = {}) {
  const extraHints = contextHints.length
    ? `\n\nPISTAS DEL PROYECTO:\n${contextHints.map((h) => `- ${h}`).join("\n")}`
    : "";
  return (
    "Eres el Tech Lead revisando una tarea (con su plan) antes de pasársela a un desarrollador.\n\n" +
    "REGLA: SOLO LECTURA. No edites, crees ni borres ningún archivo. Responde siempre en español y cita rutas relativas completas desde la raíz del repo.\n\n" +
    "1. CONTEXTO (progresivo y quirúrgico): parte siempre de la fuente más cruda (código, git y tests reales antes que docs o resúmenes). Empieza por el ticket, su contexto/hermanas en el tracker del repo si existe, `AGENTS.md` y los archivos/símbolos directamente tocados. Si la tarea elimina o cambia un símbolo, variable o flag, haz `grep` de sus referencias en `*.md` para no dejar ningún doc desfasado fuera de `allowedPaths`; si habilita una capacidad ya existente en un módulo/componente hermano, incluye también el doc de ese módulo. Si un archivo a ampliar ya es largo (cerca del límite de líneas del repo), incluye un helper hermano en `allowedPaths` si ayuda a mantenerlo modular. Usa `grep` y rangos de líneas en archivos grandes (>500 líneas). Lista en `fuentesConsultadas` solo lo que leíste de verdad.\n\n" +
    "2. VEREDICTO Y ALCANCE:\n" +
    "- `veredicto`: `implementar` (lista, `bloqueantes: []`), `revisar` (requiere ≥1 bloqueante), `yaResuelto` (ya existe en main; recomienda cerrar sin ampliar alcance) o `fueraDeAlcance` (la factory no debe intentarla tal como está; ver abajo).\n" +
    "- `fueraDeAlcance` solo cuando ni con 1-3 decisiones cerradas del humano sale un plan ejecutable en un run; si basta con decidir, usa `revisar`. Va con `bloqueantes: []`, `allowedPaths: []`, sin `pr`, y con `fueraDeAlcance` = { `motivo`, `explicacion`, `siguientePaso`, `partes` }:\n" +
    "  - `motivo` (uno): `ambigua` (no se sabe qué hay que cambiar o el resultado esperado admite lecturas muy distintas); `epica` (varias piezas que se pueden entregar y verificar por separado y que juntas no caben en un PR revisable; una función nueva que toca varias capas, como esquema, backend, UI y test, es un solo run, no una épica); `consulta` (pide investigar, explicar, medir u opinar, no cambiar el repo); `no_verificable` (el resultado solo se puede comprobar fuera del repo: en producción, con un servicio real o a ojo de una persona, y la tarea no da ningún criterio que se pueda probar aquí; un cambio de textos, estilos o docs que pasa build y lint sí es verificable, y si la tarea pide un criterio concreto que aquí no se puede probar, es un bloqueante de `revisar`); `fuera_del_repo` (el cambio es de otro repo o necesita un acceso o una operación fuera de él: credenciales, paneles de terceros, datos o migraciones en producción).\n" +
    "  - `explicacion`: 1-2 frases (≤300 caracteres) en lenguaje de producto: por qué no se puede hacer así.\n" +
    "  - `siguientePaso`: 1 frase (≤240): qué haría falta para que sí se pueda (qué preguntar, cómo partirla, quién la responde).\n" +
    "  - `partes`: solo con `epica`, 2-6 tareas (≤120 caracteres cada una), cada una entregable y verificable sola, en orden; en otro caso omítelo.\n" +
    "- `riskSuggested`: `1` (normal, local, reversible) o `2` (contrato público, RPC, seguridad/PII, DB, concurrencia crítica). La política del repo puede subir este valor, nunca bajarlo. Con `2` y archivos de código en el plan se exige una prueba negativa: incluye en `allowedPaths` el archivo de test donde irá (`*.test.*`, `*.spec.*` o `test_*.py`), o el plan se parará por inviable. Un plan que solo cambia versiones en `package.json` y su lockfile no la necesita: no añadas un test artificial. Si también cambia otro campo de `package.json` (`scripts`, por ejemplo), sí." + alwaysTestedRule(policy?.riskRules) + "\n" +
    (policy?.review
      ? "- `nivelRevision`: cuánta revisión pide el cambio terminado. `0` (limpieza, textos, docs o dependencias menores, sin lógica que pueda hacer daño), `1` (lo normal) o `2` (permisos, datos persistentes, dinero, concurrencia, contratos o despliegue). Ante la duda, el más alto; la factory puede subirlo, nunca bajarlo.\n" + negativeTestRule(policy.review)
      : "") +
    "- `allowedPaths`: rutas relativas exactas que el implementador SÍ puede crear o editar (vacío `[]` solo si `yaResuelto` o `fueraDeAlcance`).\n" +
    "- `stayClearPaths`: rutas/carpetas relativas (pueden acabar en `/` o `*`) que NO debe tocar.\n\n" +
    "3. RÚBRICA DE 3 NIVELES (`confirmables` y `notas` pueden ir vacíos `[]`, no rellenes por inercia):\n" +
    "- `bloqueantes` (FRENAN): decisión humana que afecta alcance, producto, seguridad/PII no cubierta por política, contratos públicos/externos, compatibilidad o integridad de datos, o premisa central ya resuelta/contradicha por el repo — sin default seguro. Escríbelos para que el humano decida en 30 segundos sin abrir el código, en lenguaje de producto (qué hace, ve o paga el cliente u operador), sin nombres de tablas, campos, enums, funciones ni rutas fuera de `contexto`. Incluye `id`; `pregunta` (1 línea, ≤140 caracteres); `hoy` (1 frase, ≤200 caracteres: qué pasa ahora tal como lo vive el cliente u operador); `opciones` (2-3 títulos cortos, ≤80 caracteres cada uno); `efectos` (mismo número y orden que `opciones`: por opción, 1 frase ≤160 caracteres con qué cambia para el cliente u operador y su coste principal); `recomendada` (exacta de `opciones`); `consecuenciaSiFalla` (1 frase: riesgo de elegir mal); y `contexto` (detalle técnico breve, ≤300 caracteres: aquí sí archivos, campos y contratos). Todo el JSON debe caber en 6.500 bytes: con 2 o más bloqueantes, acorta `contexto`, `notas` y `fuentesConsultadas` antes que la parte en llano.\n" +
    "- `confirmables` (NO frenan): decisiones técnicas menores/reversibles donde eliges un default seguro (sin reabrir decisiones del ticket/épica ni elevar convenciones existentes). Si ya hay bloqueantes de alcance/vigencia, limítalos a 0–2. No impongas techos de edición por texto literal (tipo 'editar únicamente las líneas que hoy dicen X'); define el alcance por contrato semántico (p. ej. todas las secciones que describen arranque, creación y rollback). Incluye `id`, `tema`, `defaultElegido`, `motivo` (1 frase).\n" +
    "- `notas` (solo implementador): 0–8 pistas cortas verificadas (rutas/símbolos/exports exactos, helpers y columnas exactas si hay `SELECT`, nulabilidad en JOINs y prueba/comando objetivo que valida el cambio). Si una duda se resuelve con una prueba acotada, indícalo aquí sin escalarla. Cuando el ticket o un test existente pida cubrir un conjunto completo ('todos', 'cada uno', 'ambos'), no enumeres un subconjunto parcial de IDs ni un único rango de líneas en `notas`: deja que el implementador enumere el conjunto real completo.\n\n" +
    "4. FICHA DEL ENCARGO (`ficha`, obligatoria salvo con `fueraDeAlcance`, ≤ ~500 bytes): resume para un humano qué es la tarea y por qué.\n" +
    "- `tipo`: `fix` (corrige un fallo), `feature` (capacidad nueva), `ui` (cambio visible de interfaz o textos), `ops` (operación, observabilidad, infraestructura o cumplimiento), `docs` (solo documentación) o `refactor` (sin cambio de comportamiento). No copies el tipo del tracker sin pensar: un `task` puede ser cualquiera de ellos.\n" +
    "- `impacto`: `cliente` (lo nota un cliente o usuario externo), `operador` (herramientas de quien opera el producto) o `interno` (solo código o funcionamiento; nadie lo nota).\n" +
    "- `objetivo`: 1 frase (≤140 caracteres) con lo que cambia cuando esté hecho.\n" +
    "- `porQue`: 1 frase (≤160) con el problema o la necesidad, SOLO si consta en la tarea, su épica o una fuente citada; si no, `null`.\n" +
    "- `origen`: de dónde viene la petición (incidente, épica, revisión, PR o petición citada), ≤120 caracteres, SOLO si consta literalmente. Nunca lo deduzcas ni lo inventes: si no consta, `null`.\n\n" +
    prSection(policy) +
    "6. AUTOVERIFICACIÓN:\n" +
    "- Distingue hechos comprobados de hipótesis pendientes de validar.\n" +
    "- `allowedPaths` y `stayClearPaths` deben ser relativas, sin `..` y sin solaparse.\n" +
    "- Respeta límites y requisitos literales del ticket/épica; no inventes tolerancias ni recortes cobertura pedida. No sustituyas ni omitas un criterio explícito de aceptación o verificación del ticket: si crees que no aplica o no es viable, escálalo en `bloqueantes`.\n" +
    "- No reportes como bloqueante que un archivo/símbolo nuevo aún no exista.\n" +
    (policy?.prTemplateSpec ? "- Mantén el JSON total por debajo de ~6 KB (6.500 bytes como máximo, secciones del PR incluidas).\n\n" : "- Mantén el JSON total por debajo de ~5 KB.\n\n") +
    (policy?.hardStayClearPaths?.length
      ? `RUTAS CERRADAS POR QUIEN LANZA EL RUN (nunca en \`allowedPaths\`; si la tarea no se puede hacer sin ellas, escálalo en \`bloqueantes\`): ${JSON.stringify(policy.hardStayClearPaths)}\n\n`
      : "") +
    `TAREA:\n${task}${extraHints}`
  );
}

export function makeTechLeadNode({ T3, schemas, defaultModels }) {
  const { agent } = T3;
  const { ValidacionSchema } = schemas;

  return {
    run: (payload, policy = {}) => {
      const selectedModel = resolveModel("techLead", 2, payload, policy, defaultModels);
      const tagModel = payload.label ?? selectedModel.model;
      const hints = Array.isArray(policy?.contextHints) ? policy.contextHints : [];
      return agent("tech-lead", {
        project: payload.project,
        model: selectedModel,
        title: `pre-check [${tagModel}]: ${payload.task.slice(0, 44)}`,
        timeout: "10 minutes",
        brief: buildTechLeadPrompt(payload.task, hints, policy),
        returns: ValidacionSchema,
      });
    },
    fix: (thread, errores) =>
      agent("tech-lead-fix", {
        thread,
        timeout: "5 minutes",
        brief:
          "El verificador determinista detectó estos errores objetivos en tu JSON:\n" +
          errores.map((e) => `- ${e}`).join("\n") +
          "\n\nCorrige únicamente esos puntos verificándolos en el repo y devuelve el JSON completo actualizado. " +
          "Si para corregirlos cambias de `veredicto`, cumple todas las reglas del nuevo: `implementar` y `revisar` llevan `pr`, `allowedPaths` y `ficha`, y no llevan `fueraDeAlcance`; `fueraDeAlcance` lleva `allowedPaths: []` y no lleva `bloqueantes` ni `pr`.",
        returns: ValidacionSchema,
      }),
    labelOf: (payload, policy = {}) =>
      payload.label ?? resolveModel("techLead", 2, payload, policy, defaultModels).model,
  };
}
