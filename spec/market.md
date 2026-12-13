# Canon Market: secondary market for lessor positions

A lessor position is a Canon **lessor token** (`0x00 ++ lease_id` under the
Canon policy): whoever holds it controls the lease's payout, may declare a
default, terminate, expire the purchase option and collect the purchase price.
Canon Market lets the holder **list** it at a price; **anyone** may then buy it
by paying that price, with no action from the seller. The platform keeps a fee.

## Validator `market` (on-chain/validators/market.ak)

Parameters, applied at deployment:

| Parameter | Type | Meaning |
|---|---|---|
| `canon_policy` | `PolicyId` | The Canon policy whose lessor tokens are traded. |
| `treasury` | `Address` | Where the platform fee goes. |
| `fee_bps` | `Int` | Platform fee in basis points (100 = 1%). |

A listing is a UTxO at the market script address holding one lessor token
and some ada, and an inline `ListingDatum` (the off-chain code creates it with
no stake credential; the validator does not require that):

```
ListingDatum = Constr 0 [
  seller:       Credential,   -- Constr 0 [keyHash] | Constr 1 [scriptHash]
  lease_id:     ByteArray,    -- 28 bytes
  pay_to:       Address,      -- plutus Address
  price_policy: ByteArray,    -- "" for ada
  price_name:   ByteArray,    -- "" for ada
  price:        Int,
]
MarketAction = Buy (Constr 0 []) | Cancel (Constr 1 [])
```

### Buy

Accepted when **all** hold:

1. `0 <= fee_bps <= 10000` (a deployment outside that range never trades).
2. `price > 0`, the price currency is not under the Canon policy, and `pay_to`
   is payable (28-byte hashes, no pointer).
3. The listing input holds exactly one Canon token: the lessor token of
   `lease_id`, quantity 1.
4. The lease is live: an input or reference input at the Canon script holds
   its state token (`0x01 ++ lease_id`), and the transaction does not burn it.
   A position of a lease that is closed, or being closed alongside, cannot be
   sold.
5. An output to `pay_to` carries at least `price - fee` of the price currency
   (the whole `price` when `pay_to` is the treasury) and the inline datum
   `own_ref` (the listing's `OutputReference`).
6. Unless `fee` is 0 or `pay_to` is the treasury, an output to `treasury`
   carries at least `fee`, also tagged with `own_ref`.
   `fee = price * fee_bps / 10000`, rounded down.

The buyer takes the lessor token wherever it wants. Because the listing input
is not at the Canon script, Canon counts the token in it as the lessor's
presence (R6), so **the same transaction may `SetPayout` the lease to the
buyer**: the off-chain `buy` does exactly that, so the buyer collects the next
installment.

### What the validator also implies

- Payments must carry exactly `InlineDatum(own_ref)`, so `pay_to` should be an
  address that can spend such an output (a key, or a script that accepts it).
- The Buy refuses any mint of the lease's state token, not only a burn (a mint
  is impossible anyway: Canon mints it only at origination).
- A UTxO at the market with no datum, or one that does not decode as a
  `ListingDatum`, can never be spent (neither Buy nor Cancel can prove a
  seller). Only the off-chain code creates listings.
- Any purpose other than spending (`else`) fails.

### Cancel

The `seller` credential authorises the transaction (signature for a key,
withdraw-0 for a script: contracts-library `authorization.is_authorized`).

### Double satisfaction

