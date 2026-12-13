// Canon Market: the secondary market for lessor positions (spec/market.md).
//   1. Sell my position: each lease whose lessor token this wallet holds, with
//      a price prefilled at its present value at 20% a year and the buyer's
//      return updating as the price changes.
//   2. Listings: ask, fee, seller net, contractual IRR at the ask, present
//      values at 10/20/40%, the ask against each, risk flags; Buy / Cancel.
// A deep link #market/<txHash>-<outputIndex> focuses one listing.

import { useEffect, useRef, useState } from "react";
import type { UTxO } from "@meshsdk/common";
import { indexedAmount, type Lease, leaseStatus, type LeaseTerms } from "@offchain/canon";
import type { CanonConfig } from "@offchain/canon-settings";
import { ada, short, toLovelace } from "../chain/format";
import type { Session } from "../chain/session";
import type { CanonApi } from "../contract/canon";
import { keyHashOf } from "../contract/canon";
import { type Listing, listingRef, type MarketApi, type Quote, quoteFor, saleSplit, sameCurrency } from "../contract/market";
import { Glyph } from "./Glyph";
import type { ThemeId } from "../themes";
import { type Key, LOCALE, t, tn, useLang } from "../i18n";

export type RunTx = (
  title: string,
  build: () => Promise<string | { tx: string; save?: () => void }>,
  onSubmitted?: (hash: string) => void,
) => Promise<void>;

const STATUS_KEY = { active: "st.active", arrears: "st.arrears", defaulted: "st.defaulted", completed: "st.completed" } as const;
const RISK_KEY: Record<Quote["risks"][number], Key> = {
  arrears: "risk.arrears",
  defaulted: "risk.defaulted",
  "index-stale": "risk.indexStale",
  "index-unknown": "risk.indexUnknown",
  "near-term": "risk.nearTerm",
  "not-ada": "risk.notAda",
  "too-long": "risk.tooLong",
};

/** Demo bookkeeping: how many installments a lease had paid when the investor bought it. */
export const BUYS_KEY = "market-buys:demo";
export function readBuys(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(BUYS_KEY) ?? "{}") as Record<string, number>;
  } catch {
    return {};
  }
}

const money = (amount: bigint, c: LeaseTerms["currency"]) =>
  c.policyId === "" ? `${ada(amount)} ₳` : `${amount.toString()} ${short(c.assetName || c.policyId, 6, 2)}`;
const moneyN = (v: number, c: LeaseTerms["currency"]) => money(BigInt(Math.round(v)), c);

