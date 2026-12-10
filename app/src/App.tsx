import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { UTxO } from "@meshsdk/common";
import { decodeTx } from "./chain/anatomy";
import { ada, short, timeAgo, toLovelace } from "./chain/format";
import { browserWalletSession, demoSession, devnetSession, type InstalledWallet, type Mode, type Session } from "./chain/session";
import { giftContract, loadGifts, protocol, saveGifts, type GiftRecord, type GiftStatus, type ProtocolView } from "./contract/gift";
import { DESIGN_MODE, THEMES, initialTheme, type ThemeId } from "./themes";
import { TxPanel, type Flow } from "./ui/Anatomy";
import { BrandMark, Glyph } from "./ui/Glyph";
import { Connect, SlotClock, ThemeSwitcher } from "./ui/Chrome";
import { VestingPanel } from "./ui/VestingPanel";
import { ProtocolCard } from "./ui/ProtocolCard";

// Nombre y bajada del producto: lo primero que cambiás el día del hackathon.
const APP = { name: "Obsequio", tagline: "Regalos y vesting on-chain" };

type Tab = "gift" | "vesting";

type LogEntry = { t: number; text: string; hash?: string };

function humanize(e: unknown): string {
  const msg = e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e);
  if (/No UTxOs found/i.test(msg)) return "Tu billetera está vacía. Tocá «Cargar ADA de prueba» y probá de nuevo.";
  if (/BadInputs/i.test(msg)) return "Ese UTxO ya fue gastado (o no existe). Refrescá y probá de nuevo.";
  if (/insufficient|not enough|UTxO Balance Insufficient/i.test(msg)) return "No te alcanza el saldo para esta operación.";
  if (/user declined|declined|rejected by user|cancel/i.test(msg)) return "Cancelaste la firma.";
  if (/script|evaluat|validator|crashed/i.test(msg)) return `El contrato rechazó la transacción. Detalle: ${msg.slice(0, 280)}`;
  return msg.slice(0, 400);
}

