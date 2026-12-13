// Canon MCP server: lets an AI agent read Canon leases on preprod, quote
// installments and yields, discover, price and screen lessor positions on
// Canon Market, and explain the rules before a user signs.
//
// Read only. It holds no wallet and builds no transaction: every tool reads the
// chain through a Blockfrost-compatible API (Demeter or Blockfrost) and runs
// the same pure functions the app and the CLI use (off-chain/src). The bridge
// to action is a link to the app (MARKET_LINK_BASE), where the human signs.
//
//   npx tsx server.ts           MCP over stdio (Claude Desktop, Claude Code…)
//   npx tsx server.ts --http    MCP over Streamable HTTP on $PORT (default 8787), path /mcp
//
// Environment: DEMETER_API_KEY or BLOCKFROST_PROJECT_ID (preprod). The key
// stays on this server; agents never see it.

import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { BlockfrostProvider, serializeData } from "@meshsdk/core";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

import {
  addressData,
  type Currency,
  decodeLeaseDatum,
  dueAt,
  indexedAmount,
  type Lease,
  type LeaseDatum,
  leaseStatus,
  lessorName,
  stateName,
} from "../off-chain/src/canon.js";
import { type CanonConfig, decodeCanonSettings } from "../off-chain/src/canon-settings.js";
import { BUY_TTL_MS, checkListingDatum, decodeListingDatum, type ListingDatum, type MarketDeployment, marketFee } from "../off-chain/src/market.js";
import { type PositionRisk, presentValue, QUOTE_RATES, quotePosition } from "../off-chain/src/valuation.js";
import { annualizedIrr, remainingFlows, totalOf } from "../off-chain/src/yield.js";

// ------------------------------------------------------------------ chain access

/** What the server needs from a chain API (a Blockfrost-compatible provider). */
export type Fetcher = {
  fetchAddressUTxOs(address: string, asset?: string): Promise<
    { input: { txHash: string; outputIndex: number }; output: { amount: { unit: string; quantity: string }[]; plutusData?: string } }[]
  >;
  get(path: string): Promise<{ time?: number }>;
};

export type Deployment = {
  network: string;
  settings: { policyId: string; tokenName: string; address: string };
  canon: { scriptAddress: string; policyId: string };
  /** Canon Market (spec/market.md); absent before the market is deployed. */
  market?: MarketDeployment;
};

type LeaseUtxo = { datum: LeaseDatum; deposit: bigint; at: string };
/** A well-formed listing at the market script (spec/market.md). */
export type MarketListing = { txHash: string; outputIndex: number; datum: ListingDatum; lovelace: bigint };

const here = dirname(fileURLToPath(import.meta.url));
export const loadDeployment = (): Deployment =>
  JSON.parse(readFileSync(resolve(here, "../deployments/preprod.json"), "utf8"));

const EXPLORER = "https://preprod.cardanoscan.io";
/** The app's market view: `${MARKET_LINK_BASE}<txHash>-<outputIndex>` opens one listing, where the human buys it with their own wallet. */
export const MARKET_LINK_BASE = "https://javierpmateos.github.io/canon/#market/";
export const buyLink = (txHash: string, outputIndex: number) => `${MARKET_LINK_BASE}${txHash}-${outputIndex}`;
/** Lovelace as ada, exactly (bigint arithmetic: a datum's amounts are unbounded). */
const ada = (lovelace: bigint) => {
  const neg = lovelace < 0n;
  const x = neg ? -lovelace : lovelace;
  const frac = (x % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${x / 1_000_000n}${frac ? `.${frac}` : ""}`;
};
const isAda = (t: LeaseDatum["terms"]) => t.currency.policyId === "";
/** An amount in the lease's own currency: ada, or a native token in its smallest unit (its decimals are not on chain). */
const money = (amount: bigint, t: LeaseDatum["terms"]) =>
  isAda(t)
    ? { amount: ada(amount), unit: "ada" }
    : { amount: amount.toString(), unit: `${t.currency.policyId}.${t.currency.assetName}`, note: "smallest unit of that token" };
/** A time as ISO 8601; null when absent or outside what a Date can hold (a lease's
 * times come from a datum its originator chose, e.g. a first due date in 10^17 ms). */
const iso = (ms: number | null) => (ms === null || !Number.isFinite(ms) || Math.abs(ms) > 8.64e15 ? null : new Date(ms).toISOString());
/** A present value (a float) in the lease's currency; null when it is not finite. */
const pvIn = (v: number, c: Currency) => (Number.isFinite(v) ? amountIn(BigInt(Math.round(v)), c) : null);

export class CanonReader {
  private readonly cache = new Map<string, { at: number; value: Promise<unknown> }>();

  constructor(
    private readonly fetcher: Fetcher,
    readonly dep: Deployment,
    /** Chain reads are reused for this long, so repeated calls do not spend the provider's quota. */
    private readonly ttlMs = 15_000,
  ) {}

  private cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.value as Promise<T>;
    const value = load();
    this.cache.set(key, { at: Date.now(), value });
    value.catch(() => this.cache.delete(key)); // never keep a failure
    return value;
  }

  now(): Promise<number> {
    return this.cached("now", async () => Number((await this.fetcher.get("blocks/latest")).time ?? 0) * 1000);
  }

  settings(): Promise<{ config: CanonConfig; pending: { index: bigint; applyAfter: number } | null }> {
    return this.cached("settings", () => this.loadSettings());
  }

  private async loadSettings(): Promise<{ config: CanonConfig; pending: { index: bigint; applyAfter: number } | null }> {
    const s = this.dep.settings;
    const utxos = await this.fetcher.fetchAddressUTxOs(s.address, s.policyId + s.tokenName);
    const u = utxos.find((x) => x.output.plutusData);
    if (!u) throw new Error("Canon Settings UTxO not found on chain");
    const { state } = decodeCanonSettings(u.output.plutusData!);
    return {
      config: state.config,
      pending: state.pending ? { index: state.pending.config.index, applyAfter: state.pending.applyAfter } : null,
    };
  }

  /** Every genuine lease: a UTxO at the script carrying its own state token. */
  leases(): Promise<{ datum: LeaseDatum; deposit: bigint; at: string }[]> {
    return this.cached("leases", () => this.loadLeases());
  }

  private async loadLeases(): Promise<{ datum: LeaseDatum; deposit: bigint; at: string }[]> {
    const { scriptAddress, policyId } = this.dep.canon;
    const out = [];
    for (const u of await this.fetcher.fetchAddressUTxOs(scriptAddress)) {
      if (!u.output.plutusData) continue;
      let datum: LeaseDatum;
      try {
        datum = decodeLeaseDatum(u.output.plutusData, 0);
      } catch {
        continue; // not a lease
      }
      const qty = (unit: string) => BigInt(u.output.amount.find((a) => a.unit === unit)?.quantity ?? "0");
      if (qty(policyId + stateName(datum.leaseId)) !== 1n) continue;
      out.push({ datum, deposit: qty("lovelace"), at: `${u.input.txHash}#${u.input.outputIndex}` });
    }
    return out;
  }

  async lease(id: string) {
    const l = (await this.leases()).find((x) => x.datum.leaseId === id.trim().toLowerCase());
    if (!l) throw new Error(`No live Canon lease with id ${id} (it may be closed, or the id is wrong)`);
    return l;
  }

  /** Every well-formed listing at the market script: a listing datum anyone
   * could buy against (Buy rule 2), holding ada and exactly its lessor token
   * (rule 3). Anything else at the address is ignored. Null when the
   * deployment has no market. */
  listings(): Promise<MarketListing[] | null> {
    const m = this.dep.market;
    if (!m) return Promise.resolve(null);
    return this.cached("listings", async () => {
      const networkId = this.dep.network === "mainnet" ? 1 : 0;
      const out: MarketListing[] = [];
      for (const u of await this.fetcher.fetchAddressUTxOs(m.scriptAddress)) {
        if (!u.output.plutusData) continue;
        let datum: ListingDatum;
        try {
          datum = decodeListingDatum(u.output.plutusData, networkId);
          checkListingDatum(datum, m.params.canonPolicy);
        } catch {
          continue; // not a listing anyone could buy
        }
        const assets = u.output.amount.filter((a) => a.unit !== "lovelace" && BigInt(a.quantity) !== 0n);
        if (assets.length !== 1 || assets[0]!.unit !== m.params.canonPolicy + lessorName(datum.leaseId) || assets[0]!.quantity !== "1") continue;
        const lovelace = u.output.amount.filter((a) => a.unit === "lovelace").reduce((s, a) => s + BigInt(a.quantity), 0n);
        out.push({ txHash: u.input.txHash, outputIndex: u.input.outputIndex, datum, lovelace });
      }
      return out;
    });
  }
}

