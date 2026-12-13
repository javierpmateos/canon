import { deserializeDatum, mConStr0, mOutputReference, resolveScriptHash, serializeData, type UTxO } from "@meshsdk/core";
import { buildBaseAddress, buildEnterpriseAddress, buildRewardAddress } from "@meshsdk/core-cst";
import { describe, expect, it } from "vitest";

import { CanonContract, decodeLeaseDatum, type Lease, type LeaseDatum, leaseDatumData, leaseIdOf } from "./canon.js";
import { bundledBlueprint } from "./blueprint.generated.js";
import {
  checkListingDatum,
  decodeListingDatum,
  isPayableAddress,
  type Listing,
  type ListingDatum,
  listingDatumData,
  MarketContract,
  marketFee,
  type MarketParams,
  marketDeploymentFor,
  marketValidatorCode,
} from "./market.js";
import { readFileSync } from "node:fs";

const enterprise = (kh: string) => buildEnterpriseAddress(0, kh as never).toAddress().toBech32().toString();
const base = (kh: string, sh: string) => buildBaseAddress(0, kh as never, sh as never).toAddress().toBech32().toString();
const SELLER = enterprise("5e".repeat(28));
const BUYER = enterprise("b0".repeat(28));
const TREASURY = enterprise("7e".repeat(28));
const LEASE_ID = leaseIdOf({ txHash: "aa" + "00".repeat(31), outputIndex: 0 });
const SETTINGS = { policyId: "96be413ed0970e75762624674e36e966a706c1cc9289ac9e475331d2", tokenName: "73657474696e6773" };

const datum = (over: Partial<ListingDatum> = {}): ListingDatum => ({
  seller: { kind: "key", hash: "5e".repeat(28) },
  leaseId: LEASE_ID,
  payTo: SELLER,
  currency: { policyId: "", assetName: "" },
  price: 100_000_000n,
  ...over,
});

describe("listing datum", () => {
  it("round-trips through CBOR (key and script sellers, staked payTo, a token price)", () => {
    const cases = [
      datum(),
      datum({ seller: { kind: "script", hash: "5c".repeat(28) }, payTo: base("5e".repeat(28), "57".repeat(28)) }),
      datum({ currency: { policyId: "c0".repeat(28), assetName: "55534443" }, price: 1n }),
    ];
    for (const d of cases) expect(decodeListingDatum(serializeData(listingDatumData(d)), 0)).toEqual(d);
  });

  it("follows the field order and shapes of the on-chain ListingDatum (blueprint)", () => {
    const defs = bundledBlueprint!.definitions as Record<string, { anyOf: { index: number; fields: { title: string; $ref: string }[] }[] }>;
    const [ctor] = defs["market/types/ListingDatum"]!.anyOf;
    expect(ctor!.index).toBe(0);
    expect(ctor!.fields.map((f) => [f.title, f.$ref.split("/").pop()])).toEqual([
      ["seller", "cardano~1address~1Credential"],
      ["lease_id", "ByteArray"],
      ["pay_to", "cardano~1address~1Address"],
      ["price_policy", "cardano~1assets~1PolicyId"],
      ["price_name", "cardano~1assets~1AssetName"],
      ["price", "Int"],
    ]);
    // And the encoding: Constr 0 [Constr 0 [key], bytes, Address, bytes, bytes, int].
    const j = deserializeDatum<{ constructor: number; fields: { constructor?: number; bytes?: string; int?: number }[] }>(
      serializeData(listingDatumData(datum())),
    );
    expect(Number(j.constructor)).toBe(0);
    expect(Number(j.fields[0]!.constructor)).toBe(0);
    expect(j.fields[1]!.bytes).toBe(LEASE_ID);
    expect(Number(j.fields[2]!.constructor)).toBe(0); // Address
    expect([j.fields[3]!.bytes, j.fields[4]!.bytes, Number(j.fields[5]!.int)]).toEqual(["", "", 100_000_000]);
    // The redeemers, as in types.ak: Buy = Constr 0 [], Cancel = Constr 1 [].
    const action = defs["market/types/MarketAction"]!.anyOf as unknown as { title: string; index: number }[];
    expect(action.map((a) => [a.title, a.index])).toEqual([["Buy", 0], ["Cancel", 1]]);
  });

  it("refuses to decode other shapes", () => {
    expect(() => decodeListingDatum(serializeData(mConStr0([1n])), 0)).toThrow(/Not a listing/);
    const lease: LeaseDatum = {
      leaseId: LEASE_ID,
      lessee: { kind: "key", hash: "1e".repeat(28) },
      payout: SELLER,
      terms: {
        currency: { policyId: "", assetName: "" }, installment: 1n, installments: 1, firstDue: 0, period: 1, grace: 0,
        purchasePrice: 0n, indexed: false, indexTolerance: 0, terminationDelay: 1,
      },
      legal: { agreementHash: "", jurisdiction: "AR", assetReference: "x" },
      originIndex: 1n,
      paid: 0,
      defaultDeclaredAt: null,
    };
    expect(() => decodeListingDatum(serializeData(leaseDatumData(lease)), 0)).toThrow(/Not a listing/);
  });

  it("is checked off-chain like the validator checks it", () => {
    expect(() => checkListingDatum(datum())).not.toThrow();
    expect(() => checkListingDatum(datum({ price: 0n }))).toThrow(/positive/);
    expect(() => checkListingDatum(datum({ price: -5n }))).toThrow(/positive/);
    const pointer = "addr_test1gz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer5pnz75xxcrdw5vky";
    expect(() => checkListingDatum(datum({ payTo: pointer }))).toThrow(/not a payable address/);
    expect(() => checkListingDatum(datum({ leaseId: "ab" }))).toThrow(/lease id/);
    expect(() => checkListingDatum(datum({ currency: { policyId: "c0", assetName: "" } }))).toThrow(/currency/);
  });
});

