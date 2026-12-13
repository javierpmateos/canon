// Piezas de "marco": conexión, reloj de slots, selector de tema.

import { useEffect, useState } from "react";
import { installedWallets, type InstalledWallet, type Mode } from "../chain/session";
import { THEMES, THEME_ORDER, type ThemeId } from "../themes";
import { LANGS, LOCALE, setLang, t, useLang } from "../i18n";
import { Faq, MarketStory, Simulator, Stats, Trust } from "./Landing";

/** A one-minute explainer (1080p), one file per language (public/video). */
const videoFor = (lang: string) => `${import.meta.env.BASE_URL}video/canon-${lang}.mp4`;
const posterFor = (lang: string) => `${import.meta.env.BASE_URL}video/canon-${lang}.jpg`;
/** An 8-second silent loop for the preview card (big, schematic), and its last frame. */
const teaserFor = (lang: string) => `${import.meta.env.BASE_URL}video/teaser-${lang}.mp4`;
const teaserPosterFor = (lang: string) => `${import.meta.env.BASE_URL}video/teaser-${lang}.jpg`;
const reducedMotion = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** Sitio estático (GitHub Pages): sin servidor de Vite no hay proxies, solo funciona la demo. */
const STATIC = import.meta.env.VITE_STATIC === "1";

