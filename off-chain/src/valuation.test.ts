import { describe, expect, it } from "vitest";

import type { CanonConfig } from "./canon-settings.js";
import { type Lease, leaseIdOf, type LeaseDatum, type LeaseTerms } from "./canon.js";
import { NEAR_TERM_MS, presentValue, quotePosition } from "./valuation.js";
import { annualizedIrr, remainingFlows, YEAR_MS } from "./yield.js";

const DAY = 86_400_000;

const terms = (over: Partial<LeaseTerms> = {}): LeaseTerms => ({
  currency: { policyId: "", assetName: "" },
  installment: 100_000_000n,
  installments: 12,
  firstDue: 30 * DAY,
  period: 30 * DAY,
  grace: 5 * DAY,
  purchasePrice: 50_000_000n,
  indexed: false,
  indexTolerance: 10 * DAY,
  terminationDelay: 10 * DAY,
  ...over,
});

const lease = (paid: number, t: LeaseTerms = terms(), declared: number | null = null): Lease => {
  const datum: LeaseDatum = {
    leaseId: leaseIdOf({ txHash: "aa" + "00".repeat(31), outputIndex: 0 }),
    lessee: { kind: "key", hash: "1e55ee" + "00".repeat(25) },
    payout: "addr_test1vq092qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqm97pm2",
    terms: t,
    legal: { agreementHash: "a9".repeat(32), jurisdiction: "AR", assetReference: "tractor" },
    originIndex: 1_000n,
    paid,
    defaultDeclaredAt: declared,
  };
  return { utxo: { input: { txHash: "ab".repeat(32), outputIndex: 0 }, output: { address: datum.payout, amount: [] } }, datum };
};

const config = (index: bigint, observedAt: number): CanonConfig => ({
  originationsPaused: false,
  index,
  indexObservedAt: observedAt,
  indexPreviousObservedAt: observedAt,
});

describe("present value", () => {
  it("discounts at an effective annual rate (known answers)", () => {
    expect(presentValue([{ at: YEAR_MS, amount: 110n }], 0.1, 0)).toBeCloseTo(100, 9);
    expect(presentValue([{ at: 2 * YEAR_MS, amount: 121n }], 0.1, 0)).toBeCloseTo(100, 9);
    expect(presentValue([{ at: YEAR_MS / 2, amount: 100n }], 0.21, 0)).toBeCloseTo(100 / 1.1, 9);
    expect(presentValue([{ at: YEAR_MS, amount: 100n }], 0, 0)).toBe(100);
  });
  it("counts a flow already due as received now", () => {
    expect(presentValue([{ at: 0, amount: 100n }], 0.5, YEAR_MS)).toBe(100);
  });
  it("falls as the rate rises", () => {
    const flows = remainingFlows(lease(0).datum, 1_000n)!;
    const pvs = [0, 0.05, 0.1, 0.2, 0.4, 1].map((r) => presentValue(flows, r, 0));
    for (let i = 1; i < pvs.length; i++) expect(pvs[i]!).toBeLessThan(pvs[i - 1]!);
  });
  it("refuses a rate at or below -100%", () => {
    expect(() => presentValue([], -1, 0)).toThrow();
  });
  it("gives back the price at the IRR (the same conventions as yield.ts)", () => {
    const flows = remainingFlows(lease(3).datum, 1_000n)!;
    for (const price of [500_000_000n, 800_000_000n, 950_000_000n]) {
      const irr = annualizedIrr(flows, price, 10 * DAY)!;
      expect(presentValue(flows, irr, 10 * DAY) / Number(price)).toBeCloseTo(1, 6);
    }
  });
});

describe("remaining flows carry their kind", () => {
  it("installments, then the purchase price (an assumption)", () => {
    const flows = remainingFlows(lease(10).datum, 1_000n)!;
    expect(flows.map((f) => f.kind)).toEqual(["installment", "installment", "purchase"]);
  });
});

