// Pricing a lessor position for a buyer on Canon Market (spec/market.md).
//
// Built on ./yield.ts, the math the app's investor view, its landing-page
// simulator and the MCP server already use, so every surface agrees:
//   - flows: `remainingFlows` (unpaid installments at their due dates, then
//     the purchase price at the last due date, all at today's index, rounded
//     up as on chain);
//   - rates: effective annual rates, compounding once a year over a year of
//     365.25 days; a flow already due counts as received now.
// `presentValue` at the IRR `annualizedIrr` returns gives back the price.
//
// Assumptions (stated in every quote): every installment is paid on its due
// date and the lessee exercises the purchase option at the last one. Overdue
// installments are counted as collected now, which they are not: the quote
// flags them. Pure functions, no chain access.

import type { CanonConfig } from "./canon-settings.js";
import { type Lease, type LeaseStatus, leaseStatus } from "./canon.js";
import { annualizedIrr, type Flow, remainingFlows, totalOf, YEAR_MS } from "./yield.js";

/** Present value at `now` of `flows`, discounted at the effective annual
 * `annualRate` (0.1 = 10%), with yield.ts's conventions. */
export function presentValue(flows: Flow[], annualRate: number, now: number): number {
  if (!(annualRate > -1)) throw new Error("The annual rate must be above -100%");
  return flows.reduce((s, f) => s + Number(f.amount) / Math.pow(1 + annualRate, Math.max(0, f.at - now) / YEAR_MS), 0);
}

/** Rates a quote values the position at, besides its IRR. */
export const QUOTE_RATES = [0.1, 0.2, 0.4] as const;
/** A position whose flows end within this time of `now` is "near term". */
export const NEAR_TERM_MS = 30 * 86_400_000;

export type PositionRisk =
  /** Installments overdue (counted as collected now in the IRR). */
  | "arrears"
  /** A default was declared: the lessor may terminate and keep the deposit, ending the flows. */
  | "defaulted"
  /** Indexed lease, index older than its tolerance (or unusable): amounts may change, defaults are blocked. */
  | "index-stale"
  /** Indexed lease priced without the published index (none given): at the origination index. */
  | "index-unknown"
  /** Every flow falls within NEAR_TERM_MS: little time to annualise over, the IRR is volatile. */
  | "near-term"
  /** Paid in a native token, not ada: the price and the flows must be in the same currency. */
  | "not-ada"
  /** Too many installments to list (see yield.ts MAX_FLOWS): not valued. */
  | "too-long";

export type PositionQuote = {
  leaseId: string;
  price: bigint;
  status: LeaseStatus;
  overdue: number;
  nextDue: number | null;
  /** The index the flows are valued at (the origination index for a fixed lease). */
  indexNow: bigint;
  flows: Flow[];
  total: bigint;
  presentValues: { rate: number; value: number }[];
  /** Annualised IRR of paying `price` now, or null when undefined. */
  irr: number | null;
  risks: PositionRisk[];
  assumptions: string[];
};

/**
 * Quote the lessor position of `lease` at `price` (same currency as the
 * lease). With the protocol `config`, an indexed lease is valued at the
 * published index and its staleness is checked.
 */
export function quotePosition(lease: Lease, price: bigint, now: number, config?: CanonConfig): PositionQuote {
  const d = lease.datum;
  const t = d.terms;
  const st = leaseStatus(d, now, config);
  const risks: PositionRisk[] = [];
  const indexNow = t.indexed && config && config.index > 0n ? config.index : d.originIndex;
  if (t.indexed && !config) risks.push("index-unknown");
  if (t.indexed && config && (config.index <= 0n || now - config.indexObservedAt > t.indexTolerance)) risks.push("index-stale");
  if (st.status === "arrears") risks.push("arrears");
  if (st.status === "defaulted") risks.push("defaulted");
  if (t.currency.policyId !== "") risks.push("not-ada");
  // A lease that ended on chain has no Lease UTxO, so `completed` here means
  // fully paid with the purchase price still owed.
  const flows = remainingFlows(d, indexNow);
  if (flows === null) risks.push("too-long");
  const fs = flows ?? [];
  if (fs.length > 0 && Math.max(...fs.map((f) => f.at)) - now <= NEAR_TERM_MS) risks.push("near-term");
  // A datum's amounts are unbounded: past what a float holds, a present value
  // is Infinity, which no amount can show. Give none then.
  const presentValues = fs.length === 0 ? [] : QUOTE_RATES.map((rate) => ({ rate, value: presentValue(fs, rate, now) }));
  return {
    leaseId: d.leaseId,
    price,
    status: st.status,
    overdue: st.overdue,
    nextDue: st.nextDue,
    indexNow,
    flows: fs,
    total: totalOf(fs),
    presentValues: presentValues.every((v) => Number.isFinite(v.value)) ? presentValues : [],
    irr: annualizedIrr(fs, price, now),
    risks,
    assumptions: [
      "Every remaining installment is paid on its due date.",
      "The lessee exercises the purchase option at the last due date (it may return the asset instead).",
      "Rates are effective annual rates (compounded yearly, 365.25-day year); overdue flows count as collected now.",
      ...(t.indexed ? ["Indexed amounts are valued at today's index: a real return, in the index's terms."] : []),
    ],
  };
}
