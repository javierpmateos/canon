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
import { annualizedIrr, remainingFlows, totalOf } from "@offchain/yield";
import { ada, short, toLovelace } from "../chain/format";
import type { Session } from "../chain/session";
import { buildLaunch, canonApi, type CanonView, keyHashOf } from "../contract/canon";
import { type Listing, listingRef } from "../contract/market";
import { readBuys } from "./Market";
import { Glyph } from "./Glyph";
import type { ThemeId } from "../themes";
import { getLang, type Key, t, tn, useLang } from "../i18n";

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
  /** Open listings (null while loading), to mark leases listed on Canon Market. */
  listings: Listing[] | null;
  /** Open the market's sell form for a lease, or a listing. */
  onSell: (leaseId: string) => void;
  onOpenListing: (ref: string) => void;
};

const STATUS_KEY = { active: "st.active", arrears: "st.arrears", defaulted: "st.defaulted", completed: "st.completed" } as const;

function when(ms: number, now: number): string {
  const d = ms - now;
  const abs = Math.abs(d);
  const unit =
    abs < 60_000
      ? `${Math.round(abs / 1000)} s`
      : abs < 3_600_000
        ? `${Math.round(abs / 60_000)} min`
        : abs < 86_400_000
          ? `${Math.round(abs / 3_600_000)} h`
          : t("time.days", { n: Math.round(abs / 86_400_000) });
  return t(d >= 0 ? "time.in" : "time.ago", { u: unit });
}

const money = (amount: bigint, t: LeaseTerms) =>
  t.currency.policyId === "" ? `${ada(amount)} ₳` : `${amount.toString()} ${short(t.currency.assetName, 6, 2)}`;