describe("payable addresses (canon/logic.ak payable)", () => {
  it("accepts base and enterprise addresses, refuses pointer, reward and junk", () => {
    expect(isPayableAddress(SELLER)).toBe(true);
    expect(isPayableAddress(base("5e".repeat(28), "57".repeat(28)))).toBe(true);
    expect(isPayableAddress("addr_test1gz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer5pnz75xxcrdw5vky")).toBe(false);
    expect(isPayableAddress(buildRewardAddress(0, "57".repeat(28) as never).toAddress().toBech32().toString())).toBe(false);
    expect(isPayableAddress("not an address")).toBe(false);
  });
});

describe("market fee (market/logic.ak fee)", () => {
  it("rounds down, as on chain", () => {
    expect(marketFee(100_000_000n, 100)).toBe(1_000_000n);
    expect(marketFee(199n, 100)).toBe(1n); // 1.99 → 1
    expect(marketFee(99n, 100)).toBe(0n); // below one unit: no fee, the seller keeps it all
    expect(marketFee(10_001n, 1)).toBe(1n);
    expect(marketFee(10_000n, 0)).toBe(0n);
    expect(marketFee(12_345n, 10_000)).toBe(12_345n);
    expect(marketFee(1n, 9_999)).toBe(0n);
  });
  it("never takes more than the price, and seller + fee = price", () => {
    for (const price of [1n, 7n, 9_999n, 10_000n, 123_456_789n])
      for (const bps of [0, 1, 99, 100, 250, 9_999, 10_000]) {
        const fee = marketFee(price, bps);
        expect(fee).toBeGreaterThanOrEqual(0n);
        expect(fee).toBeLessThanOrEqual(price);
        expect(price - fee + fee).toBe(price);
      }
  });
});

