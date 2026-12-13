import {
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  type IFetcher,
  type Protocol,
  type UTxO,
} from "@meshsdk/common";
import { CachedFetcher } from "@meshsdk/common";
import { deserializeAddress, guard, MeshWallet, mOutputReference, output, spend, TxBuilder } from "@meshsdk/core";
import {
  buildEnterpriseAddress,
  deserializeTx,
  fromTxUnspentOutput,
  OfflineEvaluatorScalus,
  resolveTxHash,
  TransactionInput,
  TransactionUnspentOutput,
} from "@meshsdk/core-cst";
import { beforeAll, describe, expect, it } from "vitest";

import { CanonContract, type Lease, type LeaseTerms } from "./canon.js";
import { initialConfig, launchCanonSettings } from "./canon-settings.js";
import { hasBundledBlueprint } from "./contract.js";
import { type Listing, MarketCancel, MarketContract, marketFee } from "./market.js";
import { settingsRefFor } from "./settings.js";

// Canon Market against the REAL compiled validators (market and canon, from
// the bundled blueprint), offline: transactions are built with Mesh's
// TxBuilder, which runs every script through the local Scalus evaluator, on
// a small in-memory ledger. No node, no network. Signatures are not checked
// (the scripts see the required signers), validity intervals are not judged
// against a clock: what is under test is what the validators accept.

class MemoryLedger implements IFetcher {
  private utxos = new Map<string, { utxo: UTxO; spent: boolean }>();
  private n = 0;
  readonly evaluator = new OfflineEvaluatorScalus(this as never, "preprod");

  fund(address: string, lovelace: bigint[]) {
    const h = (++this.n).toString(16).padStart(64, "f");
    lovelace.forEach((q, i) =>
      this.utxos.set(`${h}#${i}`, {
        spent: false,
        utxo: { input: { txHash: h, outputIndex: i }, output: { address, amount: [{ unit: "lovelace", quantity: String(q) }] } },
      }),
    );
  }
  async fetchAddressUTxOs(address: string, asset?: string) {
    return [...this.utxos.values()]
      .filter((e) => !e.spent && e.utxo.output.address === address)
      .filter((e) => !asset || e.utxo.output.amount.some((a) => a.unit === asset))
      .map((e) => e.utxo);
  }
  async fetchUTxOs(hash: string, index?: number) {
    return [...this.utxos.values()]
      .filter((e) => e.utxo.input.txHash === hash && (index === undefined || e.utxo.input.outputIndex === index))
      .map((e) => e.utxo);
  }
  async fetchProtocolParameters(): Promise<Protocol> {
    return DEFAULT_PROTOCOL_PARAMETERS;
  }
  async fetchCostModels() {
    return [DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST];
  }
  async evaluateTx(tx: string, more?: UTxO[]) {
    return this.evaluator.evaluateTx(tx, more);
  }
  /** Applies a transaction, re-running its scripts as a node would. */
  async submitTx(txHex: string): Promise<string> {
    const tx = deserializeTx(txHex);
    const body = tx.body();
    const hash = resolveTxHash(txHex);
    for (const i of body.inputs().values()) {
      const e = this.utxos.get(`${i.transactionId()}#${Number(i.index())}`);
      if (!e || e.spent) throw new Error(`BadInputsUTxO ${i.transactionId()}#${i.index()}`);
    }
    if (tx.witnessSet().redeemers()?.values().length) await this.evaluateTx(txHex);
    for (const i of body.inputs().values()) this.utxos.get(`${i.transactionId()}#${Number(i.index())}`)!.spent = true;
    body.outputs().forEach((out, idx) => {
      const utxo = fromTxUnspentOutput(new TransactionUnspentOutput(new TransactionInput(hash as never, BigInt(idx)), out));
      this.utxos.set(`${hash}#${idx}`, { spent: false, utxo });
    });
    CachedFetcher.wrap(this as never).clearVolatile();
    return hash;
  }
  // Unused by these flows.
  fetchAccountInfo = () => Promise.reject(new Error("n/a"));
  fetchAddressTxs = () => Promise.reject(new Error("n/a"));
  fetchAssetAddresses = () => Promise.reject(new Error("n/a"));
  fetchAssetMetadata = () => Promise.reject(new Error("n/a"));
  fetchBlockInfo = () => Promise.reject(new Error("n/a"));
  fetchCollectionAssets = () => Promise.reject(new Error("n/a"));
  fetchTxInfo = () => Promise.reject(new Error("n/a"));
  fetchGovernanceProposal = () => Promise.reject(new Error("n/a"));
}

