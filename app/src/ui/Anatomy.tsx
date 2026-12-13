// Panel de transacción: ciclo de vida + anatomía (entradas → ejecución → salidas)
// + resumen en castellano. Se muestra ANTES de firmar: nadie firma a ciegas.

import type { Anatomy as A, AnatomyInput, AnatomyOutput } from "../chain/anatomy";
import { explain } from "../chain/anatomy";
import { ada, short } from "../chain/format";
import type { ThemeId } from "../themes";
import { t as tr, useLang } from "../i18n";
import { Glyph } from "./Glyph";

export type Phase = "building" | "review" | "signing" | "submitting" | "confirming" | "done" | "error";

export type Flow = {
  id: number;
  title: string;
  phase: Phase;
  anatomy?: A;
  error?: string;
  hash?: string;
  unsigned?: string;
};

const STEP_OF: Record<Phase, number> = { building: 0, review: 0, signing: 1, submitting: 2, confirming: 2, done: 4, error: -1 };

export function Lifecycle({ phase, theme }: { phase: Phase; theme: ThemeId }) {
  useLang();
  void theme;
  const at = STEP_OF[phase];
  const steps = tr("tx.steps").split("|");
  return (
    <ol className="lifecycle" aria-label={tr("tx.status")}>
      {steps.map((s, i) => {
        const state = phase === "error" ? "idle" : i < at ? "done" : i === at ? "now" : "idle";
        return (
          <li key={s} className={`step step-${state}`}>
            <span className="step-dot" />
            <span className="step-label">{s}</span>
          </li>
        );
      })}
    </ol>
  );
}

/** Names for addresses the app knows (the other demo wallet, the market script, its treasury). */
let names: Record<string, string> = {};
export function setAddressNames(n: Record<string, string>) {
  names = n;
}

function who(addr: string, me: string, isScript: boolean) {
  if (addr === me) return tr("an.you");
  if (names[addr]) return names[addr];
  if (isScript) return tr("an.contract");
  return short(addr, 12, 6);
}

function InputRow({ i, me, theme }: { i: AnatomyInput; me: string; theme: ThemeId }) {
  return (
    <li className={`an-item ${i.resolved?.isScript ? "is-script" : ""}`}>
      <Glyph hash={i.ref} theme={theme} size={26} title={i.ref} />
      <div className="an-text">
        <span className="an-who">{i.resolved ? who(i.resolved.address, me, i.resolved.isScript) : short(i.ref, 8, 4)}</span>
        {i.resolved && (
          <span className="an-amt">
            {ada(i.resolved.lovelace)} ₳{i.resolved.tokens.map((t) => ` + ${t.qty} «${t.label}»`).join("")}
          </span>
        )}
      </div>
    </li>
  );
}

function OutputRow({ o, me, theme, hash, idx }: { o: AnatomyOutput; me: string; theme: ThemeId; hash: string; idx: number }) {
  return (
    <li className={`an-item ${o.isScript ? "is-script" : ""}`}>
      <Glyph hash={`${hash}#${idx}`} theme={theme} size={26} />
      <div className="an-text">
        <span className="an-who">
          {who(o.address, me, o.isScript)}
          {o.datum && <em className="an-tag">datum</em>}
        </span>
        <span className="an-amt">
          {ada(o.lovelace)} ₳{o.tokens.map((t) => ` + ${t.qty} «${t.label}»`).join("")}
        </span>
      </div>
    </li>
  );
}