// ------------------------------------------------------------------ views

const indexNow = (d: LeaseDatum, config: CanonConfig) => (d.terms.indexed ? config.index : d.originIndex);

function summary(l: { datum: LeaseDatum; deposit: bigint; at: string }, now: number, config: CanonConfig) {
  const d = l.datum;
  const t = d.terms;
  const st = leaseStatus(d, now, config);
  const idx = indexNow(d, config);
  return {
    leaseId: d.leaseId,
    asset: d.legal.assetReference,
    jurisdiction: d.legal.jurisdiction,
    status: st.status,
    paid: `${d.paid}/${t.installments}`,
    indexed: t.indexed,
    nextDue: iso(st.nextDue),
    overdueInstallments: st.overdue,
    nextInstallment: st.status === "completed" ? null : money(indexedAmount(t.installment, t, d.originIndex, idx), t),
    purchasePrice: money(indexedAmount(t.purchasePrice, t, d.originIndex, idx), t),
    depositAda: ada(l.deposit),
    prepayment: t.prepayWindow == null ? "any time" : `from ${t.prepayWindow / 86_400_000} days before each due date`,
    nextPayableFrom: iso(st.payableFrom),
    lateFee: (t.lateFee ?? 0n) > 0n ? money(indexedAmount(t.lateFee!, t, d.originIndex, idx), t) : null,
    lateFeeOwedAfter: iso(st.lateAfter),
    purchaseOptionDeadline:
      t.optionWindow == null ? "none" : `${t.optionWindow / 86_400_000} days after the last due date; then the lessor may close the lease and keep the deposit`,
    lessorMayCloseFrom: iso(st.expirableFrom),
    defaultPossibleFrom: iso(st.defaultableFrom),
    terminationPossibleFrom: iso(st.terminableFrom),
    defaultDeclaredAt: iso(d.defaultDeclaredAt),
    blockedByStaleIndex: st.blockedByIndex,
    utxo: `${EXPLORER}/transaction/${l.at.split("#")[0]}`,
  };
}

function detail(l: { datum: LeaseDatum; deposit: bigint; at: string }, now: number, config: CanonConfig) {
  const d = l.datum;
  const t = d.terms;
  const idx = indexNow(d, config);
  const schedule = [];
  for (let k = 1; k <= Math.min(t.installments, 120); k++)
    schedule.push({
      installment: k,
      due: iso(dueAt(t, k)),
      amountAtTodaysIndex: money(indexedAmount(t.installment, t, d.originIndex, idx), t),
      paid: k <= d.paid,
    });
  return {
    ...summary(l, now, config),
    lessee: d.lessee,
    payout: d.payout,
    agreementHash: d.legal.agreementHash,
    originIndex: d.originIndex.toString(),
    indexNow: idx.toString(),
    terms: {
      installmentBeforeIndexation: money(t.installment, t),
      installments: t.installments,
      periodDays: t.period / 86_400_000,
      graceDays: t.grace / 86_400_000,
      terminationDelayDays: t.terminationDelay / 86_400_000,
      indexToleranceDays: t.indexed ? t.indexTolerance / 86_400_000 : null,
      currency: t.currency.policyId === "" ? "ada" : `${t.currency.policyId}.${t.currency.assetName}`,
    },
    schedule,
    scheduleTruncated: t.installments > 120,
  };
}

// ------------------------------------------------------------------ market views

/** An amount in a currency: ada as ada and lovelace strings, a native token in its smallest unit. */
const amountIn = (x: bigint, c: Currency) =>
  c.policyId === ""
    ? { ada: ada(x), lovelace: x.toString() }
    : { amount: x.toString(), unit: `${c.policyId}.${c.assetName}`, note: "smallest unit of that token" };
const amountText = (x: bigint, c: Currency) => (c.policyId === "" ? `${ada(x)} ada` : `${x} of ${c.policyId}.${c.assetName} (smallest unit)`);
const currencyName = (c: Currency) => (c.policyId === "" ? "ada" : `${c.policyId}.${c.assetName}`);
const sameCurrency = (a: Currency, b: Currency) => a.policyId === b.policyId && a.assetName === b.assetName;
/** The same plutus Address, as the market validator compares them. */
const sameAddress = (a: string, b: string) => serializeData(addressData(a)) === serializeData(addressData(b));
const pct = (r: number | null) => (r === null ? null : `${(r * 100).toFixed(2)}%`);

/** A listing's risks: valuation.ts's, plus a price in another currency than the lease's (no IRR then). */
export type ListingRisk = PositionRisk | "currency-mismatch";
const RISKS = ["arrears", "defaulted", "index-stale", "index-unknown", "near-term", "not-ada", "too-long", "currency-mismatch"] as const;

/** A listing priced against its lease: the numbers every market tool shows. */
type Priced = {
  l: MarketListing;
  lease: LeaseUtxo;
  fee: bigint;
  toTreasury: boolean;
  /** Whether the price is in the lease's currency: an IRR needs both in one. */
  comparable: boolean;
  quote: ReturnType<typeof quotePosition>;
  irr: number | null;
  risks: ListingRisk[];
};

