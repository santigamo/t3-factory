// Deterministic lint of the Tech Lead handoff (0 tokens).
import { MAX_PARTES, MOTIVO_IDS } from "../../shared/out-of-scope.ts";
import { hasHeading, PR_SECTION_MAX_CHARS, PR_SECTIONS_MAX_CHARS, PR_SUMMARY_MAX_CHARS } from "../../shared/pr-template.ts";
import { describeFindings, textFindings } from "../../shared/publish-guard.ts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gitTry } from "../../shared/git.ts";
import { RESERVED_CHOICES, VERDICT_ID } from "../../shared/questions.ts";
import { isGlobPattern, matchGuard, normalizeRelPath } from "../../shared/glob.ts";

const SKIP_EXPORTS = new Set([
  "JSON", "SQL", "PII", "RPC", "API", "CLI", "DTO", "NULL", "JOIN", "LEFT", "SELECT", "GROUP", "WHERE",
  "NULLS", "HTTP", "URL", "OAuth", "CSRF", "UTC", "CSV", "HTML",
]);

function collectExportsFromFile(filePath, seen = new Set()) {
  const exports = new Set();
  if (!existsSync(filePath) || seen.has(filePath)) return exports;
  seen.add(filePath);
  let text = "";
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return exports;
  }
  const declRe =
    /\bexport\s+(?:declare\s+)?(?:type|interface|function|const|let|class|enum|async\s+function)\s+([A-Za-z_][A-Za-z0-9_]*)/g;
  let m;
  while ((m = declRe.exec(text)) !== null) exports.add(m[1]);
  const braceRe = /\bexport\s+(?:type\s+)?\{([^}]+)\}(?:\s+from\s+["']([^"']+)["'])?/g;
  while ((m = braceRe.exec(text)) !== null) {
    for (const part of m[1].split(",")) {
      const cleaned = part.trim().replace(/^type\s+/, "");
      if (!cleaned) continue;
      const asParts = cleaned.split(/\s+as\s+/);
      exports.add((asParts[1] || asParts[0]).trim());
    }
  }
  const starRe = /\bexport\s+(?:type\s+)?\*\s+from\s+["']([^"']+)["']/g;
  while ((m = starRe.exec(text)) !== null) {
    const rel = m[1];
    if (!rel.startsWith(".")) continue;
    const base = join(filePath, "..", rel);
    const candidate = existsSync(base)
      ? base
      : existsSync(`${base}.ts`)
        ? `${base}.ts`
        : join(base, "index.ts");
    for (const sym of collectExportsFromFile(candidate, seen)) exports.add(sym);
  }
  return exports;
}

function loadWorkspacePackages(projectDir) {
  const pkgs = {};
  const packagesDir = join(projectDir, "packages");
  if (!existsSync(packagesDir)) return pkgs;
  let entries = [];
  try {
    entries = readdirSync(packagesDir, { withFileTypes: true });
  } catch {
    return pkgs;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const pkgJsonPath = join(packagesDir, entry.name, "package.json");
    if (!existsSync(pkgJsonPath)) continue;
    try {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      if (!pkg.name) continue;
      const entrypoints = {};
      if (pkg.exports && typeof pkg.exports === "object") {
        for (const [sub, target] of Object.entries(pkg.exports)) {
          if (typeof target !== "string") continue;
          const spec = sub === "." ? pkg.name : `${pkg.name}/${sub.replace(/^\.\//, "")}`;
          entrypoints[spec] = collectExportsFromFile(join(packagesDir, entry.name, target));
        }
      }
      pkgs[pkg.name] = entrypoints;
    } catch {
      // ignore malformed package.json
    }
  }
  return pkgs;
}

const SKIP_TOP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", ".turbo", ".astro", "coverage"]);