export function AnatomyView({ a, me, theme }: { a: A; me: string; theme: ThemeId }) {
  useLang();
  const copy = { inputs: tr("an.inputs"), middle: tr("an.middle"), outputs: tr("an.outputs") };
  const totalMem = a.scripts.reduce((s, r) => s + r.mem, 0n);
  const totalSteps = a.scripts.reduce((s, r) => s + r.steps, 0n);
  return (
    <div className="anatomy">
      <div className="an-col">
        <h4>{copy.inputs}</h4>
        <ul>{a.inputs.map((i) => <InputRow key={i.ref} i={i} me={me} theme={theme} />)}</ul>
        {a.referenceInputs.length > 0 && <p className="an-note">{tr("an.refs", { n: a.referenceInputs.length })}</p>}
      </div>

      <div className="an-mid">
        <div className="an-mill">
          <span className="an-mill-title">{copy.middle}</span>
          {a.mint.map((m) => (
            <span key={m.policy + m.name} className={`an-chip ${m.qty > 0n ? "mint" : "burn"}`}>
              {tr(m.qty > 0n ? "an.mint" : "an.burn")} {m.qty > 0n ? m.qty.toString() : (-m.qty).toString()} «{m.label}»
            </span>
          ))}
          {a.scripts.map((s, k) => (
            <span key={k} className="an-chip script">
              script · {tr(`an.purpose.${s.purpose}`)}
            </span>
          ))}
          {a.scripts.length > 0 && (
            <span className="an-budget">
              {(Number(totalMem) / 1000).toFixed(1)}K mem · {(Number(totalSteps) / 1e6).toFixed(1)}M cpu
            </span>
          )}
          <span className="an-fee">{tr("an.fee", { fee: ada(a.fee, 4) })}</span>
        </div>
        <svg className="an-flow" viewBox="0 0 100 20" preserveAspectRatio="none" aria-hidden>
          <path d="M0 10 H100" />
        </svg>
      </div>

      <div className="an-col">
        <h4>{copy.outputs}</h4>
        <ul>
          {a.outputs.map((o, idx) => (
            <OutputRow key={idx} o={o} me={me} theme={theme} hash={a.hash} idx={idx} />
          ))}
        </ul>
      </div>
    </div>
  );
}

export function TxPanel({
  flow,
  me,
  theme,
  onSign,
  onDismiss,
}: {
  flow: Flow | null;
  me: string;
  theme: ThemeId;
  onSign: () => void;
  onDismiss: () => void;
}) {
  useLang();
  if (!flow) {
    return (
      <div className="tx-empty">
        <p>
          {tr("tx.empty1")} <strong>{tr("tx.empty2")}</strong> {tr("tx.empty3")}
        </p>
        <p className="muted">{tr("tx.empty4")}</p>
      </div>
    );
  }
  return (
    <div className={`tx-flow phase-${flow.phase}`}>
      <div className="tx-head">
        <h3>{flow.title}</h3>
        {flow.anatomy && (
          <span className="tx-hash" title={flow.anatomy.hash}>
            <Glyph hash={flow.anatomy.hash} theme={theme} size={22} /> {short(flow.anatomy.hash, 8, 6)}
          </span>
        )}
      </div>
      <Lifecycle phase={flow.phase} theme={theme} />

      {flow.phase === "building" && <p className="tx-wait">{tr("tx.building")}</p>}

      {flow.anatomy && (
        <>
          <AnatomyView a={flow.anatomy} me={me} theme={theme} />
          <ul className="tx-explain">
            {explain(flow.anatomy, me).map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </>
      )}

      {flow.phase === "error" && <p className="tx-error">{flow.error}</p>}

      <div className="tx-actions">
        {flow.phase === "review" && (
          <>
            <button className="btn btn-primary" onClick={onSign}>
              {tr("tx.sign")}
            </button>
            <button className="btn btn-ghost" onClick={onDismiss}>
              {tr("tx.discard")}
            </button>
          </>
        )}
        {(flow.phase === "signing" || flow.phase === "submitting" || flow.phase === "confirming") && (
          <span className="tx-wait">{tr(flow.phase === "signing" ? "tx.waitSign" : flow.phase === "submitting" ? "tx.waitSubmit" : "tx.waitBlock")}</span>
        )}
        {(flow.phase === "done" || flow.phase === "error") && (
          <button className="btn btn-ghost" onClick={onDismiss}>
            {tr("tx.close")}
          </button>
        )}
      </div>
    </div>
  );
}