type MarketState = {
  m: MarketDeployment;
  now: number;
  config: CanonConfig;
  live: Priced[];
  /** Well-formed listings whose lease is not live: no Buy can succeed (rule 4). */
  unbuyable: { listing: string; leaseId: string; reason: string }[];
};

const NOT_DEPLOYED = (network: string) => ({
  marketDeployed: false,
  message: `Canon Market is not deployed on ${network} in this server's deployment file (no market block): there are no listings to read. Lessor positions can still be read with canon_leases and priced with canon_yield.`,
});

async function marketState(reader: CanonReader): Promise<MarketState | null> {
  const m = reader.dep.market;
  if (!m) return null;
  const [listings, leases, { config }, now] = await Promise.all([reader.listings(), reader.leases(), reader.settings(), reader.now()]);
  const live: Priced[] = [];
  const unbuyable: MarketState["unbuyable"] = [];
  for (const l of listings ?? []) {
    const lease = leases.find((x) => x.datum.leaseId === l.datum.leaseId);
    if (!lease) {
      unbuyable.push({ listing: `${l.txHash}#${l.outputIndex}`, leaseId: l.datum.leaseId, reason: "its lease is not live (closed, or never existed): a Buy is refused" });
      continue;
    }
    const d = l.datum;
    const toTreasury = sameAddress(d.payTo, m.params.treasury);
    const fee = toTreasury ? 0n : marketFee(d.price, m.params.feeBps);
    const comparable = sameCurrency(d.currency, lease.datum.terms.currency);
    const quote = quotePosition({ datum: lease.datum } as Lease, d.price, now, config);
    const risks: ListingRisk[] = [...quote.risks];
    if (!comparable) risks.push("currency-mismatch");
    live.push({ l, lease, fee, toTreasury, comparable, quote, irr: comparable ? quote.irr : null, risks });
  }
  return { m, now, config, live, unbuyable };
}

const refOf = (l: MarketListing) => `${l.txHash}#${l.outputIndex}`;

/** Discount of the ask to the present value at `rate`: (PV - price) / PV. Positive: priced below PV. */
function discountTo(p: Priced, rate: number, now: number): { pv: number; discount: number } | null {
  if (!p.comparable || p.quote.flows.length === 0) return null;
  const pv = presentValue(p.quote.flows, rate, now);
  return pv > 0 && Number.isFinite(pv) ? { pv, discount: (pv - Number(p.l.datum.price)) / pv } : null;
}

function listingSummary(p: Priced, s: MarketState) {
  const { l, lease, quote } = p;
  const d = l.datum;
  const t = lease.datum.terms;
  const st = leaseStatus(lease.datum, s.now, s.config);
  return {
    listing: refOf(l),
    txHash: l.txHash,
    outputIndex: l.outputIndex,
    leaseId: d.leaseId,
    asset: lease.datum.legal.assetReference,
    jurisdiction: lease.datum.legal.jurisdiction,
    priceCurrency: currencyName(d.currency),
    price: amountIn(d.price, d.currency),
    fee: amountIn(p.fee, d.currency),
    feeNote: p.toTreasury ? "the price is paid to the treasury itself: the whole price goes there, no separate fee" : `${s.m.params.feeBps} bps of the price, rounded down`,
    sellerNet: amountIn(d.price - p.fee, d.currency),
    leaseCurrency: currencyName(t.currency),
    leaseStatus: st.status,
    paid: `${lease.datum.paid}/${t.installments}`,
    overdueInstallments: st.overdue,
    nextDue: iso(st.status === "completed" ? null : st.nextDue),
    indexed: t.indexed,
    remainingFlows: {
      count: quote.flows.length,
      total: amountIn(quote.total, t.currency),
      lastAt: iso(quote.flows.length ? Math.max(...quote.flows.map((f) => f.at)) : null),
    },
    contractualIrr: pct(p.irr),
    irr: p.irr,
    ...(p.irr === null
      ? {
          irrNote: p.comparable
            ? "undefined: the price is at or below what is already due (overdue installments count as collected now), or above what every flow could return, or there is nothing left to annualise over"
            : "none: the price and the lease are in different currencies",
        }
      : {}),
    presentValues: p.comparable
      ? quote.presentValues.map((v) => ({ rate: pct(v.rate), value: pvIn(v.value, t.currency) }))
      : [],
    risks: p.risks,
    buyLink: buyLink(l.txHash, l.outputIndex),
    explorer: `${EXPLORER}/transaction/${l.txHash}`,
  };
}

