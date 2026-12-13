import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeDatum,
  guard,
  minCoin,
  mConStr0,
  mConStr1,
  mOutputReference,
  type NetworkInput,
  output,
  referenceInput,
  resolveScriptHash,
  serializeAddressObj,
  serializeData,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";
import { Address, buildEnterpriseAddress } from "@meshsdk/core-cst";

import { addressData, CanonContract, type Currency, keyHashOfAddress, type Lease, lessorName } from "./canon.js";
import { findValidator, type GiftCardProvider, LANGUAGE_VERSION } from "./contract.js";
import { bundledBlueprint } from "./blueprint.generated.js";

// Off-chain bindings for Canon Market (on-chain/validators/market.ak, spec/market.md):
// listings of lessor positions that anyone may buy by paying the price.
// No Node-only dependencies: usable from the browser frontend and from Node.

// ------------------------------------------------------------------ types

export type MarketParams = {
  /** The Canon policy (= script hash) whose lessor tokens are traded. */
  canonPolicy: string;
  /** Bech32 address receiving the platform fee. */
  treasury: string;
  /** Platform fee in basis points (100 = 1%), 0..10000. */
  feeBps: number;
};

export type ListingDatum = {
  /** Who may cancel: a key (signature) or a script (withdraw-0). */
  seller: { kind: "key" | "script"; hash: string };
  leaseId: string;
  /** Bech32 address receiving the price net of the fee. */
  payTo: string;
  currency: Currency;
  price: bigint;
};

export type Listing = { utxo: UTxO; datum: ListingDatum };

// ------------------------------------------------------------------ rules mirrored from on-chain

/** The platform fee of a sale, rounded down (market/logic.ak `fee`). */
export const marketFee = (price: bigint, feeBps: number) => (price * BigInt(feeBps)) / 10_000n;

const isHash28 = (h: string) => /^[0-9a-f]{56}$/i.test(h);

/**
 * Whether outputs can be sent to `address` (canon/logic.ak `payable`): a
 * Shelley address with a key or script payment credential and either no
 * stake part or an inline one; no pointer, reward or Byron address.
 */
export function isPayableAddress(address: string): boolean {
  try {
    // Base (0-3) and enterprise (6-7) addresses only.
    return [0, 1, 2, 3, 6, 7].includes(Address.fromString(address)!.getType());
  } catch {
    return false;
  }
}

/** The same plutus Address (as the validator compares them). */
const sameAddress = (a: string, b: string) => serializeData(addressData(a)) === serializeData(addressData(b));

/** Whether `address` carries a stake credential. */
const hasStake = (address: string) => [0, 1, 2, 3, 4, 5].includes(Address.fromString(address)!.getType());

function checkCurrency(c: Currency): void {
  const ada = c.policyId === "" && c.assetName === "";
  if (!ada && (!isHash28(c.policyId) || !/^([0-9a-f]{2}){0,32}$/i.test(c.assetName)))
    throw new Error("The price currency must be ada or a native token (28-byte policy id, asset name up to 32 bytes)");
}

/** Throws a clear error for a listing the validator would never let anyone
 * buy (spec/market.md, Buy rule 2). With `canonPolicy`, also refuses a price
 * in a Canon token. */
export function checkListingDatum(d: ListingDatum, canonPolicy?: string): void {
  if (d.price <= 0n) throw new Error("The price must be positive");
  if (canonPolicy !== undefined && d.currency.policyId === canonPolicy)
    throw new Error("The price cannot be in a Canon token (the buyer could pay with the very token it takes)");
  if (!isHash28(d.leaseId)) throw new Error("The lease id must be 28 bytes of hex");
  if (!isHash28(d.seller.hash)) throw new Error("The seller credential must be a 28-byte hash");
  if (!isPayableAddress(d.payTo)) throw new Error(`The price cannot be paid to ${d.payTo}: not a payable address`);
  checkCurrency(d.currency);
}

// ------------------------------------------------------------------ Plutus data

const credentialData = (c: ListingDatum["seller"]): Data => (c.kind === "key" ? mConStr0([c.hash]) : mConStr1([c.hash]));

/** The datum as on chain: Constr 0 [seller, lease_id, pay_to, price_policy, price_name, price]. */
export function listingDatumData(d: ListingDatum): Data {
  return mConStr0([
    credentialData(d.seller),
    d.leaseId,
    addressData(d.payTo),
    d.currency.policyId,
    d.currency.assetName,
    d.price,
  ]);
}

type Json = { constructor?: number | bigint; fields?: Json[]; bytes?: string; int?: number | bigint };