const MAX_DOTS = 36;
/** A rate as a percentage with one decimal, in the app's number format. */
const percent = (rate: number) =>
  (rate * 100).toLocaleString(getLang() === "en" ? "en-US" : getLang() === "pt" ? "pt-BR" : "es-AR", {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
const DAY_MS = 86_400_000;

/**
 * What the lessor token is worth to an investor: the flows it still collects
 * and, for a given price, their annualized return. Computed here, nothing on
 * chain. Indexed leases are valued at today's index (a real return).
 */
function Investor({ lease, index, now, price, setPrice }: {
  lease: Lease; index: bigint; now: number; price: string; setPrice: (v: string) => void;
}) {
  const d = lease.datum;
  const flows = remainingFlows(d, index);
  if (!flows || flows.length === 0) return null;
  const total = totalOf(flows);
  const last = flows[flows.length - 1]!.at;
  const left = d.terms.installments - d.paid;
  const lovelace = /^\d+(\.\d{0,6})?$/.test(price.trim()) ? toLovelace(price.trim()) : 0n;
  const rate = d.terms.period >= DAY_MS && d.terms.currency.policyId === "" ? annualizedIrr(flows, lovelace, now) : null;
  return (
    <details className="investor">
      <summary>{t("inv.title")}</summary>
      <small>
        {tn("inv.flows", left, { total: money(total, d.terms), when: when(last, now) })}
        {d.terms.indexed && ` ${t("inv.atToday")}`}
      </small>
      {d.terms.period < DAY_MS ? (
        <small className="muted">{t("inv.short")}</small>
      ) : d.terms.currency.policyId !== "" ? null : (
        <label className="inv-price">
          <span>{t("inv.price")}</span>
          <input inputMode="decimal" placeholder="₳" value={price} onChange={(e) => setPrice(e.target.value)} />
          {rate !== null && (
            <b>
              {t("inv.irr", { rate: percent(rate) })}
              {d.terms.indexed && ` ${t("inv.real")}`}
            </b>
          )}
        </label>
      )}
      <small className="muted">{t("inv.assumes")}</small>
      {(flows.some((f) => f.at < now) || d.defaultDeclaredAt !== null) && <small className="warn">{t("inv.overdue")}</small>}
    </details>
  );
}

export function CanonPanel({ session, theme, view, leases, utxos, chainSync, busy, runTx, listings, onSell, onOpenListing }: Props) {
  useLang();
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
            {view.kind === "missing" ? t("p.missing") : t("p.intro")}
          </p>
          <label className="inline">
            <span>{t("p.initial")}</span>
            <input value={initialIndex} inputMode="numeric" onChange={(e) => setInitialIndex(e.target.value.replace(/\D/g, ""))} />
          </label>
          <button
            className="btn btn-primary btn-sm"
            disabled={busy || !initialIndex}
            onClick={() =>
              void runTx(t("p.launchTx"), async () =>
                buildLaunch(session, initialConfig(BigInt(initialIndex), await session.chainNowMs())),
              )
            }
          >
            {t("p.launch")}
          </button>
        </div>
      );
    }
    const { config, pending } = view.state;
    const wait = pending ? pending.applyAfter - Date.now() : 0;
    return (
      <div className="protocol">
        <p className="small">
          {t("p.summary", { index: config.index.toString(), when: when(config.indexObservedAt, chainNow) })}{" "}
          <em className={`badge ${config.originationsPaused ? "b-canjeada" : "b-activa"}`}>{t(config.originationsPaused ? "p.paused" : "p.open")}</em>
        </p>
        {view.deployment.authKeyHash !== me ? (
          <p className="small muted">{t("p.adminOnly")}</p>
        ) : pending ? (
          <p className="small">
            {t("p.proposal", { index: pending.config.index.toString() })}
            {pending.config.originationsPaused !== config.originationsPaused && t(pending.config.originationsPaused ? "p.propPause" : "p.propOpen")}.{" "}
            {wait > 0 ? t("p.appliesIn", { s: Math.ceil(wait / 1000) }) : t("p.canApply")}{" "}
            <button className="btn btn-sm" disabled={busy || wait > 0} onClick={() => void runTx(t("p.applyTx"), () => api!.apply())}>
              {t("p.apply")}
            </button>
          </p>
        ) : (
          <div className="row">
            <input className="narrow" placeholder={t("p.newIndex")} value={newIndex} inputMode="numeric" onChange={(e) => setNewIndex(e.target.value.replace(/\D/g, ""))} />
            <button
              className="btn btn-ghost btn-sm"
              disabled={busy || !newIndex || newIndex === "0"}
              onClick={() => void runTx(t("p.publishTx", { index: newIndex }), () => api!.proposeIndex(config, BigInt(newIndex)))}
            >
              {t("p.publish")}
            </button>
            <button
              className="btn btn-ghost btn-sm"
              disabled={busy}
              onClick={() =>
                void runTx(t(config.originationsPaused ? "p.openTx" : "p.pauseTx"), () =>
                  api!.proposeOriginations(config, !config.originationsPaused),
                )
              }
            >
              {t(config.originationsPaused ? "p.openBtn" : "p.pause")}
            </button>
          </div>
        )}
      </div>
    );
  })();

  // ------------------------------------------------------------ new lease
  const demoTimes = session.mode !== "wallet";
  const [form, setForm] = useState({
    asset: t("f.assetDefault"),
    jurisdiction: "AR",
    installment: "100",
    installments: "3",
    period: demoTimes ? "2" : "30", // minutes in demo, days on preprod
    grace: demoTimes ? "1" : "5",
    deposit: "50",
    purchase: "30",
    indexed: true,
    prepay: "", // empty: installments may be paid ahead at any time
    lateFee: "5", // ada on top of an installment paid after its grace; empty or 0 = none
    option: demoTimes ? "2" : "30", // time to buy or return after the last due date; empty = no deadline
    lessor: session.address,
  });
  // The signed agreement, hashed here in the browser (the file never leaves it).
  const [agreementFile, setAgreementFile] = useState<{ name: string; hash: string } | null>(null);
  const hex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
  const pickAgreement = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    setAgreementFile(file ? { name: file.name, hash: hex(await crypto.subtle.digest("SHA-256", await file.arrayBuffer())) } : null);
  };
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm({ ...form, [k]: e.target.type === "checkbox" ? e.target.checked : e.target.value });

  const originate = async () => {
    // Two-party origination: the lessor's key signs too. This app signs with
    // one wallet, so the lessor is that wallet; a lessor elsewhere co-signs
    // the transaction with its own wallet (see the off-chain library).
    if (keyHashOf(form.lessor.trim()) !== me) throw new Error(t("f.twoParty"));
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
      // Prepayment window: installment k payable from due(k) - window. Empty = any time.
      prepayWindow: form.prepay.trim() === "" ? null : Math.max(0, Number(form.prepay)) * unit,
      // Late fee, owed with an installment paid after its grace. Empty = none.
      lateFee: form.lateFee.trim() === "" ? 0n : toLovelace(form.lateFee),
      // Purchase-option deadline after the last due date. Empty = none.
      optionWindow: form.option.trim() === "" ? null : Math.max(0, Number(form.option)) * unit,
    };
    // With no agreement file (a demo), the hash covers the form's fields only:
    // it then identifies the terms, not a signed contract.
    const agreementHash =
      agreementFile?.hash ??
      hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${form.asset}|${form.jurisdiction}|${form.installments}x${form.installment}`)));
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
  const [tokenPrice, setTokenPrice] = useState<Record<string, string>>({});

  const nameOf = (addr: string) => {
    if (addr === session.address) return t("mk.you");
    if (session.demo?.addresses.investor === addr) return t("role.investor");
    if (session.demo?.addresses.main === addr) return t("role.main");
    return short(addr, 12, 6);
  };

  return (
    <div className="canon">
      {protocol}

      {api && (
        <details className="new-lease" open={leases.length === 0}>
          <summary>{t("f.summary")}</summary>
          <form
            className="lease-form"
            onSubmit={(e) => {
              e.preventDefault();
              void runTx(t("f.originateTx", { asset: form.asset.slice(0, 24) }), originate);
            }}
          >
            <label className="wide">
              <span>{t("f.asset")}</span>
              <input value={form.asset} maxLength={64} onChange={set("asset")} />
            </label>
            <label>
              <span>{t("f.country")}</span>
              <input value={form.jurisdiction} maxLength={2} onChange={set("jurisdiction")} />
            </label>
            <label>
              <span>{t("f.installments")}</span>
              <input value={form.installments} inputMode="numeric" onChange={set("installments")} />
            </label>
            <label>
              <span>{t("f.installment")}</span>
              <input value={form.installment} inputMode="decimal" onChange={set("installment")} />
            </label>
            <label>
              <span>{t("f.every", { u: t(demoTimes ? "f.min" : "f.days") })}</span>
              <input value={form.period} inputMode="numeric" onChange={set("period")} />
            </label>
            <label>
              <span>{t("f.grace", { u: t(demoTimes ? "f.min" : "f.days") })}</span>
              <input value={form.grace} inputMode="numeric" onChange={set("grace")} />
            </label>
            <label>
              <span>{t("f.prepay", { u: t(demoTimes ? "f.min" : "f.days") })}</span>
              <input value={form.prepay} inputMode="numeric" placeholder={t("f.prepayAny")} onChange={set("prepay")} />
            </label>
            <label>
              <span>{t("f.lateFee")}</span>
              <input value={form.lateFee} inputMode="decimal" placeholder={t("f.lateFeeNone")} onChange={set("lateFee")} />
            </label>
            <label>
              <span>{t("f.option", { u: t(demoTimes ? "f.min" : "f.days") })}</span>
              <input value={form.option} inputMode="numeric" placeholder={t("f.optionNone")} onChange={set("option")} />
            </label>
            <label>
              <span>{t("f.deposit")}</span>
              <input value={form.deposit} inputMode="decimal" onChange={set("deposit")} />
            </label>
            <label>
              <span>{t("f.purchase")}</span>
              <input value={form.purchase} inputMode="decimal" onChange={set("purchase")} />
            </label>
            <label className="check">
              <input type="checkbox" checked={form.indexed} onChange={set("indexed")} />
              <span>{t("f.indexed")}</span>
            </label>
            <label className="wide">
              <span>{t("f.agreement")}</span>
              <input type="file" accept=".pdf,application/pdf" onChange={(e) => void pickAgreement(e)} />
              <small className="muted">
                {agreementFile ? t("f.agreementHash", { name: agreementFile.name, hash: short(agreementFile.hash, 8, 6) }) : t("f.agreementNone")}
              </small>
            </label>
            <label className="wide">
              <span>{t("f.lessor")}</span>
              <input value={form.lessor} onChange={set("lessor")} />
            </label>
            <button className="btn btn-primary" disabled={busy || view.kind !== "live" || view.state.config.originationsPaused}>
              {t("f.originate")}
            </button>
          </form>
        </details>
      )}

      <ul className="leases">
        {api && leases.length === 0 && <li className="muted small">{t("l.none")}</li>}
        {leases.map((l) => {
          const d = l.datum;
          const st = leaseStatus(d, chainNow, view.kind === "live" ? view.state.config : undefined);
          const isLessee = d.lessee.kind === "key" && d.lessee.hash === me;
          const isLessor = holds(api!.contract.lessorUnit(d.leaseId));
          // Past the grace, the next installment also owes the late fee (indexed like it).
          const late = st.lateAfter !== null && chainNow > st.lateAfter;
          const fee = late ? indexedAmount(d.terms.lateFee ?? 0n, d.terms, d.originIndex, index) : 0n;
          const due = indexedAmount(d.terms.installment, d.terms, d.originIndex, index) + fee;
          const canExpire = isLessor && st.expirableFrom !== null && chainNow >= st.expirableFrom;
          const price = indexedAmount(d.terms.purchasePrice, d.terms, d.originIndex, index);
          const deposit = BigInt(l.utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
          const canDeclare = isLessor && st.status === "arrears" && !st.blockedByIndex && st.defaultableFrom !== null && chainNow >= st.defaultableFrom;
          const payOpen = st.payableFrom === null || chainNow >= st.payableFrom;
          const listed = listings?.find((x) => x.datum.leaseId === d.leaseId);
          const canTerminate = isLessor && st.status === "defaulted" && !st.blockedByIndex && st.terminableFrom !== null && chainNow >= st.terminableFrom;
          return (
            <li key={d.leaseId} className={`lease lease-${st.status}`}>
              <Glyph hash={d.leaseId} theme={theme} size={44} />
              <div className="l-body">
                <b>{d.legal.assetReference}</b>
                <span>
                  <em className={`badge b-${st.status}`}>{t(STATUS_KEY[st.status])}</em> · {d.legal.jurisdiction} ·{" "}
                  {d.terms.indexed ? t("l.indexed", { base: d.originIndex.toString() }) : t("l.fixed")}
                </span>
                <span className="dots" aria-label={t("l.paidAria", { paid: d.paid, total: d.terms.installments })}>
                  {/* At most 36 dots: the lease's size is its originator's choice. */}
                  {Array.from({ length: Math.min(d.terms.installments, MAX_DOTS) }, (_, i) => (
                    <i key={i} className={i < d.paid ? "paid" : i < d.paid + st.overdue ? "late" : ""} />
                  ))}
                  {d.terms.installments > MAX_DOTS && "…"}
                  <small>
                    {d.paid}/{d.terms.installments}
                    {st.nextDue !== null && ` · ${t(st.nextDue < chainNow ? "l.overdue" : "l.next")} ${when(st.nextDue, chainNow)}: ${money(due, d.terms)}`}
                  </small>
                </span>
                <small>
                  {t("l.deposit", { ada: ada(deposit), price: money(price, d.terms) })}
                  {(isLessee || isLessor) && " · "}
                  {isLessee && t("l.youLessee")}
                  {isLessee && isLessor && t("l.and")}
                  {isLessor && t("l.youLessor")}
                  {d.defaultDeclaredAt !== null &&
                    // Recorded at the window's upper bound, so it can still be ahead.
                    ` · ${t("l.declared")}${d.defaultDeclaredAt <= chainNow ? ` ${when(d.defaultDeclaredAt, chainNow)}` : ""}`}
                </small>
                <small className="l-payout">
                  {t("l.payTo")} <b title={d.payout}>{nameOf(d.payout)}</b>
                  {listed && (
                    <>
                      {" · "}
                      <button type="button" className="linkish" onClick={() => onOpenListing(listingRef(listed))}>
                        {t("l.listed", { price: money(listed.datum.price, d.terms) })}
                      </button>
                    </>
                  )}
                </small>
                <Investor lease={l} index={index} now={chainNow} price={tokenPrice[d.leaseId] ?? ""}
                  setPrice={(v) => setTokenPrice({ ...tokenPrice, [d.leaseId]: v })} />
              </div>
              <div className="l-actions">
                {st.status !== "completed" && (
                  <button className="btn btn-sm" disabled={busy || !payOpen} onClick={() => void runTx(t("l.payTx", { n: d.paid + 1 }), () => api!.pay(l))}>
                    {t("l.pay", { amount: money(due, d.terms) })}
                  </button>
                )}
                {st.status !== "completed" && fee > 0n && (
                  <small className="muted">{t("l.lateFee", { fee: money(fee, d.terms) })}</small>
                )}
                {st.status !== "completed" && !payOpen && st.payableFrom !== null && (
                  <small className="muted">{t("l.payFrom", { when: when(st.payableFrom, chainNow) })}</small>
                )}
                {st.status === "completed" && isLessee && (
                  <>
                    <button className="btn btn-sm" disabled={busy} onClick={() => void runTx(t("l.buyTx"), () => api!.purchase(l))}>
                      {t("l.buy", { amount: money(price, d.terms) })}
                    </button>
                    <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void runTx(t("l.returnTx"), () => api!.returnLease(l))}>
                      {t("l.return")}
                    </button>
                  </>
                )}
                {canDeclare && (
                  <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void runTx(t("l.declareTx"), () => api!.declareDefault(l))}>
                    {t("l.declare")}
                  </button>
                )}
                {isLessor && st.blockedByIndex && st.status !== "active" && (
                  <small className="muted">{t("l.stale")}</small>
                )}
                {isLessor && st.status === "arrears" && !st.blockedByIndex && !canDeclare && st.defaultableFrom !== null && (
                  <small className="muted">{t("l.defaultFrom", { when: when(st.defaultableFrom, chainNow) })}</small>
                )}
                {canExpire && (
                  <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void runTx(t("l.expireTx"), () => api!.expire(l))}>
                    {t("l.expire")}
                  </button>
                )}
                {isLessor && !canExpire && st.expirableFrom !== null && (
                  <small className="muted">{t("l.expireFrom", { when: when(st.expirableFrom, chainNow) })}</small>
                )}
                {canTerminate && (
                  <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void runTx(t("l.terminateTx"), () => api!.terminate(l))}>
                    {t("l.terminate")}
                  </button>
                )}
                {isLessor && st.status === "defaulted" && !st.blockedByIndex && !canTerminate && st.terminableFrom !== null && (
                  <small className="muted">{t("l.terminateFrom", { when: when(st.terminableFrom, chainNow) })}</small>
                )}
                {isLessor && (
                  <button className="btn btn-sm" disabled={busy} onClick={() => onSell(d.leaseId)}>
                    {t("l.sell")}
                  </button>
                )}
                {isLessor && st.status !== "completed" && (
                  <form
                    className="payout"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const to = (payoutTo[d.leaseId] ?? "").trim();
                      if (to) void runTx(t("l.payoutTx"), () => api!.setPayout(l, to));
                    }}
                  >
                    <input
                      placeholder={t("l.payoutPh")}
                      value={payoutTo[d.leaseId] ?? ""}
                      onChange={(e) => setPayoutTo({ ...payoutTo, [d.leaseId]: e.target.value })}
                    />
                    <button className="btn btn-ghost btn-sm" disabled={busy}>
                      {t("l.payout")}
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

/**
 * The demo / devnet walkthrough. In the demo it runs on to the market: list
 * the lessor position, buy it as the second demo wallet (the investor) and
 * see the next installment go to the buyer. The devnet has one wallet, so
 * it stops at the lease.
 */
export function DemoGuide({ session, view, leases, listings }: { session: Session; view: CanonView; leases: Lease[]; listings: Listing[] | null }) {
  useLang();
  if (session.mode === "wallet") return null;
  const investor = session.demo?.addresses.investor;
  const buys = session.demo ? readBuys() : {};
  const bought = !!investor && leases.some((l) => l.datum.payout === investor);
  const done = [
    view.kind === "live",
    leases.length > 0 || (listings?.length ?? 0) > 0,
    leases.some((l) => l.datum.paid > 0),
    ...(session.demo
      ? [
          (listings?.length ?? 0) > 0 || bought,
          bought,
          leases.some((l) => l.datum.payout === investor && buys[l.datum.leaseId] !== undefined && l.datum.paid > buys[l.datum.leaseId]!),
        ]
      : []),
  ];
  const now = done.indexOf(false); // -1: all done
  const six = done.length === 6;
  const hint = (n: number): Key =>
    n === -1 ? (six ? "g.mEnd" : "g.h4") : n < 3 ? (`g.h${n + 1}` as Key) : (`g.m${n + 1}` as Key);
  return (
    <div className="guide" role="note">
      <p className="guide-title">{t(now === -1 ? (six ? "g.done6" : "g.done") : six ? "g.title6" : "g.title")}</p>
      <ol>
        {done.map((ok, i) => (
          <li key={i} className={ok ? "g-done" : i === now ? "g-now" : ""}>
            <b>{ok ? "✓" : i + 1}</b> <span>{t(`g.s${i + 1}` as Key)}</span>
          </li>
        ))}
      </ol>
      <small className="muted">{t(hint(now))}</small>
    </div>
  );
}
