import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  guard,
  mBool,
  mConStr,
  mConStr0,
  mConStr1,
  mint,
  mOutputReference,
  mPubKeyAddress,
  mScriptAddress,
  type NetworkInput,
  output,
  referenceInput,
  resolveScriptHash,
  serializeAddressObj,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";
import { deserializeTx, getTransactionOutputs } from "@meshsdk/core-cst";
import { blake2b } from "@noble/hashes/blake2b";

import { findSettingsUtxo, findValidator, type GiftCardProvider, type SettingsRef } from "./contract.js";
import { bundledBlueprint } from "./blueprint.generated.js";
import { type CanonConfig, decodeCanonSettings } from "./canon-settings.js";

// Off-chain bindings for the Canon lease validator (on-chain/validators/canon.ak).
// No Node-only dependencies: usable from the browser frontend and from Node.
//
// A lease is one UTxO at the Canon script holding the lessee's deposit and a
// unique state token; a second unique token, the lessor token, is the lessor
// position and can be sold like any asset.

import { LANGUAGE_VERSION } from "./contract.js";

// ------------------------------------------------------------------ types

export type Currency = { policyId: string; assetName: string }; // "" / "" = ada

export type LeaseTerms = {
  currency: Currency;
  /** Installment before indexation, in the currency's smallest unit. */
  installment: bigint;
  installments: number;
  /** Due time of installment 1 (POSIX ms); then every `period` ms. */
  firstDue: number;
  period: number;
  /** Arrears tolerance before a default may be declared (ms). */
  grace: number;
  purchasePrice: bigint;
  indexed: boolean;
  /** Max age of the index for a default to be declared (ms; indexed leases). */
  indexTolerance: number;
  /** Min time between declaring a default and terminating (ms, > 0). */
  terminationDelay: number;
  /** Prepayment policy: null or absent = any installment may be paid at any
   * time; `w` (ms, >= 0) = installment k may be paid from `due(k) - w` on. */
  prepayWindow?: number | null;
  /** Late fee before indexation, owed with an installment paid after its
   * grace period (absent = 0, no fee). */
  lateFee?: bigint;
  /** Purchase-option deadline: null or absent = none; `w` (ms, >= 0) = from
   * `w` after the last due date the lessor may close a fully paid lease the
   * lessee neither bought nor returned (Expire), keeping the deposit. */
  optionWindow?: number | null;
};

export type LegalRef = {
  /** Hex hash of the signed agreement (e.g. sha256 of the PDF). */
  agreementHash: string;
  /** ISO 3166-1 alpha-2, e.g. "AR". */
  jurisdiction: string;
  /** Free-form asset reference (serial number, registry id...). */
  assetReference: string;
};

export type Lessee = { kind: "key" | "script"; hash: string };

export type LeaseDatum = {
  leaseId: string;
  lessee: Lessee;
  /** Bech32 address receiving installments. */
  payout: string;
  terms: LeaseTerms;
  legal: LegalRef;
  originIndex: bigint;
  paid: number;
  defaultDeclaredAt: number | null;
};

export type Lease = { utxo: UTxO; datum: LeaseDatum };

export type LeaseStatus = "active" | "arrears" | "defaulted" | "completed";

// ------------------------------------------------------------------ ids and amounts

// Byte helpers without Node's Buffer, so this module runs unchanged in browsers.
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
const hexOf = (s: string) => toHex(new TextEncoder().encode(s));
const textOf = (hex: string) => new TextDecoder().decode(fromHex(hex));

/** blake2b-224(tx id ++ output index as 2 big-endian bytes): as on chain. */
export function leaseIdOf(seed: { txHash: string; outputIndex: number }): string {
  const bytes = new Uint8Array([...fromHex(seed.txHash), (seed.outputIndex >> 8) & 0xff, seed.outputIndex & 0xff]);
  return toHex(blake2b(bytes, { dkLen: 28 }));
}

export const lessorName = (leaseId: string) => "00" + leaseId;
export const stateName = (leaseId: string) => "01" + leaseId;

/** `amount × indexNow / originIndex`, rounded up, if indexed. As on chain. */
export function indexedAmount(amount: bigint, terms: LeaseTerms, originIndex: bigint, indexNow: bigint): bigint {
  if (!terms.indexed) return amount;
  const num = amount * indexNow;
  return (num + originIndex - 1n) / originIndex;
}

/** The payment key hash of a key address, or null for a script address. */
export function keyHashOfAddress(address: string): string | null {
  const { pubKeyHash, scriptHash } = deserializeAddress(address);
  return pubKeyHash && !scriptHash ? pubKeyHash : null;
}

