// Stage 02 worker agent: executes the approved task inside the isolated worktree.
import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEPENDENCY_FIELDS } from "../../shared/dependencies.ts";
import { PR_SECTION_MAX_CHARS, PR_SUMMARY_MAX_CHARS } from "../../shared/pr-template.ts";
import { quickChecks } from "../validation/checks.ts";

// The PR text was written with the plan, before the work: only who does the work knows if it is still true.
function prBlock(pr) {
  if (!pr?.resumen) return "";
  const { resumen, secciones } = pr;
  return (
    "DESCRIPCIÓN DEL PR (se escribió con el plan, antes de implementar):\n" +
    `${JSON.stringify({ resumen, ...(secciones?.length ? { secciones } : {}) }, null, 1)}\n` +
    "Al terminar, compárala con lo que has hecho de verdad:\n" +
    `- Si algo ya no es cierto (un enfoque que cambiaste, una cifra, cuántas veces probaste algo, o algo que se anuncia como previsto y ya está hecho), devuelve en \`pr\` solo lo que hay que corregir, entero y en su mismo idioma: \`resumen\` (máximo ${PR_SUMMARY_MAX_CHARS} caracteres)${secciones?.length ? ` y \`secciones\`, cada una con su \`titulo\` exacto y su \`texto\` (máximo ${PR_SECTION_MAX_CHARS} caracteres, sin encabezados)` : ""}. Si todo sigue siendo cierto, no devuelvas \`pr\`.\n` +
    "- En `desvios`, cada punto en que te apartaste del plan, de un default o de una nota del Tech Lead: `plan` (qué decía), `hecho` (qué hiciste) y `motivo`, una frase cada uno y en ese mismo idioma. Sin desvíos, `[]`.\n" +
    (secciones?.length
      ? "- Se publica tal cual: nada de rutas de esta máquina, secretos ni datos de clientes.\n\n"
      : "- `pr.resumen` se publica tal cual y el repo puede ser público: di solo qué cambia y por qué le sirve a quien lo usa. Nada de lo que decidió una persona, de este encargo o sus notas, ids del tracker, clientes, datos personales, rutas de esta máquina, URLs internas ni secretos. Los `desvios` no se publican.\n\n")
  );
}
const NEGATIVE_TEST_ASK = "`requiresNegativeTest = true`: añade una prueba que demuestre explícitamente que el caso inválido/prohibido falla correctamente";
const NEGATIVE_TEST_WHERE =
  " En `pruebaNegativa.path` pon la ruta del **archivo de test** (`*.test.*` / `*.spec.*` / `test_*.py`) modificado en el diff — nunca el archivo de producción mutado — y en `pruebaNegativa.nombre` el título literal del test.";
// With `protection` the factory undoes every part of the change later on: seeing the test fail once is enough.
export const negativeTestRule = (politica) =>
  NEGATIVE_TEST_ASK +
  (politica?.protection && politica.forge !== "none"
    ? ". Mírala fallar UNA vez por el motivo correcto: escríbela antes que el arreglo, o quita un momento la protección y vuelve a ponerla. No rompas nada más a mano ni montes scripts para hacerlo: la factory deshará después cada parte de tu cambio, en copias, y verá si algún test lo nota."
    : ", quita un momento la protección para comprobar que falla por el motivo correcto y vuelve a ponerla.") +
  NEGATIVE_TEST_WHERE;

const CHECK_SCRIPT = resolve(realpathSync(dirname(fileURLToPath(import.meta.url))), "../../../../scripts/taller-check.ts");