const ADA = 1_000_000n;
const DAY = 86_400_000;
const NETWORK = "preprod" as const;
const WORDS = {
  lessor: "legal winner thank year wave sausage worth useful legal winner thank yellow",
  lessee: "letter advice cage absurd amount doctor acoustic avoid letter advice cage above",
  buyer: "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong",
};
const TREASURY = buildEnterpriseAddress(0, "7e".repeat(28) as never).toAddress().toBech32().toString();

const lovelaceOf = (u: UTxO) => BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
const has = (u: UTxO, unit: string) => u.output.amount.some((a) => a.unit === unit && a.quantity === "1");

(hasBundledBlueprint() ? describe : describe.skip)("Canon Market on the real validators (offline evaluation)", () => {
  const chain = new MemoryLedger();
  type Party = { w: MeshWallet; address: string; pkh: string; canon: CanonContract; market: MarketContract };
  const parties = {} as Record<keyof typeof WORDS, Party>;
  let leaseId = "";
  let secondLeaseId = "";
  const now = Date.now();
  const submit = (b: { tx: string }) => chain.submitTx(b.tx);
  /** How a build reports that the market validator rejected the transaction. */
  const marketRejects = () => new RegExp(`script evaluation failed[\\s\\S]*${parties.buyer.market.scriptHash}`);
  const lease = async () => (await parties.lessee.canon.lease(leaseId)) as Lease;

  beforeAll(async () => {
    const ws = {} as Record<keyof typeof WORDS, { w: MeshWallet; address: string; pkh: string }>;
    for (const [name, words] of Object.entries(WORDS) as [keyof typeof WORDS, string][]) {
      const w = new MeshWallet({ networkId: 0, fetcher: chain, submitter: chain, key: { type: "mnemonic", words: words.split(" ") } });
      await w.init();
      const address = await w.getChangeAddress();
      chain.fund(address, [10_000n * ADA, 500n * ADA, 50n * ADA]);
      ws[name] = { w, address, pkh: deserializeAddress(address).pubKeyHash };
    }
    const launched = await launchCanonSettings({
      provider: chain as never,
      wallet: ws.lessor.w as never,
      network: NETWORK,
      config: initialConfig(1_000n, now),
    });
    await submit(launched.built);
    const settings = settingsRefFor(launched.deployment, 0);
    for (const name of Object.keys(ws) as (keyof typeof WORDS)[]) {
      const canon = new CanonContract({ provider: chain as never, network: NETWORK, wallet: ws[name].w as never, settings });
      const market = new MarketContract({
        provider: chain as never,
        network: NETWORK,
        wallet: ws[name].w as never,
        canon,
        params: { canonPolicy: canon.policyId, treasury: TREASURY, feeBps: 100 },
      });
      parties[name] = { ...ws[name], canon, market };
    }
    const terms: LeaseTerms = {
      currency: { policyId: "", assetName: "" },
      installment: 20n * ADA,
      installments: 3,
      firstDue: now + 30 * DAY,
      period: 30 * DAY,
      grace: 5 * DAY,
      purchasePrice: 10n * ADA,
      indexed: true,
      indexTolerance: 30 * DAY,
      terminationDelay: 30 * DAY,
      prepayWindow: null,
      lateFee: 0n,
      optionWindow: null,
    };
    const o = await parties.lessee.canon.originate({
      lesseeKeyHash: parties.lessee.pkh,
      lessorAddress: parties.lessor.address,
      terms,
      deposit: 5n * ADA,
      legal: { agreementHash: "ab".repeat(32), jurisdiction: "AR", assetReference: "market-offline" },
    });
    leaseId = o.leaseId;
    await submit(o.built);
    const o2 = await parties.lessee.canon.originate({
      lesseeKeyHash: parties.lessee.pkh,
      lessorAddress: parties.lessor.address,
      terms: { ...terms, indexed: false },
      deposit: 5n * ADA,
      legal: { agreementHash: "cd".repeat(32), jurisdiction: "AR", assetReference: "market-offline-2" },
    });
    secondLeaseId = o2.leaseId;
    await submit(o2.built);
  }, 120_000);

  const listAt = async (price: bigint): Promise<Listing> => {
    const { lessor } = parties;
    const tx = await submit(await lessor.market.list({ leaseId, price }));
    const l = (await lessor.market.listings()).find((x) => x.utxo.input.txHash === tx);
    expect(l).toBeDefined();
    return l!;
  };

  it("the wallet that builds a listing can sign it (the CLI signs with no extra signers)", async () => {
    const built = await parties.lessor.market.list({ leaseId, price: 100n * ADA });
    await built.sign();
  });

  it("lists: the lessor token moves to an enterprise script output with the listing datum", async () => {
    const listing = await listAt(100n * ADA);
    expect(listing.datum).toMatchObject({ leaseId, price: 100n * ADA, payTo: parties.lessor.address });
    expect(listing.datum.seller).toEqual({ kind: "key", hash: parties.lessor.pkh });
    expect(has(listing.utxo, parties.lessor.canon.lessorUnit(leaseId))).toBe(true);
    expect(parties.lessor.market.address.startsWith("addr_test1w")).toBe(true); // no stake credential
  }, 60_000);

  it("refuses, in the validator, a sale that underpays the seller by one lovelace", async () => {
    const { buyer } = parties;
    const [listing] = await buyer.market.listings();
    const parts = buyer.market.buyParts(listing!, await lease(), buyer.address, buyer.address);
    const short = parts.map((p) =>
      p && p.kind === "output" && p.label === "seller: price net of fee"
        ? output({
            address: parties.lessor.address,
            value: { lovelace: 99n * ADA - 1n },
            datum: { type: "inline", data: mOutputReference(listing!.utxo.input.txHash, listing!.utxo.input.outputIndex) },
          })
        : p,
    );
    const builder = new TxBuilder({ network: NETWORK, provider: chain as never });
    await expect(builder.build(short as never, { payer: buyer.w as never })).rejects.toThrow(marketRejects());
  }, 60_000);

  it("refuses, in the validator, a sale without the treasury fee", async () => {
    const { buyer } = parties;
    const [listing] = await buyer.market.listings();
    const parts = buyer.market.buyParts(listing!, await lease(), buyer.address, buyer.address);
    const noFee = parts.filter((p) => !(p && p.label === "treasury: fee"));
    const builder = new TxBuilder({ network: NETWORK, provider: chain as never });
    await expect(builder.build(noFee as never, { payer: buyer.w as never })).rejects.toThrow(marketRejects());
  }, 60_000);

  it("refuses, in the validator, a sale that does not show the lease (live check)", async () => {
    const { buyer } = parties;
    const [listing] = await buyer.market.listings();
    const parts = buyer.market.buyParts(listing!, await lease(), buyer.address, buyer.address);
    const noLease = parts.filter((p) => !(p && p.label === "lease"));
    const builder = new TxBuilder({ network: NETWORK, provider: chain as never });
    await expect(builder.build(noLease as never, { payer: buyer.w as never })).rejects.toThrow(marketRejects());
  }, 60_000);

  it("refuses, in the validator, a seller payment without the listing's tag", async () => {
    const { buyer } = parties;
    const [listing] = await buyer.market.listings();
    const parts = buyer.market.buyParts(listing!, await lease(), buyer.address, buyer.address);
    const untagged = parts.map((p) =>
      p && p.label === "seller: price net of fee" ? output({ address: parties.lessor.address, value: { lovelace: 99n * ADA } }) : p,
    );
    const builder = new TxBuilder({ network: NETWORK, provider: chain as never });
    await expect(builder.build(untagged as never, { payer: buyer.w as never })).rejects.toThrow(marketRejects());
  }, 60_000);

  it("refuses, in the validator, one payment for two listings (double satisfaction)", async () => {
    const { buyer, lessor } = parties;
    const [first] = await buyer.market.listings();
    await submit(await lessor.market.list({ leaseId: secondLeaseId, price: 100n * ADA }));
    const second = (await buyer.market.listings()).find((l) => l.datum.leaseId === secondLeaseId)!;
    const lease2 = (await buyer.canon.lease(secondLeaseId))!;
    const partsA = buyer.market.buyParts(first!, await lease(), buyer.address, buyer.address, { setPayout: false });
    const partsB = buyer.market.buyParts(second, lease2, buyer.address, buyer.address, { setPayout: false });
    // Enough for both sellers' net prices, in one output tagged with the first listing.
    const both = [
      ...partsA.map((p) =>
        p && p.label === "seller: price net of fee"
          ? output({
              address: lessor.address,
              value: { lovelace: 2n * 99n * ADA },
              datum: { type: "inline", data: mOutputReference(first!.utxo.input.txHash, first!.utxo.input.outputIndex) },
            })
          : p,
      ),
      ...partsB.filter((p) => !(p && p.label === "seller: price net of fee")),
    ];
    const builder = new TxBuilder({ network: NETWORK, provider: chain as never });
    await expect(builder.build(both as never, { payer: buyer.w as never })).rejects.toThrow(marketRejects());
    // Paid separately, both are bought in one transaction.
    const fine = await builder.build([...partsA, ...partsB] as never, { payer: buyer.w as never });
    expect(fine.tx.length).toBeGreaterThan(0);
    // Leave the market as it was: the seller takes the second listing back.
    await submit(await lessor.market.cancel(second));
  }, 120_000);

  it("refuses, in the validator, a cancel not signed by the seller", async () => {
    const { buyer } = parties;
    const [listing] = await buyer.market.listings();
    const builder = new TxBuilder({ network: NETWORK, provider: chain as never });
    const parts = [
      spend.plutus({ utxo: listing!.utxo, script: buyer.market.script, redeemer: { data: MarketCancel } }),
      guard.pubKey({ keyHash: buyer.pkh }),
    ];
    await expect(builder.build(parts as never, { payer: buyer.w as never })).rejects.toThrow(marketRejects());
    await expect(buyer.market.cancel(listing!)).rejects.toThrow(/Only the seller/);
  }, 60_000);

  it("buys atomically: seller and treasury paid (tagged), token to the buyer, payout moved; the next installment goes to the buyer", async () => {
    const { buyer, lessor, lessee } = parties;
    const [listing] = await buyer.market.listings();
    const tx = await submit(await buyer.market.buy(listing!, { now }));
    const outs = await chain.fetchUTxOs(tx);
    const fee = marketFee(100n * ADA, 100);
    const tagOf = (u: UTxO) => u.output.plutusData;
    const toSeller = outs.find((u) => u.output.address === lessor.address && tagOf(u))!;
    const toTreasury = outs.find((u) => u.output.address === TREASURY)!;
    // Price net of the fee, plus the ada the seller locked with the token.
    expect(lovelaceOf(toSeller)).toBe(100n * ADA - fee + lovelaceOf(listing!.utxo));
    // 1 ada of fee is below the minimum of a tagged output: raised to it, at the buyer's cost.
    expect(fee).toBe(ADA);
    expect(lovelaceOf(toTreasury)).toBeGreaterThan(fee);
    expect(lovelaceOf(toTreasury)).toBeLessThan(fee + ADA / 10n);
    expect(tagOf(toSeller)).toBe(tagOf(toTreasury));
    expect(outs.some((u) => u.output.address === buyer.address && has(u, buyer.canon.lessorUnit(leaseId)))).toBe(true);
    expect((await lease()).datum.payout).toBe(buyer.address);
    expect(await buyer.market.listings()).toHaveLength(0);

    // The lessee pays installment 1: it reaches the buyer, tagged with the lease.
    const before = await lease();
    const paid = await submit(await lessee.canon.pay(before, now));
    const pay = (await chain.fetchUTxOs(paid)).filter((u) => u.output.address === buyer.address && u.output.plutusData);
    expect(pay.map(lovelaceOf)).toEqual([20n * ADA]);
    expect((await lease()).datum.paid).toBe(1);
  }, 120_000);

  it("lists and cancels: the new holder takes its token back", async () => {
    const { buyer } = parties;
    const tx = await submit(await buyer.market.list({ leaseId, price: 50n * ADA }));
    const listing = (await buyer.market.listings()).find((l) => l.utxo.input.txHash === tx)!;
    expect(listing.datum.seller.hash).toBe(buyer.pkh);
    const back = await submit(await buyer.market.cancel(listing));
    expect((await chain.fetchUTxOs(back)).some((u) => u.output.address === buyer.address && has(u, buyer.canon.lessorUnit(leaseId)))).toBe(true);
    expect(await buyer.market.listings()).toHaveLength(0);
  }, 120_000);

  it("buys a listing by reference when the lease already pays the buyer's payout", async () => {
    const { buyer, lessor } = parties;
    // The holder (buyer) lists, the original lessor buys back with the payout left on the buyer:
    // no SetPayout is needed, the lease is only referenced.
    const tx = await submit(await buyer.market.list({ leaseId, price: 30n * ADA }));
    const listing = (await lessor.market.listings()).find((l) => l.utxo.input.txHash === tx)!;
    const before = await lease();
    const bought = await submit(await lessor.market.buy(listing, { now, payout: buyer.address }));
    const after = await lease();
    expect(after.utxo.input).toEqual(before.utxo.input); // not spent
    expect((await chain.fetchUTxOs(bought)).some((u) => u.output.address === lessor.address && has(u, lessor.canon.lessorUnit(leaseId)))).toBe(true);
  }, 120_000);

  it("buys a listing paid to the treasury: the whole price in one tagged output, no fee output (audit M1)", async () => {
    const { buyer, lessor } = parties;
    const tx = await submit(await lessor.market.list({ leaseId, price: 40n * ADA, payTo: TREASURY }));
    const listing = (await buyer.market.listings()).find((l) => l.utxo.input.txHash === tx)!;
    const bought = await submit(await buyer.market.buy(listing, { now }));
    const toTreasury = (await chain.fetchUTxOs(bought)).filter((u) => u.output.address === TREASURY);
    expect(toTreasury.map(lovelaceOf)).toEqual([40n * ADA + lovelaceOf(listing.utxo)]);
    expect(toTreasury[0]!.output.plutusData).toBeDefined();
  }, 120_000);
});