export default function App() {
  const [theme, setTheme] = useState<ThemeId>(initialTheme);
  const [session, setSession] = useState<Session | null>(null);
  const [connecting, setConnecting] = useState<Mode | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [tip, setTip] = useState<{ height: number; slot: number } | null>(null);
  const [utxos, setUtxos] = useState<UTxO[]>([]);
  const [gifts, setGifts] = useState<GiftRecord[]>([]);
  const [statuses, setStatuses] = useState<Record<string, { status: GiftStatus; utxo?: UTxO }>>({});
  const [flow, setFlow] = useState<Flow | null>(null);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [, tick] = useState(0);
  const [tab, setTab] = useState<Tab>("gift");
  const [refreshKey, setRefreshKey] = useState(0);
  const flowId = useRef(0);
  const afterSubmit = useRef<((hash: string) => void) | null>(null);

  const copy = THEMES[theme];
  const [proto, setProto] = useState<ProtocolView>({ kind: "none" });
  // El gift card depende del Settings lanzado: recreamos el contrato solo si cambia el deployment.
  const depKey = proto.kind === "none" ? "" : JSON.stringify(proto.deployment);
  const contract = useMemo(
    () => (session && proto.kind === "live" ? giftContract(session, proto.deployment) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session, depKey, proto.kind],
  );

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("tema", theme);
    } catch {
      /* noop */
    }
  }, [theme]);

  const addLog = useCallback((text: string, hash?: string) => setLog((l) => [{ t: Date.now(), text, hash }, ...l].slice(0, 40)), []);

  // ------------------------------------------------------------ conexión
  const connect = async (mode: Mode, w?: InstalledWallet) => {
    setConnecting(mode);
    setConnectError(null);
    try {
      const s = mode === "demo" ? await demoSession() : mode === "devnet" ? await devnetSession() : await browserWalletSession(w!);
      setSession(s);
      setGifts(loadGifts(s));
      addLog(`Conectado a ${s.networkLabel} con ${s.walletLabel}.`);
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
    setUtxos(await session.wallet.getUtxos().catch(() => []));
    const view = await protocol(session).view();
    setProto(view);
    const current = loadGifts(session);
    setGifts(current);
    if (view.kind === "live") {
      const c = giftContract(session, view.deployment);
      const entries = await Promise.all(current.map(async (g) => [g.txHash, await c.status(g)] as const));
      setStatuses(Object.fromEntries(entries));
    }
    setRefreshKey((k) => k + 1);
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

  const pending = proto.kind === "live" ? proto.state.pending : null;
  useEffect(() => {
    if (!pending) return;
    const iv = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(iv);
  }, [pending]);

  // Link compartido: ?regalo=<txHash>
  useEffect(() => {
    if (!session) return;
    const shared = new URLSearchParams(location.search).get("regalo");
    if (shared && /^[0-9a-f]{64}$/i.test(shared)) {
      const list = loadGifts(session);
      if (!list.some((g) => g.txHash === shared)) {
        saveGifts(session, [{ txHash: shared, name: "Recibida por link", lovelace: "0", createdAt: Date.now(), external: true }, ...list]);
        addLog("Agregaste una tarjeta recibida por link.", shared);
        void refresh();
      }
    }
  }, [session, refresh, addLog]);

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
      addLog(`${f.title}: enviada.`, hash);
      await session.awaitTx(hash);
      session.invalidate();
      setFlow({ ...f, phase: "done", hash });
      addLog(`${f.title}: confirmada en cadena.`, hash);
      await refresh();
    } catch (e) {
      setFlow({ ...f, phase: "error", error: humanize(e) });
      addLog(`${f.title}: falló.`);
    }
  };

  // ------------------------------------------------------------ acciones del contrato
  const [giftName, setGiftName] = useState("");
  const [giftAda, setGiftAda] = useState("25");
  const [redeemHash, setRedeemHash] = useState("");

  const create = () => {
    if (!session || !contract) return;
    const name = giftName.trim() || `regalo-${Math.floor(Math.random() * 900 + 100)}`;
    const lovelace = toLovelace(giftAda || "0");
    void runTx(`Crear «${name}»`, () => contract.buildCreate(name, lovelace), (hash) => {
      saveGifts(session, [{ txHash: hash, name, lovelace: lovelace.toString(), createdAt: Date.now() }, ...loadGifts(session)]);
      setGiftName("");
    });
  };

  const redeem = async (g: GiftRecord) => {
    if (!session || !contract) return;
    const st = statuses[g.txHash] ?? (await contract.status(g));
    if (!st.utxo || st.status !== "activa") {
      setFlow({ id: ++flowId.current, title: `Canjear «${g.name}»`, phase: "error", error: "Esa tarjeta no está activa (ya se canjeó o la tx todavía no se confirmó)." });
      return;
    }
    void runTx(`Canjear «${g.name}»`, () => contract.buildRedeem(st.utxo!), (hash) => {
      saveGifts(session, loadGifts(session).map((x) => (x.txHash === g.txHash ? { ...x, redeemedTx: hash } : x)));
    });
  };

  // ---------------------------------------------------------- protocolo (Settings de ContractsLibrary)
  const launchProtocol = () => session && void runTx("Lanzar protocolo (Settings)", () => protocol(session).buildLaunch());
  const proposePause = (paused: boolean) =>
    session && void runTx(paused ? "Proponer pausa de canjes" : "Proponer reanudar canjes", () => protocol(session).buildPropose(paused));
  const applyProposal = () => session && void runTx("Aplicar cambio del protocolo", () => protocol(session).buildApply());

  const addByHash = () => {
    if (!session) return;
    const h = redeemHash.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(h)) return;
    saveGifts(session, [{ txHash: h, name: "Recibida", lovelace: "0", createdAt: Date.now(), external: true }, ...loadGifts(session)]);
    setRedeemHash("");
    void refresh();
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
      addLog("Cargaste ADA de prueba.");
      await refresh();
    } catch (e) {
      addLog(`El faucet falló: ${humanize(e)}`);
    } finally {
      setToppingUp(false);
    }
  };

  const share = async (g: GiftRecord) => {
    const url = `${location.origin}${location.pathname}?regalo=${g.txHash}&tema=${theme}`;
    try {
      await navigator.clipboard.writeText(url);
      addLog(`Link de «${g.name}» copiado.`);
    } catch {
      addLog(`Link: ${url}`);
    }
  };

  const txBusy = !!flow && !["done", "error"].includes(flow.phase);

  // ------------------------------------------------------------ render
  const balance = utxos.reduce((s, u) => s + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"), 0n);
  const sorted = [...utxos].sort((a, b) =>
    Number(BigInt(b.output.amount[0]?.quantity ?? 0) - BigInt(a.output.amount[0]?.quantity ?? 0)),
  );

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <BrandMark theme={theme} />
          <div>
            <h1>{APP.name}</h1>
            <p className="tagline">{APP.tagline}</p>
          </div>
        </div>
        {session && (
          <div className="status">
            <span className={`net net-${session.mode}`}>
              <i /> {session.networkLabel}
            </span>
            <SlotClock tip={tip} theme={theme} />
            <span className="who" title={session.address}>
              <Glyph hash={session.address} theme={theme} size={24} />
              <span>
                <b>{session.walletLabel}</b>
                <small>{short(session.address, 10, 6)}</small>
              </span>
            </span>
            <button className="btn btn-ghost btn-sm" onClick={() => { setSession(null); setFlow(null); }}>
              Salir
            </button>
          </div>
        )}
      </header>

      {!session ? (
        <Connect theme={theme} busy={connecting} error={connectError} onPick={connect} />
      ) : (
        <main className="grid">
          <section className="panel p-wallet">
            <h2>{copy.sections.wallet}</h2>
            <div className="balance">
              <span className="bal-num">{ada(balance)}</span>
              <span className="bal-unit">₳</span>
            </div>
            <p className="muted small">
              {utxos.length} {copy.utxo}
              {utxos.length === 1 ? "" : "s"} · cada una es una salida sin gastar (UTxO)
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
                    {tokens.length > 0 && <span className="u-tok">+{tokens.length} token</span>}
                  </li>
                );
              })}
            </ul>
            <div className="row">
              {session.topup && (
                <button className="btn btn-ghost btn-sm" disabled={toppingUp} onClick={() => void topup()}>
                  {toppingUp ? "Cargando…" : "Cargar ADA de prueba"}
                </button>
              )}
              {session.reset && (
                <button className="btn btn-ghost btn-sm" onClick={() => { session.reset!(); setSession(null); setFlow(null); setLog([]); }}>
                  Reiniciar demo
                </button>
              )}
            </div>
          </section>

          <section className="panel p-contract">
            <h2>{copy.sections.contract}</h2>
            <div className="tabs" role="tablist">
              <button role="tab" aria-selected={tab === "gift"} className={tab === "gift" ? "on" : ""} onClick={() => setTab("gift")}>
                Tarjetas regalo
              </button>
              <button role="tab" aria-selected={tab === "vesting"} className={tab === "vesting" ? "on" : ""} onClick={() => setTab("vesting")}>
                Vesting <em>ContractsLibrary</em>
              </button>
            </div>
            {tab === "vesting" ? (
              <VestingPanel session={session} theme={theme} busy={txBusy} runTx={runTx} refreshKey={refreshKey} />
            ) : (
              <>
            <ProtocolCard
              view={proto}
              busy={txBusy}
              onLaunch={launchProtocol}
              onPropose={proposePause}
              onApply={applyProposal}
            />
            <form className="create" onSubmit={(e) => { e.preventDefault(); create(); }}>
              <label>
                <span>Nombre de la tarjeta</span>
                <input value={giftName} maxLength={28} onChange={(e) => setGiftName(e.target.value)} placeholder="cumple-de-sofi" />
              </label>
              <label>
                <span>Regalo (₳)</span>
                <input value={giftAda} inputMode="decimal" onChange={(e) => setGiftAda(e.target.value.replace(/[^0-9.,]/g, ""))} />
              </label>
              <button className="btn btn-primary" disabled={txBusy || !contract}>
                Crear tarjeta
              </button>
            </form>

            <ul className="gifts">
              {gifts.length === 0 && <li className="muted small">Todavía no creaste ninguna. La tarjeta es un token único: quien lo tenga puede canjear el regalo.</li>}
              {gifts.map((g) => {
                const st = statuses[g.txHash]?.status ?? "pendiente";
                const lov = statuses[g.txHash]?.utxo?.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? g.lovelace;
                return (
                  <li key={g.txHash} className={`gift gift-${st}`}>
                    <Glyph hash={g.txHash} theme={theme} size={44} />
                    <div className="g-body">
                      <b>{g.name}</b>
                      <span>{lov !== "0" ? `${ada(lov)} ₳ · ` : ""}<em className={`badge b-${st}`}>{st}</em></span>
                      <small>{timeAgo(g.createdAt)}</small>
                    </div>
                    <div className="g-actions">
                      {st === "activa" && (
                        <>
                          <button className="btn btn-sm" onClick={() => void redeem(g)}>Canjear</button>
                          <button className="btn btn-ghost btn-sm" onClick={() => void share(g)}>Copiar link</button>
                        </>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>

            <form className="by-hash" onSubmit={(e) => { e.preventDefault(); addByHash(); }}>
              <input value={redeemHash} onChange={(e) => setRedeemHash(e.target.value)} placeholder="¿Te regalaron una? Pegá el hash de la tx" />
              <button className="btn btn-ghost btn-sm">Agregar</button>
            </form>
              </>
            )}
          </section>

          <section className="panel p-tx">
            <h2>{copy.sections.tx}</h2>
            <TxPanel flow={flow} me={session.address} theme={theme} onSign={() => void sign()} onDismiss={() => setFlow(null)} />
          </section>

          <section className="panel p-log">
            <h2>{copy.sections.log}</h2>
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
        <span className="muted small">Aiken · MeshJS · cardano-init</span>
      </footer>
    </div>
  );
}