function pct(rate: number, lang: keyof typeof LOCALE, signed = false) {
  const s = (rate * 100).toLocaleString(LOCALE[lang], { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  return signed && rate > 0 ? `+${s}` : s;
}

/** A plain decimal string (dot) for an amount in lovelace, two decimals at most. */
const adaInput = (lovelace: number) => (Math.round(lovelace / 10_000) / 100).toFixed(2).replace(/\.00$/, "");
const validPrice = (s: string) => /^\d+([.,]\d{0,6})?$/.test(s.trim()) && toLovelace(s.trim()) > 0n;

/** A duration in words ("2 min", "30 days"). */
function span(abs: number): string {
  return abs < 60_000
      ? `${Math.round(abs / 1000)} s`
      : abs < 3_600_000
        ? `${Math.round(abs / 60_000)} min`
        : abs < 86_400_000
          ? `${Math.round(abs / 3_600_000)} h`
          : t("time.days", { n: Math.round(abs / 86_400_000) });
}

function when(ms: number, now: number): string {
  return t(ms - now >= 0 ? "time.in" : "time.ago", { u: span(Math.abs(ms - now)) });
}

type Props = {
  session: Session;
  theme: ThemeId;
  config: CanonConfig | null;
  canon: CanonApi | null;
  market: MarketApi | null;
  leases: Lease[];
  listings: Listing[] | null;
  utxos: UTxO[];
  chainNow: number;
  busy: boolean;
  runTx: RunTx;
  /** `<txHash>-<index>` from a deep link, or null. */
  focus: string | null;
  /** A lease whose sell form to open (from "Sell on the market" in a lease card). */
  sellFocus: string | null;
  onShowAll: () => void;
};

export function MarketPanel(p: Props) {
  const lang = useLang();
  const { session, theme, config, canon, market, leases, listings, utxos, chainNow, busy, runTx, focus, sellFocus } = p;
  const me = keyHashOf(session.address);
  const demoClock = session.mode !== "wallet";
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState<string | null>(null);
  const [bought, setBought] = useState<{ leaseId: string; asset: string } | null>(null);
  const focusEl = useRef<HTMLLIElement | null>(null);
  const sellEl = useRef<HTMLLIElement | null>(null);

  useEffect(() => {
    focusEl.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [focus, listings === null]);
  useEffect(() => {
    sellEl.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    sellEl.current?.querySelector("input")?.focus();
  }, [sellFocus]);

  if (!canon) return <p className="muted small">{t("mk.noProtocol")}</p>;
  if (!market) return <p className="muted small">{t("mk.none")}</p>;

  const { params } = market;
  const feePct = (params.feeBps / 100).toLocaleString(LOCALE[lang], { maximumFractionDigits: 2 });
  const leaseOf = (id: string) => leases.find((l) => l.datum.leaseId === id);
  const holds = (unit: string) => utxos.some((u) => u.output.amount.some((a) => a.unit === unit));
  const asset = (id: string) => leaseOf(id)?.datum.legal.assetReference ?? `${t("mk.lease")} ${short(id, 6, 4)}`;
  const nameOf = (addr: string) => {
    if (addr === session.address) return t("mk.you");
    if (session.demo?.addresses.investor === addr) return t("role.investor");
    if (session.demo?.addresses.main === addr) return t("role.main");
    return short(addr, 12, 6);
  };
  const indexOf = (l: Lease) => (l.datum.terms.indexed && config ? config.index : l.datum.originIndex);

  // ------------------------------------------------------------ sell
  const mine = leases.filter((l) => holds(canon.contract.lessorUnit(l.datum.leaseId)));
  const sell = (
    <section className="mk-sell" aria-labelledby="mk-sell-title">
      <h3 id="mk-sell-title">{t("mk.sellTitle")}</h3>
      {mine.length === 0 ? (
        <p className="muted small">{t("mk.sellNone")}</p>
      ) : (
        <ul className="mk-sell-list">
          {mine.map((l) => {
            const d = l.datum;
            const base = quoteFor(l, 1n, chainNow, config ?? undefined, demoClock);
            const pv20 = base.presentValues.find((v) => v.rate === 0.2)?.value;
            const fallback = pv20 !== undefined && base.rated ? adaInput(pv20) : "";
            const price = prices[d.leaseId] ?? fallback;
            const ok = validPrice(price);
            const lovelace = ok ? toLovelace(price.trim()) : 0n;
            const q = ok ? quoteFor(l, lovelace, chainNow, config ?? undefined, demoClock) : null;
            const split = saleSplit(lovelace, session.address, params);
            const isAda = d.terms.currency.policyId === "";
            return (
              <li key={d.leaseId} ref={sellFocus === d.leaseId ? sellEl : undefined} className={sellFocus === d.leaseId ? "is-focus" : ""}>
                <Glyph hash={d.leaseId} theme={theme} size={36} />
                <div className="mk-sell-body">
                  <b>{d.legal.assetReference}</b>
                  <small className="muted">
                    {tn("mk.left", d.terms.installments - d.paid, { left: d.terms.installments - d.paid, n: d.terms.installments })} ·{" "}
                    {t("mk.total", { total: money(base.total, d.terms.currency) })}
                  </small>
                  {!isAda ? (
                    <small className="muted">{t("mk.adaOnly")}</small>
                  ) : (
                    <form
                      className="mk-sell-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (ok) void runTx(t("mk.listTx", { asset: d.legal.assetReference.slice(0, 24) }), () => market.list(d.leaseId, lovelace));
                      }}
                    >
                      <label>
                        <span>{t("mk.price")}</span>
                        <input
                          inputMode="decimal"
                          value={price}
                          aria-invalid={price !== "" && !ok}
                          onChange={(e) => setPrices({ ...prices, [d.leaseId]: e.target.value })}
                        />
                      </label>
                      <div className="mk-sell-out" aria-live="polite">
                        {q && q.rated && (
                          <b>
                            {t("mk.buyerIrr", { rate: q.irr === null ? "—" : pct(q.irr, lang) })}
                            {d.terms.indexed && ` ${t("inv.real")}`}
                          </b>
                        )}
                        {ok && <small>{t("mk.youGet", { fee: money(split.fee, d.terms.currency), net: money(split.net, d.terms.currency) })}</small>}
                        {ok && <small className="muted">{t("mk.lockNote")}</small>}
                        {!prices[d.leaseId] && fallback && <small className="muted">{t("mk.prefill")}</small>}
                      </div>
                      <button className="btn btn-primary btn-sm" disabled={busy || !ok}>
                        {t("mk.list")}
                      </button>
                    </form>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );

  // ------------------------------------------------------------ listings
  const focused = focus && listings ? listings.find((l) => listingRef(l) === focus) : undefined;
  const missing = !!focus && listings !== null && !focused;
  const sorted = listings ? [...listings].sort((a, b) => Number(listingRef(b) === focus) - Number(listingRef(a) === focus)) : [];

  const copy = async (ref: string) => {
    const url = `${location.origin}${location.pathname}${location.search}#market/${ref}`;
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      window.prompt(t("mk.copy"), url);
    }
    setCopied(ref);
    setTimeout(() => setCopied((c) => (c === ref ? null : c)), 2000);
  };

  const boughtLease = bought ? leaseOf(bought.leaseId) : undefined;
  const boughtBanner = bought && (
    <div className="mk-bought" role="status">
      <p>
        <b>{t("mk.bought", { asset: bought.asset })}</b>
      </p>
      {boughtLease && boughtLease.datum.payout === session.address ? (
        <p className="small">
          ✓ {t("mk.boughtOk", { who: nameOf(boughtLease.datum.payout) })}{" "}
          {(() => {
            const st = leaseStatus(boughtLease.datum, chainNow, config ?? undefined);
            if (st.nextDue === null) return null;
            const d = boughtLease.datum;
            const due = indexedAmount(d.terms.installment, d.terms, d.originIndex, indexOf(boughtLease));
            return t("mk.boughtNext", { amount: money(due, d.terms.currency), when: when(st.nextDue, chainNow) });
          })()}
        </p>
      ) : (
        <p className="small muted">{t("mk.boughtWait")}</p>
      )}
      {session.demo?.role === "investor" && <p className="small muted">{t("mk.boughtDemo")}</p>}
    </div>
  );

  const card = (l: Listing) => {
    const ref = listingRef(l);
    const d = l.datum;
    const lease = leaseOf(d.leaseId);
    const live = !!lease;
    const isMine = d.seller.kind === "key" && d.seller.hash === me;
    const split = saleSplit(d.price, d.payTo, params, l);
    const valued = lease && sameCurrency(lease.datum.terms.currency, d.currency);
    const q = valued ? quoteFor(lease, d.price, chainNow, config ?? undefined, demoClock) : null;
    const st = lease ? leaseStatus(lease.datum, chainNow, config ?? undefined) : null;
    const reason = !live ? t("mk.closedNote") : isMine ? t(session.demo ? "mk.mineDemo" : "mk.mine") : null;
    const name = asset(d.leaseId);
    return (
      <li key={ref} ref={ref === focus ? focusEl : undefined} className={`mk-card${ref === focus ? " is-focus" : ""}${live ? "" : " is-closed"}`}>
        {ref === focus && <span className="mk-flag">{t("mk.focused")}</span>}
        <div className="mk-head">
          <Glyph hash={d.leaseId} theme={theme} size={40} title={d.leaseId} />
          <div className="mk-title">
            <b>{name}</b>
            <small className="muted">
              {lease ? (
                <>
                  {lease.datum.legal.jurisdiction} · {lease.datum.terms.indexed ? t("l.indexed", { base: lease.datum.originIndex.toString() }) : t("l.fixed")} ·{" "}
                  {tn("mk.left", lease.datum.terms.installments - lease.datum.paid, { left: lease.datum.terms.installments - lease.datum.paid, n: lease.datum.terms.installments })} ·{" "}
                  {lease.datum.terms.currency.policyId === "" ? "ada" : short(lease.datum.terms.currency.policyId, 6, 4)}
                </>
              ) : (
                short(d.leaseId, 10, 6)
              )}
            </small>
          </div>
          {st ? (
            <em className={`badge b-${st.status}`}>{t(STATUS_KEY[st.status])}</em>
          ) : (
            <em className="badge b-canjeada">{t("mk.leaseClosed")}</em>
          )}
        </div>

        <dl className="mk-price">
          <div>
            <dt>{t("mk.ask")}</dt>
            <dd className="mk-ask">{money(d.price, d.currency)}</dd>
          </div>
          <div>
            <dt>{t("mk.fee", { pct: feePct })}</dt>
            <dd>{money(split.fee, d.currency)}</dd>
          </div>
          <div>
            <dt>{t("mk.net")}</dt>
            <dd>
              {money(split.net, d.currency)}
              {split.locked > 0n && <small className="mk-locked">{t("mk.locked", { ada: ada(split.locked) })}</small>}
            </dd>
          </div>
          <div>
            <dt>{t("mk.irr")}</dt>
            <dd className="mk-irr">
              {q && q.rated && q.irr !== null ? t("mk.perYear", { rate: pct(q.irr, lang) }) : "—"}
              {q && q.rated && q.irr !== null && lease?.datum.terms.indexed && <small> {t("inv.real")}</small>}
            </dd>
          </div>
        </dl>

        {q && q.rated && q.presentValues.length > 0 && (
          <table className="mk-pv">
            <thead>
              <tr>
                <th scope="col">{t("mk.pv")}</th>
                {q.presentValues.map((v) => (
                  <th key={v.rate} scope="col">{t("mk.at", { rate: pct(v.rate, lang).replace(/[.,]0$/, "") })}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">{t("mk.value")}</th>
                {q.presentValues.map((v) => (
                  <td key={v.rate}>{moneyN(v.value, d.currency)}</td>
                ))}
              </tr>
              <tr>
                <th scope="row">{t("mk.vsPv")}</th>
                {q.presentValues.map((v) => {
                  const diff = Number(d.price) / v.value - 1;
                  return (
                    <td key={v.rate} className={diff < 0 ? "mk-below" : "mk-above"}>
                      {pct(diff, lang, true)}%
                    </td>
                  );
                })}
              </tr>
            </tbody>
          </table>
        )}
        {lease && !valued && <small className="muted">{t("mk.otherCurrency")}</small>}
        {q && !q.rated && <small className="muted">{t("mk.noRate")}</small>}
        {q && q.scaled && (
          <small className="muted">{t("mk.demoClock", { period: span(lease!.datum.terms.period) })}</small>
        )}

        {q && q.risks.length > 0 && (
          <ul className="mk-risks" aria-label={t("mk.risks")}>
            {q.risks.map((r) => (
              <li key={r} className={`chip chip-${r}`}>
                {t(RISK_KEY[r])}
              </li>
            ))}
          </ul>
        )}

        <p className="mk-who small">
          <span>
            {t("mk.seller")}: <b>{isMine ? t("mk.you") : nameOf(d.payTo)}</b>
          </span>
          {lease && (
            <span>
              {t("mk.payTo")}: <b>{nameOf(lease.datum.payout)}</b>
            </span>
          )}
        </p>

        <div className="mk-actions">
          <button
            className="btn btn-primary btn-sm"
            disabled={busy || !!reason}
            onClick={() =>
              void runTx(t("mk.buyTx", { asset: name.slice(0, 24) }), () => market.buy(l), () => {
                setBought({ leaseId: d.leaseId, asset: name });
                if (session.mode === "demo" && lease) {
                  try {
                    localStorage.setItem(BUYS_KEY, JSON.stringify({ ...readBuys(), [d.leaseId]: lease.datum.paid }));
                  } catch {
                    /* noop */
                  }
                }
              })
            }
          >
            {t("mk.buy", { price: money(d.price, d.currency) })}
          </button>
          {isMine && (
            <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void runTx(t("mk.cancelTx", { asset: name.slice(0, 24) }), () => market.cancel(l))}>
              {t("mk.cancel")}
            </button>
          )}
          <button className="btn btn-ghost btn-sm" onClick={() => void copy(ref)}>
            {copied === ref ? t("mk.copied") : t("mk.copy")}
          </button>
          {reason && <small className="muted mk-reason">{reason}</small>}
        </div>
      </li>
    );
  };

  return (
    <div className="market">
      <p className="small mk-intro">{t("mk.intro")}</p>
      <p className="small muted">
        {t("mk.params", { fee: feePct })} <code title={market.contract.address}>{short(market.contract.scriptHash, 8, 6)}</code>
      </p>
      {boughtBanner}
      {missing && (
        <div className="mk-missing" role="alert">
          <p className="small">{t("mk.missing")}</p>
          <button className="btn btn-ghost btn-sm" onClick={p.onShowAll}>
            {t("mk.showAll")}
          </button>
        </div>
      )}
      {mine.length > 0 && sell}
      <section aria-labelledby="mk-list-title">
        <h3 id="mk-list-title">
          {t("mk.listings")} {listings && listings.length > 0 && <span className="muted">({listings.length})</span>}
        </h3>
        {listings === null ? (
          <p className="muted small">{t("mk.loading")}</p>
        ) : listings.length === 0 ? (
          <p className="muted small">{t("mk.empty")}</p>
        ) : (
          <ul className="mk-cards">{sorted.map(card)}</ul>
        )}
        {listings && listings.length > 0 && <p className="muted small mk-assumes">{t("mk.assumes")}</p>}
      </section>
      {mine.length === 0 && sell}
    </div>
  );
}
