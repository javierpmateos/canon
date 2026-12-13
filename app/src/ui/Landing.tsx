// Start-screen sections below the hero: market and live numbers, an investor
// simulator, security facts and frequent questions. Numbers count up when they
// scroll into view (not with prefers-reduced-motion).

import { useEffect, useRef, useState } from "react";
import { annualizedIrr, type Flow } from "@offchain/yield";
import { LOCALE, t, useLang } from "../i18n";

/** The public read-only MCP server: it reads preprod with its own key, so the static site can show live numbers. */
const MCP_URL = "https://canon-mcp-urmd.onrender.com/mcp";

const reduced = () => typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
const ease = (x: number) => 1 - Math.pow(1 - x, 3);

/** A number that counts up from 0 the first time it is visible. */
function CountUp({ value, decimals = 0, prefix = "", suffix = "" }: { value: number | null; decimals?: number; prefix?: string; suffix?: string }) {
  const lang = useLang();
  const ref = useRef<HTMLSpanElement>(null);
  const [shown, setShown] = useState(1); // the real value until it scrolls into view, then it counts up from 0
  useEffect(() => {
    if (value === null || reduced() || !ref.current) return;
    let raf = 0;
    const io = new IntersectionObserver(([e]) => {
      if (!e?.isIntersecting) return;
      io.disconnect();
      setShown(0);
      const t0 = performance.now();
      const step = (now: number) => {
        const p = Math.min(1, (now - t0) / 1200);
        setShown(ease(p));
        if (p < 1) raf = requestAnimationFrame(step);
      };
      raf = requestAnimationFrame(step);
    });
    io.observe(ref.current);
    return () => {
      io.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [value]);
  const text =
    value === null
      ? "—"
      : prefix + (value * shown).toLocaleString(LOCALE[lang], { minimumFractionDigits: decimals, maximumFractionDigits: decimals }) + suffix;
  return <span ref={ref}>{text}</span>;
}

type Live = { leases: number; paid: number; index: number } | null;

async function mcpTool(name: string, signal: AbortSignal): Promise<unknown> {
  const r = await fetch(MCP_URL, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
    signal,
  });
  const j = (await r.json()) as { result?: { content?: { text?: string }[]; isError?: boolean } };
  const text = j.result?.content?.[0]?.text;
  if (!text || j.result?.isError) throw new Error("MCP error");
  return JSON.parse(text);
}

/** Market figures (sourced) and live protocol figures read from preprod through the MCP server. */
export function Stats() {
  useLang();
  const [live, setLive] = useState<Live>(null);
  const [state, setState] = useState<"loading" | "ok" | "off">("loading");
  useEffect(() => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 75_000); // a sleeping free service takes about a minute
    Promise.all([mcpTool("canon_leases", ctl.signal), mcpTool("canon_protocol", ctl.signal)])
      .then(([l, p]) => {
        const leases = (l as { leases: { paid: string }[] }).leases;
        const paid = leases.reduce((s, x) => s + Number(x.paid.split("/")[0] ?? 0), 0);
        setLive({ leases: leases.length, paid, index: Number((p as { index: string }).index) });
        setState("ok");
      })
      .catch(() => setState("off"))
      .finally(() => clearTimeout(timer));
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
  }, []);
  return (
    <section className="stats" aria-label={t("stats.label")}>
      <div className="stats-group">
        <p className="stats-kicker">{t("stats.market")}</p>
        <div className="stats-row stats-market">
          <div className="stat"><b><CountUp value={1.54} decimals={2} prefix="US$ " /> {t("stats.trillion")}</b><span>{t("stats.global")}</span></div>
          <div className="stat"><b><CountUp value={927} prefix="US$ " suffix=" M" /></b><span>{t("stats.ar")}</span></div>
          <div className="stat"><b><CountUp value={49.2} decimals={1} suffix=" %" /></b><span>{t("stats.sme")}</span></div>
        </div>
        <p className="stats-src">{t("stats.src")}</p>
      </div>
      <div className="stats-group">
        <p className="stats-kicker">
          <i className={`live-dot live-${state}`} aria-hidden="true" /> {t(state === "off" ? "stats.liveOff" : "stats.live")}
        </p>
        <div className="stats-row">
          <div className="stat"><b><CountUp value={live?.leases ?? null} /></b><span>{t("stats.leases")}</span></div>
          <div className="stat"><b><CountUp value={live?.paid ?? null} /></b><span>{t("stats.paid")}</span></div>
          <div className="stat"><b><CountUp value={live ? live.index / 1000 : null} decimals={1} /></b><span>{t("stats.index")}</span></div>
        </div>
        {state !== "off" && <p className="stats-src">{t(state === "loading" ? "stats.waking" : "stats.liveSrc")}</p>}
      </div>
    </section>
  );
}

