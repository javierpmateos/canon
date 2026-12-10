// Panel de Linear Vesting: crear planes, verlos liberarse en vivo, reclamar y cancelar.

import { useCallback, useEffect, useMemo, useState } from "react";
import type { Session } from "../chain/session";
import { ada, short, toLovelace } from "../chain/format";
import { loadPlans, pkh, savePlans, vested, vestingContract, type PlanState, type VestingRecord } from "../contract/vesting";
import type { ThemeId } from "../themes";
import { Glyph } from "./Glyph";

type Props = {
  session: Session;
  theme: ThemeId;
  busy: boolean;
  runTx: (title: string, build: () => Promise<string | { tx: string; save?: () => void }>, onSubmitted?: (hash: string) => void) => Promise<void>;
  refreshKey: number;
};

const DURATIONS = [2, 5, 15, 60];

function clock(ms: number) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m}:${String(s % 60).padStart(2, "0")}`;
}

/** Anillo: arco exterior = tiempo transcurrido, arco interior = ya reclamado. */
function Ring({ timeP, claimedP }: { timeP: number; claimedP: number }) {
  const R = 30;
  const r = 22;
  const C = 2 * Math.PI * R;
  const c = 2 * Math.PI * r;
  return (
    <svg className="v-ring" width="76" height="76" viewBox="0 0 76 76" aria-hidden>
      <circle cx="38" cy="38" r={R} className="vr-track" />
      <circle cx="38" cy="38" r={R} className="vr-time" strokeDasharray={`${C * timeP} ${C}`} transform="rotate(-90 38 38)" />
      <circle cx="38" cy="38" r={r} className="vr-track" />
      <circle cx="38" cy="38" r={r} className="vr-claimed" strokeDasharray={`${c * claimedP} ${c}`} transform="rotate(-90 38 38)" />
      <text x="38" y="42" textAnchor="middle" className="vr-pct">
        {Math.round(timeP * 100)}%
      </text>
    </svg>
  );
}

export function VestingPanel({ session, theme, busy, runTx, refreshKey }: Props) {
  const contract = useMemo(() => vestingContract(session), [session]);
  const [plans, setPlans] = useState<VestingRecord[]>(() => loadPlans(session));
  const [states, setStates] = useState<Record<string, PlanState>>({});
  const [now, setNow] = useState(Date.now());
  const [skew, setSkew] = useState(0); // hora de la cadena − hora local
  const [amount, setAmount] = useState("100");
  const [minutes, setMinutes] = useState(5);
  const [beneficiary, setBeneficiary] = useState("");

  const refresh = useCallback(async () => {
    const list = loadPlans(session);
    setPlans(list);
    const entries = await Promise.all(list.map(async (p) => [p.id, await contract.state(p)] as const));
    setStates(Object.fromEntries(entries));
    const chain = await session.chainNowMs().catch(() => Date.now());
    setSkew(chain - Date.now());
  }, [session, contract]);

  useEffect(() => {
    void refresh();
  }, [refresh, refreshKey]);

  useEffect(() => {
    const iv = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(iv);
  }, []);

  const chainNow = now + skew;
  const me = pkh(session.address);

  const lock = () => {
    const to = beneficiary.trim() || session.address;
    let lovelace: bigint;
    try {
      pkh(to);
      lovelace = toLovelace(amount || "0");
    } catch {
      return void runTx("Crear plan de vesting", async () => {
        throw new Error("La dirección del beneficiario no es válida (tiene que ser addr_test… de una billetera, no de un script).");
      });
    }
    let made: VestingRecord["datum"] | null = null;
    void runTx(
      `Plan de ${ada(lovelace, 0)} ₳ en ${minutes} min`,
      async () => {
        const { tx, datum } = await contract.buildLock(to, lovelace, minutes);
        made = datum;
        return tx;
      },
      (hash) => {
        if (!made) return;
        const label = to === session.address ? "para vos" : `para ${short(to, 10, 4)}`;
        savePlans(session, [{ id: hash, label, createdAt: Date.now(), datum: made }, ...loadPlans(session)]);
        void refresh();
      },
    );
  };

  return (
    <div className="vesting">
      <form
        className="create v-create"
        onSubmit={(e) => {
          e.preventDefault();
          lock();
        }}
      >
        <label>
          <span>Monto (₳)</span>
          <input value={amount} inputMode="decimal" onChange={(e) => setAmount(e.target.value.replace(/[^0-9.,]/g, ""))} />
        </label>
        <div className="v-field" role="group" aria-label="Se libera en">
          <span>Se libera en</span>
          <span className="v-durs">
            {DURATIONS.map((d) => (
              <button type="button" key={d} className={`btn btn-sm ${d === minutes ? "btn-primary" : "btn-ghost"}`} onClick={() => setMinutes(d)}>
                {d < 60 ? `${d} min` : "1 h"}
              </button>
            ))}
          </span>
        </div>
        <label className="v-benef">
          <span>Beneficiario (vacío = vos)</span>
          <input value={beneficiary} onChange={(e) => setBeneficiary(e.target.value)} placeholder="addr_test1…" />
        </label>
        <button className="btn btn-primary" disabled={busy}>
          Crear plan
        </button>
        <p className="muted small v-hint">
          Se libera linealmente durante {minutes} min. Si el beneficiario no reclama, vos podés recuperar el resto después de {minutes * 2} min.
        </p>
      </form>

      <ul className="gifts plans">
        {plans.length === 0 && <li className="muted small">Todavía no hay planes. Usa el contrato Linear Vesting de ContractsLibrary.</li>}
        {plans.map((p) => {
          const st = states[p.id];
          const total = BigInt(p.datum.total);
          const span = p.datum.endTime - p.datum.startTime;
          const timeP = Math.min(1, Math.max(0, (chainNow - p.datum.startTime) / span));
          const v = vested(p.datum, chainNow);
          const claimed = st && !st.gone ? total - st.locked : st?.gone ? total : 0n;
          const claimable = st && !st.gone ? (v - claimed > 0n ? v - claimed : 0n) : 0n;
          const isBenef = p.datum.beneficiary === me;
          const isLocker = p.datum.locker === me;
          const canCancel = isLocker && st?.utxo && chainNow > p.datum.recoveryTime;
          const status = !st ? "…" : st.gone ? "cerrado" : chainNow < p.datum.endTime ? "liberando" : chainNow <= p.datum.recoveryTime ? "liberado" : "recuperable";
          return (
            <li key={p.id} className={`gift plan plan-${status}`}>
              <Ring timeP={timeP} claimedP={total > 0n ? Number((claimed * 1000n) / total) / 1000 : 0} />
              <div className="g-body">
                <b>
                  {ada(total, 0)} ₳ <span className="muted">· {p.label}</span>
                </b>
                <span>
                  reclamado {ada(claimed)} · <strong className="v-claimable">disponible {ada(claimable)} ₳</strong>
                </span>
                <small>
                  <em className={`badge b-${status === "liberando" ? "pendiente" : status === "cerrado" ? "canjeada" : "activa"}`}>{status}</em>{" "}
                  {st?.gone ? "" : chainNow < p.datum.endTime ? `termina en ${clock(p.datum.endTime - chainNow)}` : chainNow <= p.datum.recoveryTime ? `recuperable en ${clock(p.datum.recoveryTime - chainNow)}` : ""}
                </small>
              </div>
              <div className="g-actions">
                {isBenef && st?.utxo && claimable > 0n && (
                  <button className="btn btn-sm" disabled={busy} onClick={() => void runTx(`Reclamar ${ada(claimable)} ₳`, () => contract.buildClaim(p, st.utxo!))}>
                    Reclamar
                  </button>
                )}
                {canCancel && (
                  <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void runTx("Recuperar el resto", () => contract.buildCancel(p, st!.utxo!))}>
                    Recuperar
                  </button>
                )}
                <Glyph hash={p.id} theme={theme} size={22} title={p.id} />
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
