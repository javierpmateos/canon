// Adapter between the app session and Canon Market (../off-chain/src/market.ts).
// Like ./canon.ts, every action returns an UNSIGNED tx in hex: the app shows
// its anatomy, has the wallet sign, submits and waits.
//
// Market parameters:
//   - preprod (a browser wallet): the `market` block committed in
//     deployments/preprod.json, used only if it trades the deployed Canon policy;
//   - demo / devnet: computed here with the same rule as `marketDeploymentFor`
//     (fee 100 bps, treasury = the enterprise address of the Settings owner
//     key) against that session's Canon deployment. A spending script with no
//     mint needs no transaction to exist, so the demo market is the same
//     validator, parameterised for the demo's Canon policy.

import { buildEnterpriseAddress } from "@meshsdk/core-cst";
import type { CanonConfig } from "@offchain/canon-settings";
import type { CanonContract, Currency, Lease } from "@offchain/canon";
import { type Listing, MarketContract, type MarketDeployment, marketFee, type MarketParams } from "@offchain/market";
import type { SettingsDeployment } from "@offchain/settings";
import { NEAR_TERM_MS, presentValue, type PositionQuote, QUOTE_RATES, quotePosition } from "@offchain/valuation";
import { annualizedIrr } from "@offchain/yield";
import { payerOf, type Session } from "../chain/session";

export type { Listing } from "@offchain/market";

const committed = import.meta.glob("../../../deployments/*.json", { eager: true, import: "default" }) as Record<
  string,
  { network: string; market?: MarketDeployment }
>;

/** Default market parameters for a Canon deployment (the rule of `marketDeploymentFor`). */
function localParams(canonPolicy: string, deployment: SettingsDeployment, networkId: 0 | 1): MarketParams {
  const treasury = buildEnterpriseAddress(networkId, deployment.authKeyHash as never).toAddress().toBech32().toString();
  return { canonPolicy, treasury, feeBps: 100 };
}

/** The market parameters for this session, or null when no market trades its Canon policy. */
export function marketParams(s: Session, deployment: SettingsDeployment, canon: CanonContract): MarketParams | null {
  if (s.mode === "wallet") {
    const m = Object.values(committed).find((d) => d.network === "preprod")?.market;
    return m && m.params.canonPolicy === canon.policyId ? m.params : null;
  }
  return localParams(canon.policyId, deployment, s.networkId);
}

// Applying the parameters to the validator is not free: one contract per session and parameters.
const cache = new Map<string, { session: Session; contract: MarketContract }>();

export function marketApi(s: Session, canon: CanonContract, params: MarketParams) {
  const key = `${s.address}|${params.canonPolicy}|${params.treasury}|${params.feeBps}`;
  let hit = cache.get(key);
  if (!hit || hit.session !== s) {
    hit = { session: s, contract: new MarketContract({ provider: s.provider, network: s.network, wallet: payerOf(s), canon, params }) };
    cache.set(key, hit);
  }
  const contract = hit.contract;
  return {
    contract,
    params,
    listings: (): Promise<Listing[]> => contract.listings(),
    list: async (leaseId: string, price: bigint) => (await contract.list({ leaseId, price })).tx,
    cancel: async (l: Listing) => (await contract.cancel(l)).tx,
    /** Buy and, in the same transaction, make the lease pay the buyer. */
    buy: async (l: Listing) => (await contract.buy(l, { now: await s.chainNowMs() })).tx,
  };
}

export type MarketApi = ReturnType<typeof marketApi>;

/** `<txHash>-<outputIndex>`: the reference a deep link `#market/<ref>` carries. */
export const listingRef = (l: Listing) => `${l.utxo.input.txHash}-${l.utxo.input.outputIndex}`;

/**
 * What the seller receives: the price net of the fee (the whole price when it
 * is paid to the treasury itself) plus, on a buy, the ada the seller locked
 * with the token in the listing (`MarketContract.buyParts` returns it).
 */
export function saleSplit(price: bigint, payTo: string, params: MarketParams, listing?: Listing) {
  const fee = payTo === params.treasury ? 0n : marketFee(price, params.feeBps);
  const locked = BigInt(listing?.utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
  return { fee, net: price - fee, locked };
}

export const DAY_MS = 86_400_000;
const MONTH_MS = (365.25 / 12) * DAY_MS;

export type Quote = PositionQuote & {
  /** Demo clock: the lease's period was valued as a month (see `quoteFor`). */
  scaled: boolean;
  /** Whether an annual rate means anything for this lease (periods of a day or more, or the demo clock). */
  rated: boolean;
};

/**
 * Quote a lessor position at `price` (off-chain/src/valuation.ts).
 *
 * Demo and devnet leases run on minutes so a demo user sees installments fall
 * due; an annual rate over minutes is meaningless. With `demoClock`, a lease
 * whose period is under a day is valued as if each period were a month
 * (every flow's distance from now is stretched by the same factor). The UI
 * says so wherever such a number appears. On preprod nothing is scaled.
 */
export function quoteFor(lease: Lease, price: bigint, now: number, config: CanonConfig | undefined, demoClock: boolean): Quote {
  const q = quotePosition(lease, price, now, config);
  const period = lease.datum.terms.period;
  if (period >= DAY_MS) return { ...q, scaled: false, rated: true };
  if (!demoClock || q.flows.length === 0) return { ...q, scaled: false, rated: false };
  const k = MONTH_MS / period;
  const flows = q.flows.map((f) => ({ ...f, at: now + Math.max(0, f.at - now) * k }));
  const risks: PositionQuote["risks"] = q.risks.filter((r) => r !== "near-term");
  if (Math.max(...flows.map((f) => f.at)) - now <= NEAR_TERM_MS) risks.push("near-term");
  return {
    ...q,
    flows,
    presentValues: QUOTE_RATES.map((rate) => ({ rate, value: presentValue(flows, rate, now) })),
    irr: annualizedIrr(flows, price, now),
    risks,
    scaled: true,
    rated: true,
  };
}

export const sameCurrency = (a: Currency, b: Currency) => a.policyId === b.policyId && a.assetName === b.assetName;
