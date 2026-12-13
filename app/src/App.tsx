import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { UTxO } from "@meshsdk/common";
import { decodeTx } from "./chain/anatomy";
import { ada, short, timeAgo, toLovelace } from "./chain/format";
import { browserWalletSession, type DemoRole, demoSession, devnetSession, type InstalledWallet, type Mode, type Session } from "./chain/session";
import type { Lease } from "@offchain/canon";
import { canonApi, canonView, type CanonView } from "./contract/canon";
import { type Listing, marketApi, marketParams } from "./contract/market";
import { DESIGN_MODE, initialTheme, type ThemeId } from "./themes";
import { t, useLang } from "./i18n";
import { setAddressNames, TxPanel, type Flow } from "./ui/Anatomy";
import { Glyph } from "./ui/Glyph";
import { Connect, LangSwitch, SlotClock, ThemeSwitcher } from "./ui/Chrome";
import { CanonPanel, DemoGuide } from "./ui/CanonPanel";
import { MarketPanel } from "./ui/Market";

// Nombre y bajada del producto: lo primero que cambiás el día del hackathon.
const APP_NAME = "Canon";

type LogEntry = { t: number; text: string; hash?: string };

const netLabel = (s: Session) => t(s.mode === "demo" ? "net.demo" : s.mode === "devnet" ? "net.devnet" : "net.wallet");
const whoLabel = (s: Session) =>
  s.mode === "demo" ? t(s.demo?.role === "investor" ? "who.investor" : "who.demo") : s.mode === "devnet" ? t("who.devnet") : s.walletLabel;

type Tab = "leases" | "market";
/** `#market` opens the market; `#market/<txHash>-<outputIndex>` focuses one listing. */
function readHash(): { tab: Tab; focus: string | null } {
  const m = /^#market(?:\/([0-9a-fA-F]{64})-(\d{1,5}))?\/?$/.exec(window.location.hash);
  if (!m) return { tab: "leases", focus: null };
  return { tab: "market", focus: m[1] ? `${m[1].toLowerCase()}-${Number(m[2])}` : null };
}
function writeHash(hash: string) {
  const url = `${window.location.pathname}${window.location.search}${hash}`;
  if (url !== `${window.location.pathname}${window.location.search}${window.location.hash}`) window.history.pushState(null, "", url);
}
const lovelaceOf = (us: UTxO[]) =>
  us.reduce((s, u) => s + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"), 0n);

function humanize(e: unknown): string {
  const msg = e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e);
  if (/No UTxOs found/i.test(msg)) return t("err.empty");
  if (/BadInputs/i.test(msg)) return t("err.spent");
  if (/insufficient|not enough|UTxO Balance Insufficient/i.test(msg)) return t("err.funds");
  if (/user declined|declined|rejected by user|cancel/i.test(msg)) return t("err.cancel");
  if (/script|evaluat|validator|crashed/i.test(msg)) return t("err.script", { detail: msg.slice(0, 280) });
  return msg.slice(0, 400);
}

