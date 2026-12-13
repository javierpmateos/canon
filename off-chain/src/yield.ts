// What a lessor position is worth to an investor.
//
// The lessor token carries the right to the remaining installments and to the
// purchase price. Given a price for that token, the annualized internal rate
// of return (IRR) is the rate that discounts the remaining flows to that price.
//
// Indexed leases: every flow is valued at today's index, so the rate is a
// real return, in the index's terms (it does not guess future inflation).
// Pure functions, no chain access: the app uses them for the investor view.

import { dueAt, indexedAmount, type LeaseDatum } from "./canon.js";

/** A flow owed to the lessor token holder. `kind` (absent on flows built by
 * hand) tells an installment from the purchase price, which is an assumption:
 * the lessee may return the asset instead of buying it. */
export type Flow = { at: number; amount: bigint; kind?: "installment" | "purchase" };

/** The year every rate here is annualised over (ms). */
export const YEAR_MS = 365.25 * 24 * 3_600_000;
export const MAX_FLOWS = 600;

/**
 * The flows still owed to the lessor token holder: each unpaid installment at
 * its due date, then the purchase price at the last due date (assuming the
 * lessee exercises the purchase option), all at `indexNow`.
 */
export function remainingFlows(d: LeaseDatum, indexNow: bigint): Flow[] | null {
  const { terms } = d;
  // Whoever originates a lease chooses its size: past 50 years of monthly
  // installments, skip the view rather than loop.
  if (terms.installments - d.paid > MAX_FLOWS) return null;
  const flows: Flow[] = [];
  for (let k = d.paid + 1; k <= terms.installments; k++)
    flows.push({ at: dueAt(terms, k), amount: indexedAmount(terms.installment, terms, d.originIndex, indexNow), kind: "installment" });
  if (terms.purchasePrice > 0n)
    flows.push({
      at: dueAt(terms, terms.installments),
      amount: indexedAmount(terms.purchasePrice, terms, d.originIndex, indexNow),
      kind: "purchase",
    });
  return flows;
}

/** Sum of the flows. */
export const totalOf = (flows: Flow[]) => flows.reduce((s, f) => s + f.amount, 0n);

/**
 * Annualized IRR (effective, compounding yearly) of paying `price` now for
 * `flows`. Flows already due count as received now. Returns null when it is
 * not defined: no flows, a price of zero or less, or every flow due now (no
 * time to annualize over).
 */
export function annualizedIrr(flows: Flow[], price: bigint, now: number): number | null {
  if (flows.length === 0 || price <= 0n) return null;
  const years = flows.map((f) => Math.max(0, f.at - now) / YEAR_MS);
  if (years.every((y) => y === 0)) return null;
  const p = Number(price);
  const amounts = flows.map((f) => Number(f.amount));
  const npv = (r: number) => amounts.reduce((s, a, i) => s + a / Math.pow(1 + r, years[i]!), 0) - p;
  // NPV falls as r rises, so bisect between a loss of almost everything and a
  // very large gain.
  let lo = -0.9999;
  let hi = 1e6;
  if (npv(lo) < 0 || npv(hi) > 0) return null;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (npv(mid) > 0) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}