export const dueAt = (terms: LeaseTerms, k: number) => terms.firstDue + (k - 1) * terms.period;

/** From when installment `k` owes the late fee: strictly after this time
 * (judged at the transaction's upper bound), or null without a late fee. */
export const lateAfter = (terms: LeaseTerms, k: number): number | null =>
  (terms.lateFee ?? 0n) > 0n ? dueAt(terms, k) + terms.grace : null;

/** When the lessor may close a fully paid lease (strictly after), or null. */
export const optionLapsesAt = (terms: LeaseTerms): number | null =>
  terms.optionWindow == null ? null : dueAt(terms, terms.installments) + terms.optionWindow;

/** Earliest time installment `k` may be paid, or null if it may be paid any time. */
export const payableFrom = (terms: LeaseTerms, k: number): number | null =>
  terms.prepayWindow == null ? null : dueAt(terms, k) - terms.prepayWindow;

// Transactions start at a slot boundary. Slots last 1 s and start on whole
// seconds on mainnet, preprod, preview, Yaci and the demo chain.
/** The first slot start strictly after `t`: the earliest valid lower bound for
 * a rule of the form `now > t`. */
export const firstSlotAfter = (t: number) => Math.floor(t / 1000) * 1000 + 1000;
/** The first slot start at or after `t`: for rules of the form `now >= t`. */
export const firstSlotFrom = (t: number) => Math.ceil(t / 1000) * 1000;

/** Validity window of default actions (declare, terminate), in ms. */
export const DEFAULT_WINDOW_MS = 90_000;

/**
 * ERC-8348 payment-path liveness for default actions on an indexed lease, as
 * the validator checks it (on-chain/lib/canon/logic.ak `index_allows_default`):
 * the window `[from, until]` must end within `tolerance` of the current
 * observation (rule A), and start at least a recovery grace G = tolerance / 2
 * after the index became continuously fresh (rule B).
 *
 * Returns the earliest window start rule B allows and the latest window end
 * rule A allows; `null` when the index is unusable.
 */
export function indexGate(config: CanonConfig, tolerance: number): { from: number; until: number } | null {
  if (config.index <= 0n) return null;
  const grace = Math.floor(tolerance / 2);
  const regular = config.indexObservedAt - config.indexPreviousObservedAt <= tolerance;
  return {
    from: (regular ? config.indexPreviousObservedAt : config.indexObservedAt) + grace,
    until: config.indexObservedAt + tolerance,
  };
}

/** Where a lease stands at `now` (from the schedule, payments and time). With
 * the protocol `config`, default and termination times also respect the
 * index liveness rules; `blockedByIndex` says the index must be refreshed. */
export function leaseStatus(d: LeaseDatum, now: number, config?: CanonConfig): {
  status: LeaseStatus;
  nextDue: number | null;
  overdue: number;
  defaultableFrom: number | null;
  terminableFrom: number | null;
  blockedByIndex: boolean;
  /** Earliest time the next installment may be paid (null: any time). */
  payableFrom: number | null;
  /** The next installment owes the late fee if paid after this time (null: no fee). */
  lateAfter: number | null;
  /** Fully paid: earliest time the lessor may close it (Expire), or null. */
  expirableFrom: number | null;
} {
  const { terms } = d;
  if (d.paid >= terms.installments) {
    const lapse = optionLapsesAt(terms);
    return {
      status: "completed",
      nextDue: null,
      overdue: 0,
      defaultableFrom: null,
      terminableFrom: null,
      blockedByIndex: false,
      payableFrom: null,
      lateAfter: null,
      expirableFrom: lapse === null ? null : firstSlotAfter(lapse),
    };
  }
  const gate = terms.indexed && config ? indexGate(config, terms.indexTolerance) : null;
  const gated = (t: number) => (gate ? Math.max(t, firstSlotFrom(gate.from)) : t);
  const blockedByIndex = terms.indexed && !!config && (gate === null || now > gate.until);
  // Installments due strictly before `now`, by formula: a lease's datum is
  // chosen by whoever originates it, so its size cannot drive a loop here.
  const dueSoFar = now > terms.firstDue ? Math.min(terms.installments, Math.ceil((now - terms.firstDue) / terms.period)) : 0;
  const overdue = Math.max(0, dueSoFar - d.paid);
  const nextDue = dueAt(terms, d.paid + 1);
  return {
    status: d.defaultDeclaredAt !== null ? "defaulted" : overdue > 0 ? "arrears" : "active",
    nextDue,
    overdue,
    defaultableFrom: d.defaultDeclaredAt === null ? gated(firstSlotAfter(nextDue + terms.grace)) : null,
    terminableFrom: d.defaultDeclaredAt !== null ? gated(firstSlotAfter(d.defaultDeclaredAt + terms.terminationDelay)) : null,
    blockedByIndex,
    payableFrom: (() => {
      const p = payableFrom(terms, d.paid + 1);
      return p === null ? null : firstSlotFrom(p);
    })(),
    lateAfter: lateAfter(terms, d.paid + 1),
    expirableFrom: null,
  };
}

