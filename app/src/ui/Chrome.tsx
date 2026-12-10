// Piezas de "marco": conexión, reloj de slots, selector de tema.

import { useEffect, useState } from "react";
import { installedWallets, type InstalledWallet, type Mode } from "../chain/session";
import { THEMES, THEME_ORDER, type ThemeId } from "../themes";
import { BrandMark } from "./Glyph";

export function Connect({
  theme,
  busy,
  error,
  onPick,
}: {
  theme: ThemeId;
  busy: Mode | null;
  error: string | null;
  onPick: (mode: Mode, w?: InstalledWallet) => void;
}) {
  const [wallets, setWallets] = useState<InstalledWallet[]>([]);
  useEffect(() => {
    // las extensiones inyectan window.cardano con un pequeño retraso
    const t = setTimeout(() => setWallets(installedWallets()), 350);
    return () => clearTimeout(t);
  }, []);

  return (
    <section className="connect">
      <div className="connect-hero">
        <BrandMark theme={theme} size={64} />
        <h2>¿Dónde querés probarla?</h2>
        <p className="muted">Misma app, tres redes. Elegí según para qué la usás.</p>
      </div>
      <div className="connect-grid">
        <button className="connect-card" onClick={() => onPick("demo")} disabled={!!busy}>
          <span className="cc-kicker">Sin instalar nada</span>
          <span className="cc-title">Demo en el navegador</span>
          <span className="cc-body">Una mini-cadena simulada con billetera precargada. El contrato se ejecuta de verdad.</span>
          <span className="cc-go">{busy === "demo" ? "Preparando…" : "Entrar →"}</span>
        </button>
        <button className="connect-card" onClick={() => onPick("devnet")} disabled={!!busy}>
          <span className="cc-kicker">Desarrollo local</span>
          <span className="cc-title">Yaci devnet</span>
          <span className="cc-body">Tu devnet de cardano-init, con billetera de desarrollo y faucet. Sin extensiones.</span>
          <span className="cc-go">{busy === "devnet" ? "Conectando…" : "Conectar →"}</span>
        </button>
        <div className="connect-card is-list">
          <span className="cc-kicker">Testnet pública · preprod</span>
          <span className="cc-title">Tu billetera</span>
          {wallets.length === 0 ? (
            <span className="cc-body">No detecto billeteras. Instalá Lace o Eternl y configurala en preprod.</span>
          ) : (
            <ul className="cc-wallets">
              {wallets.map((w) => (
                <li key={w.id}>
                  <button onClick={() => onPick("wallet", w)} disabled={!!busy}>
                    <img src={w.icon} alt="" width={22} height={22} />
                    {w.name}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      {error && <p className="connect-error">{error}</p>}
    </section>
  );
}

/** Reloj de slots: anillo (Ouroboros) o contador (otros temas). */
export function SlotClock({ tip, theme }: { tip: { height: number; slot: number } | null; theme: ThemeId }) {
  if (!tip) return <span className="slot slot-off">sin señal</span>;
  const epochLen = 600; // solo visual
  const p = (tip.slot % epochLen) / epochLen;
  if (theme === "ouroboros") {
    const r = 13;
    const c = 2 * Math.PI * r;
    return (
      <span className="slot slot-ring" title={`slot ${tip.slot} · bloque ${tip.height}`}>
        <svg width="34" height="34" viewBox="0 0 34 34" aria-hidden>
          <circle cx="17" cy="17" r={r} className="sr-track" />
          <circle cx="17" cy="17" r={r} className="sr-fill" strokeDasharray={`${c * p} ${c}`} transform="rotate(-90 17 17)" />
          <circle cx={17 + r * Math.cos(p * 2 * Math.PI - Math.PI / 2)} cy={17 + r * Math.sin(p * 2 * Math.PI - Math.PI / 2)} r="2.6" className="sr-head" />
        </svg>
        <span className="slot-num">
          <b>{tip.slot.toLocaleString("es-AR")}</b>
          <small>bloque {tip.height}</small>
        </span>
      </span>
    );
  }
  return (
    <span className="slot" title={`slot ${tip.slot} · bloque ${tip.height}`}>
      <span className="slot-num">
        <b>slot {tip.slot.toLocaleString("es-AR")}</b>
        <small>bloque {tip.height}</small>
      </span>
    </span>
  );
}

export function ThemeSwitcher({ theme, onChange }: { theme: ThemeId; onChange: (t: ThemeId) => void }) {
  return (
    <div className="theme-switcher" role="radiogroup" aria-label="Estilo visual">
      {THEME_ORDER.map((t) => (
        <button
          key={t}
          role="radio"
          aria-checked={t === theme}
          className={`ts-opt ts-${t} ${t === theme ? "on" : ""}`}
          onClick={() => onChange(t)}
          title={THEMES[t].blurb}
        >
          <span className="ts-swatch" />
          {THEMES[t].name}
        </button>
      ))}
    </div>
  );
}
