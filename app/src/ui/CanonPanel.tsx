// Canon: the lease protocol UI. Three blocks:
//   1. Protocol: the index and origination switch published through the
//      contracts-library Settings instance (launch, propose, apply).
//   2. New lease: the lessee signs the terms and posts the deposit.
//   3. Leases: each one with its status and the actions this wallet may take
//      (as lessee, as holder of the lessor token, or as anyone for payments).

import { useEffect, useState } from "react";
import type { UTxO } from "@meshsdk/common";
import { indexedAmount, type Lease, leaseStatus, type LeaseTerms } from "@offchain/canon";
import { initialConfig } from "@offchain/canon-settings";
import { ada, short, toLovelace } from "../chain/format";
import type { Session } from "../chain/session";
import { buildLaunch, canonApi, type CanonView, keyHashOf } from "../contract/canon";
import { Glyph } from "./Glyph";
import type { ThemeId } from "../themes";

type RunTx = (
  title: string,
  build: () => Promise<string | { tx: string; save?: () => void }>,
  onSubmitted?: (hash: string) => void,
) => Promise<void>;

type Props = {
  session: Session;
  theme: ThemeId;
  view: CanonView;
  leases: Lease[];
  utxos: UTxO[];
  /** Chain time as of the last refresh, and the wall clock then: the panel extrapolates. */
  chainSync: { chain: number; wall: number };
  busy: boolean;
  runTx: RunTx;
};

const STATUS_LABEL = { active: "al día", arrears: "en mora", defaulted: "en default", completed: "completado" } as const;

function when(ms: number, now: number): string {
  const d = ms - now;
  const abs = Math.abs(d);
  const unit =
    abs < 60_000 ? `${Math.round(abs / 1000)} s` : abs < 3_600_000 ? `${Math.round(abs / 60_000)} min` : abs < 86_400_000 ? `${Math.round(abs / 3_600_000)} h` : `${Math.round(abs / 86_400_000)} días`;
  return d >= 0 ? `en ${unit}` : `hace ${unit}`;
}

const money = (amount: bigint, t: LeaseTerms) =>
  t.currency.policyId === "" ? `${ada(amount)} ₳` : `${amount.toString()} ${short(t.currency.assetName, 6, 2)}`;

