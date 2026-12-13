import { MeshTxBuilder, serializeData, type UTxO } from "@meshsdk/core";
import { buildEnterpriseAddress, buildRewardAddress } from "@meshsdk/core-cst";
import { describe, expect, it } from "vitest";

import {
  decodeLeaseDatum,
  dueAt,
  indexedAmount,
  type LeaseDatum,
  leaseDatumData,
  leaseIdOf,
  leaseStatus,
  payableFrom,
  type LeaseTerms,
  lessorName,
  stateName,
  indexGate,
  lateAfter,
  optionLapsesAt,
  CanonContract,
  checkLessorSale,
  type Lease,
} from "./canon.js";
import { canonSettingsData, decodeCanonSettings, withIndex } from "./canon-settings.js";

// Off-chain mirrors of on-chain rules. Each value here is cross-checked with
// the same case in on-chain/validators/canon.test.ak.

const terms = (indexed: boolean): LeaseTerms => ({
  currency: { policyId: "", assetName: "" },
  installment: 100_000_000n,
  installments: 3,
  firstDue: 1_000,
  period: 1_000,
  grace: 500,
  purchasePrice: 50_000_000n,
  indexed,
  indexTolerance: 10_000,
  terminationDelay: 2_000,
  prepayWindow: null,
  lateFee: 0n,
  optionWindow: null,
});

const datum = (paid: number, declared: number | null = null): LeaseDatum => ({
  leaseId: leaseIdOf({ txHash: "aa" + "00".repeat(31), outputIndex: 0 }),
  lessee: { kind: "key", hash: "1e55ee" + "00".repeat(25) },
  payout: "addr_test1vq092qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqm97pm2",
  terms: terms(false),
  legal: { agreementHash: "a9".repeat(32), jurisdiction: "AR", assetReference: "tractor-serial-0001" },
  originIndex: 1_000n,
  paid,
  defaultDeclaredAt: declared,
});

describe("lease id", () => {
  it("matches the on-chain derivation (lease_id_known_vector)", () => {
    expect(leaseIdOf({ txHash: "aa" + "00".repeat(31), outputIndex: 1 })).toBe(
      "24d5dc50f1be2d6492ef017bdb8a77ff8451b521c3d49f11e9359f85",
    );
  });
  it("prefixes the two token names", () => {
    const id = "11".repeat(28);
    expect(lessorName(id)).toBe("00" + id);
    expect(stateName(id)).toBe("01" + id);
  });
});

describe("indexation", () => {
  it("rounds up for the lessor, as on chain", () => {
    expect(indexedAmount(100_000_001n, terms(true), 1_000n, 1_003n)).toBe(100_300_002n);
    expect(indexedAmount(100_000_000n, terms(true), 1_000n, 1_003n)).toBe(100_300_000n);
    expect(indexedAmount(100_000_001n, terms(false), 1_000n, 1_003n)).toBe(100_000_001n);
  });
});

describe("datum encoding", () => {
  it("round-trips through CBOR", () => {
    const staked = { ...datum(1), payout: "addr_test1qq092qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqr5rmcqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq4kz6sk" };
    const windowed = { ...datum(1), terms: { ...terms(true), prepayWindow: 300 } };
    const feeAndOption = { ...datum(3), terms: { ...terms(false), lateFee: 10_000_000n, optionWindow: 1_000 } };
    for (const d of [datum(0), datum(2, 1_600), staked, windowed, feeAndOption]) {
      const cbor = serializeData(leaseDatumData(d));
      expect(decodeLeaseDatum(cbor, 0)).toEqual(d);
    }
  });
  it("encodes Canon settings in the Settings shape Constr(0, [_])", () => {
    const config = { originationsPaused: true, index: 1_234n, indexObservedAt: 99, indexPreviousObservedAt: 42 };
    const cbor = serializeData({ alternative: 0, fields: [canonSettingsData(config), { alternative: 1, fields: [] }, { alternative: 1, fields: [] }] });
    expect(decodeCanonSettings(cbor).state).toEqual({ config, pending: null });
  });
});