describe("quotePosition", () => {
  it("values the flows, at a few rates and at the price", () => {
    const q = quotePosition(lease(0), 1_000_000_000n, 0);
    expect(q.status).toBe("active");
    expect(q.flows).toHaveLength(13);
    expect(q.total).toBe(1_250_000_000n);
    expect(q.presentValues.map((p) => p.rate)).toEqual([0.1, 0.2, 0.4]);
    expect(q.presentValues[0]!.value).toBeGreaterThan(q.presentValues[1]!.value);
    expect(q.irr).toBeGreaterThan(0.3); // 1 000 for 1 250 within a year
    expect(q.risks).toEqual([]);
    expect(q.assumptions.join(" ")).toMatch(/purchase option/);
  });
  it("prices cheaper as a higher IRR (monotonic in the price)", () => {
    const irrs = [800n, 900n, 1_000n, 1_100n].map((p) => quotePosition(lease(0), p * 1_000_000n, 0).irr!);
    for (let i = 1; i < irrs.length; i++) expect(irrs[i]!).toBeLessThan(irrs[i - 1]!);
  });
  it("values an indexed lease at the published index, rounded up as on chain", () => {
    const t = terms({ indexed: true, installment: 100_000_001n });
    const q = quotePosition(lease(11, t), 100_000_000n, 0, config(1_003n, 0));
    expect(q.indexNow).toBe(1_003n);
    expect(q.flows.map((f) => f.amount)).toEqual([100_300_002n, 50_150_000n]);
    expect(q.risks).toEqual([]);
  });
  it("flags an indexed lease priced without the index, or with a stale one", () => {
    const t = terms({ indexed: true });
    expect(quotePosition(lease(0, t), 1n, 0).risks).toContain("index-unknown");
    expect(quotePosition(lease(0, t), 1n, 0).indexNow).toBe(1_000n);
    expect(quotePosition(lease(0, t), 1n, 20 * DAY, config(1_200n, 0)).risks).toContain("index-stale");
    expect(quotePosition(lease(0, t), 1n, 20 * DAY, config(0n, 20 * DAY)).risks).toContain("index-stale");
  });
  it("flags arrears and a declared default", () => {
    const late = quotePosition(lease(0), 1n, 31 * DAY);
    expect(late.status).toBe("arrears");
    expect(late.overdue).toBe(1);
    expect(late.risks).toContain("arrears");
    expect(quotePosition(lease(0, terms(), 40 * DAY), 1n, 41 * DAY).risks).toContain("defaulted");
  });
  it("flags a position whose flows all end soon, and one paid in another token", () => {
    expect(quotePosition(lease(11), 1n, 360 * DAY - NEAR_TERM_MS).risks).toContain("near-term");
    expect(quotePosition(lease(0), 1n, 0).risks).not.toContain("near-term");
    expect(quotePosition(lease(0, terms({ currency: { policyId: "c0".repeat(28), assetName: "" } })), 1n, 0).risks).toContain("not-ada");
  });
  it("has no flows, no PV and no IRR once fully paid without a purchase price", () => {
    const q = quotePosition(lease(12, terms({ purchasePrice: 0n })), 1_000_000n, 400 * DAY);
    expect(q.status).toBe("completed");
    expect(q.flows).toEqual([]);
    expect(q.total).toBe(0n);
    expect(q.presentValues).toEqual([]);
    expect(q.irr).toBeNull();
  });
  it("does not value a lease too long to list", () => {
    const q = quotePosition(lease(0, terms({ installments: 1_000_000_000 })), 1n, 0);
    expect(q.risks).toContain("too-long");
    expect(q.flows).toEqual([]);
    expect(q.irr).toBeNull();
  });
  it("finds no IRR when nothing is left to wait for", () => {
    // Every flow already due: no time to annualise over.
    expect(quotePosition(lease(11), 1n, 400 * DAY).irr).toBeNull();
  });
});

describe("a lease with amounts no float can hold", () => {
  // Origination only asks for positive amounts: whoever originates a lease
  // (lessor and lessee may be one person) can make it absurdly large, then list it.
  it("gives no present values rather than Infinity (which no amount can show)", () => {
    const q = quotePosition(lease(0, terms({ installment: 10n ** 400n })), 1_000_000n, 0);
    expect(q.total).toBe(12n * 10n ** 400n + 50_000_000n);
    expect(q.irr).toBeNull();
    expect(q.presentValues.every((v) => Number.isFinite(v.value))).toBe(true);
  });
});
