import React, { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { fmtContext, fmtNum, fmtPct, turnRows } from "@/lib/format.js";
import { fmtCost, fmtUsd, setPrices } from "@/lib/cost.js";
import { fmtDuration } from "@/lib/runList.js";
import { modelLabel } from "@/lib/runDetail.js";

const NONE = "–";
const secs = (ms) => (ms > 0 && ms < 1000 ? "<1s" : fmtDuration(ms));
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const TH = "py-1.5 pl-4 text-right font-normal whitespace-nowrap first:pl-0 first:text-left";
const TD = "py-1.5 pl-4 text-right whitespace-nowrap first:pl-0 first:text-left first:whitespace-normal";

const KINDS = [
  ["fresh", "Entrada nueva"],
  ["write", "Escritura en caché"],
  ["read", "Lectura de caché"],
  ["output", "Salida"],
];

function Fact({ label, note, children }) {
  return (
    <div>
      <dt className="text-[11px]">{label}</dt>
      <dd className="text-foreground tabular-nums">
        {children}
        {note && <span className="block text-[11px] text-muted-foreground">{note}</span>}
      </dd>
    </div>
  );
}

// The numbers of one step: what it cost and why, where its time went, and each turn when there was more than one.
export function StepStats({ stats, attempts, turns }) {
  const { tokens, cost } = stats;
  const kinds = tokens ? KINDS.filter(([k]) => tokens[k] > 0 || k !== "write") : [];
  return (
    <div className="flex flex-col gap-4 border-l pl-4">
      {tokens ? (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse tabular-nums">
            <thead>
              <tr>
                <th className={TH} />
                <th className={TH}>Tokens</th>
                {cost?.price && <th className={TH}>$ por millón</th>}
                <th className={TH}>Coste</th>
              </tr>
            </thead>
            <tbody className="text-foreground">
              {kinds.map(([k, label]) => (
                <tr key={k} className="border-t">
                  <td className={TD}>
                    {label}
                    {k === "output" && stats.reasoning > 0 && <span className="text-muted-foreground"> ({fmtNum(stats.reasoning)} de razonamiento)</span>}
                  </td>
                  <td className={TD}>{fmtNum(tokens[k])}</td>
                  {cost?.price && <td className={TD}>{String(cost.price[k] ?? NONE).replace(".", ",")}</td>}
                  <td className={TD}>{cost?.parts && !(cost.price && cost.price[k] == null) ? fmtUsd(cost.parts[k]) : NONE}</td>
                </tr>
              ))}
              <tr className="border-t font-medium">
                <td className={TD}>Total</td>
                <td className={TD}>{fmtNum(KINDS.reduce((a, [k]) => a + tokens[k], 0))}</td>
                {cost?.price && <td className={TD} />}
                <td className={TD}>{fmtCost(cost)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      ) : (
        <p>El proveedor no registró los tokens.</p>
      )}
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
        <Fact label="Tiempo del modelo">{secs(stats.modelMs)}</Fact>
        <Fact label="Tiempo de herramientas" note={`${plural(stats.toolCalls, "uso", "usos")}${stats.errors ? `, ${stats.errors} con error` : ""}`}>
          {stats.toolMs ? secs(stats.toolMs) : NONE}
        </Fact>
        <Fact label="Velocidad media" note={stats.speed ? "con esperas incluidas" : null}>
          {stats.speed ? `${Math.round(stats.speed)} tokens/s` : "sin dato"}
        </Fact>
        <Fact label="Contexto usado">{fmtContext(stats.context?.used, stats.context?.max) || "sin dato"}</Fact>
        <Fact label="Caché">{stats.cacheRatio != null ? `${fmtPct(stats.cacheRatio)} de la entrada` : "sin dato"}</Fact>
        <Fact label="Intentos">{attempts}</Fact>
      </dl>
      {turns.length > 1 && <TurnTable rows={turnRows({ turnsDetail: turns })} />}
    </div>
  );
}

// "—": the provider did not record it.
function TurnTable({ rows }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] border-collapse tabular-nums">
        <thead>
          <tr>
            {["Turno", "Tiempo", "Herramientas", "Entrada nueva", "Caché", "Salida", "Contexto", "Coste"].map((h) => (
              <th key={h} scope="col" className={TH}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} className="border-t align-top">
              <td className={TD}>
                <span className="text-foreground">{r.part || `Turno ${r.n}`}</span>
                <span className="block">
                  {r.who}
                  {r.status && r.status !== "completed" ? ` · ${r.status}` : ""}
                </span>
              </td>
              {[r.duration, r.tools, r.input, r.cache, r.output, r.context, r.cost].map((v, i) => (
                <td key={i} className={TD}>
                  {v}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const COLUMNS = ["Paso", "Modelo", "Tiempo", "Herram.", "Entrada nueva", "Caché", "Salida", "Tokens/s", "Coste"];

function cells(s) {
  return [
    s.toolMs ? secs(s.toolMs) : NONE,
    s.tokens ? fmtNum(s.tokens.fresh + s.tokens.write) : NONE,
    s.cacheRatio != null ? fmtPct(s.cacheRatio) : NONE,
    s.tokens ? fmtNum(s.tokens.output) : NONE,
    s.speed ? Math.round(s.speed) : NONE,
  ];
}

// Where the run's time and money went, a row per step with an agent.
export function RunStats({ stats, note }) {
  const { stages, total } = stats;
  if (!stages.length) return <p className="text-sm text-muted-foreground">Aún no ha trabajado ningún agente.</p>;
  const top = Math.max(0, ...stages.flatMap((s) => s.rows.map((r) => r.stats?.cost?.usd || 0)));
  return (
    <div className="flex flex-col gap-3 text-xs text-muted-foreground">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] border-collapse tabular-nums">
          <thead>
            <tr>
              {COLUMNS.map((h) => (
                <th key={h} scope="col" className={TH}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          {stages.map((s) => (
            <tbody key={s.id}>
              <tr>
                <th scope="rowgroup" colSpan={2} className="pt-4 pb-1.5 text-left font-medium text-foreground">
                  {s.label}
                </th>
                {[s.ms != null ? secs(s.ms) : NONE, ...(s.stats ? cells(s.stats) : Array(5).fill(NONE))].map((v, i) => (
                  <td key={i} className="pt-4 pb-1.5 pl-4 text-right whitespace-nowrap">
                    {/* An average of different models says nothing. */}
                    {i === 5 ? "" : v}
                  </td>
                ))}
                <td className="pt-4 pb-1.5 text-right font-medium whitespace-nowrap text-foreground">{fmtCost(s.cost)}</td>
              </tr>
              {s.rows.map((r) => (
                <tr key={r.key} className="border-t text-foreground">
                  <td className={TD}>
                    {r.label}
                    {r.stats?.turns > 1 && <span className="text-muted-foreground"> ({r.stats.turns} turnos)</span>}
                  </td>
                  {r.stats ? (
                    <>
                      <td className={TD}>{modelLabel(r.stats.models)}</td>
                      <td className={TD}>{secs(r.stats.durationMs)}</td>
                      {cells(r.stats).map((v, i) => (
                        <td key={i} className={cn(TD, v === NONE && "text-muted-foreground")}>
                          {v}
                        </td>
                      ))}
                      <td className={cn(TD, r.stats.cost?.usd == null && "text-muted-foreground")}>
                        {fmtCost(r.stats.cost)}
                        {r.stats.cost?.usd > 0 && top > 0 && (
                          <span aria-hidden="true" className="mt-1 ml-auto block h-0.5 rounded-full bg-sky-600 dark:bg-sky-400" style={{ width: `${Math.max(4, (r.stats.cost.usd / top) * 100)}%` }} />
                        )}
                      </td>
                    </>
                  ) : (
                    <>
                      <td className={TD}>{modelLabel([r.turns.at(-1)?.model])}</td>
                      <td colSpan={COLUMNS.length - 2} className={cn(TD, "text-muted-foreground")}>
                        en curso
                      </td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          ))}
          {total && (
            <tbody>
              <tr className="border-t font-medium text-foreground">
                <td className={TD}>Total</td>
                <td className={TD} />
                <td className={TD} />
                {cells(total).map((v, i) => (
                  <td key={i} className={TD}>
                    {i === 0 || i === 4 ? "" : v}
                  </td>
                ))}
                <td className={TD}>{fmtCost(total.cost)}</td>
              </tr>
            </tbody>
          )}
        </table>
      </div>
      <p>
        {note}
        {total?.incomplete && " Algún proveedor no registró todos los tokens."}
        {total?.cost?.floor && " «≥»: costó al menos eso."}
        {" El tiempo de una etapa es lo que duró, con todas sus pasadas: los pasos en paralelo pueden sumar más, y las esperas y los checks no salen en ninguno."}
      </p>
    </div>
  );
}

// Prices come once from the server, which keeps them a day. `version` changes when they do, for who memoizes.
export function usePrices() {
  const [state, setState] = useState({ version: 0, at: null });
  useEffect(() => {
    let alive = true;
    let timer = null;
    const load = (triesLeft) =>
      fetch("/api/prices")
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (!alive || !d) return;
          setPrices(d.models);
          setState((s) => ({ version: s.version + 1, at: d.fetchedAt }));
          // The first ones are on their way.
          if (d.pending && triesLeft > 0) timer = setTimeout(() => load(triesLeft - 1), 3000);
        })
        .catch(() => {});
    load(5);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, []);
  return state;
}

export function costNote(at) {
  const day = at ? new Date(at).toLocaleDateString("es-ES", { day: "numeric", month: "short" }) : null;
  return `Coste a precio de API${day ? ` (OpenRouter, ${day})` : ""}: con suscripción no se paga aparte.`;
}