/** Decodes a listing datum (CBOR hex); throws on any other shape. */
export function decodeListingDatum(cbor: string, networkId: number): ListingDatum {
  const j = deserializeDatum<Json>(cbor);
  const f = j.fields;
  if (Number(j.constructor) !== 0 || f?.length !== 6) throw new Error("Not a listing datum");
  const [seller, leaseId, payTo, policy, name, price] = f as [Json, Json, Json, Json, Json, Json];
  const kind = Number(seller.constructor);
  if ((kind !== 0 && kind !== 1) || seller.fields?.length !== 1 || seller.fields[0]!.bytes === undefined)
    throw new Error("Not a listing datum: seller");
  for (const b of [leaseId, policy, name]) if (b.bytes === undefined) throw new Error("Not a listing datum: bytes");
  if (price.int === undefined) throw new Error("Not a listing datum: price");
  return {
    seller: { kind: kind === 0 ? "key" : "script", hash: seller.fields[0]!.bytes! },
    leaseId: leaseId.bytes!,
    payTo: serializeAddressObj(payTo as never, networkId),
    currency: { policyId: policy.bytes!, assetName: name.bytes! },
    price: BigInt(price.int),
  };
}

// Redeemers (constructor order as in on-chain/lib/market/types.ak)
export const MarketBuy: Data = mConStr0([]);
export const MarketCancel: Data = mConStr1([]);

// ------------------------------------------------------------------ script

/** The market validator with its parameters applied (canon_policy, treasury, fee_bps). */
export function marketValidatorCode(p: MarketParams): string {
  if (bundledBlueprint === null) {
    throw new Error("No blueprint bundled: build the on-chain component, then the off-chain one.");
  }
  if (!isHash28(p.canonPolicy)) throw new Error("canonPolicy must be a 28-byte policy id in hex");
  if (!Number.isInteger(p.feeBps) || p.feeBps < 0 || p.feeBps > 10_000) throw new Error("feeBps must be an integer in 0..10000");
  if (!isPayableAddress(p.treasury)) throw new Error(`The treasury ${p.treasury} is not a payable address`);
  return applyParamsToScript(findValidator(bundledBlueprint, "market.market.spend"), [
    p.canonPolicy,
    addressData(p.treasury),
    BigInt(p.feeBps),
  ]);
}

// ------------------------------------------------------------------ contract

export type MarketInput = {
  provider: GiftCardProvider;
  network: NetworkInput;
  /** Pays, signs, receives change (seller when listing/cancelling, buyer when buying). */
  wallet: TxWallet;
  canon: CanonContract;
  params: MarketParams;
};

type ValueMap = Record<string, bigint>;
const valueOf = (u: UTxO): ValueMap => {
  const v: ValueMap = {};
  for (const a of u.output.amount) v[a.unit] = (v[a.unit] ?? 0n) + BigInt(a.quantity);
  return v;
};
const unitOf = (c: Currency) => (c.policyId === "" ? "lovelace" : c.policyId + c.assetName);

/** How long a buy transaction stays valid after `now` (ms). */
export const BUY_TTL_MS = 180_000;

export class MarketContract {
  readonly script: { code: string; version: typeof LANGUAGE_VERSION };
  readonly scriptHash: string;
  private readonly builder: TxBuilder;
  private readonly _address: string;

  constructor(private readonly input: MarketInput) {
    if (input.params.canonPolicy !== input.canon.policyId)
      throw new Error("The market's canonPolicy is not the policy of the Canon contract given");
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    const code = marketValidatorCode(input.params);
    this.script = { code, version: LANGUAGE_VERSION };
    this.scriptHash = resolveScriptHash(code, LANGUAGE_VERSION);
    // An enterprise script address: listings carry no stake credential.
    this._address = this.builder.scriptAddress(this.script);
    if (hasStake(this._address)) throw new Error("internal: the market address must have no stake credential");
  }

  get address(): string {
    return this._address;
  }

  private get networkId(): number {
    return this._address.startsWith("addr_test") ? 0 : 1;
  }

  private lessorUnit = (leaseId: string) => this.input.params.canonPolicy + lessorName(leaseId);

  /** Whether a UTxO at the market address is a listing anyone could buy. */
  private asListing(u: UTxO): Listing | null {
    if (!u.output.plutusData || u.output.address !== this._address) return null;
    try {
      const datum = decodeListingDatum(u.output.plutusData, this.networkId);
      checkListingDatum(datum, this.input.params.canonPolicy);
      // Exactly the lessor token it advertises, plus ada.
      const { lovelace: _ada, ...assets } = valueOf(u);
      const units = Object.keys(assets);
      if (units.length !== 1 || assets[this.lessorUnit(datum.leaseId)] !== 1n) return null;
      return { utxo: u, datum };
    } catch {
      return null;
    }
  }

  /** Every well-formed listing that holds exactly its lessor token. */
  async listings(): Promise<Listing[]> {
    const utxos = await this.input.provider.fetchAddressUTxOs(this._address);
    return utxos.map((u) => this.asListing(u)).filter((l): l is Listing => l !== null);
  }