function listTopLevelPrefixes(projectDir) {
  const dirs = [];
  try {
    for (const entry of readdirSync(projectDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (SKIP_TOP_DIRS.has(entry.name)) continue;
      if (/^[A-Za-z0-9._-]+$/.test(entry.name)) dirs.push(entry.name);
    }
  } catch {
    // Fallback to common prefixes if projectDir isn't readable
  }
  if (dirs.length === 0) return ["apps", "packages", "scripts", "docs", "src", "tests"];
  return dirs.sort((a, b) => b.length - a.length);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function verifyScope(validacion) {
  const errores = [];
  const allowedRaw = Array.isArray(validacion.allowedPaths) ? validacion.allowedPaths : [];
  const stayClearRaw = Array.isArray(validacion.stayClearPaths) ? validacion.stayClearPaths : [];

  const allowed = [];
  for (const raw of allowedRaw) {
    const n = normalizeRelPath(raw);
    if (!n.ok) {
      errores.push(`Ruta inválida en allowedPaths: "${raw}" (${n.reason}).`);
      continue;
    }
    if (isGlobPattern(n.path) || n.path.endsWith("/")) {
      errores.push(`allowedPaths debe contener rutas de archivo exactas (sin globs ni "/" final): "${raw}".`);
      continue;
    }
    if (n.path !== raw) {
      errores.push(`Ruta sin normalizar en allowedPaths: "${raw}" (usa "${n.path}").`);
    }
    allowed.push(n.path);
  }

  const stayClear = [];
  for (const raw of stayClearRaw) {
    const n = normalizeRelPath(raw);
    if (!n.ok) {
      errores.push(`Ruta inválida en stayClearPaths: "${raw}" (${n.reason}).`);
      continue;
    }
    if (n.path !== raw) {
      errores.push(`Ruta sin normalizar en stayClearPaths: "${raw}" (usa "${n.path}").`);
    }
    stayClear.push(n.path);
  }

  for (const a of allowed) {
    for (const s of stayClear) {
      if (matchGuard(s, a) || a === s) {
        errores.push(
          `Conflicto de alcance: "${a}" está en allowedPaths y coincide con stayClearPaths ("${s}").`,
        );
      }
    }
  }
  if (validacion.veredicto === "implementar" && allowed.length === 0) {
    errores.push(`veredicto "implementar" requiere al menos una ruta en allowedPaths.`);
  }
  return errores;
}

// Ficha del encargo: present, short, and `null` (not "") when origin/why are not stated.
// Limits carry some slack over the prompt's so a few extra characters don't force a fix turn.
export function verifyFicha(validacion) {
  const f = validacion?.ficha;
  // A consultation or an ambiguous request has no change to describe yet.
  if (!f && validacion?.veredicto === "fueraDeAlcance") return [];
  if (!f) return ["Falta `ficha` (tipo, impacto, objetivo, porQue, origen)."];
  const errores = [];
  const limits = { objetivo: 200, porQue: 220, origen: 180 };
  if (typeof f.objetivo !== "string" || !f.objetivo.trim()) errores.push("ficha.objetivo vacío.");
  for (const [k, max] of Object.entries(limits)) {
    const v = f[k];
    if (v === null || v === undefined) continue;
    if (typeof v === "string" && !v.trim()) {
      errores.push(`ficha.${k} vacío: usa null si no consta.`);
    } else if (typeof v === "string" && v.length > max) {
      errores.push(`ficha.${k} demasiado largo (${v.length} > ${max} caracteres).`);
    }
  }
  return errores;
}

// "Fuera de alcance" goes to the supervisor as is: it must say why (closed reason), what would make it
// doable, and for an epic, the runs it splits into. It never comes with blockers (that is `revisar`).
export function verifyFueraDeAlcance(validacion) {
  const f = validacion?.fueraDeAlcance;
  const es = validacion?.veredicto === "fueraDeAlcance";
  if (!es) return f ? ['`fueraDeAlcance` solo va con veredicto "fueraDeAlcance" (quítalo si el veredicto es otro).'] : [];
  const errores = [];
  // Every rule is reported at once: the single fix turn only fixes what it is told.
  if ((validacion.bloqueantes || []).length > 0) {
    errores.push(
      `Incoherencia: veredicto "fueraDeAlcance" no lleva bloqueantes (${validacion.bloqueantes.length}). Si basta con decidir, usa "revisar" (con pr, allowedPaths y ficha, sin fueraDeAlcance).`,
    );
  }
  if ((validacion.allowedPaths || []).length > 0) {
    errores.push(`veredicto "fueraDeAlcance" no lleva plan: deja allowedPaths vacío (hay ${validacion.allowedPaths.length}).`);
  }
  if (!f) {
    errores.push('veredicto "fueraDeAlcance" requiere `fueraDeAlcance` (motivo, explicacion, siguientePaso).');
    return errores;
  }
  if (!MOTIVO_IDS.includes(f.motivo)) errores.push(`fueraDeAlcance.motivo inválido: "${f.motivo}" (usa ${MOTIVO_IDS.join(", ")}).`);
  for (const [k, max] of [["explicacion", 360], ["siguientePaso", 300]]) {
    const v = typeof f[k] === "string" ? f[k].trim() : "";
    if (!v) errores.push(`fueraDeAlcance.${k} vacío.`);
    else if (v.length > max) errores.push(`fueraDeAlcance.${k} demasiado largo (${v.length} > ${max} caracteres).`);
  }
  const partes = Array.isArray(f.partes) ? f.partes : [];
  if (f.motivo === "epica") {
    if (partes.length < 2 || partes.length > MAX_PARTES) errores.push(`Una épica se parte en 2-${MAX_PARTES} tareas en fueraDeAlcance.partes (hay ${partes.length}).`);
    partes.forEach((p, i) => {
      const v = typeof p === "string" ? p.trim() : "";
      if (!v) errores.push(`fueraDeAlcance.partes[${i}] vacía.`);
      else if (v.length > 150) errores.push(`fueraDeAlcance.partes[${i}] demasiado larga (${v.length} > 150 caracteres).`);
    });
  } else if (partes.length) {
    errores.push('fueraDeAlcance.partes solo va con motivo "epica".');
  }
  return errores;
}

// The PR title and summary are published as written (the repo may be public). The title follows the
// repo's pattern when its policy sets one; length over 72 is only a warning (CI lints decide).
export function verifyPr(validacion, policy = {}) {
  const errores = [];
  const avisos = [];
  const pr = validacion?.pr;
  // Nothing will be published for a task returned as out of scope (a stray pr is ignored), nor closed as solved.
  if (validacion?.veredicto === "fueraDeAlcance") return { errores, avisos };
  if (!pr && validacion?.veredicto === "yaResuelto") return { errores, avisos };
  if (!pr) return { errores: ["Falta `pr` (titulo y resumen del PR que se abrirá)."], avisos };
  const titulo = typeof pr.titulo === "string" ? pr.titulo.trim() : "";
  const resumen = typeof pr.resumen === "string" ? pr.resumen.trim() : "";
  if (!titulo) errores.push("pr.titulo vacío.");
  else {
    if (titulo.includes("\n")) errores.push("pr.titulo debe ser una sola línea.");
    if (titulo.length > 100) errores.push(`pr.titulo demasiado largo (${titulo.length} > 100 caracteres).`);
    else if (titulo.length > 72) avisos.push(`pr.titulo pasa de 72 caracteres (${titulo.length}).`);
    if (policy?.prTitlePattern && !new RegExp(policy.prTitlePattern).test(titulo)) {
      errores.push(`pr.titulo "${titulo}" no sigue la convención del repo (${policy.prTitlePattern}).`);
    }
  }
  if (!resumen) errores.push("pr.resumen vacío.");
  else if (resumen.length > PR_SUMMARY_MAX_CHARS) errores.push(`pr.resumen demasiado largo (${resumen.length} > ${PR_SUMMARY_MAX_CHARS} caracteres).`);
  const leaks = [...textFindings(titulo, "pr.titulo", { prose: true }), ...textFindings(resumen, "pr.resumen", { prose: true })];
  const spec = policy?.prTemplateSpec;
  if (spec) errores.push(...verifyPrSections(pr, spec, leaks));
  else if (pr.secciones !== undefined || pr.seccionChecks !== undefined) avisos.push("pr.secciones ignoradas: el repo no pide su plantilla de PR.");
  if (leaks.length) errores.push(`pr no es publicable: ${describeFindings(leaks)}.`);
  return { errores, avisos };
}

// With the repo's PR template: one section per `##` heading, same titles and order, short, no
// headings of its own, and `seccionChecks` naming one of them. Leaks are added to `leaks`.
export function verifyPrSections(pr, spec, leaks = []) {
  const errores = [];
  const secciones = Array.isArray(pr?.secciones) ? pr.secciones : null;
  if (!secciones) return [`Falta \`pr.secciones\`: el repo pide su plantilla de PR (${spec.path}) con ${spec.headings.map((h) => `"${h}"`).join(", ")}.`];
  const titulos = secciones.map((s) => String(s?.titulo ?? "").trim());
  if (titulos.join("\u0000") !== spec.headings.join("\u0000")) {
    errores.push(`\`pr.secciones\` no sigue la plantilla: esperaba ${spec.headings.map((h) => `"${h}"`).join(", ")} en ese orden y llegó ${titulos.map((h) => `"${h}"`).join(", ") || "nada"}.`);
  }
  let total = 0;
  for (const s of secciones) {
    const titulo = String(s?.titulo ?? "").trim();
    const texto = String(s?.texto ?? "").trim();
    total += texto.length;
    if (!texto) errores.push(`pr.secciones "${titulo}": texto vacío.`);
    else if (texto.length > PR_SECTION_MAX_CHARS + 100) errores.push(`pr.secciones "${titulo}": demasiado largo (${texto.length} > ${PR_SECTION_MAX_CHARS} caracteres).`);
    if (hasHeading(texto)) errores.push(`pr.secciones "${titulo}": no puede llevar encabezados \`#\` ni \`##\` dentro.`);
    leaks.push(...textFindings(texto, `pr.secciones "${titulo}"`, { prose: true }));
  }
  if (total > PR_SECTIONS_MAX_CHARS + 200) errores.push(`pr.secciones demasiado largas en total (${total} > ${PR_SECTIONS_MAX_CHARS} caracteres).`);
  const checks = String(pr?.seccionChecks ?? "").trim();
  if (!spec.headings.includes(checks)) {
    errores.push(`\`pr.seccionChecks\` debe ser el título exacto de una sección de la plantilla (llegó "${checks}").`);
  }
  return errores;
}

// Code-ish tokens that do not belong in the plain-language part of a question:
// backticks, snake_case, dotted names, camelCase/PascalCase identifiers, file paths.
// (Two inner capitals, so product names like WhatsApp or GitHub don't count.)
const JARGON_RE = /`|\b[a-z0-9]+_[a-z0-9_]+\b|\b[a-z][a-z0-9]*\.[a-z_][a-z0-9_]*\b|\b[A-Za-z][a-z0-9]+(?:[A-Z][a-z0-9]+){2,}\b|\b[\w-]+\/[\w./-]+\.[a-z]{2,4}\b/;

// Blockers must let the reviewer decide without opening the code: a short question, how things
// are today, and what each option changes. Limits carry slack over the prompt's so a few extra
// characters don't force a fix turn. Jargon is only a warning: a second failed lint stops the run.
export function verifyBloqueantes(validacion) {
  const errores = [];
  const avisos = [];
  const seen = new Set();
  const tooLong = (id, field, text, max) => {
    if (text.length > max) errores.push(`Bloqueante "${id}": \`${field}\` demasiado largo (${text.length} > ${max} caracteres).`);
  };
  for (const b of validacion.bloqueantes || []) {
    if (seen.has(b.id)) errores.push(`ID duplicado en bloqueantes: ${b.id}`);
    seen.add(b.id);
    if (!b.opciones.includes(b.recomendada)) {
      errores.push(`Bloqueante "${b.id}": recomendada "${b.recomendada}" no está dentro de opciones.`);
    }
    if (!b.pregunta.trim() || b.opciones.some((o) => !o.trim())) errores.push(`Bloqueante "${b.id}": la pregunta o alguna opción está vacía.`);
    if (b.id.trim() === VERDICT_ID) errores.push(`Bloqueante "${b.id}": usa otro id, ese es de la factory.`);
    for (const o of b.opciones.filter((o) => RESERVED_CHOICES.includes(o.trim()))) errores.push(`Bloqueante "${b.id}": di la opción "${o}" con otras palabras, o quítala si es parar o responder otra cosa: eso ya se ofrece siempre.`);
    if (!b.consecuenciaSiFalla.trim()) {
      errores.push(`Bloqueante "${b.id}": falta consecuenciaSiFalla.`);
    }
    const hoy = typeof b.hoy === "string" ? b.hoy.trim() : "";
    if (!hoy) errores.push(`Bloqueante "${b.id}": falta \`hoy\` (qué pasa ahora, tal como lo vive el cliente u operador).`);
    const efectos = Array.isArray(b.efectos) ? b.efectos : null;
    if (!efectos || efectos.length !== b.opciones.length || efectos.some((e) => typeof e !== "string" || !e.trim())) {
      errores.push(
        `Bloqueante "${b.id}": \`efectos\` debe tener una frase por opción (${b.opciones.length}), en el mismo orden que \`opciones\`.`,
      );
    }
    tooLong(b.id, "pregunta", b.pregunta, 180);
    tooLong(b.id, "hoy", hoy, 260);
    b.opciones.forEach((o) => tooLong(b.id, "opciones", o, 110));
    (efectos || []).forEach((e) => typeof e === "string" && tooLong(b.id, "efectos", e, 210));
    const plain = [b.pregunta, hoy, ...b.opciones, ...(efectos || [])].filter((t) => typeof t === "string");
    if (plain.some((t) => JARGON_RE.test(t))) {
      avisos.push(`Bloqueante "${b.id}": la parte en llano lleva nombres de código; muévelos a \`contexto\`.`);
    }
  }
  return { errores, avisos };
}