function listingDetail(p: Priced, s: MarketState) {
  const { l, lease, quote } = p;
  const d = l.datum;
  const t = lease.datum.terms;
  const st = leaseStatus(lease.datum, s.now, s.config);
  const purchase = quote.flows.find((f) => f.kind === "purchase");
  const nextK = lease.datum.paid + 1;
  const pays = [
    {
      to: d.payTo,
      amount: amountIn(d.price - p.fee, d.currency),
      what: p.toTreasury ? "the whole price (the listing is paid to the treasury itself)" : "the seller's price net of the platform fee",
    },
    ...(p.fee > 0n ? [{ to: s.m.params.treasury, amount: amountIn(p.fee, d.currency), what: `the platform fee, ${s.m.params.feeBps} bps of the price, rounded down` }] : []),
  ];
  return {
    ...listingSummary(p, s),
    seller: { credential: d.seller.kind, hash: d.seller.hash, payTo: d.payTo },
    listingHoldsAda: ada(l.lovelace),
    assumptions: quote.assumptions,
    flows: quote.flows.map((f) => ({ at: iso(f.at), kind: f.kind, amount: amountIn(f.amount, t.currency), overdue: f.at < s.now })),
    lease: detail(lease, s.now, s.config),
    buyTransaction: {
      whoMayBuy: "Anyone, by paying the price: the seller does nothing more. First valid Buy wins.",
      pays: pays.map((x) => ({ ...x, taggedWith: `this listing's output reference (${refOf(l)}), so one payment pays for one listing only` })),
      buyerReceives: `The lessor token (${s.m.params.canonPolicy}.${lessorName(d.leaseId)}), at the buyer's own address.`,
      becomesPayout:
        `In the same transaction the lease's payout is changed to the buyer's address (Canon SetPayout, allowed because the lessor token is spent from the listing), ` +
        `so ${st.status === "completed" ? "the purchase price" : `installment ${nextK}, due ${iso(dueAt(t, nextK))},`} and every later payment go to the buyer. ` +
        `If the lease already pays the buyer's address, the lease is only referenced. Current payout: ${lease.datum.payout}.`,
      alsoChecked: "The market validator requires the lease to be live (its state token at the Canon script) and not closed in the same transaction; a Buy mints and burns nothing.",
      buyerCosts: `The price, the network fee, and the ledger minimum of ada for each output: a payment in ada below that minimum is raised to it, at the buyer's cost.`,
      listingAda: `The ${ada(l.lovelace)} ada the listing holds goes back to the seller with the price (the app and CLI build it so; the validator only requires the price).`,
      validity: `The transaction is valid for ${BUY_TTL_MS / 60_000} minutes after the app builds it.`,
      notGuaranteed: [
        "That the lessee pays: the IRR and present values assume every remaining installment is paid on its due date. Arrears reduce the return; a default can end the flows (the lessor may then terminate and keep the deposit).",
        purchase
          ? `That the lessee buys the asset: the purchase price (${amountText(purchase.amount, t.currency)}) is counted at the last due date, but the lessee may return the asset instead.`
          : "There is no purchase price: the flows are the installments only.",
        ...(t.indexed ? ["The nominal amounts of an indexed lease: they follow the index; the flows are valued at today's index (a real return)."] : []),
        ...(t.prepayWindow == null ? ["The timing: this lease allows prepayment at any time, so flows can arrive earlier than scheduled."] : []),
        "That the listing is still there: the seller may cancel it or someone else may buy it first. These reads may be up to 15 seconds old.",
        `The real-world asset and agreement (${lease.datum.legal.assetReference}, ${lease.datum.legal.jurisdiction}, agreement hash ${lease.datum.legal.agreementHash}): enforcing them happens off chain.`,
      ],
      howToBuy: `This server never builds, signs or submits a transaction. Give the human the buyLink (${buyLink(l.txHash, l.outputIndex)}): the app shows the listing, builds the Buy, and the human signs it with their own wallet.`,
    },
  };
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

const EXPLAIN: Record<string, string> = {
  lifecycle: `A Canon lease is one UTxO at the canon script, holding the lessee's deposit and a unique state token. Origination mints that state token and a lessor token; both parties sign (the lessee signs the terms and the lessor's key signs and receives the lessor token). Anyone may pay installment paid+1 to the payout address; each payment is tagged with the lease's output reference so one payment cannot count twice. After the last installment the lessee either buys the asset (pays the purchase price) or returns it; both close the lease. If an installment is not paid by its due date plus the grace period, the lessor-token holder may declare a default; paying everything due cures it. After a further termination delay with the default still standing, the lessor may terminate and keep the deposit.`,
  prepayment: `Whether installments may be paid ahead is a term chosen at origination (prepay_window). None: any installment may be paid at any time, in full, at the index of the day, with no discount. A window w: installment k may be paid only from due(k) - w, judged at the transaction's validity lower bound (a time the ledger guarantees has passed), so a payment cannot be back-dated into the window. The window is only a floor: overdue installments can always be paid, so a window of zero never traps a lessee in arrears. A fixed window makes the flows bought with the lessor token predictable. Where the lessee is a consumer, local law may grant a right to prepay; such leases should be originated without a window.`,
  default: `Arrears are automatic, default is an explicit act. The lessor-token holder may declare default only when the validity lower bound is past the due date of the first unpaid installment plus the grace. The default is recorded at the validity upper bound, so it cannot be back-dated. Paying everything due cures it; "everything due" is judged at the upper bound, so a wide validity interval cannot make a late payment look on time. Termination needs a further delay after the declaration. For indexed leases, no default action is possible while the index is stale or unusable, nor during a recovery grace after it comes back (ERC-8348 liveness rules A and B), so a lessee who could not pay because of an index outage is never defaulted for it.`,
  indexation: `Indexed leases follow an index published in a contracts-library Settings instance (for example UVA in Argentina, IPCA in Brazil). Each amount is ceil(base x index_now / origin_index): rounding favours the party being paid. The index is changed through Settings' propose/apply timelock, so changes are public before they apply. Payments use the index in force when they are made; a pending proposal does not count until applied.`,
  late_fee: `A lease may carry a late fee (late_fee), fixed at origination and indexed like the installment. An installment paid after its grace period must also pay the fee. Lateness is judged at the transaction's validity upper bound, a time the ledger guarantees has not passed yet, so a late payer cannot dodge the fee by back-dating; a lease with a fee therefore needs payments with a finite upper bound. Overdue installments, fee included, can always be paid.`,
  purchase_option: `After the last installment the lessee buys the asset (pays the purchase price) or returns it. A lease may set a deadline for that choice (option_window). Once it has passed after the last due date, the lessor-token holder may close a fully paid lease the lessee has neither bought nor returned (Expire) and keep the deposit, which secures the asset's return. Until the lessor acts, the lessee may still buy or return. Without a deadline the choice never lapses.`,
  lessor_token: `The lessor position is a native token. Whoever holds it can declare default, terminate, and redirect payments (SetPayout). It can be sold like any asset, so a lessor can assign a lease or a portfolio; to sell it with its cash flows, the sale must also move the payout in the same transaction (the off-chain buyLessorPosition does both, signed by buyer and seller); the investor view prices it by the annualized IRR of the remaining installments plus the purchase option, valued at today's index (a real return).`,
  security: `Every rule is in one Aiken validator (canon.ak + logic.ak): 214 Canon tests (34 behaviour, 78 security tests (77 of them attacks), 22 from two independent AI-agent reviews, 2 from a third and 6 from a fourth, 13 on the prepayment window, 25 on the late fee and the purchase-option deadline, 9 with two leases in one transaction, 25 property-based), mutation testing (204 mutants; every one that compiles is killed except 4 provably equivalent), a lifecycle fuzzer against the compiled validator, and a full lifecycle on a Yaci devnet. Canon Market, the secondary market for lessor tokens, is a separate validator (market.ak) with 103 tests of its own (28 attacks, 12 that run it together with Canon on one transaction, 12 property-based, 37 from an independent audit by an AI agent (not an external one) whose five fixed findings M1-M5 are kept as attack tests that must be refused), mutation testing (all 38 compiling mutants killed) and a differential fuzzer (380 random market histories, 2,992 tampered transactions, all rejected). See SECURITY.md in https://github.com/javierpmateos/canon.`,
  market: `Canon Market is where lessor positions change hands. Listing: the holder of a lessor token sends it to the market script with a price (in ada or a native token, never a Canon token) and an address to be paid at; the token sits in its own UTxO with a little ada. Buying: anyone may buy by paying the price, with no action from the seller. The seller's address receives the price minus the platform fee and the treasury receives the fee (fee_bps of the price, rounded down; 100 bps = 1% on preprod); both payments carry the listing's output reference, so one payment can pay for one listing only and never counts as a lease installment. The buyer takes the lessor token, and in the same transaction the lease's payout is switched to the buyer (Canon's SetPayout, allowed because the lessor token is being spent from the listing): the next installment already goes to the buyer, and there is no moment when the buyer holds the token but the seller still collects. Cancelling: only the seller's credential may take the listing back. The independent audit's fixed rules, in plain words: M1, a listing paid to the treasury itself must receive the whole price there, so one output cannot count as both seller's share and fee; M2, a position can be bought only while its lease is live and not being closed in the same transaction, so nobody pays for a lease that ends at once; M3, a listing must hold exactly the lessor token it advertises and no other Canon token, so no second position is given away at that price; M4, the price cannot be in a Canon token, so the buyer cannot pay the seller with the very token it takes; M5, a fee outside 0 to 100% makes the market refuse every sale instead of paying the seller nothing. What a Buy does not guarantee: that the lessee pays on time, that the purchase option is exercised, or the off-chain asset and agreement; quoted IRRs are contractual, not risk-adjusted. This MCP server never builds, signs or submits a transaction: it reads listings, prices them with the same functions as the app, and hands the human a link to the listing in the app, where they review and sign with their own wallet.`,
};

// ------------------------------------------------------------------ the MCP server

const json = (v: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 2) }],
});