export default function App() {
  const [theme, setTheme] = useState<ThemeId>(initialTheme);
  const [session, setSession] = useState<Session | null>(null);
  const [connecting, setConnecting] = useState<Mode | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [tip, setTip] = useState<{ height: number; slot: number } | null>(null);
  const [utxos, setUtxos] = useState<UTxO[]>([]);
  const [view, setView] = useState<CanonView>({ kind: "none" });
  const [leases, setLeases] = useState<Lease[]>([]);
  const [listings, setListings] = useState<Listing[] | null>(null);
  const [route, setRoute] = useState(readHash);
  const [sellFocus, setSellFocus] = useState<string | null>(null);
  const [roleBalances, setRoleBalances] = useState<Record<DemoRole, bigint> | null>(null);
  const [chainSync, setChainSync] = useState({ chain: Date.now(), wall: Date.now() });
  const [flow, setFlow] = useState<Flow | null>(null);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [, tick] = useState(0);
  const flowId = useRef(0);
  const afterSubmit = useRef<((hash: string) => void) | null>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("tema", theme);
    } catch {
      /* noop */
    }
  }, [theme]);

  useEffect(() => {
    const on = () => setRoute(readHash());
    window.addEventListener("hashchange", on);
    window.addEventListener("popstate", on);
    return () => {
      window.removeEventListener("hashchange", on);
      window.removeEventListener("popstate", on);
    };
  }, []);
  const goTab = (tab: Tab, focus: string | null = null) => {
    writeHash(tab === "market" ? (focus ? `#market/${focus}` : "#market") : "");
    setRoute({ tab, focus });
    if (tab === "leases") setSellFocus(null);
  };

  const addLog = useCallback((text: string, hash?: string) => setLog((l) => [{ t: Date.now(), text, hash }, ...l].slice(0, 40)), []);

  // ------------------------------------------------------------ conexión
  const connect = async (mode: Mode, w?: InstalledWallet, role?: DemoRole) => {
    setConnecting(mode);
    setConnectError(null);
    try {
      const s = mode === "demo" ? await demoSession(role) : mode === "devnet" ? await devnetSession() : await browserWalletSession(w!);
      setSession(s);
      setListings(null);
      addLog(role ? t("log.role", { who: whoLabel(s) }) : t("log.connected", { net: netLabel(s), wallet: whoLabel(s) }));
    } catch (e) {
      setConnectError(humanize(e));
    } finally {
      setConnecting(null);
    }
  };

  // ------------------------------------------------------------ refresco
  const refresh = useCallback(async () => {
    if (!session) return;
    setTip(await session.tip());
    {
      const chain = await session.chainNowMs().catch(() => Date.now());
      setChainSync({ chain, wall: Date.now() });
    }
    setUtxos(await session.wallet.getUtxos().catch(() => []));
    const v = await canonView(session);
    setView(v);
    if (v.kind === "live") {
      const c = canonApi(session, v.deployment);
      setLeases(await c.leases().catch(() => []));
      const params = marketParams(session, v.deployment, c.contract);
      setListings(params ? await marketApi(session, c.contract, params).listings().catch(() => []) : []);
    } else {
      setLeases([]);
      setListings([]);
    }
    if (session.demo && session.sim) {
      const sim = session.sim;
      const { main, investor } = session.demo.addresses;
      setRoleBalances({
        main: lovelaceOf(await sim.fetchAddressUTxOs(main)),
        investor: lovelaceOf(await sim.fetchAddressUTxOs(investor)),
      });
    } else setRoleBalances(null);
  }, [session]);

  useEffect(() => {
    if (!session) return;
    void refresh();
    const off = session.onChange?.(() => void refresh());
    const iv = setInterval(async () => setTip(await session.tip()), 2500);
    const iv2 = session.sim ? null : setInterval(() => void refresh(), 10_000);
    const iv3 = setInterval(() => tick((n) => n + 1), 15_000); // "hace X" en la bitácora
    return () => {
      off?.();
      clearInterval(iv);
      if (iv2) clearInterval(iv2);
      clearInterval(iv3);
    };
  }, [session, refresh]);

  // ------------------------------------------------------------ transacciones
  /**
   * Arma → muestra la anatomía → (el usuario firma) → envía → confirma.
   * `build` devuelve la tx sin firmar en hex, o `{ tx, save }` si hay algo que
   * guardar recién cuando la tx se envía (p. ej. el deployment del Settings).
   */
  const runTx = async (
    title: string,
    build: () => Promise<string | { tx: string; save?: () => void }>,
    onSubmitted?: (hash: string) => void,
  ) => {
    if (!session) return;
    const id = ++flowId.current;
    setFlow({ id, title, phase: "building" });
    try {
      const out = await build();
      const unsigned = typeof out === "string" ? out : out.tx;
      const save = typeof out === "string" ? undefined : out.save;
      const anatomy = await decodeTx(unsigned, session.provider, utxos);
      afterSubmit.current = (hash) => {
        save?.();
        onSubmitted?.(hash);
      };
      setFlow({ id, title, phase: "review", anatomy, unsigned });
    } catch (e) {
      setFlow({ id, title, phase: "error", error: humanize(e) });
    }
  };

  const sign = async () => {
    if (!session || !flow?.unsigned) return;
    const f = flow;
    try {
      setFlow({ ...f, phase: "signing" });
      const signed = await session.wallet.signTx(f.unsigned!, true);
      setFlow({ ...f, phase: "submitting" });
      const hash = await session.provider.submitTx(signed);
      session.invalidate();
      // Se registra al enviar (no al confirmar): si la espera falla, no se pierde.
      afterSubmit.current?.(hash);
      afterSubmit.current = null;
      setFlow({ ...f, phase: "confirming", hash });
      addLog(t("log.sent", { title: f.title }), hash);
      await session.awaitTx(hash);
      session.invalidate();
      setFlow({ ...f, phase: "done", hash });
      addLog(t("log.confirmed", { title: f.title }), hash);
      await refresh();
    } catch (e) {
      setFlow({ ...f, phase: "error", error: humanize(e) });
      addLog(t("log.failed", { title: f.title }));
    }
  };

  // Faucet: el ADA llega en una tx del faucet, así que esperamos a verlo
  // (limpiando el caché de la wallet en cada intento) antes de dar el OK.
  const [toppingUp, setToppingUp] = useState(false);
  const topup = async () => {
    if (!session?.topup) return;
    setToppingUp(true);
    try {
      const before = utxos.length;
      await session.topup();
      for (let i = 0; i < 15; i++) {
        session.invalidate();
        const now = await session.wallet.getUtxos().catch(() => [] as UTxO[]);
        if (now.length > before) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      addLog(t("log.topup"));
      await refresh();
    } catch (e) {
      addLog(t("log.faucetFail", { err: humanize(e) }));
    } finally {
      setToppingUp(false);
    }
  };

  const txBusy = !!flow && !["done", "error"].includes(flow.phase);

  // The deployment is re-read on every refresh: key the memos on its content.
  const depKey = view.kind === "live" ? JSON.stringify(view.deployment) : "";
  const deployment = useMemo(() => (view.kind === "live" ? view.deployment : null), [depKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const canon = useMemo(() => (session && deployment ? canonApi(session, deployment) : null), [session, deployment]);
  const market = useMemo(() => {
    if (!session || !deployment || !canon) return null;
    const params = marketParams(session, deployment, canon.contract);
    return params ? marketApi(session, canon.contract, params) : null;
  }, [session, deployment, canon]);
  const chainNow = chainSync.chain + (Date.now() - chainSync.wall);
  // The tx anatomy names the addresses the app knows.
  const lang = useLang();
  useEffect(() => {
    const n: Record<string, string> = {};
    if (market) {
      n[market.contract.address] = t("an.market");
      n[market.params.treasury] = t("an.treasury");
    }
    if (session?.demo) {
      n[session.demo.addresses.main] = t("role.main");
      n[session.demo.addresses.investor] = t("role.investor");
    }
    setAddressNames(n);
  }, [market, session, lang]);
  const switchRole = (role: DemoRole) => {
    if (!session || session.demo?.role === role || txBusy) return;
    setFlow(null);
    void connect("demo", undefined, role);
  };

  // ------------------------------------------------------------ render
  const balance = lovelaceOf(utxos);
  const sorted = [...utxos].sort((a, b) =>
    Number(BigInt(b.output.amount[0]?.quantity ?? 0) - BigInt(a.output.amount[0]?.quantity ?? 0)),
  );

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <img className="brand-mark" src={`${import.meta.env.BASE_URL}canon-mark.png`} width={48} height={48} alt="" />
          <div>
            <h1>{APP_NAME}</h1>
            <p className="tagline">{t("app.tagline")}</p>
          </div>
        </div>
        <LangSwitch />
        {session && (
          <div className="status">
            <span className={`net net-${session.mode}`}>
              <i /> {netLabel(session)}
            </span>
            <SlotClock tip={tip} theme={theme} />
            {session.demo && (
              <div className="role-switch" role="radiogroup" aria-label={t("role.label")} title={t("role.hint")}>
                <span className="rs-label">{t("role.label")}</span>
                {(["main", "investor"] as const).map((r) => (
                  <button
                    key={r}
                    role="radio"
                    aria-checked={session.demo!.role === r}
                    className={session.demo!.role === r ? "on" : ""}
                    disabled={!!connecting || txBusy}
                    onClick={() => switchRole(r)}
                  >
                    <Glyph hash={session.demo!.addresses[r]} theme={theme} size={18} />
                    <span>{t(r === "main" ? "role.main" : "role.investor")}</span>
                    {roleBalances && <small>{ada(roleBalances[r], 0)} ₳</small>}
                  </button>
                ))}
              </div>
            )}
            <span className="who" title={session.address}>
              <Glyph hash={session.address} theme={theme} size={24} />
              <span>
                <b>{whoLabel(session)}</b>
                <small>{short(session.address, 10, 6)}</small>
              </span>
            </span>
            <button className="btn btn-ghost btn-sm" onClick={() => { setSession(null); setFlow(null); setListings(null); }}>
              {t("btn.exit")}
            </button>
          </div>
        )}
      </header>

      {!session ? (
        <Connect theme={theme} busy={connecting} error={connectError} onPick={connect} marketLink={route.tab === "market"} />
      ) : (
        <main className="grid">
          <section className="panel p-wallet">
            <h2>{t("sec.wallet")}</h2>
            <div className="balance">
              <span className="bal-num">{ada(balance)}</span>
              <span className="bal-unit">₳</span>
            </div>
            <p className="muted small">
              {t("utxo.count", { n: utxos.length })}
            </p>
            <ul className="utxos">
              {sorted.map((u) => {
                const ref = `${u.input.txHash}#${u.input.outputIndex}`;
                const lov = u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0";
                const tokens = u.output.amount.filter((a) => a.unit !== "lovelace");
                return (
                  <li key={ref} className="utxo">
                    <Glyph hash={ref} theme={theme} size={34} title={ref} />
                    <span className="u-amt">{ada(lov)} ₳</span>
                    <span className="u-ref">{short(u.input.txHash, 6, 4)}#{u.input.outputIndex}</span>
                    {tokens.length > 0 && <span className="u-tok">{t("utxo.token", { n: tokens.length })}</span>}
                  </li>
                );
              })}
            </ul>
            <div className="row">
              {session.topup && (
                <button className="btn btn-ghost btn-sm" disabled={toppingUp} onClick={() => void topup()}>
                  {toppingUp ? t("btn.topupBusy") : t("btn.topup")}
                </button>
              )}
              {session.reset && (
                <button className="btn btn-ghost btn-sm" onClick={() => { session.reset!(); setSession(null); setFlow(null); setLog([]); }}>
                  {t("btn.reset")}
                </button>
              )}
            </div>
          </section>

          <section className="panel p-contract">
            <h2>{t(route.tab === "market" ? "sec.market" : "sec.contract")}</h2>
            <DemoGuide session={session} view={view} leases={leases} listings={listings} />
            <div className="tabs" role="tablist" aria-label={t("tab.label")}>
              <button role="tab" aria-selected={route.tab === "leases"} className={route.tab === "leases" ? "on" : ""} onClick={() => goTab("leases")}>
                {t("tab.leases")} {leases.length > 0 && <em>{leases.length}</em>}
              </button>
              <button role="tab" aria-selected={route.tab === "market"} className={route.tab === "market" ? "on" : ""} onClick={() => goTab("market")}>
                {t("tab.market")} {listings && listings.length > 0 && <em>{listings.length}</em>}
              </button>
            </div>
            {route.tab === "leases" ? (
              <CanonPanel
                key={session.address}
                session={session}
                theme={theme}
                view={view}
                leases={leases}
                utxos={utxos}
                chainSync={chainSync}
                busy={txBusy}
                runTx={runTx}
                listings={listings}
                onSell={(id) => {
                  goTab("market");
                  setSellFocus(id);
                }}
                onOpenListing={(ref) => goTab("market", ref)}
              />
            ) : (
              <MarketPanel
                key={session.address}
                session={session}
                theme={theme}
                config={view.kind === "live" ? view.state.config : null}
                canon={canon}
                market={market}
                leases={leases}
                listings={view.kind === "none" ? [] : listings}
                utxos={utxos}
                chainNow={chainNow}
                busy={txBusy}
                runTx={runTx}
                focus={route.focus}
                sellFocus={sellFocus}
                onShowAll={() => goTab("market")}
              />
            )}
          </section>

          <section className="panel p-tx">
            <h2>{t("sec.tx")}</h2>
            <TxPanel flow={flow} me={session.address} theme={theme} onSign={() => void sign()} onDismiss={() => setFlow(null)} />
          </section>

          <section className="panel p-log">
            <h2>{t("sec.log")}</h2>
            <ul className="log">
              {log.map((l, i) => (
                <li key={i}>
                  <small>{timeAgo(l.t)}</small> {l.text} {l.hash && <code title={l.hash}>{short(l.hash, 8, 4)}</code>}
                </li>
              ))}
            </ul>
          </section>
        </main>
      )}

      <footer className="foot">
        {DESIGN_MODE ? <ThemeSwitcher theme={theme} onChange={setTheme} /> : <span />}
        <span className="muted small">
          {t("foot.by")}{" "}
          <a href="https://eips.ethereum.org/EIPS/eip-8348" target="_blank" rel="noreferrer">ERC-8348</a>{" "}
          {t("foot.erc")}
          {" · "}
          <a href="https://github.com/javierpmateos/canon" target="_blank" rel="noreferrer">GitHub</a>
          {" · "}Aiken · MeshJS · cardano-init · ContractsLibrary Settings
        </span>
      </footer>
    </div>
  );
}