// ------------------------------------------------------------------ Plutus data

/** A bech32 address as plutus `Address` data (as on chain). */
export function addressData(bech32: string): Data {
  const a = deserializeAddress(bech32);
  const stake = a.stakeCredentialHash || a.stakeScriptCredentialHash || undefined;
  const stakeIsScript = !!a.stakeScriptCredentialHash;
  return a.pubKeyHash
    ? mPubKeyAddress(a.pubKeyHash, stake, stakeIsScript)
    : mScriptAddress(a.scriptHash, stake, stakeIsScript);
}

const credentialData = (c: Lessee): Data => (c.kind === "key" ? mConStr0([c.hash]) : mConStr1([c.hash]));
const option = (v: Data | null): Data => (v === null ? mConStr1([]) : mConStr0([v]));

export function leaseDatumData(d: LeaseDatum): Data {
  const t = d.terms;
  return mConStr0([
    d.leaseId,
    credentialData(d.lessee),
    addressData(d.payout),
    mConStr0([
      t.currency.policyId,
      t.currency.assetName,
      t.installment,
      BigInt(t.installments),
      BigInt(t.firstDue),
      BigInt(t.period),
      BigInt(t.grace),
      t.purchasePrice,
      mBool(t.indexed),
      BigInt(t.indexTolerance),
      BigInt(t.terminationDelay),
      option(t.prepayWindow == null ? null : BigInt(t.prepayWindow)),
      t.lateFee ?? 0n,
      option(t.optionWindow == null ? null : BigInt(t.optionWindow)),
    ]),
    mConStr0([d.legal.agreementHash, hexOf(d.legal.jurisdiction), hexOf(d.legal.assetReference)]),
    d.originIndex,
    BigInt(d.paid),
    option(d.defaultDeclaredAt === null ? null : BigInt(d.defaultDeclaredAt)),
  ]);
}

type Json = {
  constructor?: number | bigint;
  fields?: Json[];
  bytes?: string;
  int?: number | bigint;
};
const c = (v: Json | undefined) => Number(v?.constructor);
const int = (v: Json | undefined) => BigInt(v!.int!);
const bytes = (v: Json | undefined) => v!.bytes!;

export function decodeLeaseDatum(cbor: string, networkId: number): LeaseDatum {
  const j = deserializeDatum<Json>(cbor);
  const [id, lessee, payout, terms, legal, originIndex, paid, declared] = j.fields!;
  const t = terms!.fields!;
  const l = legal!.fields!;
  return {
    leaseId: bytes(id),
    lessee: { kind: c(lessee) === 0 ? "key" : "script", hash: bytes(lessee!.fields![0]) },
    payout: serializeAddressObj(payout as never, networkId),
    terms: {
      currency: { policyId: bytes(t[0]), assetName: bytes(t[1]) },
      installment: int(t[2]),
      installments: Number(int(t[3])),
      firstDue: Number(int(t[4])),
      period: Number(int(t[5])),
      grace: Number(int(t[6])),
      purchasePrice: int(t[7]),
      indexed: c(t[8]) === 1,
      indexTolerance: Number(int(t[9])),
      terminationDelay: Number(int(t[10])),
      prepayWindow: c(t[11]) === 0 ? Number(int(t[11]!.fields![0])) : null,
      lateFee: int(t[12]),
      optionWindow: c(t[13]) === 0 ? Number(int(t[13]!.fields![0])) : null,
    },
    legal: { agreementHash: bytes(l[0]), jurisdiction: textOf(bytes(l[1])), assetReference: textOf(bytes(l[2])) },
    originIndex: int(originIndex),
    paid: Number(int(paid)),
    defaultDeclaredAt: c(declared) === 0 ? Number(int(declared!.fields![0])) : null,
  };
}

// ------------------------------------------------------------------ lessor-position sale