export function CanonPanel({ session, theme, view, leases, utxos, chainSync, busy, runTx }: Props) {
  const api = view.kind === "live" ? canonApi(session, view.deployment) : null;
  const me = keyHashOf(session.address);
  const [, tick] = useState(0);
  useEffect(() => {
    const iv = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(iv);
  }, []);
  const chainNow = chainSync.chain + (Date.now() - chainSync.wall);

  // ------------------------------------------------------------ protocol
  const [initialIndex, setInitialIndex] = useState("100000");
  const [newIndex, setNewIndex] = useState("");

  const protocol = (() => {
    if (view.kind !== "live") {
      return (
        <div className="protocol">
          <p className="small">
            {view.kind === "missing"
              ? "El protocolo guardado no está en esta red (¿reiniciaste la devnet?). Lanzá uno nuevo."
              : "Canon publica el índice de ajuste (UVA, CER, una tasa) y el interruptor de originaciones en un Settings de ContractsLibrary. Tu billetera queda como su administradora."}
          </p>
          <label className="inline">
            <span>Índice inicial</span>
            <input value={initialIndex} inputMode="numeric" onChange={(e) => setInitialIndex(e.target.value.replace(/\D/g, ""))} />
          </label>
          <button
            className="btn btn-primary btn-sm"
            disabled={busy || !initialIndex}
            onClick={() =>
              void runTx("Lanzar protocolo Canon", async () =>
                buildLaunch(session, initialConfig(BigInt(initialIndex), await session.chainNowMs())),
              )
            }
          >
            Lanzar protocolo
          </button>
        </div>
      );
    }
    const { config, pending } = view.state;
    const wait = pending ? pending.applyAfter - Date.now() : 0;
    return (
      <div className="protocol">
        <p className="small">
          Índice <b>{config.index.toString()}</b> · observado {when(config.indexObservedAt, chainNow)} · originaciones{" "}
          <em className={`badge ${config.originationsPaused ? "b-canjeada" : "b-activa"}`}>{config.originationsPaused ? "pausadas" : "abiertas"}</em>
        </p>
        {view.deployment.authKeyHash !== me ? (
          <p className="small muted">Solo la billetera administradora del protocolo publica el índice o pausa originaciones.</p>
        ) : pending ? (
          <p className="small">
            Propuesta: índice <b>{pending.config.index.toString()}</b>
            {pending.config.originationsPaused !== config.originationsPaused && (pending.config.originationsPaused ? ", pausar originaciones" : ", abrir originaciones")}.{" "}
            {wait > 0 ? `Se aplica en ${Math.ceil(wait / 1000)} s.` : "Ya se puede aplicar."}{" "}
            <button className="btn btn-sm" disabled={busy || wait > 0} onClick={() => void runTx("Aplicar cambio del protocolo", () => api!.apply())}>
              Aplicar
            </button>
          </p>
        ) : (
          <div className="row">
            <input className="narrow" placeholder="nuevo índice" value={newIndex} inputMode="numeric" onChange={(e) => setNewIndex(e.target.value.replace(/\D/g, ""))} />
            <button
              className="btn btn-ghost btn-sm"
              disabled={busy || !newIndex || newIndex === "0"}
              onClick={() => void runTx(`Proponer índice ${newIndex}`, () => api!.proposeIndex(config, BigInt(newIndex)))}
            >
              Publicar índice
            </button>
            <button
              className="btn btn-ghost btn-sm"
              disabled={busy}
              onClick={() =>
                void runTx(config.originationsPaused ? "Proponer abrir originaciones" : "Proponer pausar originaciones", () =>
                  api!.proposeOriginations(config, !config.originationsPaused),
                )
              }
            >
              {config.originationsPaused ? "Abrir originaciones" : "Pausar originaciones"}
            </button>
          </div>
        )}
      </div>
    );
  })();

  // ------------------------------------------------------------ new lease
  const demoTimes = session.mode !== "wallet";
  const [form, setForm] = useState({
    asset: "Tractor John Deere 5075E · serie JD-0001",
    jurisdiction: "AR",
    installment: "100",
    installments: "3",
    period: demoTimes ? "2" : "30", // minutes in demo, days on preprod
    grace: demoTimes ? "1" : "5",
    deposit: "50",
    purchase: "30",
    indexed: true,
    lessor: session.address,
  });
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm({ ...form, [k]: e.target.type === "checkbox" ? e.target.checked : e.target.value });

  const originate = async () => {
    const unit = demoTimes ? 60_000 : 86_400_000;
    const now = await session.chainNowMs();
    const period = Number(form.period) * unit;
    const terms: LeaseTerms = {
      currency: { policyId: "", assetName: "" },
      installment: toLovelace(form.installment),
      installments: Number(form.installments),
      firstDue: now + period,
      period,
      grace: Number(form.grace) * unit,
      purchasePrice: toLovelace(form.purchase),
      indexed: form.indexed,
      // Index tolerance: 10 min in the demo (recovery grace 5 min), 30 days on
      // preprod for a monthly index such as UVA's published series.
      indexTolerance: demoTimes ? 600_000 : 30 * 86_400_000,
      terminationDelay: demoTimes ? 60_000 : 30 * 86_400_000,
    };
    const agreement = new TextEncoder().encode(`${form.asset}|${form.jurisdiction}|${form.installments}x${form.installment}`);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", agreement));
    const agreementHash = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
    return api!.originate({
      terms,
      legal: { agreementHash, jurisdiction: form.jurisdiction.toUpperCase().slice(0, 2), assetReference: form.asset.slice(0, 64) },
      deposit: toLovelace(form.deposit),
      lessorAddress: form.lessor.trim(),
    });
  };

  // ------------------------------------------------------------ leases
  const holds = (unit: string) => utxos.some((u) => u.output.amount.some((a) => a.unit === unit));
  const index = view.kind === "live" ? view.state.config.index : 0n;
  const [payoutTo, setPayoutTo] = useState<Record<string, string>>({});

  return (
    <div className="canon">
      {protocol}

      {api && (
        <details className="new-lease" open={leases.length === 0}>
          <summary>Nuevo leasing (firmás como tomador)</summary>
          <form
            className="lease-form"
            onSubmit={(e) => {
              e.preventDefault();
              void runTx(`Originar leasing: ${form.asset.slice(0, 24)}`, originate);
            }}
          >
            <label className="wide">
              <span>Bien</span>
              <input value={form.asset} maxLength={64} onChange={set("asset")} />
            </label>
            <label>
              <span>País</span>
              <input value={form.jurisdiction} maxLength={2} onChange={set("jurisdiction")} />
            </label>
            <label>
              <span>Cuotas</span>
              <input value={form.installments} inputMode="numeric" onChange={set("installments")} />
            </label>
            <label>
              <span>Cuota (₳)</span>
              <input value={form.installment} inputMode="decimal" onChange={set("installment")} />
            </label>
            <label>
              <span>Cada ({demoTimes ? "min" : "días"})</span>
              <input value={form.period} inputMode="numeric" onChange={set("period")} />
            </label>
            <label>
              <span>Gracia ({demoTimes ? "min" : "días"})</span>
              <input value={form.grace} inputMode="numeric" onChange={set("grace")} />
            </label>
            <label>
              <span>Depósito (₳)</span>
              <input value={form.deposit} inputMode="decimal" onChange={set("deposit")} />
            </label>
            <label>
              <span>Opción de compra (₳)</span>
              <input value={form.purchase} inputMode="decimal" onChange={set("purchase")} />
            </label>
            <label className="check">
              <input type="checkbox" checked={form.indexed} onChange={set("indexed")} />
              <span>Cuotas indexadas</span>
            </label>
            <label className="wide">
              <span>Dirección del dador (recibe el token del dador y cobra)</span>
              <input value={form.lessor} onChange={set("lessor")} />
            </label>
            <button className="btn btn-primary" disabled={busy || view.kind !== "live" || view.state.config.originationsPaused}>
              Originar leasing
            </button>
          </form>
        </details>
      )}

      <ul className="leases">
        {api && leases.length === 0 && <li className="muted small">Todavía no hay leasings en este protocolo.</li>}
        {leases.map((l) => {
          const d = l.datum;
          const st = leaseStatus(d, chainNow, view.kind === "live" ? view.state.config : undefined);
          const isLessee = d.lessee.kind === "key" && d.lessee.hash === me;
          const isLessor = holds(api!.contract.lessorUnit(d.leaseId));
          const due = indexedAmount(d.terms.installment, d.terms, d.originIndex, index);
          const price = indexedAmount(d.terms.purchasePrice, d.terms, d.originIndex, index);
          const deposit = BigInt(l.utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
          const canDeclare = isLessor && st.status === "arrears" && !st.blockedByIndex && st.defaultableFrom !== null && chainNow >= st.defaultableFrom;
          const canTerminate = isLessor && st.status === "defaulted" && !st.blockedByIndex && st.terminableFrom !== null && chainNow >= st.terminableFrom;
          return (
            <li key={d.leaseId} className={`lease lease-${st.status}`}>
              <Glyph hash={d.leaseId} theme={theme} size={44} />
              <div className="l-body">
                <b>{d.legal.assetReference}</b>
                <span>
                  <em className={`badge b-${st.status}`}>{STATUS_LABEL[st.status]}</em> · {d.legal.jurisdiction} · {d.terms.indexed ? `indexado (base ${d.originIndex})` : "cuota fija"}
                </span>
                <span className="dots" aria-label={`${d.paid} de ${d.terms.installments} cuotas pagas`}>
                  {Array.from({ length: d.terms.installments }, (_, i) => (
                    <i key={i} className={i < d.paid ? "paid" : i < d.paid + st.overdue ? "late" : ""} />
                  ))}
                  <small>
                    {d.paid}/{d.terms.installments}
                    {st.nextDue !== null && ` · ${st.nextDue < chainNow ? "vencida" : "próxima"} ${when(st.nextDue, chainNow)}: ${money(due, d.terms)}`}
                  </small>
                </span>
                <small>
                  Depósito {ada(deposit)} ₳ · opción de compra {money(price, d.terms)} · {isLessee && "sos el tomador"}
                  {isLessee && isLessor && " y "}
                  {isLessor && "tenés el token del dador"}
                  {d.defaultDeclaredAt !== null &&
                    // Recorded at the window's upper bound, so it can still be ahead.
                    ` · default declarado${d.defaultDeclaredAt <= chainNow ? ` ${when(d.defaultDeclaredAt, chainNow)}` : ""}`}
                </small>
              </div>
              <div className="l-actions">
                {st.status !== "completed" && (
                  <button className="btn btn-sm" disabled={busy} onClick={() => void runTx(`Pagar cuota ${d.paid + 1}`, () => api!.pay(l))}>
                    Pagar {money(due, d.terms)}
                  </button>
                )}
                {st.status === "completed" && isLessee && (
                  <>
                    <button className="btn btn-sm" disabled={busy} onClick={() => void runTx("Ejercer opción de compra", () => api!.purchase(l))}>
                      Comprar {money(price, d.terms)}
                    </button>
                    <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void runTx("Devolver el bien", () => api!.returnLease(l))}>
                      Devolver
                    </button>
                  </>
                )}
                {canDeclare && (
                  <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void runTx("Declarar default", () => api!.declareDefault(l))}>
                    Declarar default
                  </button>
                )}
                {isLessor && st.blockedByIndex && st.status !== "active" && (
                  <small className="muted">índice vencido: sin default hasta que se publique uno nuevo (regla de liveness)</small>
                )}
                {isLessor && st.status === "arrears" && !st.blockedByIndex && !canDeclare && st.defaultableFrom !== null && (
                  <small className="muted">default posible {when(st.defaultableFrom, chainNow)}</small>
                )}
                {canTerminate && (
                  <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void runTx("Rescindir por default", () => api!.terminate(l))}>
                    Rescindir
                  </button>
                )}
                {isLessor && st.status === "defaulted" && !st.blockedByIndex && !canTerminate && st.terminableFrom !== null && (
                  <small className="muted">rescisión posible {when(st.terminableFrom, chainNow)}</small>
                )}
                {isLessor && st.status !== "completed" && (
                  <form
                    className="payout"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const to = (payoutTo[d.leaseId] ?? "").trim();
                      if (to) void runTx("Cambiar destinatario de cobros", () => api!.setPayout(l, to));
                    }}
                  >
                    <input
                      placeholder="nuevo destinatario de cobros (addr…)"
                      value={payoutTo[d.leaseId] ?? ""}
                      onChange={(e) => setPayoutTo({ ...payoutTo, [d.leaseId]: e.target.value })}
                    />
                    <button className="btn btn-ghost btn-sm" disabled={busy}>
                      Ceder cobros
                    </button>
                  </form>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