  /**
   * List the lessor position of a lease held by the wallet. The seller is the
   * wallet's payment key (it alone may cancel); the price goes, net of the
   * fee, to `payTo` (default: the wallet's address).
   */
  async list(p: { leaseId: string; price: bigint; currency?: Currency; payTo?: string }): Promise<BuiltTx> {
    const payer = await this.builder.readPayer(this.input.wallet);
    const sellerKey = keyHashOfAddress(payer.changeAddress);
    if (!sellerKey) throw new Error("The seller's wallet must have a key address");
    const datum: ListingDatum = {
      seller: { kind: "key", hash: sellerKey },
      leaseId: p.leaseId,
      payTo: p.payTo ?? payer.changeAddress,
      currency: p.currency ?? { policyId: "", assetName: "" },
      price: p.price,
    };
    checkListingDatum(datum, this.input.params.canonPolicy);
    if (!(await this.input.canon.lease(p.leaseId)))
      throw new Error(`Lease ${p.leaseId} is not open at the Canon script: its position cannot be sold`);
    const unit = this.lessorUnit(p.leaseId);
    const token = payer.utxos.find((u) => (u.value as Record<string, bigint | undefined>)[unit] !== undefined);
    if (!token) throw new Error("This wallet does not hold the lessor token of that lease");
    return this.builder.build(
      [
        spend.pubKey({ utxo: token, label: "lessor token" }),
        output({
          address: this._address,
          // Ada left out: the output holds the minimum it needs.
          value: { [unit]: 1n },
          datum: { type: "inline", data: listingDatumData(datum) },
          label: "listing",
        }),
      ],
      { payer: this.input.wallet },
    );
  }

  /** The seller takes the listing back (key sellers: the wallet must be the seller's key). */
  async cancel(listing: Listing): Promise<BuiltTx> {
    const { seller, leaseId } = listing.datum;
    if (seller.kind !== "key")
      throw new Error("A script seller cancels through its own script (withdraw-0): not supported here");
    const payer = await this.builder.readPayer(this.input.wallet);
    if (keyHashOfAddress(payer.changeAddress) !== seller.hash)
      throw new Error("Only the seller may cancel this listing: this wallet's key is not the seller's");
    return this.builder.build(
      [
        spend.plutus({ utxo: listing.utxo, script: this.script, redeemer: { data: MarketCancel }, label: "listing" }),
        output({ address: payer.changeAddress, value: { [this.lessorUnit(leaseId)]: 1n }, label: "lessor token" }),
        guard.pubKey({ keyHash: seller.hash }),
      ],
      { payer: this.input.wallet },
    );
  }

  /**
   * Buy a listing, atomically: pay the seller the price net of the fee and
   * the treasury the fee (both tagged with the listing's output reference),
   * take the lessor token, and `SetPayout` the lease to `payout` (default:
   * the buyer's address) so the next installment goes to the buyer. The
   * listing input carries the lessor token outside the Canon script, which is
   * the lessor's presence Canon asks for.
   *
   * When the lease already pays `payout`, or with `setPayout: false`, the
   * lease is only referenced (the market needs to see it is live), not spent.
   * The transaction is valid until `now + BUY_TTL_MS`. It mints and burns
   * nothing: a Buy never travels with an action that closes the lease
   * (Purchase, Return, Terminate, Expire burn the state token, and the
   * validator refuses that).
   */
  async buy(listing: Listing, p: { now: number; payout?: string; setPayout?: boolean }): Promise<BuiltTx> {
    const checked = this.asListing(listing.utxo);
    if (!checked) throw new Error("Not a well-formed listing at this market (wrong datum, value or address)");
    const d = checked.datum;
    const lease = await this.input.canon.lease(d.leaseId);
    if (!lease) throw new Error(`Lease ${d.leaseId} is closed: its position cannot be bought`);
    const payer = await this.builder.readPayer(this.input.wallet);
    const payout = p.payout ?? payer.changeAddress;
    if (!isPayableAddress(payout)) throw new Error(`The payout ${payout} is not a payable address`);
    const { coinsPerUtxoSize } = (await this.builder.chain()).params;
    return this.builder.build(
      // `checked`: the datum decoded from the UTxO itself, which the validator
      // will judge, rather than whatever datum the caller passed beside it.
      [...this.buyParts(checked, lease, payer.changeAddress, payout, { ...p, coinsPerUtxoSize }), validity({ until: p.now + BUY_TTL_MS })],
      { payer: this.input.wallet },
    );
  }