/** What the seller of a lessor position agreed to (see `buyLessorPosition`). */
export type LessorSale = {
  /** Every UTxO the seller's wallet holds (e.g. its `getUtxos()`). */
  sellerUtxos: UTxO[];
  /** Where the price and the rest of the token's UTxO must go. */
  sellerAddress: string;
  /** The lessor token on sale (`CanonContract.lessorUnit(leaseId)`). */
  lessorUnit: string;
  /** The agreed price, in lovelace. */
  price: bigint;
};

/**
 * The seller's check of a sale built by the buyer, before co-signing. Throws
 * unless the transaction (CBOR hex) spends exactly one of the seller's UTxOs,
 * the one holding the lessor token; uses none of them as collateral; carries
 * no certificate, withdrawal, vote or proposal (the seller's keys could be
 * asked to witness them); and pays the seller's address at least the rest of
 * that UTxO plus the price.
 */
export function checkLessorSale(txHex: string, sale: LessorSale): void {
  const body = deserializeTx(txHex).body();
  const ref = (i: { transactionId(): unknown; index(): bigint }) => `${String(i.transactionId())}#${Number(i.index())}`;
  const mine = new Map(sale.sellerUtxos.map((u) => [`${u.input.txHash}#${u.input.outputIndex}`, u]));
  const spent = body
    .inputs()
    .values()
    .map(ref)
    .filter((r) => mine.has(r))
    .map((r) => mine.get(r)!);
  if (spent.length !== 1 || valueOf(spent[0]!)[sale.lessorUnit] !== 1n) {
    throw new Error(`The sale must spend one UTxO of the seller's, the one holding the lessor token; it spends ${spent.length}`);
  }
  if ((body.collateral()?.values() ?? []).some((i) => mine.has(ref(i)))) {
    throw new Error("The sale uses a UTxO of the seller's as collateral");
  }
  if (
    (body.certs()?.values().length ?? 0) > 0 ||
    (body.withdrawals()?.size ?? 0) > 0 ||
    body.votingProcedures() !== undefined ||
    body.proposalProcedures() !== undefined
  ) {
    throw new Error("The sale carries certificates, withdrawals or governance actions");
  }
  const { [sale.lessorUnit]: _token, ...owed } = valueOf(spent[0]!);
  owed.lovelace = (owed.lovelace ?? 0n) + sale.price;
  const got: ValueMap = {};
  for (const o of getTransactionOutputs(txHex)) {
    if (o.output.address !== sale.sellerAddress) continue;
    for (const a of o.output.amount) got[a.unit] = (got[a.unit] ?? 0n) + BigInt(a.quantity);
  }
  for (const [unit, q] of Object.entries(owed)) {
    if ((got[unit] ?? 0n) < q) throw new Error(`The seller would receive ${got[unit] ?? 0n} ${unit}, not ${q}`);
  }
}

// Redeemers (constructor order as in on-chain/lib/canon/types.ak)
const Originate = (seed: { txHash: string; outputIndex: number }) =>
  mConStr0([mOutputReference(seed.txHash, seed.outputIndex)]);
const Burn = mConStr1([]);
const Pay = mConStr(0, []);
const Purchase = mConStr(1, []);
const Return = mConStr(2, []);
const DeclareDefault = mConStr(3, []);
const Terminate = mConStr(4, []);
const SetPayout = (payout: string) => mConStr(5, [addressData(payout)]);
const Expire = mConStr(6, []);

// ------------------------------------------------------------------ contract

export type CanonInput = {
  provider: GiftCardProvider;
  network: NetworkInput;
  /** Pays, signs, receives change. */
  wallet: TxWallet;
  /** Canon's Settings instance (index + origination switch). */
  settings: SettingsRef;
};

export function canonValidatorCode(): string {
  if (bundledBlueprint === null) {
    throw new Error("No blueprint bundled: build the on-chain component, then the off-chain one.");
  }
  return findValidator(bundledBlueprint, "canon.canon.mint");
}

type ValueMap = Record<string, bigint>;
const valueOf = (u: UTxO): ValueMap =>
  Object.fromEntries(u.output.amount.map((a) => [a.unit, BigInt(a.quantity)]));
const unitOf = (cur: Currency) => (cur.policyId === "" ? "lovelace" : cur.policyId + cur.assetName);

export class CanonContract {
  readonly script: { code: string; version: typeof LANGUAGE_VERSION };
  readonly policyId: string;
  readonly address: string;
  private readonly builder: TxBuilder;