describe("status", () => {
  it("follows the schedule, payments and time", () => {
    expect(dueAt(terms(false), 3)).toBe(3_000);
    expect(leaseStatus(datum(0), 1_000).status).toBe("active"); // due today is not arrears
    // Default needs now > due (1_000) + grace (500), at a slot start (whole second).
    expect(leaseStatus(datum(0), 1_001)).toMatchObject({ status: "arrears", overdue: 1, defaultableFrom: 2_000 });
    expect(leaseStatus(datum(0), 2_500).overdue).toBe(2);
    // Termination needs now > declared (1_600) + delay (2_000): first slot 4_000.
    expect(leaseStatus(datum(1, 1_600), 3_000)).toMatchObject({ status: "defaulted", terminableFrom: 4_000 });
    expect(leaseStatus(datum(3), 9_000).status).toBe("completed");
  });
  it("opens payments at due - window with a prepayment window (mirrors canon_prepay.test.ak)", () => {
    expect(leaseStatus(datum(0), 0).payableFrom).toBeNull(); // no window: any time
    const w = (paid: number, win: number) => ({ ...datum(paid), terms: { ...terms(false), prepayWindow: win } });
    expect(payableFrom(w(0, 300).terms, 1)).toBe(700);
    expect(payableFrom(w(1, 300).terms, 2)).toBe(1_700);
    expect(payableFrom(w(0, 0).terms, 1)).toBe(1_000);
    // Rounded up to the first slot start the lower bound can take.
    expect(leaseStatus(w(0, 300), 0).payableFrom).toBe(1_000);
    expect(leaseStatus(w(0, 0), 0).payableFrom).toBe(1_000);
  });
  it("owes the late fee after the grace, judged at the upper bound (mirrors canon_terms.test.ak)", () => {
    const fee = { ...terms(false), lateFee: 10_000_000n };
    expect(lateAfter(terms(false), 1)).toBeNull(); // no fee in the terms
    expect(lateAfter(fee, 1)).toBe(1_500); // due 1_000 + grace 500: late strictly after
    expect(lateAfter(fee, 2)).toBe(2_500);
    expect(leaseStatus({ ...datum(1), terms: fee }, 0).lateAfter).toBe(2_500);
  });
  it("lets the lessor close a fully paid lease once the option lapses", () => {
    const opt = { ...terms(false), optionWindow: 1_000 };
    expect(optionLapsesAt(terms(false))).toBeNull();
    expect(optionLapsesAt(opt)).toBe(4_000); // last due 3_000 + 1_000: strictly after
    expect(leaseStatus({ ...datum(3), terms: opt }, 0).expirableFrom).toBe(5_000); // first slot after 4_000
    expect(leaseStatus(datum(3), 0).expirableFrom).toBeNull();
    expect(leaseStatus({ ...datum(2), terms: opt }, 0).expirableFrom).toBeNull(); // not fully paid
  });
  it("counts overdue installments by formula, matching the schedule at every edge", () => {
    for (let now = 0; now <= 4_500; now += 250)
      for (let paid = 0; paid <= 3; paid++) {
        let loop = 0;
        for (let k = paid + 1; k <= 3 && dueAt(terms(false), k) < now; k++) loop++;
        if (paid < 3) expect(leaseStatus(datum(paid), now).overdue).toBe(loop);
      }
  });
  it("stays instant on a lease with a billion installments (its size is the originator's choice)", () => {
    const huge = { ...datum(0), terms: { ...terms(false), installments: 1_000_000_000, period: 1 } };
    const t0 = Date.now();
    expect(leaseStatus(huge, 1_000_000_000).overdue).toBe(999_999_000);
    expect(Date.now() - t0).toBeLessThan(50);
  });
});

describe("index liveness gate (mirrors the Aiken boundary tests)", () => {
  const cfg = (previous: number, observed: number) => ({
    originationsPaused: false,
    index: 1_000n,
    indexObservedAt: observed,
    indexPreviousObservedAt: previous,
  });
  it("after an outage, opens one recovery grace after the new observation", () => {
    // tolerance 10_000 → grace 5_000; gap 20_000 > tolerance.
    expect(indexGate(cfg(0, 20_000), 10_000)).toEqual({ from: 25_000, until: 30_000 });
  });
  it("after a regular update, the previous observation already covers the grace", () => {
    expect(indexGate(cfg(12_000, 20_000), 10_000)).toEqual({ from: 17_000, until: 30_000 });
  });
  it("a gap one above the tolerance counts as an outage", () => {
    expect(indexGate(cfg(9_999, 20_000), 10_000)?.from).toBe(25_000);
  });
  it("a zero index closes default actions", () => {
    expect(indexGate({ ...cfg(0, 1), index: 0n }, 10_000)).toBeNull();
  });
  it("a regular update keeps the previous observation", () => {
    expect(withIndex(cfg(5_000, 12_000), 1_100n, 20_000).indexPreviousObservedAt).toBe(12_000);
  });
  it("recovering from a zero index waits the full grace (fail-closed)", () => {
    // Payments were closed while the zero index was in force: the gap is
    // invisible to rule B, so the publication restarts the history.
    const fixed = withIndex({ ...cfg(5_000, 10_000), index: 0n }, 1_000n, 20_000);
    expect(fixed.indexPreviousObservedAt).toBe(20_000);
    expect(indexGate(fixed, 10_000)?.from).toBe(25_000);
  });
});

// ------------------------------------------------------------------ late fee: the paying window