export function makeServer(reader: CanonReader): McpServer {
  const server = new McpServer(
    { name: "canon", version: "0.2.0" },
    {
      instructions:
        "Canon: on-chain financial leasing on Cardano preprod (fixed or inflation-indexed installments, purchase option, curable default). " +
        "Canon Market is its secondary market: lessor tokens (the right to a lease's remaining installments and purchase price) listed at a price that anyone may pay. " +
        "To find or compare positions use canon_market (every listing), canon_screen (filter and rank for an investor), canon_market_listing (one listing, and exactly what a Buy does) and canon_market_stats. " +
        "Quote prices, fees, IRRs and present values from these tools; never compute yields yourself, and say they are contractual (every installment paid on time), not risk-adjusted, and name any risk flags. " +
        "These tools are read only: they never build, sign or submit. To act, give the human the buyLink of a listing: they review it in the Canon app and sign with their own wallet. " +
        "Use canon_explain (topics market, lessor_token, default…) before advising a user, and quote lease amounts from canon_lease rather than computing them yourself.",
    },
  );
  const ro = { readOnlyHint: true, openWorldHint: true } as const;

  server.registerTool(
    "canon_protocol",
    {
      title: "Canon protocol state",
      description: "The deployed Canon script and Settings on preprod: index, when it was observed, pending index proposal, whether originations are open.",
      inputSchema: {},
      annotations: ro,
    },
    async () => {
      const [{ config, pending }, now] = await Promise.all([reader.settings(), reader.now()]);
      return json({
        network: reader.dep.network,
        chainTime: iso(now),
        canonScript: reader.dep.canon.policyId,
        canonAddress: reader.dep.canon.scriptAddress,
        settingsPolicy: reader.dep.settings.policyId,
        index: config.index.toString(),
        indexObservedAt: iso(config.indexObservedAt),
        indexPreviousObservedAt: iso(config.indexPreviousObservedAt),
        originationsOpen: !config.originationsPaused,
        pendingIndex: pending ? { index: pending.index.toString(), appliesFrom: iso(pending.applyAfter) } : null,
        explorer: `${EXPLORER}/address/${reader.dep.canon.scriptAddress}`,
      });
    },
  );

  server.registerTool(
    "canon_leases",
    {
      title: "List Canon leases",
      description: "Every live lease on the Canon script with its status (active, arrears, defaulted, completed), installments paid, next due date and amount at today's index, prepayment window and default dates.",
      inputSchema: {},
      annotations: ro,
    },
    async () => {
      const [leases, { config }, now] = await Promise.all([reader.leases(), reader.settings(), reader.now()]);
      return json({ chainTime: iso(now), leases: leases.map((l) => summary(l, now, config)) });
    },
  );

  server.registerTool(
    "canon_lease",
    {
      title: "One Canon lease in detail",
      description: "Full terms, parties, legal reference and the installment schedule of one lease, with each amount at today's index.",
      inputSchema: { lease_id: z.string().regex(/^[0-9a-fA-F]{56}$/).describe("The 28-byte lease id, hex (56 characters)") },
      annotations: ro,
    },
    async ({ lease_id }) => {
      const [l, { config }, now] = await Promise.all([reader.lease(lease_id), reader.settings(), reader.now()]);
      return json(detail(l, now, config));
    },
  );

  server.registerTool(
    "canon_yield",
    {
      title: "Yield of buying a lessor token",
      description: "What the lessor token of an ada lease still collects (remaining installments plus the purchase option, at today's index) and the contractual annualized IRR of buying it at a given price: it assumes every installment is paid on its due date and the option is exercised at the last one, so it is not a risk-adjusted price. Real return for indexed leases. Refused for leases paid in another token.",
      inputSchema: {
        lease_id: z.string().regex(/^[0-9a-fA-F]{56}$/),
        price_ada: z.number().positive().describe("Price paid for the lessor token, in ada"),
      },
      annotations: ro,
    },
    async ({ lease_id, price_ada }) => {
      const [l, { config }, now] = await Promise.all([reader.lease(lease_id), reader.settings(), reader.now()]);
      if (!isAda(l.datum.terms))
        return { ...json({ error: "This lease is paid in a native token, not ada: an IRR against a price in ada would mix currencies." }), isError: true };
      const flows = remainingFlows(l.datum, indexNow(l.datum, config));
      if (!flows) return json({ error: "Too many installments left to value" });
      const irr = annualizedIrr(flows, BigInt(Math.round(price_ada * 1_000_000)), now);
      const st = leaseStatus(l.datum, now, config);
      return json({
        status: st.status,
        remainingFlows: flows.map((f) => ({ at: iso(f.at), ada: ada(f.amount), overdue: f.at < now })),
        totalAda: ada(totalOf(flows)),
        priceAda: price_ada,
        contractualIrr: irr === null ? null : `${(irr * 100).toFixed(2)}%`,
        assumes: "every installment paid on its due date and the purchase option exercised at the last due date; a contractual return, not a risk-adjusted price",
        ...(st.overdue > 0 || l.datum.defaultDeclaredAt !== null
          ? { warning: `The lease is ${st.status} with ${st.overdue} overdue installment(s): the IRR counts them as collected today, which they are not. Price the arrears risk separately.` }
          : {}),
      });
    },
  );

  server.registerTool(
    "canon_quote",
    {
      title: "Quote an indexed amount",
      description: "Pure calculation, no chain access: an installment or price indexed from origin_index to index, rounded up as the validator does.",
      inputSchema: {
        amount_ada: z.number().positive(),
        origin_index: z.number().int().positive(),
        index: z.number().int().positive(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ amount_ada, origin_index, index }) => {
      const terms = { indexed: true } as LeaseDatum["terms"];
      const amount = indexedAmount(BigInt(Math.round(amount_ada * 1_000_000)), terms, BigInt(origin_index), BigInt(index));
      return json({ amountAda: ada(amount), lovelace: amount.toString(), rule: "ceil(amount x index / origin_index)" });
    },
  );

  server.registerTool(
    "canon_explain",
    {
      title: "Explain Canon's rules",
      description: "Plain-language rules of a Canon lease and of Canon Market, from the spec, to explain to a user before they sign. Use topic market before recommending a listing.",
      inputSchema: { topic: z.enum(["lifecycle", "prepayment", "late_fee", "purchase_option", "default", "indexation", "lessor_token", "market", "security"]) },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ topic }) => ({ content: [{ type: "text" as const, text: EXPLAIN[topic]! }] }),
  );

  // -------------------------------------------------------------- Canon Market

  const pickedRisks = z.enum(RISKS);

  server.registerTool(
    "canon_market",
    {
      title: "Canon Market listings",
      description:
        "Every lessor position for sale on Canon Market (preprod), each with its ask price, platform fee and seller net, the lease's status, what the position still collects, " +
        "the contractual IRR at the ask, present values at 10/20/40% a year, risk flags, and a buyLink that opens the listing in the Canon app for the human to buy. " +
        "Use it to show what is for sale; use canon_screen to filter and rank for an investor, canon_market_listing for one listing in full.",
      inputSchema: {},
      annotations: ro,
    },
    async () => {
      const s = await marketState(reader);
      if (!s) return json(NOT_DEPLOYED(reader.dep.network));
      return json({
        chainTime: iso(s.now),
        marketScript: s.m.scriptAddress,
        feeBps: s.m.params.feeBps,
        listings: s.live.map((p) => listingSummary(p, s)),
        ...(s.unbuyable.length ? { unbuyable: s.unbuyable } : {}),
        note: "IRRs and present values are contractual (every installment on its due date, purchase option exercised), not risk-adjusted. This server cannot buy: give the human the buyLink.",
      });
    },
  );

  server.registerTool(
    "canon_market_listing",
    {
      title: "One Canon Market listing in detail",
      description:
        "One listing (by its transaction hash and output index, as in canon_market's txHash and outputIndex) in full: price, fee, seller net, the position's flows and valuation, " +
        "the lease's terms and installment schedule, and exactly what a Buy transaction does (who is paid what, the buyer becoming the payout, what is not guaranteed). " +
        "Use it before recommending a listing, then give the human its buyLink.",
      inputSchema: {
        tx_hash: z.string().regex(/^[0-9a-fA-F]{64}$/).describe("Transaction hash of the listing UTxO, hex (64 characters)"),
        output_index: z.number().int().min(0).describe("Output index of the listing UTxO"),
      },
      annotations: ro,
    },
    async ({ tx_hash, output_index }) => {
      const s = await marketState(reader);
      if (!s) return json(NOT_DEPLOYED(reader.dep.network));
      const h = tx_hash.toLowerCase();
      const p = s.live.find((x) => x.l.txHash === h && x.l.outputIndex === output_index);
      if (p) return json({ chainTime: iso(s.now), ...listingDetail(p, s) });
      const gone = s.unbuyable.find((x) => x.listing === `${h}#${output_index}`);
      return {
        ...json({
          error: gone
            ? `Listing ${gone.listing} cannot be bought: ${gone.reason}.`
            : `No live listing at ${h}#${output_index}: it may have been bought or cancelled, or the reference is wrong. canon_market lists the live ones.`,
        }),
        isError: true,
      };
    },
  );

  server.registerTool(
    "canon_screen",
    {
      title: "Screen Canon Market listings for an investor",
      description:
        "Filter and rank the listings for an investor: a minimum contractual IRR, a maximum price in ada, ada only (default) or any currency, risk flags to exclude " +
        "(default: arrears, defaulted, index-stale), sorted by IRR or by discount of the ask to the present value at a chosen rate. " +
        "Returns the ranked matches with their buyLink and, for the rest, why each was excluded with a count per reason. " +
        "Use it for requests like 'positions yielding over 25% in ada without arrears'.",
      inputSchema: {
        min_irr: z.number().optional().describe("Minimum contractual IRR, in percent a year (25 means 25%)"),
        max_price_ada: z.number().positive().optional().describe("Maximum ask price, in ada"),
        currency: z.enum(["ada", "any"]).default("ada").describe("ada (default): only listings priced in ada on leases paid in ada; any: also native tokens"),
        exclude_risks: z.array(pickedRisks).default(["arrears", "defaulted", "index-stale"]).describe("Risk flags that exclude a listing; [] keeps all"),
        sort: z.enum(["irr", "discount"]).default("irr").describe("irr: highest contractual IRR first; discount: largest discount of the ask to the present value at discount_rate first"),
        discount_rate: z.number().gt(-100).default(20).describe("Annual rate, in percent, for the present value the discount is measured against"),
        limit: z.number().int().min(1).max(100).default(20),
      },
      annotations: ro,
    },
    async ({ min_irr, max_price_ada, currency, exclude_risks, sort, discount_rate, limit }) => {
      const s = await marketState(reader);
      if (!s) return json(NOT_DEPLOYED(reader.dep.network));
      const rate = discount_rate / 100;
      const matches: { p: Priced; disc: ReturnType<typeof discountTo> }[] = [];
      const excluded: { listing: string; leaseId: string; reasons: string[] }[] = [];
      const byReason: Record<string, number> = {};
      for (const p of s.live) {
        const d = p.l.datum;
        const reasons: string[] = [];
        const priceInAda = d.currency.policyId === "";
        if (currency === "ada" && !(priceInAda && p.lease.datum.terms.currency.policyId === "")) reasons.push("not-ada");
        if (max_price_ada !== undefined) {
          if (!priceInAda) reasons.push("price-not-in-ada");
          else if (d.price > BigInt(Math.round(max_price_ada * 1_000_000))) reasons.push("price-above-max");
        }
        if (min_irr !== undefined) {
          if (p.irr === null) reasons.push("irr-undefined");
          else if (p.irr * 100 < min_irr) reasons.push("irr-below-min");
        }
        for (const r of p.risks) if ((exclude_risks as string[]).includes(r)) reasons.push(`risk:${r}`);
        const uniq = [...new Set(reasons)];
        if (uniq.length) {
          excluded.push({ listing: refOf(p.l), leaseId: d.leaseId, reasons: uniq });
          for (const r of uniq) byReason[r] = (byReason[r] ?? 0) + 1;
        } else matches.push({ p, disc: discountTo(p, rate, s.now) });
      }
      const key = (x: (typeof matches)[number]) => (sort === "irr" ? x.p.irr : (x.disc?.discount ?? null));
      matches.sort((a, b) => {
        const ka = key(a);
        const kb = key(b);
        if (ka === null || kb === null) return ka === null ? (kb === null ? 0 : 1) : -1; // undefined last
        return kb - ka;
      });
      return json({
        chainTime: iso(s.now),
        criteria: {
          minIrr: min_irr === undefined ? null : `${min_irr}%`,
          maxPriceAda: max_price_ada ?? null,
          currency,
          excludeRisks: exclude_risks,
          sort,
          discountRate: `${discount_rate}%`,
        },
        considered: s.live.length,
        matched: matches.length,
        results: matches.slice(0, limit).map(({ p, disc }, i) => {
          const t = p.lease.datum.terms;
          return {
            rank: i + 1,
            listing: refOf(p.l),
            txHash: p.l.txHash,
            outputIndex: p.l.outputIndex,
            leaseId: p.l.datum.leaseId,
            asset: p.lease.datum.legal.assetReference,
            price: amountIn(p.l.datum.price, p.l.datum.currency),
            sellerNet: amountIn(p.l.datum.price - p.fee, p.l.datum.currency),
            leaseStatus: p.quote.status,
            remainingTotal: amountIn(p.quote.total, t.currency),
            contractualIrr: pct(p.irr),
            irr: p.irr,
            presentValueAtRate: disc ? pvIn(disc.pv, t.currency) : null,
            discountToPv: disc ? pct(disc.discount) : null,
            risks: p.risks,
            buyLink: buyLink(p.l.txHash, p.l.outputIndex),
          };
        }),
        excludedByReason: byReason,
        excluded,
        ...(s.unbuyable.length ? { unbuyable: s.unbuyable.length } : {}),
        note: "Contractual IRRs (every installment on its due date, purchase option exercised), not risk-adjusted. Check one with canon_market_listing, then give the human its buyLink to review and sign in the app.",
      });
    },
  );

  server.registerTool(
    "canon_market_stats",
    {
      title: "Canon Market overview",
      description:
        "The market at a glance: number of live listings, total ask in ada, floor price, lowest/median/highest contractual IRR (ada listings), the platform fee, the treasury and market script, with explorer links. " +
        "Use it to describe the market as a whole; use canon_market or canon_screen for the listings themselves.",
      inputSchema: {},
      annotations: ro,
    },
    async () => {
      const s = await marketState(reader);
      if (!s) return json(NOT_DEPLOYED(reader.dep.network));
      const inAda = s.live.filter((p) => p.l.datum.currency.policyId === "");
      const prices = inAda.map((p) => p.l.datum.price);
      const irrs = inAda.map((p) => p.irr).filter((x): x is number => x !== null);
      const totalAsk = prices.reduce((a, b) => a + b, 0n);
      return json({
        chainTime: iso(s.now),
        network: reader.dep.network,
        listings: s.live.length,
        listingsPricedInAda: inAda.length,
        listingsPricedInTokens: s.live.length - inAda.length,
        unbuyableListings: s.unbuyable.length,
        totalAsk: amountIn(totalAsk, { policyId: "", assetName: "" }),
        floorPrice: prices.length ? amountIn(prices.reduce((a, b) => (b < a ? b : a)), { policyId: "", assetName: "" }) : null,
        contractualIrr: {
          over: irrs.length,
          floor: pct(irrs.length ? Math.min(...irrs) : null),
          median: pct(median(irrs)),
          max: pct(irrs.length ? Math.max(...irrs) : null),
        },
        feeBps: s.m.params.feeBps,
        fee: `${s.m.params.feeBps / 100}% of the price, rounded down, to the treasury`,
        treasury: s.m.params.treasury,
        marketScript: { address: s.m.scriptAddress, hash: s.m.scriptHash },
        canonPolicy: s.m.params.canonPolicy,
        explorer: {
          market: `${EXPLORER}/address/${s.m.scriptAddress}`,
          treasury: `${EXPLORER}/address/${s.m.params.treasury}`,
        },
      });
    },
  );

  return server;
}