  constructor(private readonly input: CanonInput) {
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    const code = applyParamsToScript(canonValidatorCode(), [input.settings.policyId, input.settings.tokenName]);
    this.script = { code, version: LANGUAGE_VERSION };
    this.policyId = resolveScriptHash(code, LANGUAGE_VERSION);
    this.address = this.builder.scriptAddress(this.script);
  }

  private get networkId(): number {
    return this.address.startsWith("addr_test") ? 0 : 1;
  }

  lessorUnit = (leaseId: string) => this.policyId + lessorName(leaseId);
  stateUnit = (leaseId: string) => this.policyId + stateName(leaseId);

  private async settingsUtxo(): Promise<UTxO> {
    const utxo = await findSettingsUtxo(this.input.provider, this.input.settings);
    if (!utxo) throw new Error("Canon Settings UTxO not found. Launch Settings first.");
    return utxo;
  }

  async indexNow(): Promise<{ utxo: UTxO; index: bigint; observedAt: number; paused: boolean; config: CanonConfig }> {
    const utxo = await this.settingsUtxo();
    const { config } = decodeCanonSettings(utxo.output.plutusData!).state;
    return { utxo, index: config.index, observedAt: config.indexObservedAt, paused: config.originationsPaused, config };
  }

  /** Window for a default action: checked against the liveness rules first,
   * so the lessor gets a clear message instead of a script failure. */
  private async defaultWindow(
    lease: Lease,
    now: number,
    after: number,
  ): Promise<{ w: { from: number; until: number }; settings: UTxO | null }> {
    const t = lease.datum.terms;
    // The schedule rule is `now > after`, judged at the slot-aligned lower bound.
    if (this.window(now).from <= after) {
      throw new Error(`Too early: this action opens at ${new Date(firstSlotAfter(after)).toISOString()}`);
    }
    // A short window: the default is recorded at its upper bound, so a wide
    // one would push the termination date later than needed.
    if (!t.indexed) return { w: this.window(now, DEFAULT_WINDOW_MS), settings: null };
    const { utxo, config } = await this.indexNow();
    const gate = indexGate(config, t.indexTolerance);
    if (!gate) throw new Error("The published index is not usable (zero): no default actions until it is fixed");
    const span = Math.min(DEFAULT_WINDOW_MS, gate.until - now);
    if (span < 1_000) throw new Error("The index is stale: publish a fresh index before any default action");
    const w = this.window(now, span);
    // The window start is aligned down to a slot, so compare it, not `now`.
    if (w.from < gate.from) {
      throw new Error(`Recovery grace after an index update: default actions open at ${new Date(gate.from).toISOString()}`);
    }
    return { w, settings: utxo };
  }

  /** Every genuine lease at the script (UTxOs carrying a Canon state token). */
  async leases(): Promise<Lease[]> {
    const utxos = await this.input.provider.fetchAddressUTxOs(this.address);
    const out: Lease[] = [];
    for (const u of utxos) {
      if (!u.output.plutusData) continue;
      try {
        const datum = decodeLeaseDatum(u.output.plutusData, this.networkId);
        if (valueOf(u)[this.stateUnit(datum.leaseId)] === 1n) out.push({ utxo: u, datum });
      } catch {
        /* not a lease */
      }
    }
    return out;
  }

  async lease(leaseId: string): Promise<Lease | undefined> {
    return (await this.leases()).find((l) => l.datum.leaseId === leaseId);
  }