export function verifyHandoff(projectDir, validacion, policy = {}) {
  const errores = [...verifyFicha(validacion), ...verifyFueraDeAlcance(validacion)];
  const avisos = [];
  const prCheck = verifyPr(validacion, policy);
  errores.push(...prCheck.errores);
  avisos.push(...prCheck.avisos);
  for (const p of Array.isArray(validacion.allowedPaths) ? validacion.allowedPaths : []) {
    const hit = (policy.hardStayClearPaths || []).find((g) => matchGuard(g, p));
    if (hit) errores.push(`"${p}" está en allowedPaths, pero quien lanzó el run cerró esa ruta ("${hit}").`);
  }
  const bytes = Buffer.byteLength(JSON.stringify(validacion), "utf8");
  if (bytes > 6800) {
    errores.push(
      `Salida JSON demasiado grande (${bytes} bytes > 6800, sobran ${bytes - 6800}): acorta notas, contexto, efectos, hoy, confirmables, fuentesConsultadas y, si las hay, pr.secciones para evitar truncado en T3.`,
    );
  }

  const bloq = verifyBloqueantes(validacion);
  errores.push(...bloq.errores);
  avisos.push(...bloq.avisos);

  // Verdict <-> blockers coherence
  if (validacion.veredicto === "implementar" && validacion.bloqueantes.length > 0) {
    errores.push(
      `Incoherencia: veredicto "implementar" no puede tener bloqueantes (${validacion.bloqueantes.length}).`,
    );
  }
  if (validacion.veredicto === "revisar" && validacion.bloqueantes.length === 0) {
    errores.push(`Incoherencia: veredicto "revisar" requiere al menos 1 bloqueante.`);
  }

  const seenC = new Set();
  for (const c of validacion.confirmables) {
    if (seenC.has(c.id)) errores.push(`ID duplicado en confirmables: ${c.id}`);
    seenC.add(c.id);
  }

  const allTexts = [
    ...validacion.bloqueantes.map((b) => `${b.pregunta} ${b.contexto} ${b.consecuenciaSiFalla}`),
    ...validacion.confirmables.map((c) => `${c.tema} ${c.defaultElegido} ${c.motivo}`),
    ...validacion.notas,
  ];

  // 1) File paths & line numbers (dynamic top-level dirs for multi-repo support; longest ext first)
  const topPrefixAlt = listTopLevelPrefixes(projectDir).map(escapeRe).join("|");
  const pathRe = new RegExp(
    `(?:^|[\\s(\`"'\\[])((?:${topPrefixAlt})\\/[A-Za-z0-9._$\\-\\/]+\\.(?:tsx|ts|jsx|js|mjs|cjs|json|yaml|yml|html|astro|md|sql|sh|py|toml))(?![A-Za-z0-9_])(?::(\\d+)(?:-(\\d+))?)?`,
    "g",
  );
  const lineCountCache = new Map();
  let pathsChecked = 0;
  const newFileHintRe = /no existe|aún no|aun no|cr[eé]al[oa]|crear|nuev[oa]/i;

  for (const text of allTexts) {
    let m;
    pathRe.lastIndex = 0;
    while ((m = pathRe.exec(text)) !== null) {
      const relPath = m[1];
      const lineStart = m[2] ? Number(m[2]) : null;
      const lineEnd = m[3] ? Number(m[3]) : null;
      const absPath = join(projectDir, relPath);
      pathsChecked++;
      if (!existsSync(absPath)) {
        if (!newFileHintRe.test(text)) {
          avisos.push(`Ruta mencionada no existe en disco: ${relPath}`);
        }
        continue;
      }
      if (lineStart !== null) {
        let totalLines = lineCountCache.get(absPath);
        if (totalLines === undefined) {
          try {
            totalLines = readFileSync(absPath, "utf8").split("\n").length;
          } catch {
            totalLines = null;
          }
          lineCountCache.set(absPath, totalLines);
        }
        const checkLine = lineEnd ?? lineStart;
        if (totalLines !== null && (lineStart < 1 || checkLine > totalLines)) {
          errores.push(
            `Línea fuera de rango en ${relPath}:${m[2]}${m[3] ? `-${m[3]}` : ""} (archivo tiene ${totalLines} líneas).`,
          );
        }
      }
    }
  }

  // 2) Git commit hashes (matches after commit/en/tras/por; requires >=1 digit to skip normal words)
  let commitsChecked = 0;
  const commitRe = /\b(?:commit|en|tras|por)\s+`?([0-9a-f]{7,40})`?(?![0-9a-zA-Z_])/gi;
  const checkedCommits = new Set();
  if (existsSync(join(projectDir, ".git"))) {
    for (const text of allTexts) {
      let m;
      commitRe.lastIndex = 0;
      while ((m = commitRe.exec(text)) !== null) {
        const hash = m[1];
        if (!/\d/.test(hash)) continue;
        if (checkedCommits.has(hash)) continue;
        checkedCommits.add(hash);
        commitsChecked++;
        if (!gitTry(projectDir, ["cat-file", "-e", `${hash}^{commit}`], 3000).ok) {
          errores.push(`Commit citado no existe en git: ${hash}`);
        }
      }
    }
  }

  // 3) Root package.json scripts (strips trailing punctuation)
  let scriptsChecked = 0;
  const rootPkgPath = join(projectDir, "package.json");
  if (existsSync(rootPkgPath)) {
    try {
      const rootPkg = JSON.parse(readFileSync(rootPkgPath, "utf8"));
      const scripts = rootPkg.scripts && typeof rootPkg.scripts === "object" ? rootPkg.scripts : {};
      const scriptRe = /\b(?:bun|npm|pnpm)\s+run\s+([A-Za-z0-9:._-]+)/g;
      const checkedScripts = new Set();
      for (const text of allTexts) {
        let m;
        scriptRe.lastIndex = 0;
        while ((m = scriptRe.exec(text)) !== null) {
          const name = m[1].replace(/[.,;:]+$/, "");
          if (!name || checkedScripts.has(name)) continue;
          checkedScripts.add(name);
          scriptsChecked++;
          if (!(name in scripts)) {
            errores.push(`Script citado no existe en package.json raíz: "${name}".`);
          }
        }
      }
    } catch {
      // ignore malformed root package.json
    }
  }

  // 4) Workspace package exports
  const pkgs = loadWorkspacePackages(projectDir);
  const allEntrypoints = {};
  for (const entryMap of Object.values(pkgs)) Object.assign(allEntrypoints, entryMap);
  let exportsChecked = 0;
  const importClaimRe =
    /((?:[A-Z][A-Za-z0-9_]+(?:[\s,`]+(?:y\s+|and\s+)?[A-Z][A-Za-z0-9_]+)*))\s+(?:de|from|en)\s+`?(@[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9._-]+)?)`?/g;
  for (const text of allTexts) {
    let m;
    importClaimRe.lastIndex = 0;
    while ((m = importClaimRe.exec(text)) !== null) {
      const entryExports = allEntrypoints[m[2]];
      if (!entryExports) continue;
      const syms = m[1].match(/\b[A-Z][A-Za-z0-9_]{2,}\b/g) || [];
      for (const sym of syms) {
        if (SKIP_EXPORTS.has(sym)) continue;
        exportsChecked++;
        if (!entryExports.has(sym)) {
          const pkgName = m[2].split("/").slice(0, 2).join("/");
          const alt = Object.entries(pkgs[pkgName] || {}).find(([, set]) => set.has(sym));
          if (alt) {
            errores.push(`Export incorrecto: "${sym}" NO está en ${m[2]} (sí existe en ${alt[0]}).`);
          } else {
            avisos.push(`No se encontró export "${sym}" en ${m[2]}.`);
          }
        }
      }
    }
  }

  // 5) Scope checks
  errores.push(...verifyScope(validacion));

  return {
    ok: errores.length === 0,
    errores,
    avisos,
    stats: { pathsChecked, exportsChecked, commitsChecked, scriptsChecked, bytes },
  };
}