export function Connect({
  theme,
  busy,
  error,
  onPick,
  marketLink = false,
}: {
  theme: ThemeId;
  busy: Mode | null;
  error: string | null;
  onPick: (mode: Mode, w?: InstalledWallet) => void;
  /** Opened through a #market link: say what to do to see it. */
  marketLink?: boolean;
}) {
  const lang = useLang();
  const [wallets, setWallets] = useState<InstalledWallet[]>([]);
  const [video, setVideo] = useState(false);
  useEffect(() => {
    // las extensiones inyectan window.cardano con un pequeño retraso
    const t = setTimeout(() => setWallets(installedWallets()), 350);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    if (!video) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setVideo(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [video]);

  return (
    <section className="connect">
      <div className="connect-hero">
        <div className="hero-split">
          <button className="video-teaser" type="button" onClick={() => setVideo(true)} aria-label={t("about.video")}>
            {reducedMotion() ? (
              <img src={teaserPosterFor(lang)} alt="" width={1280} height={720} />
            ) : (
              <video key={lang} src={teaserFor(lang)} poster={teaserPosterFor(lang)} autoPlay muted loop playsInline aria-hidden="true" />
            )}
            <span className="vt-play" aria-hidden="true" />
            <span className="vt-label">{t("about.video")}</span>
          </button>
          <div className="hero-copy">
            <h1 className="hero-title">{t("hero.title")}</h1>
            <p className="about">{t("about.what")}</p>
            <ol className="about-steps" aria-label={t("about.cycle")}>
              <li>{t("about.step1")}</li>
              <li>{t("about.step2")}</li>
              <li>{t("about.step3")}</li>
              <li>{t("about.step4")}</li>
            </ol>
            <p className="about-more">
              <a href="https://github.com/javierpmateos/canon#readme" target="_blank" rel="noreferrer">
                {t("about.more")}
              </a>
              <br />
              <a href="https://canon-mcp-urmd.onrender.com/mcp" target="_blank" rel="noreferrer">
                {t("about.agents")}{"\u00a0→"}
              </a>
            </p>
          </div>
        </div>
        {video && (
          <div className="video-modal" role="dialog" aria-modal="true" aria-label={t("about.video")} onClick={() => setVideo(false)}>
            <div className="video-box" onClick={(e) => e.stopPropagation()}>
              <video key={lang} src={videoFor(lang)} poster={posterFor(lang)} controls autoPlay muted playsInline />
              <button className="btn btn-sm" type="button" onClick={() => setVideo(false)}>
                {t("about.videoClose")}
              </button>
            </div>
          </div>
        )}
        <h2>{t("connect.title")}</h2>
        <p className="muted">{t("connect.sub")}</p>
        {marketLink && (
          <p className="market-link" role="note">
            {t("connect.marketLink")}
          </p>
        )}
      </div>
      <div className="connect-grid">
        <button className="connect-card" onClick={() => onPick("demo")} disabled={!!busy}>
          <span className="cc-kicker">{t("demo.kicker")}</span>
          <span className="cc-title">{t("demo.title")}</span>
          <span className="cc-body">{t("demo.body")}</span>
          <span className="cc-go">{busy === "demo" ? t("demo.busy") : t("go.enter")}</span>
        </button>
        <button className="connect-card" onClick={() => onPick("devnet")} disabled={!!busy || STATIC}>
          <span className="cc-kicker">{t("devnet.kicker")}</span>
          <span className="cc-title">{t("devnet.title")}</span>
          <span className="cc-body">{t("devnet.body")}</span>
          <span className="cc-go">{STATIC ? t("static.local") : busy === "devnet" ? t("devnet.busy") : t("go.connect")}</span>
        </button>
        <div className="connect-card is-list">
          <span className="cc-kicker">{t("wallet.kicker")}</span>
          <span className="cc-title">{t("wallet.title")}</span>
          {STATIC && <span className="cc-body">{t("wallet.hosted")}</span>}
          {wallets.length === 0 ? (
            <span className="cc-body">{t("wallet.none")}</span>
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
      <Stats />
      <Simulator />
      <MarketStory />
      <Trust />
      <section className="roadmap" aria-labelledby="roadmap-title">
        <h3 id="roadmap-title">{t("road.title")}</h3>
        <div className="road-cols">
          {([
            ["done", t("road.done"), [t("road.d1"), t("road.d5"), t("road.d2"), t("road.d3"), t("road.d4")]],
            ["next", t("road.next"), [t("road.n1"), t("road.n2")]],
            ["later", t("road.later"), [t("road.l1"), t("road.l2")]],
          ] as const).map(([kind, title, items]) => (
            <div key={kind} className={`road-col road-${kind}`}>
              <p className="road-kicker">{kind === "done" ? "✓ " : "→ "}{title}</p>
              <ul>
                {items.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </section>
      <Faq />
    </section>
  );
}

/** Reloj de slots: anillo (Ouroboros) o contador (otros temas). */
export function SlotClock({ tip, theme }: { tip: { height: number; slot: number } | null; theme: ThemeId }) {
  const lang = useLang();
  if (!tip) return <span className="slot slot-off">{t("slot.off")}</span>;
  const block = t("slot.block", { n: tip.height });
  const epochLen = 600; // solo visual
  const p = (tip.slot % epochLen) / epochLen;
  if (theme === "ouroboros") {
    const r = 13;
    const c = 2 * Math.PI * r;
    return (
      <span className="slot slot-ring" title={`slot ${tip.slot} · ${block}`}>
        <svg width="34" height="34" viewBox="0 0 34 34" aria-hidden>
          <circle cx="17" cy="17" r={r} className="sr-track" />
          <circle cx="17" cy="17" r={r} className="sr-fill" strokeDasharray={`${c * p} ${c}`} transform="rotate(-90 17 17)" />
          <circle cx={17 + r * Math.cos(p * 2 * Math.PI - Math.PI / 2)} cy={17 + r * Math.sin(p * 2 * Math.PI - Math.PI / 2)} r="2.6" className="sr-head" />
        </svg>
        <span className="slot-num">
          <b>{tip.slot.toLocaleString(LOCALE[lang])}</b>
          <small>{block}</small>
        </span>
      </span>
    );
  }
  return (
    <span className="slot" title={`slot ${tip.slot} · ${block}`}>
      <span className="slot-num">
        <b>slot {tip.slot.toLocaleString(LOCALE[lang])}</b>
        <small>{block}</small>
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

/** EN / ES / PT. The choice is remembered in this browser. */
export function LangSwitch() {
  const lang = useLang();
  return (
    <div className="lang-switch" role="radiogroup" aria-label={t("lang.label")}>
      {LANGS.map((l) => (
        <button key={l.id} role="radio" aria-checked={l.id === lang} className={l.id === lang ? "on" : ""} onClick={() => setLang(l.id)}>
          {l.label}
        </button>
      ))}
    </div>
  );
}