describe("market validator", () => {
  const params: MarketParams = { canonPolicy: "3d87d97c76c96664581a0e8a13b89ba76ef06091859954c906a9575b", treasury: TREASURY, feeBps: 100 };
  const hash = (p: MarketParams) => resolveScriptHash(marketValidatorCode(p), "V3");
  it("is stable for given parameters", () => {
    expect(hash(params)).toBe(hash({ ...params }));
    expect(hash(params)).toMatch(/^[0-9a-f]{56}$/);
  });
  it("changes with every parameter", () => {
    const h = hash(params);
    expect(hash({ ...params, feeBps: 101 })).not.toBe(h);
    expect(hash({ ...params, treasury: BUYER })).not.toBe(h);
    expect(hash({ ...params, canonPolicy: "00".repeat(28) })).not.toBe(h);
  });
  it("refuses parameters no market could work with", () => {
    expect(() => marketValidatorCode({ ...params, feeBps: 10_001 })).toThrow(/feeBps/);
    expect(() => marketValidatorCode({ ...params, feeBps: 1.5 })).toThrow(/feeBps/);
    expect(() => marketValidatorCode({ ...params, canonPolicy: "ab" })).toThrow(/canonPolicy/);
    expect(() =>
      marketValidatorCode({ ...params, treasury: "addr_test1gz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer5pnz75xxcrdw5vky" }),
    ).toThrow(/treasury/);
  });
});

// ------------------------------------------------------------------ transactions, offline

type Part = {
  kind: string;
  label?: string;
  until?: number;
  utxo?: { txHash: string; outputIndex: number; address: string };
  credential?: { value: string };
  output?: {
    address: string;
    amount: { coin?: string; multiasset?: Record<string, Record<string, string>> };
    plutus_data?: { value: { hex: string } };
  };
  witness?: { redeemer?: { data: { hex: string } } };
};