// ------------------------------------------------------------------ entry point

/** A key from the environment, else from app/.env (the same key the app uses). */
function envKey(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  try {
    const line = readFileSync(resolve(here, "../app/.env"), "utf8")
      .split("\n")
      .find((l) => l.trim().startsWith(`${name}=`));
    return line?.split("=").slice(1).join("=").trim() || undefined;
  } catch {
    return undefined;
  }
}

function readerFromEnv(): CanonReader {
  const dep = loadDeployment();
  // As in the app: a Blockfrost project id if set, otherwise Demeter.
  const blockfrost = envKey("BLOCKFROST_PROJECT_ID");
  const demeter = envKey("DEMETER_API_KEY");
  if (!demeter && !blockfrost) throw new Error("Set DEMETER_API_KEY or BLOCKFROST_PROJECT_ID (preprod), in the environment or in app/.env");
  const provider = blockfrost
    ? new BlockfrostProvider(blockfrost)
    : new BlockfrostProvider(`https://${demeter}.cardano-${dep.network}.blockfrost-m1.demeter.run/api/v0`);
  return new CanonReader(provider as unknown as Fetcher, dep);
}

/** The provider's Blockfrost-compatible API, for the /chain relay. */
export type Upstream = { base: string; headers: Record<string, string> };

function upstreamFromEnv(): Upstream {
  const network = loadDeployment().network;
  const blockfrost = envKey("BLOCKFROST_PROJECT_ID");
  const demeter = envKey("DEMETER_API_KEY");
  if (process.env.CHAIN_UPSTREAM) return { base: process.env.CHAIN_UPSTREAM, headers: {} };
  return blockfrost
    ? { base: `https://cardano-${network}.blockfrost.io/api/v0`, headers: { project_id: blockfrost } }
    : { base: `https://${demeter}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`, headers: {} };
}