  /**
   * The parts of `buy` (exposed for inspection and composition). A payment
   * in ada below the ledger's minimum for its output is raised to that
   * minimum (the validator asks for at least the amount), at the buyer's cost.
   */
  buyParts(
    listing: Listing,
    lease: Lease,
    buyer: string,
    payout: string,
    opts: { setPayout?: boolean; coinsPerUtxoSize?: number } = {},
  ) {
    const d = listing.datum;
    const tag = { type: "inline" as const, data: mOutputReference(listing.utxo.input.txHash, listing.utxo.input.outputIndex) };
    const unit = unitOf(d.currency);
    // A listing paid to the treasury itself gets the whole price there, in one
    // output (Buy rules 5-6).
    const toTreasury = sameAddress(d.payTo, this.input.params.treasury);
    const fee = toTreasury ? 0n : marketFee(d.price, this.input.params.feeBps);
    const paid = (address: string, amount: bigint, label: string) => {
      const part = output({ address, value: { [unit]: amount }, datum: tag, label });
      if (unit !== "lovelace") return part;
      const min = minCoin(part, { coinsPerUtxoSize: opts.coinsPerUtxoSize ?? 4_310 });
      return amount >= min ? part : output({ address, value: { lovelace: min }, datum: tag, label });
    };
    const spendLease = opts.setPayout !== false && lease.datum.payout !== payout;
    // The ada the seller locked with the token goes back to the seller, with
    // the price (the validator only asks for the price; this is fairness).
    const locked = BigInt(listing.utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
    const sellerValue: Record<string, bigint> =
      unit === "lovelace"
        ? { lovelace: d.price - fee + locked }
        : d.price - fee > 0n
          ? { [unit]: d.price - fee, lovelace: locked }
          : { lovelace: locked }; // a 100% fee: no zero-quantity token (the ledger refuses it)
    const sellerPart = (() => {
      const label = "seller: price net of fee";
      const part = output({ address: d.payTo, value: sellerValue, datum: tag, label });
      const min = minCoin(part, { coinsPerUtxoSize: opts.coinsPerUtxoSize ?? 4_310 });
      return (sellerValue.lovelace ?? 0n) >= min
        ? part
        : output({ address: d.payTo, value: { ...sellerValue, lovelace: min }, datum: tag, label });
    })();
    return [
      spend.plutus({ utxo: listing.utxo, script: this.script, redeemer: { data: MarketBuy }, label: "listing" }),
      sellerPart,
      fee > 0n && paid(this.input.params.treasury, fee, "treasury: fee"),
      output({ address: buyer, value: { [this.lessorUnit(d.leaseId)]: 1n }, label: "lessor token (buyer)" }),
      ...(spendLease
        ? this.input.canon.setPayoutParts(lease, payout)
        : [referenceInput({ utxo: lease.utxo, label: "lease" })]),
    ];
  }
}

// ------------------------------------------------------------------ deployment

/** The `market` block of deployments/<network>.json (spec/market.md). */
export type MarketDeployment = {
  scriptHash: string;
  scriptAddress: string;
  params: MarketParams;
  /** Listings made by the CLI (`demo-listing`), with what became of them. */
  listings: { leaseId: string; price: string; listTx: string; outcome?: { kind: "bought" | "cancelled"; tx: string } }[];
};

/**
 * The market block for a Canon deployment, computed offline (a spending
 * script with no mint needs no transaction to exist): the market validator
 * applied to the deployed Canon policy, the treasury (default: the enterprise
 * address of the Settings owner key) and the fee (default 100 bps). Throws if
 * the bundled Canon validator no longer yields the deployed Canon policy.
 */
export function marketDeploymentFor(
  dep: {
    network: string;
    settings: { policyId: string; tokenName: string; address: string; authKeyHash: string };
    canon: { policyId: string };
    market?: MarketDeployment;
  },
  opts: { feeBps?: number; treasury?: string } = {},
): MarketDeployment {
  const networkId = dep.network === "mainnet" ? 1 : 0;
  const network = networkId === 1 ? "mainnet" : "preprod"; // only the network id matters here
  const canon = new CanonContract({ provider: {} as never, network, wallet: {} as never, settings: dep.settings });
  if (canon.policyId !== dep.canon.policyId)
    throw new Error(`The bundled Canon validator gives policy ${canon.policyId}, not the deployed ${dep.canon.policyId}: rebuild or redeploy first`);
  const treasury = opts.treasury ?? buildEnterpriseAddress(networkId, dep.settings.authKeyHash as never).toAddress().toBech32().toString();
  const params: MarketParams = { canonPolicy: dep.canon.policyId, treasury, feeBps: opts.feeBps ?? 100 };
  const market = new MarketContract({ provider: {} as never, network, wallet: {} as never, canon, params });
  const listings = dep.market?.scriptHash === market.scriptHash ? dep.market.listings : [];
  return { scriptHash: market.scriptHash, scriptAddress: market.address, params, listings };
}