describe("MarketContract transactions (parts handed to the builder)", () => {
  const canon = new CanonContract({ provider: {} as never, network: "preprod" as never, wallet: {} as never, settings: SETTINGS as never });
  const utxosAt: Record<string, UTxO[]> = {};
  const provider = { fetchAddressUTxOs: async (a: string) => utxosAt[a] ?? [] };
  (canon as unknown as { input: { provider: unknown } }).input.provider = provider;
  const market = new MarketContract({
    provider: provider as never,
    network: "preprod" as never,
    wallet: {} as never,
    canon,
    params: { canonPolicy: canon.policyId, treasury: TREASURY, feeBps: 100 },
  });
  const lessorUnit = canon.lessorUnit(LEASE_ID);
  const walletToken = { txHash: "e1".repeat(32), outputIndex: 0, address: SELLER, value: { lovelace: 2_000_000n, [lessorUnit]: 1n } };
  let payerAddress = SELLER;
  const builder = (market as unknown as { builder: Record<string, unknown> }).builder;
  builder.build = async (p: unknown) => JSON.parse(JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  builder.readPayer = async () => ({ changeAddress: payerAddress, utxos: [walletToken] });
  builder.chain = async () => ({ params: { coinsPerUtxoSize: 4_310 } });

  const leaseDatum: LeaseDatum = {
    leaseId: LEASE_ID,
    lessee: { kind: "key", hash: "1e".repeat(28) },
    payout: SELLER,
    terms: {
      currency: { policyId: "", assetName: "" }, installment: 20_000_000n, installments: 3, firstDue: 0, period: 1_000,
      grace: 0, purchasePrice: 0n, indexed: false, indexTolerance: 0, terminationDelay: 1,
      prepayWindow: null, lateFee: 0n, optionWindow: null,
    },
    legal: { agreementHash: "", jurisdiction: "AR", assetReference: "x" },
    originIndex: 1n,
    paid: 1,
    defaultDeclaredAt: null,
  };
  const lease: Lease = {
    utxo: {
      input: { txHash: "1a".repeat(32), outputIndex: 0 },
      output: {
        address: canon.address,
        amount: [{ unit: "lovelace", quantity: "5000000" }, { unit: canon.stateUnit(LEASE_ID), quantity: "1" }],
        plutusData: serializeData(leaseDatumData(leaseDatum)),
      },
    },
    datum: leaseDatum,
  };
  const listingUtxo = (d: ListingDatum, amount = [{ unit: "lovelace", quantity: "1500000" }, { unit: lessorUnit, quantity: "1" }], i = 0): UTxO => ({
    input: { txHash: "1b".repeat(32), outputIndex: i },
    output: { address: market.address, amount, plutusData: serializeData(listingDatumData(d)) },
  });
  const listing: Listing = { utxo: listingUtxo(datum()), datum: datum() };
  utxosAt[canon.address] = [lease.utxo];
  const TAG = serializeData(mOutputReference("1b".repeat(32), 0));

  it("lists: the lessor token to the market, inline listing datum, minimum ada left to the builder", async () => {
    payerAddress = SELLER;
    const parts = (await market.list({ leaseId: LEASE_ID, price: 100_000_000n })) as unknown as Part[];
    const out = parts.find((p) => p.label === "listing")!;
    expect(out.output!.address).toBe(market.address);
    expect(market.address.startsWith("addr_test1w")).toBe(true); // enterprise: no stake credential
    expect(out.output!.amount.coin).toBeUndefined();
    expect(out.output!.amount.multiasset).toEqual({ [canon.policyId]: { ["00" + LEASE_ID]: "1" } });
    expect(decodeListingDatum(out.output!.plutus_data!.value.hex, 0)).toEqual(datum());
    expect(parts.find((p) => p.kind === "spend")!.utxo!.txHash).toBe("e1".repeat(32));
  });

  it("refuses to list a non-positive price, an unpayable payTo, a closed lease or a token the wallet lacks", async () => {
    await expect(market.list({ leaseId: LEASE_ID, price: 0n })).rejects.toThrow(/positive/);
    await expect(market.list({ leaseId: LEASE_ID, price: 1n, payTo: "addr_test1gz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer5pnz75xxcrdw5vky" })).rejects.toThrow(/payable/);
    const other = leaseIdOf({ txHash: "bb".repeat(32), outputIndex: 0 });
    await expect(market.list({ leaseId: other, price: 1n })).rejects.toThrow(/not open/);
    utxosAt[canon.address] = [lease.utxo, { ...lease.utxo, output: { ...lease.utxo.output, plutusData: serializeData(leaseDatumData({ ...leaseDatum, leaseId: other })), amount: [{ unit: "lovelace", quantity: "5000000" }, { unit: canon.stateUnit(other), quantity: "1" }] } }];
    await expect(market.list({ leaseId: other, price: 1n })).rejects.toThrow(/does not hold the lessor token/);
    utxosAt[canon.address] = [lease.utxo];
  });

  it("buys: Buy on the listing, seller net and treasury fee tagged with the listing, token to the buyer, SetPayout continuing output", async () => {
    payerAddress = BUYER;
    const parts = (await market.buy(listing, { now: 1_000_000 })) as unknown as Part[];
    const by = (l: string) => parts.filter((p) => p.label === l);
    // The listing, with Buy.
    const [spendListing] = by("listing");
    expect(spendListing!.kind).toBe("spend");
    expect(spendListing!.witness!.redeemer!.data.hex).toBe("d87980");
    // Seller and treasury, both tagged with the listing's output reference.
    const [seller] = by("seller: price net of fee");
    // Price net of the fee, plus the 1.5 ada the seller locked with the token.
    expect(seller!.output).toMatchObject({ address: SELLER, amount: { coin: "100500000" }, plutus_data: { value: { hex: TAG } } });
    const [treasury] = by("treasury: fee");
    expect(treasury!.output!.address).toBe(TREASURY);
    expect(BigInt(treasury!.output!.amount.coin!)).toBeGreaterThanOrEqual(1_000_000n); // raised to the min-ada of a tagged output
    expect(treasury!.output!.plutus_data!.value.hex).toBe(TAG);
    // The token to the buyer.
    const [token] = by("lessor token (buyer)");
    expect(token!.output).toMatchObject({ address: BUYER, amount: { multiasset: { [canon.policyId]: { ["00" + LEASE_ID]: "1" } } } });
    // The lease: spent with SetPayout(buyer) and continued with only the payout changed.
    const leaseParts = by("lease");
    const spentLease = leaseParts.find((p) => p.kind === "spend")!;
    expect(spentLease.utxo!.txHash).toBe("1a".repeat(32));
    expect(spentLease.witness!.redeemer!.data.hex.startsWith("d87e9f")).toBe(true); // Constr 5 = SetPayout
    const continuing = leaseParts.find((p) => p.kind === "output")!;
    expect(continuing.output!.address).toBe(canon.address);
    expect(continuing.output!.amount).toEqual({ coin: "5000000", multiasset: { [canon.policyId]: { ["01" + LEASE_ID]: "1" } } });
    expect(decodeLeaseDatum(continuing.output!.plutus_data!.value.hex, 0)).toEqual({ ...leaseDatum, payout: BUYER });
    // A short validity: the buy expires if it does not land soon.
    expect(parts.find((p) => p.kind === "validity")!.until).toBe(1_000_000 + 180_000);
  });

  it("buys with no fee output when the fee rounds to zero, and pays a token price in that token", async () => {
    payerAddress = BUYER;
    const usd = { policyId: "c0".repeat(28), assetName: "55534443" };
    const d = datum({ currency: usd, price: 99n });
    const parts = (await market.buy({ utxo: listingUtxo(d), datum: d }, { now: 0 })) as unknown as Part[];
    expect(parts.some((p) => p.label === "treasury: fee")).toBe(false);
    const seller = parts.find((p) => p.label === "seller: price net of fee")!;
    expect(seller.output!.amount.multiasset).toEqual({ [usd.policyId]: { [usd.assetName]: "99" } });
    expect(seller.output!.amount.coin).toBe("1500000"); // the ada the seller locked with the token comes back
  });

  it("pays the whole price to a listing whose payTo is the treasury, with no separate fee output (Buy rules 5-6)", async () => {
    payerAddress = BUYER;
    const d = datum({ payTo: TREASURY });
    const parts = (await market.buy({ utxo: listingUtxo(d), datum: d }, { now: 0 })) as unknown as Part[];
    expect(parts.some((p) => p.label === "treasury: fee")).toBe(false);
    expect(parts.find((p) => p.label === "seller: price net of fee")!.output).toMatchObject({
      address: TREASURY,
      amount: { coin: "101500000" },
      plutus_data: { value: { hex: TAG } },
    });
  });

  it("mints and burns nothing: a Buy never closes the lease alongside (Buy rule 4)", async () => {
    payerAddress = BUYER;
    const parts = (await market.buy(listing, { now: 0 })) as unknown as Part[];
    expect(parts.some((p) => p.kind === "mint")).toBe(false);
  });

  it("refuses a price in a Canon token, when listing and in listings()", async () => {
    payerAddress = SELLER;
    const canonCcy = { policyId: canon.policyId, assetName: "00" + LEASE_ID };
    await expect(market.list({ leaseId: LEASE_ID, price: 1n, currency: canonCcy })).rejects.toThrow(/Canon token/);
    utxosAt[market.address] = [listingUtxo(datum({ currency: canonCcy }))];
    expect(await market.listings()).toEqual([]);
  });

  it("references the lease instead of spending it when the payout is already the buyer's, or when asked", async () => {
    payerAddress = BUYER;
    for (const run of [() => market.buy(listing, { now: 0, payout: SELLER }), () => market.buy(listing, { now: 0, setPayout: false })]) {
      const parts = (await run()) as unknown as Part[];
      const leaseParts = parts.filter((p) => p.label === "lease");
      expect(leaseParts.map((p) => p.kind)).toEqual(["referenceInput"]);
    }
  });

  it("refuses to buy a malformed listing, the listing of a closed lease, or into an unpayable payout", async () => {
    payerAddress = BUYER;
    const extra = listingUtxo(datum(), [{ unit: "lovelace", quantity: "1500000" }, { unit: lessorUnit, quantity: "1" }, { unit: "c0".repeat(28), quantity: "5" }]);
    await expect(market.buy({ utxo: extra, datum: datum() }, { now: 0 })).rejects.toThrow(/well-formed/);
    utxosAt[canon.address] = [];
    await expect(market.buy(listing, { now: 0 })).rejects.toThrow(/closed/);
    utxosAt[canon.address] = [lease.utxo];
    await expect(market.buy(listing, { now: 0, payout: "addr_test1gz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer5pnz75xxcrdw5vky" })).rejects.toThrow(/payable/);
  });

  it("builds a buy from the datum on chain, not from the listing object it is handed", async () => {
    payerAddress = BUYER;
    // A stale or tampered `datum` beside the real UTxO (the chain says 100 ada to SELLER).
    const parts = (await market.buy({ utxo: listing.utxo, datum: datum({ price: 1_000_000_000n }) }, { now: 0 })) as unknown as Part[];
    const seller = parts.find((p) => p.label === "seller: price net of fee")!;
    expect(seller.output).toMatchObject({ address: SELLER, amount: { coin: "100500000" } });
    expect(BigInt(parts.find((p) => p.label === "treasury: fee")!.output!.amount.coin!)).toBeLessThan(10_000_000n); // 1 ada (raised to min-ada), not 1% of the tampered price
  });

  it("cancels: Cancel on the listing, the seller's key required, the token back to the seller", async () => {
    payerAddress = SELLER;
    const parts = (await market.cancel(listing)) as unknown as Part[];
    expect(parts.find((p) => p.label === "listing")!.witness!.redeemer!.data.hex).toBe("d87a80");
    expect(parts.find((p) => p.kind === "guard")!.credential!.value).toBe("5e".repeat(28));
    expect(parts.find((p) => p.label === "lessor token")!.output!.address).toBe(SELLER);
    payerAddress = BUYER;
    await expect(market.cancel(listing)).rejects.toThrow(/Only the seller/);
    await expect(market.cancel({ ...listing, datum: datum({ seller: { kind: "script", hash: "5c".repeat(28) } }) })).rejects.toThrow(/script seller/);
  });

  it("lists only well-formed listings that hold exactly their lessor token", async () => {
    const otherToken = canon.lessorUnit(leaseIdOf({ txHash: "cc".repeat(32), outputIndex: 0 }));
    const good = listingUtxo(datum(), undefined, 0);
    const bad = [
      listingUtxo(datum(), [{ unit: "lovelace", quantity: "1500000" }], 1), // no token
      listingUtxo(datum(), [{ unit: "lovelace", quantity: "1500000" }, { unit: lessorUnit, quantity: "2" }], 2), // two
      listingUtxo(datum(), [{ unit: "lovelace", quantity: "1500000" }, { unit: otherToken, quantity: "1" }], 3), // another lease's token
      listingUtxo(datum(), [{ unit: "lovelace", quantity: "1500000" }, { unit: lessorUnit, quantity: "1" }, { unit: otherToken, quantity: "1" }], 4),
      listingUtxo(datum({ price: 0n }), undefined, 5), // unbuyable price
      { ...good, input: { txHash: "1b".repeat(32), outputIndex: 6 }, output: { ...good.output, plutusData: serializeData(mConStr0([1n])) } },
      { ...good, input: { txHash: "1b".repeat(32), outputIndex: 7 }, output: { ...good.output, plutusData: undefined } },
    ];
    utxosAt[market.address] = [good, ...bad];
    const found = await market.listings();
    expect(found.map((l) => l.utxo.input.outputIndex)).toEqual([0]);
    expect(found[0]!.datum).toEqual(datum());
  });

  it("refuses a market whose canonPolicy is not the Canon contract's", () => {
    expect(
      () => new MarketContract({ provider: provider as never, network: "preprod" as never, wallet: {} as never, canon, params: { canonPolicy: "00".repeat(28), treasury: TREASURY, feeBps: 100 } }),
    ).toThrow(/canonPolicy/);
  });
});

describe("market deployment (deployments/preprod.json)", () => {
  const dep = JSON.parse(readFileSync(new URL("../../deployments/preprod.json", import.meta.url), "utf-8"));
  it("is the deterministic market of the deployed Canon: committed block = recomputed block", () => {
    const { listings: _l, ...computed } = marketDeploymentFor(dep);
    const { listings: _c, ...committed } = dep.market;
    expect(computed).toEqual(committed);
  });
  it("pays its fee to the enterprise address of the Settings owner key, 100 bps", () => {
    const m = marketDeploymentFor(dep);
    expect(m.params.treasury).toBe(enterprise(dep.settings.authKeyHash));
    expect(m.params.feeBps).toBe(100);
    expect(m.params.canonPolicy).toBe(dep.canon.policyId);
    expect(m.scriptAddress.startsWith("addr_test1w")).toBe(true);
  });
  it("refuses a deployment whose Canon policy the bundled validator does not give", () => {
    expect(() => marketDeploymentFor({ ...dep, canon: { policyId: "00".repeat(28) } })).toThrow(/rebuild or redeploy/);
  });
});