// One order for the quick checks of the plan. The full one is the factory's, right after: running it twice only waits.
// A plan without it says so too when the policy declares that the PR's CI runs it (`ciRunsFullCheck`): otherwise the
// worker follows the repo's own rules and runs its parts by hand. Undeclared, nothing is said: nobody else may run it.
export function checksRule(politica, rootRunId, script = CHECK_SCRIPT) {
  const full = String(politica.fullCheck || "").trim();
  const quick = [...quickChecks(politica), ...(politica.structuredChecks || []).map((c) => c.label || c.bin)];
  const asked = politica.requiresFullCheck === true || (politica.requiredChecks || []).some((c) => String(c).trim() === full);
  const names = quick.map((c) => `\`${c}\``).join(", ");
  return (
    (rootRunId && quick.length && existsSync(script)
      ? `   - Para los checks rápidos del plan (${names}) usa \`node --experimental-strip-types '${script}' ${rootRunId}\`: los pasa a la vez, espera a que acaben y enseña solo los fallos. No montes tu propio lanzador ni esperes con \`sleep\`.\n`
      : "") +
    (full && asked
      ? `   - \`${full}\` lo pasa la factory en cuanto acabes, y si falla te lo devuelve. No lo pases tú, salvo que tu cambio pueda romper algo lejos de lo que tocas: mientras trabajas te bastan los tests de lo que tocas.\n`
      : full && quick.length && politica.ciRunsFullCheck && politica.forge !== "none"
        ? `   - El plan no pide \`${full}\`: para lo que tocas, la factory exige solo ${names}, y el resto lo pasa el CI del PR. No lo pases ni entero ni por partes, aunque las normas del repo lo pidan antes de terminar. Si tu cambio puede romper algo que esos checks no miran, pasa solo el que lo mire.\n`
        : "")
  );
}