  /**
   * Originate a lease. The wallet is the lessee: it signs the terms and posts
   * the deposit. The lessor token goes to `lessorAddress`, and installments to
   * `payout` (default: the lessor address), which must share the lessor's
   * payment key. Two parties: the lessor's key is a required signer too. When
   * it is not the wallet's, have the lessor co-sign the built transaction
   * (`built.sign({ signers: lessorWallet })`) before submitting.
   */
  async originate(p: {
    lesseeKeyHash: string;
    lessorAddress: string;
    payout?: string;
    terms: LeaseTerms;
    legal: LegalRef;
    deposit: bigint;
  }): Promise<{ built: BuiltTx; leaseId: string }> {
    const { utxos } = await this.builder.readPayer(this.input.wallet);
    const seed = utxos[0];
    if (!seed) throw new Error("No UTxOs found in wallet");
    const lessorKey = keyHashOfAddress(p.lessorAddress);
    if (!lessorKey) throw new Error("The lessor must be a key address at origination (a script can receive the position later)");
    if (keyHashOfAddress(p.payout ?? p.lessorAddress) !== lessorKey)
      throw new Error("The payout must use the lessor's payment key at origination");
    const leaseId = leaseIdOf(seed);
    const settings = await this.indexNow();
    if (settings.paused) throw new Error("Originations are paused in Canon Settings");
    const datum: LeaseDatum = {
      leaseId,
      lessee: { kind: "key", hash: p.lesseeKeyHash },
      payout: p.payout ?? p.lessorAddress,
      terms: p.terms,
      legal: p.legal,
      originIndex: settings.index,
      paid: 0,
      defaultDeclaredAt: null,
    };
    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        mint.plutus({
          script: this.script,
          redeemer: { data: Originate(seed) },
          assets: { [lessorName(leaseId)]: 1n, [stateName(leaseId)]: 1n },
        }),
        output({
          address: this.address,
          value: { lovelace: p.deposit, [this.stateUnit(leaseId)]: 1n },
          datum: { type: "inline", data: leaseDatumData(datum) },
          label: "lease",
        }),
        output({ address: p.lessorAddress, value: { [this.lessorUnit(leaseId)]: 1n }, label: "lessor token" }),
        referenceInput({ utxo: settings.utxo, label: "settings" }),
        guard.pubKey({ keyHash: p.lesseeKeyHash }),
        ...(lessorKey !== p.lesseeKeyHash ? [guard.pubKey({ keyHash: lessorKey })] : []),
      ],
      { payer: this.input.wallet },
    );
    return { built, leaseId };
  }

  /** Time bounds aligned to slot starts, so the script sees exactly them. */
  private window(now: number, spanMs = 300_000): { from: number; until: number } {
    const from = this.builder.timeAt(this.builder.slotAt(now, "down"));
    const until = this.builder.timeAt(this.builder.slotAt(now + spanMs, "down"));
    return { from, until };
  }

  private continuing(lease: Lease, datum: LeaseDatum) {
    return output({
      address: lease.utxo.output.address,
      value: valueOf(lease.utxo),
      datum: { type: "inline", data: leaseDatumData(datum) },
      label: "lease",
    });
  }

  private tagged(lease: Lease, amount: bigint) {
    const d = lease.datum;
    return output({
      address: d.payout,
      value: { [unitOf(d.terms.currency)]: amount },
      datum: { type: "inline", data: mOutputReference(lease.utxo.input.txHash, lease.utxo.input.outputIndex) },
      label: "payment",
    });
  }

  private spendLease(lease: Lease, redeemer: Data) {
    return spend.plutus({ utxo: lease.utxo, script: this.script, redeemer: { data: redeemer }, label: "lease" });
  }

  private burnState(leaseId: string) {
    return mint.plutus({ script: this.script, redeemer: { data: Burn }, assets: { [stateName(leaseId)]: -1n } });
  }

  /** Amount due for the next installment (or the purchase price). With
   * `until`, the upper bound of the paying transaction: an installment paid
   * after its grace period also owes the late fee, indexed like it. */
  async amountDue(lease: Lease, what: "installment" | "purchase" = "installment", until?: number): Promise<bigint> {
    const d = lease.datum;
    const t = d.terms;
    const base = what === "installment" ? t.installment : t.purchasePrice;
    const late = what === "installment" ? lateAfter(t, d.paid + 1) : null;
    const fee = late !== null && until !== undefined && until > late ? (t.lateFee ?? 0n) : 0n;
    if (!t.indexed) return base + fee;
    const index = (await this.indexNow()).index;
    return indexedAmount(base, t, d.originIndex, index) + indexedAmount(fee, t, d.originIndex, index);
  }

  /** Pay the next installment. Anyone may pay. `now` = chain time (ms). */
  async pay(lease: Lease, now: number): Promise<BuiltTx> {
    const d = lease.datum;
    const next = d.paid + 1;
    if (next > d.terms.installments) throw new Error("Every installment is already paid");
    const parts = [this.spendLease(lease, Pay)];
    if (d.terms.indexed) parts.push(referenceInput({ utxo: (await this.indexNow()).utxo, label: "settings" }) as never);
    // With a prepayment window the script judges the lower bound, which is
    // aligned down to a slot: refuse here rather than fail in the script.
    const opens = payableFrom(d.terms, next);
    this.checkPayable(opens, now, next);
    let declared = d.defaultDeclaredAt;
    // The window's upper bound decides both the cure and the late fee.
    let span = 300_000;
    // The script judges "everything due" at the upper bound, so when this
    // payment catches up, close the window before the next due date: a wide
    // window would make a valid cure look like it is still behind.
    const nextDue = next < d.terms.installments ? dueAt(d.terms, next + 1) : Infinity;
    if (declared !== null && nextDue - now > 60_000 && nextDue - now < span) span = nextDue - now;
    // Within the grace, end the window at the grace's end so the fee is not
    // owed. Even in its last minute: a window past it would charge the fee to
    // a lessee who is still on time (if the short window expires before the
    // transaction lands, the payment is then genuinely late).
    const late = lateAfter(d.terms, next);
    if (late !== null && late - now >= 1_000 && late - now < span) span = late - now;
    let until: number | undefined;
    if (declared !== null || opens !== null || late !== null) {
      const w = this.window(now, span);
      parts.push(validity(w) as never);
      until = w.until;
      if (declared !== null && (next === d.terms.installments || dueAt(d.terms, next + 1) >= w.until)) declared = null;
    }
    parts.push(this.tagged(lease, await this.amountDue(lease, "installment", until)) as never);
    parts.push(this.continuing(lease, { ...d, paid: next, defaultDeclaredAt: declared }) as never);
    return this.builder.build(parts, { payer: this.input.wallet });
  }

  /** Refuses a payment before its prepayment window opens (the script would). */
  private checkPayable(opens: number | null, now: number, k: number): void {
    if (opens !== null && this.window(now).from < opens) {
      throw new Error(`Too early: installment ${k} can be paid from ${new Date(firstSlotFrom(opens)).toISOString()}`);
    }
  }

  /** Lessee exercises the purchase option (after the last installment). */
  async purchase(lease: Lease): Promise<BuiltTx> {
    const d = lease.datum;
    const parts = [
      this.spendLease(lease, Purchase),
      this.burnState(d.leaseId),
      this.tagged(lease, await this.amountDue(lease, "purchase")),
      guard.pubKey({ keyHash: d.lessee.hash }),
    ];
    if (d.terms.indexed) parts.push(referenceInput({ utxo: (await this.indexNow()).utxo }) as never);
    return this.builder.build(parts as never, { payer: this.input.wallet });
  }

  /** Lessee ends the lease without purchasing; the deposit comes back as change. */
  async returnLease(lease: Lease): Promise<BuiltTx> {
    const d = lease.datum;
    return this.builder.build(
      [this.spendLease(lease, Return), this.burnState(d.leaseId), guard.pubKey({ keyHash: d.lessee.hash })],
      { payer: this.input.wallet },
    );
  }

  /** The wallet UTxO holding the lessor token (the lessor's authority). */
  private async lessorTokenUtxo(leaseId: string) {
    const { utxos } = await this.builder.readPayer(this.input.wallet);
    const unit = this.lessorUnit(leaseId);
    const u = utxos.find((x) => (x.value as Record<string, bigint | undefined>)[unit] !== undefined);
    if (!u) throw new Error("This wallet does not hold the lessor token of that lease");
    return u;
  }

  /** Lessor-token holder declares a default (after the grace period). */
  async declareDefault(lease: Lease, now: number): Promise<BuiltTx> {
    const d = lease.datum;
    const after = dueAt(d.terms, d.paid + 1) + d.terms.grace;
    const { w, settings } = await this.defaultWindow(lease, now, after);
    const parts = [
      this.spendLease(lease, DeclareDefault),
      spend.pubKey({ utxo: await this.lessorTokenUtxo(d.leaseId), label: "lessor token" }),
      validity(w),
      this.continuing(lease, { ...d, defaultDeclaredAt: w.until }),
    ];
    if (settings) parts.push(referenceInput({ utxo: settings, label: "settings" }) as never);
    return this.builder.build(parts as never, { payer: this.input.wallet });
  }

  /** Lessor-token holder terminates a defaulted lease after the delay; keeps the deposit. */
  async terminate(lease: Lease, now: number): Promise<BuiltTx> {
    const d = lease.datum;
    if (d.defaultDeclaredAt === null) throw new Error("No default has been declared on this lease");
    const after = d.defaultDeclaredAt + d.terms.terminationDelay;
    const { w, settings } = await this.defaultWindow(lease, now, after);
    const parts = [
      this.spendLease(lease, Terminate),
      spend.pubKey({ utxo: await this.lessorTokenUtxo(d.leaseId), label: "lessor token" }),
      this.burnState(d.leaseId),
      validity(w),
    ];
    if (settings) parts.push(referenceInput({ utxo: settings, label: "settings" }) as never);
    return this.builder.build(parts as never, { payer: this.input.wallet });
  }

  /** Lessor-token holder closes a fully paid lease whose purchase option
   * lapsed (`optionWindow`); the deposit comes back as change. */
  async expire(lease: Lease, now: number): Promise<BuiltTx> {
    const d = lease.datum;
    if (d.paid < d.terms.installments) throw new Error("Installments are still unpaid");
    const lapse = optionLapsesAt(d.terms);
    if (lapse === null) throw new Error("This lease has no deadline for its purchase option");
    const w = this.window(now, DEFAULT_WINDOW_MS);
    this.checkExpirable(lapse, w.from);
    return this.builder.build(
      [
        this.spendLease(lease, Expire),
        spend.pubKey({ utxo: await this.lessorTokenUtxo(d.leaseId), label: "lessor token" }),
        this.burnState(d.leaseId),
        validity(w),
      ] as never,
      { payer: this.input.wallet },
    );
  }

  /** Refuses to close before the option lapses (the script would): the rule is
   * `now > lapse`, judged at the slot-aligned lower bound. */
  private checkExpirable(lapse: number, from: number): void {
    if (from <= lapse) throw new Error(`Too early: the purchase option lapses at ${new Date(firstSlotAfter(lapse)).toISOString()}`);
  }

  /**
   * Buy the lessor position of a lease in one transaction (atomic assignment).
   * The wallet is the buyer: it pays `price` (lovelace) to the seller, receives
   * the lessor token, and becomes the payout (`SetPayout`), all at once, so the
   * installments follow the token from the next one on. Bought without the
   * payout change, the token would carry the lessor's rights while the
   * installments kept going to the seller.
   *
   * The seller's UTxO holding the token is spent here, so the seller co-signs
   * the built transaction (`built.sign({ signers: sellerWallet })`), as the
   * lessor does at origination; everything else in that UTxO goes back to the
   * seller together with the price. The buyer builds it, so before signing
   * the seller runs `checkLessorSale` on it: a signature covers every input
   * of the seller's that the transaction names, not only the token's. No validator change is involved: the lease
   * sees a `SetPayout` authorised by its lessor token.
   */
  async buyLessorPosition(
    lease: Lease,
    p: { sellerAddress: string; price: bigint; buyerAddress: string; payout?: string },
  ): Promise<BuiltTx> {
    const d = lease.datum;
    if (d.paid >= d.terms.installments) throw new Error("This lease is fully paid: no installments left to buy");
    if (p.price <= 0n) throw new Error("The price must be positive");
    const unit = this.lessorUnit(d.leaseId);
    const tokenUtxo = (await this.input.provider.fetchAddressUTxOs(p.sellerAddress)).find((u) => valueOf(u)[unit] === 1n);
    if (!tokenUtxo) throw new Error("The seller does not hold the lessor token of that lease");
    const sellerKey = keyHashOfAddress(tokenUtxo.output.address);
    if (!sellerKey) throw new Error("The seller must hold the lessor token at a key address");
    const payout = p.payout ?? p.buyerAddress;
    // The seller gets back everything its UTxO held except the token, plus the price.
    const { [unit]: _token, ...rest } = valueOf(tokenUtxo);
    const sellerValue = { ...rest, lovelace: (rest.lovelace ?? 0n) + p.price };
    return this.builder.build(
      [
        this.spendLease(lease, SetPayout(payout)),
        spend.pubKey({ utxo: tokenUtxo, label: "lessor token (seller)" }),
        this.continuing(lease, { ...d, payout }),
        output({ address: tokenUtxo.output.address, value: sellerValue, label: "seller: price and change" }),
        output({ address: p.buyerAddress, value: { [unit]: 1n }, label: "lessor token (buyer)" }),
        guard.pubKey({ keyHash: sellerKey }),
      ] as never,
      { payer: this.input.wallet },
    );
  }

  /**
   * The lease's half of a `SetPayout`: spend the lease with the redeemer and
   * recreate it with the new payout. The caller adds the lessor's authority
   * (an input outside the Canon script holding the lessor token), e.g. a
   * market listing (see market.ts) or the holder's wallet UTxO.
   */
  setPayoutParts(lease: Lease, payout: string) {
    return [this.spendLease(lease, SetPayout(payout)), this.continuing(lease, { ...lease.datum, payout })] as const;
  }

  /** Lessor-token holder redirects future payments. */
  async setPayout(lease: Lease, payout: string): Promise<BuiltTx> {
    const d = lease.datum;
    return this.builder.build(
      [
        this.spendLease(lease, SetPayout(payout)),
        spend.pubKey({ utxo: await this.lessorTokenUtxo(d.leaseId), label: "lessor token" }),
        this.continuing(lease, { ...d, payout }),
      ],
      { payer: this.input.wallet },
    );
  }
}
