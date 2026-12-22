// Fail-closed guard for anything the factory publishes (commit, branch, PR title and body).
// The repo may be public: once pushed, redacting is too late, so a finding stops the run instead
// of publishing "[REDACTED]". Findings name the kind and place, never echo the secret itself.

// Files that never leave the machine, even if the plan allowed them.
const SENSITIVE_PATH_RES = [
  // Templates (.env.example, .dev.vars.sample…) are meant to be committed; their added lines are still scanned.
  [/(^|\/)\.env($|\.(?!(example|sample|template)$))/i, "fichero .env"],
  [/(^|\/)\.dev\.vars($|\.(?!(example|sample|template)$))/i, "fichero .dev.vars"],
  [/\.(pem|key|p12|pfx|keystore|jks)$/i, "clave o certificado"],
  [/(^|\/)id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/i, "clave SSH"],
  [/(^|\/)\.beads\//, "tracker local .beads"],
  [/(^|\/)\.npmrc$/i, ".npmrc"],
  [/(^|\/)credentials[^/]*\.json$/i, "credenciales"],
  [/(^|\/)\.t3\//, "datos locales de T3"],
];

// Token shapes that are secrets wherever they appear (code, title, body).
const SECRET_RES = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/, "clave privada"],
  [/\bsk-[A-Za-z0-9_-]{20,}/, "clave de API (sk-)"],
  [/\b(sk|rk)_live_[A-Za-z0-9]{10,}/, "clave live de pagos"],
  [/\bwhsec_[A-Za-z0-9+/=_-]{16,}/, "secreto de webhook"],
  [/\bgh[pousr]_[A-Za-z0-9_]{20,}/, "token de GitHub"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/, "token de GitHub"],
  [/\bAKIA[0-9A-Z]{16}\b/, "clave de AWS"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, "clave de Google"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/, "token de Slack"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, "JWT"],
  [/(?<![a-zA-Z0-9+.-])[a-zA-Z][a-zA-Z0-9+.-]{0,31}:\/\/[^:\s/@]+:[^@\s/]{3,}@/, "URL con contraseña"],
  [/(?:^|[\s"'`(=])\/(?:Users|home)\/[A-Za-z0-9._-]+\//, "ruta local de una máquina"],
];

// Only for prose we write (title, body): assignments of credentials and headers, which code names all the time.
const PROSE_ONLY_RES = [
  [/(?:api[_-]?key|token|secret|password|passwd)["']?\s*[:=]\s*["']?[^\s"',;}{]{8,}/i, "credencial asignada"],
  [/\bAuthorization["']?\s*[:=]\s*["']?(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/i, "cabecera de autorización"],
  [/\b(?:Bearer|Basic)\s+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{16,}/i, "cabecera de autorización"],
  [/\b\d{8,10}:[A-Za-z0-9_-]{35}\b/, "token de Telegram"],
  [/\bEAA[A-Za-z0-9]{20,}\b/, "token de Meta"],
  // Whatever comes before it, except the rest of a URL or of a longer path.
  [/(?:file:\/\/|(?<![\w.~%/-]))\/(?:Users|home)\/[\w.-]/i, "ruta local de una máquina"],
  [/(?<![A-Za-z])[A-Za-z]:\\{1,2}\w/, "ruta local de una máquina"],
];

export function sensitivePathFindings(paths) {
  const out = [];
  for (const p of paths || []) {
    const hit = SENSITIVE_PATH_RES.find(([re]) => re.test(p));
    if (hit) out.push({ where: p, kind: hit[1] });
  }
  return out;
}

export function textFindings(text, where, { prose = false } = {}) {
  const res = prose ? [...SECRET_RES, ...PROSE_ONLY_RES] : SECRET_RES;
  const out = [];
  for (const [re, kind] of res) {
    if (re.test(String(text ?? ""))) out.push({ where, kind });
  }
  return out;
}

// Lines a diff adds (`git diff -U0`), with the file each one lands in. Removed lines are not
// published by this change, so they are not scanned.
export function addedLines(unifiedDiff) {
  const out = [];
  let file = null;
  let inHunk = false;
  for (const line of String(unifiedDiff || "").split("\n")) {
    // Headers live between "diff --git" and the first "@@"; inside a hunk "+++" is an added "++".
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    else if (!inHunk && line.startsWith("+++ ")) file = line.slice(4).replace(/^b\//, "");
    else if (inHunk && line.startsWith("+")) out.push({ file, text: line.slice(1) });
  }
  return out;
}

export function diffFindings(unifiedDiff) {
  const out = [];
  const seen = new Set();
  for (const { file, text } of addedLines(unifiedDiff)) {
    for (const f of textFindings(text, file || "diff")) {
      const key = `${f.where}|${f.kind}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(f);
      }
    }
  }
  return out;
}

export function describeFindings(findings) {
  return findings.map((f) => `${f.kind} en ${f.where}`).join("; ");
}
