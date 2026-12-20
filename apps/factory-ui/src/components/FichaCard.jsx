import React from "react";
import {
  BEAD_TYPE_LABEL,
  IMPACTO_LABEL,
  TIPO_LABEL,
  extractBeadMeta,
  extractFicha,
} from "../lib/format.js";

// Two compact chips for run lists: the Tech Lead's tipo + impacto, or the tracker type
// while the Tech Lead is still working. Nothing when there is neither.
export function FichaChips({ run }) {
  const ficha = extractFicha(run);
  const meta = extractBeadMeta(run);
  if (ficha) {
    return (
      <>
        <span className="badge badge-info">{TIPO_LABEL[ficha.tipo] || ficha.tipo}</span>
        <span className={`badge ${ficha.impacto === "cliente" ? "badge-warn" : "badge-id"}`}>
          {IMPACTO_LABEL[ficha.impacto] || ficha.impacto}
        </span>
      </>
    );
  }
  if (meta?.issueType) {
    return <span className="badge badge-id">{BEAD_TYPE_LABEL[meta.issueType] || meta.issueType}</span>;
  }
  return null;
}

// Bead facts known at launch (0 tokens): type, priority, labels, parent epic, AC.
export function BeadMetaLine({ meta }) {
  if (!meta) return null;
  return (
    <div className="ficha-meta">
      {meta.issueType && <span className="badge badge-id">{BEAD_TYPE_LABEL[meta.issueType] || meta.issueType}</span>}
      {meta.priority !== null && meta.priority !== undefined && <span className="badge badge-mono">P{meta.priority}</span>}
      {(meta.labels || []).map((l) => (
        <span key={l} className="badge badge-mono">{l}</span>
      ))}
      <span className={`badge ${meta.hasAcceptanceCriteria ? "badge-ok" : "badge-id"}`}>
        {meta.hasAcceptanceCriteria ? "Con criterios de aceptación" : "Sin criterios de aceptación"}
      </span>
      {meta.parent && (
        <span className="ficha-epic">
          Épica <code>{meta.parent.id}</code> {meta.parent.title}
        </span>
      )}
    </div>
  );
}

// What the task is and why, for a human deciding about it.
export default function FichaCard({ run }) {
  const ficha = extractFicha(run);
  const meta = extractBeadMeta(run);
  if (!ficha && !meta) return null;
  return (
    <section className="ficha" aria-label="Ficha del encargo">
      <div className="ficha-head">
        <strong>Ficha del encargo</strong>
        <FichaChips run={run} />
      </div>
      {ficha ? (
        <dl className="ficha-grid">
          <dt>Objetivo</dt>
          <dd>{ficha.objetivo}</dd>
          <dt>Por qué</dt>
          <dd>{ficha.porQue || <span className="muted">No indicado en la tarea</span>}</dd>
          <dt>Origen</dt>
          <dd>{ficha.origen || <span className="muted">Origen no indicado</span>}</dd>
        </dl>
      ) : (
        <p className="muted ficha-pending">El Tech Lead completa la ficha al terminar su revisión.</p>
      )}
      <BeadMetaLine meta={meta} />
    </section>
  );
}
