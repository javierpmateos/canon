// Estado del protocolo Settings de ContractsLibrary (pause_protocol) y sus
// acciones. Cambiar el valor lleva dos transacciones: proponer y, cuando vence
// la ventana de la propuesta (~3 min), aplicar.

import type { ProtocolView } from "../contract/gift";

type Props = {
  view: ProtocolView;
  busy: boolean;
  onLaunch(): void;
  onPropose(paused: boolean): void;
  onApply(): void;
};

const mmss = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

export function ProtocolCard({ view, busy, onLaunch, onPropose, onApply }: Props) {
  if (view.kind !== "live") {
    return (
      <div className="protocol">
        <p className="small">
          {view.kind === "missing"
            ? "El protocolo que lanzaste ya no está en esta red (¿reiniciaste la devnet?). Lanzá uno nuevo."
            : "Las tarjetas se canjean solo si el protocolo no está pausado. Primero lanzá su Settings (ContractsLibrary): tu billetera queda como la única que puede pausarlo."}
        </p>
        <button className="btn btn-primary btn-sm" disabled={busy} onClick={onLaunch}>
          Lanzar protocolo
        </button>
      </div>
    );
  }

  const { paused, pending } = view.state;
  const wait = pending ? pending.applyAfter - Date.now() : 0;
  return (
    <div className="protocol">
      <p className="small">
        Protocolo{" "}
        <em className={`badge ${paused ? "b-canjeada" : "b-activa"}`}>{paused ? "pausado" : "activo"}</em>
        {paused ? " · los canjes están bloqueados" : " · los canjes funcionan"}
      </p>
      {pending ? (
        <p className="small">
          Propuesta: <b>{pending.paused ? "pausar" : "reanudar"}</b>.{" "}
          {wait > 0 ? `Se puede aplicar en ${mmss(wait)}.` : "Ya se puede aplicar."}{" "}
          <button className="btn btn-sm" disabled={busy || wait > 0} onClick={onApply}>
            Aplicar
          </button>
        </p>
      ) : (
        <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => onPropose(!paused)}>
          {paused ? "Reanudar canjes" : "Pausar canjes"}
        </button>
      )}
    </div>
  );
}