export function buildWorkerPrompt(payload, checkout) {
  const { task, politica, validacion, revision } = payload;
  const decLines = revision?.decisiones?.length
    ? revision.decisiones
        .map(
          (d) =>
            `- [${d.id}] ${d.pregunta} -> **${d.respuesta}**${d.personalizada ? " (respuesta propia del humano, no era una de las opciones)" : ""}${d.nota ? ` (nota: ${d.nota})` : ""}`,
        )
        .join("\n")
    : "- Ninguna decisión humana adicional.";
  const confLines = validacion.confirmables?.length
    ? validacion.confirmables
        .map((c) => `- [${c.id}] ${c.tema}: **${c.defaultElegido}** (${c.motivo})`)
        .join("\n")
    : "- Ninguno.";
  const notaLines = validacion.notas?.length
    ? validacion.notas.map((n) => `- ${n}`).join("\n")
    : "- Ninguna.";
  const hintLines = politica.contextHints?.length
    ? `\n\nPISTAS DEL PROYECTO:\n${politica.contextHints.map((h) => `- ${h}`).join("\n")}`
    : "";
  const findingsBlock = payload.findings?.length
    ? `\n\nHALLAZGOS DE INSPECCIÓN A CORREGIR:\n${payload.findings.map((f) => `- ${f}`).join("\n")}`
    : "";
  const negRule = politica.requiresNegativeTest
    ? `\n- ${negativeTestRule(politica)}`
    : politica.soloDependencias
      ? `\n- Este plan es solo de dependencias y por eso no pide una prueba negativa: no añadas un test artificial. En \`package.json\` cambia solo ${DEPENDENCY_FIELDS.map((f) => `\`${f}\``).join(", ")}. Si hace falta tocar otro campo (\`scripts\`, por ejemplo), no lo toques: devuelve \`estado: "bloqueado"\` y di cuál y por qué.`
      : "";

  // With `scopeExpansion` a file outside the plan is a question, not the end of the run.
  const scopeRule = politica.scopeExpansion
    ? "6. Si para dejar bien el cambio hace falta editar un archivo fuera de `allowedPaths` (por ejemplo, un test que fija una lista o una cifra que tu cambio modifica), NO lo edites todavía: termina todo lo demás y devuelve `estado: \"ampliar\"`, `bloqueos: []` y `ampliaciones` con todos los que necesites, cada uno `{ path, motivo, diff }` (`path` exacto y relativo; `motivo`, por qué tu cambio lo obliga; `diff`, el diff unificado mínimo que harías). Vale también para una ruta de `stayClearPaths`. No pidas más de lo imprescindible ni archivos para mejorar cosas ajenas. Si falta una decisión de producto o cambiar el contrato autorizado, devuelve `estado: \"bloqueado\"` y explica por qué."
    : "6. Si necesitas editar otra ruta, tomar una decisión de producto o cambiar el contrato autorizado, devuelve `estado: \"bloqueado\"` y explica por qué.";

  return (
    "Eres el implementador de una tarea aprobada en el Taller (Etapa 02).\n" +
    `Trabaja ÚNICAMENTE dentro de este worktree (${checkout.path}) en la rama \`${checkout.branch}\` (base \`${checkout.baseBranch}\` @ \`${checkout.baseSha.slice(0, 12)}\`).\n` +
    "Lee `AGENTS.md` y los archivos directamente implicados antes de editar. Puedes leer en solo lectura callers, callees, tests hermanos y docs relacionados fuera de `allowedPaths` para verificar cada afirmación contra el código real; las ediciones siguen estrictamente cerradas a `allowedPaths`.\n\n" +
    "REGLAS Y PRECEDENCIA:\n" +
    "1. `allowedPaths` es una lista CERRADA para editar/crear/borrar. `stayClearPaths` tiene prioridad absoluta" +
    (politica.scopeExpansions?.length ? `, salvo en las rutas que ya se te ampliaron: ${JSON.stringify(politica.scopeExpansions.map((e) => e.path))}` : "") +
    ".\n" +
    (politica.zonasAbiertas?.length ? `   - La persona responsable abrió para este arreglo ${JSON.stringify(politica.zonasAbiertas.map((z) => z.patron))}: ahí puedes editar, crear o borrar lo que el arreglo necesite, aunque esté en stayClearPaths. No vale para dependencias, CI, configuración de herramientas ni instrucciones de agentes.\n` : "") +
    "   - allowedPaths: " + JSON.stringify(politica.allowedPaths) + "\n" +
    "   - stayClearPaths: " + JSON.stringify(politica.stayClearPaths) + "\n" +
    "2. Las decisiones humanas prevalecen sobre defaults y notas. No inventes decisiones de producto ni nombres/IDs/cifras de clientes en el repo: si falta algo, devuelve `estado: \"bloqueado\"`. Toda afirmación de comportamiento u operativa en docs o `resumen` debe estar verificada en código real; si no pudiste comprobarla, márcala explícitamente como `sin comprobar`.\n" +
    "3. Define primero tipos, contratos e invariantes antes de escribir lógica. Si tocas estado compartido, efectos o concurrencia, aíslalos explícitamente y reutiliza las abstracciones existentes.\n" +
    "4. Implementa el cambio completo sin tocar áreas ajenas, con pruebas reales (si el ticket pide solo docs, mantén el cambio estrictamente en docs). Evita tests acoplados a detalles internos, tautológicos o sin ejercitar el comportamiento real. Si eliminas una condición/switch o amplías cobertura a un nuevo caso o entorno, sigue las convenciones de tests hermanos y parametriza las suites existentes del recurso; actualiza todas las secciones de documentación y operación que queden desfasadas." +
    negRule +
    "\n5. Ejecuta las pruebas dirigidas necesarias si procede. No modifiques checks para hacerlos pasar ni debilites assertions.\n" +
    checksRule(politica, payload.rootRunId) +
    scopeRule +
    " Si el cambio está completo, devuelve `estado: \"implementado\"` y `bloqueos: []` (nunca metas en `bloqueos` acciones del coordinador como commit, push, abrir PR o reviews; menciónalas solo en `resumen`).\n" +
    "7. En `resumen`, incluye siempre una nota breve de **despliegue/rollback/riesgo** (orden necesario, si un revert simple basta o existe estado persistente/acoplado que pueda fallar o deshacer cambios manuales, y qué quedó `sin comprobar`).\n" +
    "8. **PROHIBIDO:** hacer commits, push, abrir PR, merge, deploy o cambiar de rama. Deja tus cambios en el árbol de trabajo.\n\n" +
    `TAREA:\n${task}\n\n` +
    `DECISIONES HUMANAS:\n${decLines}\n\n` +
    `DEFAULTS CONFIRMABLES:\n${confLines}\n\n` +
    `NOTAS DEL TECH LEAD:\n${notaLines}${hintLines}${findingsBlock}\n\n` +
    prBlock(validacion.pr) +
    "Devuelve únicamente el objeto JSON estructurado solicitado."
  );
}

export const workerTimeout = (politica) => (politica.riskLevel >= 2 ? "45 minutes" : "25 minutes");

export function makeWorkerNode({ T3, schemas }) {
  const { agent } = T3;
  const { WorkerResultSchema } = schemas;

  return {
    run: (payload, checkout) => {
      const { politica } = payload;
      const ticket = politica.taskId || politica.branch;
      const timeout = workerTimeout(politica);
      return agent.try("implement", {
        project: payload.project,
        workspace: {
          type: "existing_worktree",
          worktreePath: checkout.path,
          branch: checkout.branch,
        },
        model: politica.worker,
        title: `Taller · ${ticket}`,
        timeout,
        brief: buildWorkerPrompt(payload, checkout),
        returns: WorkerResultSchema,
      });
    },
  };
}