describe("pay: the late fee follows the window's upper bound", () => {
  // Offline: only the parts handed to the builder are inspected.
  const canon = new CanonContract({
    provider: {} as never,
    network: "preprod" as never,
    wallet: {} as never,
    settings: { policyId: "96be413ed0970e75762624674e36e966a706c1cc9289ac9e475331d2", tokenName: "73657474696e6773" } as never,
  });
  (canon as unknown as { builder: { build: (p: unknown[]) => Promise<unknown> } }).builder.build = async (p) => p;
  const day = 86_400_000;
  const fee = { ...terms(false), firstDue: 1_765_000_000_000, period: 30 * day, grace: 5 * day, lateFee: 10_000_000n };
  const lease: Lease = {
    utxo: { input: { txHash: "ab".repeat(32), outputIndex: 0 }, output: { address: canon.address, amount: [{ unit: "lovelace", quantity: "5000000" }] } },
    datum: { ...datum(0), payout: canon.address, terms: fee },
  };
  const graceEnds = lateAfter(fee, 1)!;
  const paid = async (now: number) => {
    const parts = (await canon.pay(lease, now)) as unknown as { kind: string; label?: string; until?: number; output?: { amount: { coin: string } } }[];
    return {
      amount: BigInt(parts.find((p) => p.label === "payment")!.output!.amount.coin),
      until: parts.find((p) => p.kind === "validity")!.until!,
    };
  };

  it("an on-time payment in the last minute of the grace owes no fee", async () => {
    const p = await paid(graceEnds - 30_000);
    expect(p.until).toBeLessThanOrEqual(graceEnds);
    expect(p.amount).toBe(100_000_000n);
  });
  it("an on-time payment earlier in the grace owes no fee", async () => {
    expect((await paid(graceEnds - 2 * 60_000)).amount).toBe(100_000_000n);
  });
  it("a late payment owes the fee", async () => {
    expect((await paid(graceEnds + 10_000)).amount).toBe(110_000_000n);
  });
});

// ------------------------------------------------------------------ lessor-position sale: the seller's check

describe("checkLessorSale: what the seller co-signs", () => {
  const addr = (kh: string) => buildEnterpriseAddress(0, kh as never).toAddress().toBech32().toString();
  const seller = addr("5e".repeat(28));
  const buyer = addr("b0".repeat(28));
  const sellerStake = buildRewardAddress(0, ("5e".repeat(28)) as never).toAddress().toBech32().toString();
  const unit = "c9".repeat(28) + "00" + "11".repeat(28);
  const utxo = (h: string, address: string, amount: { unit: string; quantity: string }[]): UTxO => ({
    input: { txHash: h.repeat(32), outputIndex: 0 },
    output: { address, amount },
  });
  const tokenUtxo = utxo("a1", seller, [{ unit: "lovelace", quantity: "3000000" }, { unit, quantity: "1" }]);
  const savings = utxo("a2", seller, [{ unit: "lovelace", quantity: "900000000" }]);
  const buyerFunds = utxo("b1", buyer, [{ unit: "lovelace", quantity: "500000000" }]);
  const sale = { sellerUtxos: [tokenUtxo, savings], sellerAddress: seller, lessorUnit: unit, price: 200_000_000n };
  const price = 200_000_000n;

  // A buyer-built sale; `tamper` lets a dishonest buyer change it.
  const build = (tamper: (b: MeshTxBuilder) => void = () => {}, toSeller = 3_000_000n + price) => {
    const b = new MeshTxBuilder();
    for (const u of [tokenUtxo, buyerFunds]) b.txIn(u.input.txHash, 0, u.output.amount, u.output.address);
    b.txOut(seller, [{ unit: "lovelace", quantity: String(toSeller) }]);
    b.txOut(buyer, [{ unit: "lovelace", quantity: "2000000" }, { unit, quantity: "1" }]);
    tamper(b);
    return b.changeAddress(buyer).completeSync();
  };

  it("accepts the sale buyLessorPosition builds", () => {
    expect(() => checkLessorSale(build(), sale)).not.toThrow();
  });
  it("refuses a sale that also spends another UTxO of the seller's", () => {
    const tx = build((b) => b.txIn(savings.input.txHash, 0, savings.output.amount, seller));
    expect(() => checkLessorSale(tx, sale)).toThrow(/spends 2/);
  });
  it("refuses a seller UTxO as collateral (lost if the buyer makes a script fail)", () => {
    const tx = build((b) => b.txInCollateral(savings.input.txHash, 0, savings.output.amount, seller));
    expect(() => checkLessorSale(tx, sale)).toThrow(/collateral/);
  });
  it("refuses a withdrawal from the seller's rewards", () => {
    const tx = build((b) => b.withdrawal(sellerStake, "5000000"));
    expect(() => checkLessorSale(tx, sale)).toThrow(/withdrawals/);
  });
  it("refuses a price short by one lovelace", () => {
    expect(() => checkLessorSale(build(undefined, 3_000_000n + price - 1n), sale)).toThrow(/would receive/);
  });
});