const MONTH = 30.4375 * 86_400_000;
const INSTALLMENT = 1950;
const LEFT = 24;
const RESIDUAL = 6000;

/** Buy the lessor token of an example lease: price in, annual IRR out (the same function as the investor view). */
export function Simulator() {
  const lang = useLang();
  const [price, setPrice] = useState(42_000);
  const [now] = useState(() => Date.now());
  const usd = (v: number) => BigInt(Math.round(v * 1_000_000));
  const flows: Flow[] = Array.from({ length: LEFT }, (_, i) => ({ at: now + (i + 1) * MONTH, amount: usd(INSTALLMENT) }));
  flows.push({ at: now + LEFT * MONTH, amount: usd(RESIDUAL) });
  const total = LEFT * INSTALLMENT + RESIDUAL;
  const irr = annualizedIrr(flows, usd(price), now);
  const fmt = (v: number) => v.toLocaleString(LOCALE[lang]);
  return (
    <section className="sim" aria-labelledby="sim-title">
      <div className="sim-copy">
        <p className="stats-kicker">{t("sim.kicker")}</p>
        <h3 id="sim-title">{t("sim.title")}</h3>
        <p className="muted">{t("sim.body")}</p>
        <p className="ex-tag">{t("sim.example")}</p>
      </div>
      <div className="sim-card">
        <div className="sim-line"><span>{t("sim.flows", { n: LEFT })}</span><b>US$ {fmt(total)}</b></div>
        <label className="sim-price">
          <span>{t("sim.price")}</span>
          <b>US$ {fmt(price)}</b>
          <input type="range" min={30_000} max={52_000} step={500} value={price} onChange={(e) => setPrice(Number(e.target.value))} />
        </label>
        <div className="sim-out">
          <span>{t("sim.irr")}</span>
          <b className="sim-irr">{irr === null ? "—" : `${(irr * 100).toLocaleString(LOCALE[lang], { maximumFractionDigits: 1, minimumFractionDigits: 1 })} %`}</b>
          <small className="muted">{t("sim.profit", { v: fmt(total - price) })}</small>
        </div>
        <small className="muted">{t("sim.assumes")}</small>
      </div>
    </section>
  );
}

/** Canon Market in the story: originate → collect → trade → exit, and agents through MCP. */
export function MarketStory() {
  useLang();
  const steps = [
    ["mkt.s1", "mkt.s1b"],
    ["mkt.s2", "mkt.s2b"],
    ["mkt.s3", "mkt.s3b"],
    ["mkt.s4", "mkt.s4b"],
  ] as const;
  return (
    <section className="mkt-story" aria-labelledby="mkt-title">
      <p className="stats-kicker">{t("mkt.kicker")}</p>
      <h3 id="mkt-title">{t("mkt.title")}</h3>
      <p className="muted">{t("mkt.body")}</p>
      <ol className="mkt-flow">
        {steps.map(([title, body], i) => (
          <li key={title} className={i === 2 ? "is-market" : ""}>
            <b>{t(title)}</b>
            <span>{t(body)}</span>
          </li>
        ))}
      </ol>
      <p className="mkt-agents">
        <span>{t("mkt.agents")}</span>{" "}
        <a href={MCP_URL} target="_blank" rel="noreferrer">
          {t("mkt.agentsLink")}
        </a>
      </p>
      <p className="muted small">{t("mkt.demo")}</p>
    </section>
  );
}

/** Security in numbers. */
export function Trust() {
  useLang();
  return (
    <section className="trust" aria-labelledby="trust-title">
      <h3 id="trust-title">{t("trust.title")}</h3>
      <p className="muted">{t("trust.body")}</p>
      <div className="trust-row">
        <div className="stat"><b><CountUp value={317} /></b><span>{t("trust.tests")}</span></div>
        <div className="stat"><b><CountUp value={270} /></b><span>{t("trust.mutants")}</span></div>
        <div className="stat"><b><CountUp value={5} /></b><span>{t("trust.reviews")}</span></div>
        <div className="stat"><b>100 %</b><span>{t("trust.open")}</span></div>
      </div>
      <p className="about-more">
        <a href="https://github.com/javierpmateos/canon/blob/main/SECURITY.md" target="_blank" rel="noreferrer">{t("trust.link")}</a>
      </p>
    </section>
  );
}

/** Frequent questions. */
export function Faq() {
  useLang();
  const qs = ["q1", "q2", "q3", "q6", "q4", "q5"] as const;
  return (
    <section className="faq" aria-labelledby="faq-title">
      <h3 id="faq-title">{t("faq.title")}</h3>
      {qs.map((q) => (
        <details key={q}>
          <summary>{t(`faq.${q}`)}</summary>
          <p>{t(`faq.${q}a`)}</p>
        </details>
      ))}
    </section>
  );
}