async function main() {
  const reader = readerFromEnv();
  if (!process.argv.includes("--http")) {
    await makeServer(reader).connect(new StdioServerTransport());
    return;
  }
  startHttp(reader, Number(process.env.PORT ?? 8787), undefined, upstreamFromEnv());
}

const BROWSER_PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Canon MCP server</title>
<style>body{font:16px/1.55 system-ui,sans-serif;max-width:44rem;margin:3rem auto;padding:0 1.2rem;color:#1d2330}code,pre{background:#f1f3f6;border-radius:6px}code{padding:.1em .35em}pre{padding:.8rem 1rem;overflow:auto}</style>
<h1>Canon MCP server</h1>
<p>This address is an <a href="https://modelcontextprotocol.io">MCP</a> endpoint for AI agents, not a web page. It is <b>read only</b>: it lists the Canon leases and the Canon Market listings on Cardano preprod, prices lessor positions and explains the rules. It never signs or submits.</p>
<p>Connect an MCP client to this URL (Streamable HTTP). With Claude Code:</p>
<pre>claude mcp add --transport http canon https://canon-mcp-urmd.onrender.com/mcp</pre>
<p>Tools: <code>canon_protocol</code>, <code>canon_leases</code>, <code>canon_lease</code>, <code>canon_yield</code>, <code>canon_quote</code>, <code>canon_explain</code>, and for Canon Market <code>canon_market</code>, <code>canon_market_listing</code>, <code>canon_screen</code>, <code>canon_market_stats</code>.</p>
<p>Try the app itself, nothing to install: <a href="https://javierpmateos.github.io/canon/">javierpmateos.github.io/canon</a> · Code: <a href="https://github.com/javierpmateos/canon">github.com/javierpmateos/canon</a></p>
</html>`;

/** The largest /mcp request body, in bytes. */
const MCP_MAX_BODY = 64 * 1024;
/** Requests per client address per minute, so one client cannot exhaust the provider's quota. */
const RATE_PER_MIN = 60;
const hits = new Map<string, { from: number; n: number }>();
function allowed(ip: string): boolean {
  const now = Date.now();
  const h = hits.get(ip);
  if (!h || now - h.from > 60_000) {
    if (hits.size > 10_000) hits.clear();
    hits.set(ip, { from: now, n: 1 });
    return true;
  }
  return ++h.n <= RATE_PER_MIN;
}

// ------------------------------------------------------------------ chain relay
//
// The app on GitHub Pages is a static site: it cannot hold the provider key.
// /chain relays the few Blockfrost calls a browser wallet session makes, with
// this server's key, so a visitor with Lace can use Canon on preprod with
// nothing installed. Reads of chain data and the submission of transactions the
// visitor already signed; nothing else. The key never reaches the browser.

/** Reads the app makes (Mesh's BlockfrostProvider). */
const CHAIN_GET = /^\/(addresses|assets|blocks|epochs|txs|scripts|accounts)\/[A-Za-z0-9_\-/]+$/;
/** Writes: a signed transaction, or one to evaluate (the visitor's own, unsigned). */
const CHAIN_POST: Record<string, { type: string; max: number }> = {
  "/tx/submit": { type: "application/cbor", max: 32 * 1024 },
  "/utils/txs/evaluate/utxos": { type: "application/json", max: 256 * 1024 },
};
/** Per client address, and for everyone together, per minute: a session polls the tip every few seconds. */
const CHAIN_PER_IP = 600;
const CHAIN_TOTAL = 6000;
const chainHits = new Map<string, { from: number; n: number }>();
let chainTotal = { from: 0, n: 0 };
function chainAllowed(ip: string): boolean {
  const now = Date.now();
  if (now - chainTotal.from > 60_000) chainTotal = { from: now, n: 0 };
  // The client's own limit first: requests it is refused do not count against
  // everyone's budget, so one client cannot lock all the others out.
  const h = chainHits.get(ip);
  if (!h || now - h.from > 60_000) {
    if (chainHits.size > 10_000) chainHits.clear();
    chainHits.set(ip, { from: now, n: 1 });
  } else if (++h.n > CHAIN_PER_IP) return false;
  return ++chainTotal.n <= CHAIN_TOTAL;
}
/** The tip and the protocol parameters are what every session asks for most: keep them briefly. */
const CHAIN_CACHE_MS: Record<string, number> = { "/blocks/latest": 2_000, "/epochs/latest/parameters": 60_000 };
const chainCache = new Map<string, { at: number; status: number; type: string; body: Buffer }>();

async function readBody(req: import("node:http").IncomingMessage, max: number): Promise<Buffer | null> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) return null;
    parts.push(c as Buffer);
  }
  return Buffer.concat(parts);
}

async function relayChain(
  req: import("node:http").IncomingMessage,
  res: import("node:http").ServerResponse,
  upstream: Upstream,
  sub: string,
  query: string,
) {
  const send = (status: number, type: string, body: Buffer | string) => {
    res.writeHead(status, { "content-type": type });
    res.end(body);
  };
  let init: RequestInit;
  if (req.method === "GET") {
    if (!CHAIN_GET.test(sub) || sub.includes("..")) return send(404, "application/json", '{"error":"not relayed"}');
    const ttl = CHAIN_CACHE_MS[sub];
    const hit = ttl && !query ? chainCache.get(sub) : undefined;
    if (hit && Date.now() - hit.at < ttl!) return send(hit.status, hit.type, hit.body);
    init = { method: "GET", headers: upstream.headers };
  } else if (req.method === "POST" && CHAIN_POST[sub]) {
    const rule = CHAIN_POST[sub]!;
    if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith(rule.type)) return send(415, "application/json", '{"error":"content type"}');
    if (Number(req.headers["content-length"] ?? 0) > rule.max) return send(413, "application/json", '{"error":"too large"}');
    let body: Buffer | null;
    try {
      body = await readBody(req, rule.max);
    } catch {
      // The client went away mid-body (aborted upload): nothing to answer, and
      // the rejection must not escape the request handler (it would end the process).
      return void res.destroy();
    }
    if (!body) return send(413, "application/json", '{"error":"too large"}');
    init = { method: "POST", headers: { ...upstream.headers, "content-type": rule.type }, body };
  } else {
    return send(405, "application/json", '{"error":"method"}');
  }
  try {
    const r = await fetch(upstream.base + sub + query, { ...init, signal: AbortSignal.timeout(30_000) });
    const body = Buffer.from(await r.arrayBuffer());
    const type = r.headers.get("content-type") ?? "application/json";
    if (req.method === "GET" && CHAIN_CACHE_MS[sub] && !query && r.ok) chainCache.set(sub, { at: Date.now(), status: r.status, type, body });
    send(r.status, type, body);
  } catch {
    send(502, "application/json", '{"error":"upstream unavailable"}');
  }
}

/** MCP over Streamable HTTP (stateless, JSON responses) at /mcp. Binds to
 * localhost unless HOST says otherwise (the hosted service sets 0.0.0.0). */
export function startHttp(reader: CanonReader, port: number, host = process.env.HOST ?? (process.env.RENDER ? "0.0.0.0" : "127.0.0.1"), upstream?: Upstream) {
  return createServer(async (req, res) => {
    // CORS, so browser-based agents and inspectors can connect.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "content-type, mcp-session-id, mcp-protocol-version, accept");
    res.setHeader("Access-Control-Expose-Headers", "mcp-session-id");
    if (req.method === "OPTIONS") return void res.writeHead(204).end();
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      return void res.end("Canon MCP server (read only). Connect an MCP client to /mcp. https://github.com/javierpmateos/canon\n");
    }
    // The hosting proxy appends the client's address last; earlier entries come from the client.
    const ip = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "").split(",").at(-1)!.trim();
    if (upstream && path.startsWith("/chain/")) {
      if (!chainAllowed(ip)) {
        res.writeHead(429, { "retry-after": "60" });
        return void res.end();
      }
      const url = req.url ?? "/";
      const q = url.indexOf("?");
      return void (await relayChain(req, res, upstream, path.slice("/chain".length), q < 0 ? "" : url.slice(q)).catch(() => res.destroy()));
    }
    if (path !== "/mcp") return void res.writeHead(404).end();
    if (!allowed(ip)) {
      res.writeHead(429, { "retry-after": "60" });
      return void res.end();
    }
    // A person opening the link in a browser gets a page that says how to
    // connect; MCP clients (which never ask for HTML) still get the 405 below.
    if (req.method === "GET" && (req.headers.accept ?? "").includes("text/html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return void res.end(BROWSER_PAGE);
    }
    if (req.method !== "POST") {
      // Stateless server: no server-sent stream to resume.
      res.writeHead(405, { allow: "POST" });
      return void res.end();
    }
    // Tool calls are small: refuse large bodies before parsing them (a chunked
    // body has no Content-Length: the transport enforces the same bound).
    if (Number(req.headers["content-length"] ?? 0) > MCP_MAX_BODY) {
      res.writeHead(413);
      return void res.end();
    }
    // Stateless: a fresh server and transport per request.
    const server = makeServer(reader);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: MCP_MAX_BODY });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (e) {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: String(e) }, id: null }));
    }
  }).listen(port, host, () => console.error(`Canon MCP (read only) on http://${host}:${port}/mcp`));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
