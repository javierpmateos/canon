import { describe, expect, it } from "vitest";

import { leaseIdOf, type LeaseDatum, type LeaseTerms } from "./canon.js";
import { annualizedIrr, remainingFlows, totalOf } from "./yield.js";

const DAY = 86_400_000;
const YEAR = 365.25 * DAY;

const terms = (over: Partial<LeaseTerms> = {}): LeaseTerms => ({
  currency: { policyId: "", assetName: "" },
  installment: 100_000_000n,
  installments: 3,
  firstDue: 30 * DAY,
  period: 30 * DAY,
  grace: DAY,
  purchasePrice: 50_000_000n,
  indexed: false,
  indexTolerance: 10 * DAY,
  terminationDelay: 10 * DAY,
  ...over,
});

const lease = (paid: number, t: LeaseTerms = terms()): LeaseDatum => ({
  leaseId: leaseIdOf({ txHash: "aa" + "00".repeat(31), outputIndex: 0 }),
  lessee: { kind: "key", hash: "1e55ee" + "00".repeat(25) },
  payout: "addr_test1vq092qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqm97pm2",
  terms: t,
  legal: { agreementHash: "a9".repeat(32), jurisdiction: "AR", assetReference: "tractor-serial-0001" },
  originIndex: 1_000n,
  paid,
  defaultDeclaredAt: null,
});

describe("remaining flows of a lessor position", () => {
  it("lists each unpaid installment at its due date, then the purchase price", () => {
    const f = remainingFlows(lease(1), 1_000n)!;
    expect(f.map((x) => [x.at / DAY, x.amount])).toEqual([
      [60, 100_000_000n],
      [90, 100_000_000n],
      [90, 50_000_000n],
    ]);
    expect(totalOf(f)).toBe(250_000_000n);
  });
  it("values an indexed lease at today's index, rounded up as on chain", () => {
    const f = remainingFlows(lease(2, terms({ indexed: true })), 1_501n)!;
    expect(f.map((x) => x.amount)).toEqual([150_100_000n, 75_050_000n]);
  });
  it("is skipped for a lease too long to list (its size is the originator's choice)", () => {
    expect(remainingFlows(lease(0, terms({ installments: 1_000_000_000 })), 1_000n)).toBeNull();
  });
  it("is only the purchase price once every installment is paid", () => {
    expect(remainingFlows(lease(3), 1_000n)!.map((x) => x.amount)).toEqual([50_000_000n]);
  });
});

describe("annualized IRR", () => {
  it("is exact for one flow a year away", () => {
    const r = annualizedIrr([{ at: YEAR, amount: 110n }], 100n, 0)!;
    expect(r).toBeCloseTo(0.1, 9);
  });
  it("is zero when the price equals the flows", () => {
    expect(annualizedIrr([{ at: YEAR, amount: 100n }], 100n, 0)!).toBeCloseTo(0, 9);
  });
  it("is negative when paying more than the flows", () => {
    expect(annualizedIrr([{ at: YEAR, amount: 90n }], 100n, 0)!).toBeCloseTo(-0.1, 9);
  });
  it("discounts the price back exactly (NPV at the rate is zero)", () => {
    const now = 5 * DAY;
    const flows = remainingFlows(lease(0), 1_000n)!;
    const price = 300_000_000n;
    const r = annualizedIrr(flows, price, now)!;
    const pv = flows.reduce((s, f) => s + Number(f.amount) / Math.pow(1 + r, (f.at - now) / YEAR), 0);
    expect(pv).toBeCloseTo(Number(price), 0);
    expect(r).toBeGreaterThan(0);
  });
  it("falls as the price rises", () => {
    const flows = remainingFlows(lease(0), 1_000n)!;
    const cheap = annualizedIrr(flows, 280_000_000n, 0)!;
    const dear = annualizedIrr(flows, 330_000_000n, 0)!;
    expect(cheap).toBeGreaterThan(dear);
  });
  it("is undefined without flows, without a price or with nothing left to wait for", () => {
    expect(annualizedIrr([], 100n, 0)).toBeNull();
    expect(annualizedIrr([{ at: YEAR, amount: 100n }], 0n, 0)).toBeNull();
    expect(annualizedIrr([{ at: 0, amount: 100n }], 90n, DAY)).toBeNull();
  });
});