Every payment is tagged with the listing's own reference, so one output pays
for one listing only, and cannot be confused with a Canon installment (tagged
with the lease's reference).

## Off-chain API (off-chain/src/market.ts)

```ts
export type MarketParams = { canonPolicy: string; treasury: string /* bech32 */; feeBps: number };
export type ListingDatum = {
  seller: { kind: "key" | "script"; hash: string };
  leaseId: string;
  payTo: string;            // bech32
  currency: Currency;       // from canon.ts
  price: bigint;
};
export type Listing = { utxo: UTxO; datum: ListingDatum };

export const marketFee = (price: bigint, feeBps: number) => (price * BigInt(feeBps)) / 10_000n;
export function listingDatumData(d: ListingDatum): Data;
export function decodeListingDatum(cbor: string, networkId: number): ListingDatum;
export function checkListingDatum(d: ListingDatum, canonPolicy?: string): void; // Buy rule 2, clear errors
export function isPayableAddress(address: string): boolean;                       // canon/logic.ak `payable`
export function marketValidatorCode(p: MarketParams): string;  // parameters applied
export const MarketBuy: Data, MarketCancel: Data;              // redeemers
export const BUY_TTL_MS = 180_000;

export class MarketContract {
  constructor(input: { provider; network; wallet; canon: CanonContract; params: MarketParams });
  readonly script: { code: string; version: "V3" };
  readonly scriptHash: string;
  get address(): string;                        // enterprise script address (no stake credential)
  listings(): Promise<Listing[]>;               // well-formed listings holding ada + exactly their lessor token
  list(p: { leaseId: string; price: bigint; currency?: Currency; payTo?: string }): Promise<BuiltTx>;
  cancel(listing: Listing): Promise<BuiltTx>;   // key sellers (a script seller cancels through its own script)
  buy(listing: Listing, p: { now: number; payout?: string; setPayout?: boolean }): Promise<BuiltTx>;
  buyParts(listing, lease, buyer, payout, opts?: { setPayout?: boolean; coinsPerUtxoSize?: number }): TxPart[];
}

export type MarketDeployment = { scriptHash; scriptAddress; params: MarketParams; listings: {...}[] };
export function marketDeploymentFor(dep, opts?: { feeBps?: number; treasury?: string }): MarketDeployment;
```

`buy` spends the listing (Buy) and, unless the lease already pays `payout`
(default: the buyer's address) or `setPayout: false`, spends the lease with
`SetPayout(payout)` through `CanonContract.setPayoutParts`; otherwise the lease
is a reference input. It pays `pay_to` and the treasury with outputs tagged
with the listing's `OutputReference` (the whole price in one output when
`pay_to` is the treasury), raises an ada payment below the ledger minimum to
that minimum at the buyer's cost, sends the lessor token to the buyer, mints
nothing, and is valid until `now + BUY_TTL_MS`. `list` refuses a non-positive
price, a price in a Canon token, an unpayable `payTo` and a lease that is not
open, and creates an output of the minimum ada plus the lessor token.

## Valuation (off-chain/src/yield.ts, off-chain/src/valuation.ts)

Pure functions used by the app and the MCP server to price a position. The
flows and the IRR are those of `yield.ts` (already used by the app's investor
view and simulator and by the MCP server); `valuation.ts` adds the present
value and the quote on top, with the same conventions: effective annual rates
(compounding yearly, 365.25-day year), a flow already due counts as received
now, indexed amounts at today's index rounded up as on chain.

```ts
// yield.ts
export type Flow = { at: number; amount: bigint; kind?: "installment" | "purchase" };
export function remainingFlows(d: LeaseDatum, indexNow: bigint): Flow[] | null; // null: too many to list
export function annualizedIrr(flows: Flow[], price: bigint, now: number): number | null; // bisection; null if undefined
export const totalOf: (flows: Flow[]) => bigint;
// valuation.ts
export function presentValue(flows: Flow[], annualRate: number, now: number): number;
export function quotePosition(lease: Lease, price: bigint, now: number, config?: CanonConfig): PositionQuote;
// PositionQuote: { leaseId, price, status, overdue, nextDue, indexNow, flows, total,
//   presentValues: { rate, value }[] /* 10%, 20%, 40% */, irr, risks, assumptions }
// risks: "arrears" | "defaulted" | "index-stale" | "index-unknown" | "near-term" | "not-ada" | "too-long"
```

Assumption: the purchase price is a flow at the last due date (the lessee
may return the asset instead); every installment is paid on its due date.

## Deployment

`deployments/preprod.json` gains a `market` block: `{ scriptHash, scriptAddress,
params: { canonPolicy, treasury, feeBps }, listings }`, written offline by
`just market-deploy` (fee 100 bps, treasury = the enterprise address of the
Settings owner key `authKeyHash`, the deployer's key). A script with no minting needs no transaction to exist;
the deployment is the first listing (`just -f off-chain/Justfile demo-listing`).
