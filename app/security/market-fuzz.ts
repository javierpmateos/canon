// Stateful differential fuzzing of Canon Market (on-chain/validators/market.ak,
// spec/market.md) against the REAL compiled validators.
//
// Same harness as canon-lifecycle-fuzz.ts: the in-memory SimChain, Mesh v2's
// local Scalus evaluator, the market and Canon validators from the bundled
// blueprint (Plutus V3). No node, no network.
//
// Each run launches a Settings instance, originates 1 to 3 random leases
// (fixed or indexed, late fee, prepayment and purchase-option windows) whose
// lessor token goes to the original lessor, deploys a market with a random fee
// (0 to 10000 bps), and lets six actors (lessee, lessor, three investors and a
// thief) play a random sequence of actions: list (ada or a test native token,
// tiny prices whose fee rounds to 0, the price paid to the seller, another
// actor or the treasury), re-list, cancel (by the seller and by others), buy
// (with SetPayout or by reference only), buy two listings in one transaction,
// installments between trades, default declarations, terminations, purchases,
// returns, expiries, index publications and time jumps. It also crafts
// malformed listings (an extra Canon token, a price in a Canon token, a zero
// price) that no buyer may take.
//
// Before each action an independent MODEL, written from spec/market.md and
// spec/canon.md (no off-chain helper is used for a prediction), says whether
// it must be accepted and what the state must be after. Each honest buy is
// preceded by tampered variants that must all be REJECTED: seller underpaid
// by one unit, fee underpaid by one unit or missing, payment untagged or tagged
// with another listing's (or the lease's) reference, one output paying two
// listings bought together, the buy together with closing its lease
// (Purchase / Return / Terminate / Expire, each first shown valid on its own),
// buying a malformed listing or the listing of a closed lease, a cancel by
// someone else or with no signer, and a thief using a listing input as the
// lessor's presence to SetPayout without buying.
//
// Invariants after every accepted step: each lessor token exists exactly once,
// with its holder or in one listing; each live lease's datum (paid, default,
// payout) equals the model's, so the payout is whoever bought it last with
// SetPayout; the treasury holds exactly the sum of fees (plus the ada the
// ledger makes token outputs carry); each seller got exactly price - fee plus the ada locked in the listing (what
// the off-chain buy pays; the validator only asks for at least price - fee); every
// transaction conserves value (inputs + mint = outputs + fee, which SimChain
// does not check) and every output holds the ledger minimum of ada; the UTxOs
// at the market address are exactly the model's listings, and
// `MarketContract.listings()` returns exactly its well-formed ones.
//
// Usage:  npx tsx security/market-fuzz.ts [--seed N] [--runs N] [--steps N] [--verbose]
// Exit code 1 on any disagreement.

import {
  DEFAULT_PROTOCOL_PARAMETERS,
  CachedFetcher,
} from "@meshsdk/common";
import {
  MeshWallet,
  TxBuilder,
  deserializeAddress,
  guard,
  mConStr,
  mConStr1,
  mOutputReference,
  mint,
  output,
  referenceInput,
  serializeData,
  spend,
  validity,
  type UTxO,
} from "@meshsdk/core";
import { buildEnterpriseAddress, deserializeTx } from "@meshsdk/core-cst";
import { SimChain } from "../src/chain/simchain";
import {
  CanonContract,
  CanonSettings,
  MarketContract,
  initialConfig,
  launchCanonSettings,
  listingDatumData,
  settingsRefFor,
  withIndex,
  type Lease,
  type LeaseTerms,
  type Listing,
} from "../../off-chain/src/index";

// ------------------------------------------------------------------ setup
const arg = (name: string, d: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : d;
};
const SEED = arg("seed", 20261213);
const RUNS = arg("runs", 20);
const STEPS = arg("steps", 40);
const VERBOSE = process.argv.includes("--verbose");

// mulberry32
let s = SEED >>> 0;
const rnd = () => {
  s = (s + 0x6d2b79f5) >>> 0;
  let t = s;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
const chance = (p: number) => rnd() < p;
const shuffle = <T>(xs: T[]): T[] => {
  for (let i = xs.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [xs[i], xs[j]] = [xs[j]!, xs[i]!];
  }
  return xs;
};
const ada = (n: number) => BigInt(Math.round(n * 1_000_000));
const SEC = 1000;
const NETWORK = "preprod" as const;
const T0 = Date.UTC(2026, 11, 13, 12, 0, 0);

// BIP-39 test vectors: fixed keys, so a seed replays the same addresses.
const MNEMONIC = {
  lessee: "letter advice cage absurd amount doctor acoustic avoid letter advice cage above",
  lessor: "legal winner thank year wave sausage worth useful legal winner thank yellow",
  inv1: "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong",
  inv2: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
  inv3: "ozone drill grab fiber curtain grace pudding thank cruise elder eight picnic",
  thief: "scheme spot photo card baby mountain device kick cradle pact join borrow",
} as const;
type Name = keyof typeof MNEMONIC;
const TREASURY = buildEnterpriseAddress(0, "7e".repeat(28) as never).toAddress().toBech32().toString();
// A test native token (not a Canon token), injected into the wallets.
const TEST_POLICY = "c0ffee".repeat(9) + "c0";
const TEST_UNIT = TEST_POLICY + "54455354";
const COINS_PER_BYTE = BigInt(DEFAULT_PROTOCOL_PARAMETERS.coinsPerUtxoSize);

// Canon redeemers, by constructor index as in spec/canon.md / lib/canon/types.ak.
const R = {
  Purchase: mConStr(1, []),
  Return: mConStr(2, []),
  Terminate: mConStr(4, []),
  Expire: mConStr(6, []),
  Burn: mConStr1([]),
  MarketBuy: mConStr(0, []),
  MarketCancel: mConStr(1, []),
};

// ------------------------------------------------------------------ the model (from the specs)
type Loc = { at: "wallet"; who: Name } | { at: "listing"; ref: string };
type MLease = {
  id: string;
  terms: LeaseTerms;
  deposit: bigint;
  originIndex: bigint;
  paid: number;
  declared: number | null;
  open: boolean;
  payout: string;
  loc: Loc;
};
type MListing = {
  ref: string;
  leaseId: string;
  seller: Name;
  payTo: string;
  unit: string; // "lovelace" or policy+name
  price: bigint;
  /** Canon leases whose lessor token the listing UTxO holds. */
  holds: string[];
  /** Why no buyer may take it (null: a well-formed listing). */
  malformed: string | null;
};
type MSettings = { index: bigint; observed: number; previous: number };

const due = (t: LeaseTerms, k: number) => t.firstDue + (k - 1) * t.period;
function live(st: MSettings, tol: number, lower: number, upper: number): boolean {
  const g = Math.floor(tol / 2);
  if (st.index <= 0n) return false;
  const ruleA = upper - st.observed <= tol;
  const ruleB = st.observed <= lower - g || (st.previous <= lower - g && st.observed - st.previous <= tol);
  return ruleA && ruleB;
}
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const indexed = (l: MLease, st: MSettings, base: bigint) => (l.terms.indexed ? ceilDiv(base * st.index, l.originIndex) : base);
/** spec/market.md Buy rules 5-6: fee rounded down; the whole price to a treasury pay_to. */
const split = (price: bigint, feeBps: number, payToTreasury: boolean) => {
  const fee = (price * BigInt(feeBps)) / 10_000n;
  return payToTreasury ? { seller: price, fee: 0n } : { seller: price - fee, fee };
};

// ------------------------------------------------------------------ helpers
const chainBox: { chain: SimChain } = { chain: new SimChain(false, false) };
const slots = new TxBuilder({ network: NETWORK, provider: chainBox.chain });
const slotDown = (ms: number) => slots.timeAt(slots.slotAt(ms, "down"));
const refOf = (u: UTxO) => `${u.input.txHash}#${u.input.outputIndex}`;
const qty = (u: UTxO, unit: string) => BigInt(u.output.amount.find((a) => a.unit === unit)?.quantity ?? "0");
const tagCbor = (ref: string) => {
  const [h, i] = ref.split("#");
  return serializeData(mOutputReference(h!, Number(i)));
};
const sameData = (a: string | undefined, b: string) => !!a && a.toLowerCase() === b.toLowerCase();

function bounds(txHex: string): { lower: number | null; upper: number | null } {
  const body = deserializeTx(txHex).body();
  const from = body.validityStartInterval();
  const ttl = body.ttl();
  return {
    lower: from === undefined ? null : slots.timeAt(Number(from)),
    upper: ttl === undefined ? null : slots.timeAt(Number(ttl)),
  };
}

type Verdict = { ok: true; hash: string; tx: string } | { ok: false; reason: string; script: boolean };

let marketHash = "";
let canonHash = "";
async function attempt(build: () => Promise<{ tx: string }>): Promise<Verdict> {
  const chain = chainBox.chain;
  try {
    const { tx } = await build();
    const hash = await chain.submitTx(tx);
    CachedFetcher.wrap(chain as never).clearVolatile();
    return { ok: true, hash, tx };
  } catch (e) {
    const msg = String((e as Error)?.message ?? e).replace(/\s+/g, " ");
    const script = /evaluat/i.test(msg);
    return { ok: false, reason: msg.slice(0, 400), script };
  }
}
/** Which validator a rejection names (the evaluator reports the failing script). */
const blames = (v: Verdict) =>
  v.ok ? "none" : !v.script ? "builder" : v.reason.includes(marketHash) ? "market" : v.reason.includes(canonHash) ? "canon" : "script";

// ------------------------------------------------------------------ bookkeeping
const failures: string[] = [];
const stats: Record<string, { accepted: number; rejected: number; refused: number }> = {};
const tampers: Record<string, { tried: number; byMarket: number }> = {};
let invariants = 0;
let txChecks = 0;
let raisedToMin = 0;
let feeZeroSales = 0;
let tokenSales = 0;
let treasurySales = 0;
let closeControls = 0;
let knownOffchain = 0;
const count = (a: string, k: "accepted" | "rejected" | "refused") => {
  stats[a] ??= { accepted: 0, rejected: 0, refused: 0 };
  stats[a][k]++;
};

// ------------------------------------------------------------------ one run
async function run(r: number) {
  const chain = new SimChain(false, false);
  chainBox.chain = chain;
  const entries = (chain as unknown as { entries: Map<string, { utxo: UTxO; spent: boolean }> }).entries;
  let injected = 0;
  const inject = (address: string, amount: { unit: string; quantity: string }[][]) => {
    const h = (r * 1_000_003 + ++injected).toString(16).padStart(8, "0").padStart(64, "e");
    amount.forEach((a, i) => entries.set(`${h}#${i}`, { spent: false, utxo: { input: { txHash: h, outputIndex: i }, output: { address, amount: a } } }));
    CachedFetcher.wrap(chain as never).clearVolatile();
  };
  const lov = (n: bigint) => [{ unit: "lovelace", quantity: String(n) }];

  // --- actors
  type Actor = { name: Name; w: MeshWallet; address: string; pkh: string; canon: CanonContract; market: MarketContract };
  const A = {} as Record<Name, Actor>;
  for (const name of Object.keys(MNEMONIC) as Name[]) {
    const w = new MeshWallet({ networkId: 0, fetcher: chain, submitter: chain, key: { type: "mnemonic", words: MNEMONIC[name].split(" ") } });
    await w.init();
    const address = await w.getChangeAddress();
    A[name] = { name, w, address, pkh: deserializeAddress(address).pubKeyHash, canon: null as never, market: null as never };
    inject(address, [lov(ada(20_000)), lov(ada(5_000)), lov(ada(500)), lov(ada(50))]);
    inject(address, [[{ unit: "lovelace", quantity: String(ada(5)) }, { unit: TEST_UNIT, quantity: "1000000000" }]]);
  }
  const names = Object.keys(A) as Name[];
  const nameOf = (address: string) => names.find((n) => A[n].address === address);

  let T = T0 + r * 7 * 86_400_000;
  const where = (step: number | string, what: string) => `run ${r} step ${step} (${what}) [seed ${SEED}]`;
  let dead = false;
  const fail = (msg: string) => {
    failures.push(msg);
    dead = true;
    console.log("  ✗ " + msg);
  };

  // --- Settings: a large tolerance so default actions are usually live
  const tolMs = int(3_600, 6 * 3_600) * 2 * SEC;
  const observed0 = T - int(0, 600) * SEC;
  const cfg0 = initialConfig(100_000n, observed0, { previousObservedAt: observed0 - tolMs });
  let deployment!: Parameters<typeof settingsRefFor>[0];
  const launch = await attempt(async () => {
    const res = await launchCanonSettings({ provider: chain, wallet: A.lessor.w as never, network: NETWORK, config: cfg0 });
    deployment = res.deployment;
    return res.built;
  });
  if (!launch.ok) throw new Error("Settings launch failed: " + launch.reason);
  const ref = settingsRefFor(deployment, 0);
  const settings = new CanonSettings({ provider: chain, wallet: A.lessor.w as never, network: NETWORK, deployment });
  const st: MSettings = { index: cfg0.index, observed: cfg0.indexObservedAt, previous: cfg0.indexPreviousObservedAt };

  // --- the market: a random fee; occasionally a 0 or 100% fee
  const feeBps = pick([0, 1, 30, 100, 100, 250, 1_000, 9_999, 10_000]);
  for (const n of names) {
    const canon = new CanonContract({ provider: chain, network: NETWORK, wallet: A[n].w as never, settings: ref });
    A[n].canon = canon;
    A[n].market = new MarketContract({
      provider: chain,
      network: NETWORK,
      wallet: A[n].w as never,
      canon,
      params: { canonPolicy: canon.policyId, treasury: TREASURY, feeBps },
    });
  }
  const canon = A.lessee.canon;
  const market = A.lessee.market;
  marketHash = market.scriptHash;
  canonHash = canon.policyId;
  const lessorUnit = (id: string) => canon.lessorUnit(id);

  // --- 1 to 3 random leases, all to the original lessor
  const leases: MLease[] = [];
  const nLeases = pick([1, 2, 2, 3, 3]);
  for (let i = 0; i < nLeases; i++) {
    const period = int(60, 3_600) * SEC;
    const terms: LeaseTerms = {
      currency: { policyId: "", assetName: "" },
      installment: ada(int(2, 60)),
      installments: int(1, 4),
      firstDue: T + int(-1, 3) * period + (chance(0.3) ? int(1, 999) : 0),
      period,
      grace: pick([0, int(1, 120) * SEC, int(1, Math.floor(period / SEC)) * SEC]),
      purchasePrice: ada(int(3, 30)),
      indexed: chance(0.5),
      indexTolerance: tolMs,
      terminationDelay: int(1, 1_800) * SEC,
      prepayWindow: chance(0.5) ? null : pick([0, int(1, 120) * SEC, period]),
      lateFee: chance(0.5) ? 0n : ada(int(1, 5)),
      optionWindow: chance(0.4) ? null : pick([0, int(1, 120) * SEC, period]),
    };
    const deposit = ada(int(3, 20));
    let leaseId = "";
    const o = await attempt(async () => {
      const res = await A.lessee.canon.originate({
        lesseeKeyHash: A.lessee.pkh,
        lessorAddress: A.lessor.address,
        terms,
        deposit,
        legal: { agreementHash: "ab".repeat(32), jurisdiction: "AR", assetReference: `market-fuzz-${r}-${i}` },
      });
      leaseId = res.leaseId;
      return res.built;
    });
    if (!o.ok) {
      fail(`${where(0, "originate")}: valid origination rejected: ${o.reason}`);
      return;
    }
    leases.push({
      id: leaseId,
      terms,
      deposit,
      originIndex: st.index,
      paid: 0,
      declared: null,
      open: true,
      payout: A.lessor.address,
      loc: { at: "wallet", who: "lessor" },
    });
  }
  const listings = new Map<string, MListing>();
  const treasury: Record<string, bigint> = {};
  let fees = 0n; // cumulative transaction fees
  const allUnspent = () => [...entries.values()].filter((e) => !e.spent).map((e) => e.utxo);
  const total = (unit: string) => allUnspent().reduce((t, u) => t + qty(u, unit), 0n);
  const ada0 = total("lovelace");
  const test0 = total(TEST_UNIT);
  if (VERBOSE)
    console.log(
      `  run ${r}: fee ${feeBps} bps, ${nLeases} lease(s): ` +
        leases.map((l) => `${l.terms.indexed ? "indexed" : "fixed"} ${l.terms.installments}×${l.terms.period / SEC}s`).join(", "),
    );

  const leaseOf = (id: string) => leases.find((l) => l.id === id)!;
  const fetchLease = async (id: string): Promise<Lease | undefined> => {
    CachedFetcher.wrap(chain as never).clearVolatile();
    return canon.lease(id);
  };
  const utxoAt = (ref: string) => entries.get(ref)?.utxo;
  const holderOf = (l: MLease): Name | null => (l.loc.at === "wallet" ? l.loc.who : null);

  /** Ledger rules SimChain does not check: value conservation and minimum ada. */
  const checkTx = (step: number, what: string, txHex: string) => {
    txChecks++;
    const body = deserializeTx(txHex).body();
    const bal: Record<string, bigint> = {};
    const add = (unit: string, q: bigint) => (bal[unit] = (bal[unit] ?? 0n) + q);
    for (const i of body.inputs().values()) {
      const u = utxoAt(`${i.transactionId()}#${Number(i.index())}`);
      if (!u) return fail(`${where(step, what)}: input ${i.transactionId()}#${i.index()} unknown`);
      for (const a of u.output.amount) add(a.unit, BigInt(a.quantity));
    }
    for (const [unit, q] of body.mint()?.entries() ?? []) add(String(unit), q);
    const outs = body.outputs();
    for (const o of outs) {
      const v = o.amount();
      add("lovelace", -v.coin());
      for (const [unit, q] of v.multiasset()?.entries() ?? []) add(String(unit), -q);
      const min = (160n + BigInt(o.toCbor().length / 2)) * COINS_PER_BYTE;
      if (v.coin() < min) fail(`${where(step, what)}: an output holds ${v.coin()} lovelace, below the ledger minimum ${min}`);
      for (const [unit, q] of v.multiasset()?.entries() ?? [])
        if (q <= 0n) fail(`${where(step, what)}: an output holds ${q} of ${String(unit)} (the ledger refuses non-positive quantities)`);
    }
    add("lovelace", -body.fee());
    fees += body.fee();
    for (const [unit, q] of Object.entries(bal)) if (q !== 0n) fail(`${where(step, what)}: value not conserved: ${unit} off by ${q}`);
  };

  /** After an accepted step: the chain must match the model. */
  const checkAll = async (step: number, what: string) => {
    invariants++;
    CachedFetcher.wrap(chain as never).clearVolatile();
    const utxos = allUnspent();
    for (const l of leases) {
      const onChain = await fetchLease(l.id);
      const states = utxos.reduce((t, u) => t + qty(u, canon.stateUnit(l.id)), 0n);
      if (states !== (l.open ? 1n : 0n)) fail(`${where(step, what)}: ${states} state tokens of lease ${l.id.slice(0, 8)}, expected ${l.open ? 1 : 0}`);
      if (l.open) {
        if (!onChain) {
          fail(`${where(step, what)}: lease ${l.id.slice(0, 8)} vanished`);
          continue;
        }
        const d = onChain.datum;
        if (d.paid !== l.paid) fail(`${where(step, what)}: lease ${l.id.slice(0, 8)} paid ${d.paid}, model ${l.paid}`);
        if (d.defaultDeclaredAt !== l.declared) fail(`${where(step, what)}: lease ${l.id.slice(0, 8)} default ${d.defaultDeclaredAt}, model ${l.declared}`);
        if (d.payout !== l.payout)
          fail(`${where(step, what)}: lease ${l.id.slice(0, 8)} pays ${nameOf(d.payout) ?? d.payout}, model ${nameOf(l.payout) ?? l.payout}`);
        const am = onChain.utxo.output.amount;
        if (qty(onChain.utxo, "lovelace") !== l.deposit || am.length !== 2)
          fail(`${where(step, what)}: lease ${l.id.slice(0, 8)} no longer holds exactly its deposit and state token`);
      } else if (onChain) fail(`${where(step, what)}: lease ${l.id.slice(0, 8)} should be closed`);
      // The lessor token: exactly one, where the model says.
      const holders = utxos.filter((u) => qty(u, lessorUnit(l.id)) > 0n);
      const n = holders.reduce((t, u) => t + qty(u, lessorUnit(l.id)), 0n);
      if (n !== 1n) fail(`${where(step, what)}: ${n} lessor tokens of lease ${l.id.slice(0, 8)}`);
      else {
        const u = holders[0]!;
        const ok = l.loc.at === "wallet" ? u.output.address === A[l.loc.who].address : refOf(u) === l.loc.ref;
        if (!ok)
          fail(
            `${where(step, what)}: lessor token of ${l.id.slice(0, 8)} at ${nameOf(u.output.address) ?? u.output.address}, model ${JSON.stringify(l.loc)}`,
          );
      }
    }
    // The market address holds exactly the model's listings; listings() exactly the well-formed ones.
    const atMarket = utxos.filter((u) => u.output.address === market.address).map(refOf).sort();
    const modelRefs = [...listings.keys()].sort();
    if (atMarket.join() !== modelRefs.join()) fail(`${where(step, what)}: market UTxOs ${atMarket.join()} vs model ${modelRefs.join()}`);
    const wf = (await market.listings()).map((l) => refOf(l.utxo)).sort();
    const modelWf = [...listings.values()].filter((l) => !l.malformed).map((l) => l.ref).sort();
    if (wf.join() !== modelWf.join()) fail(`${where(step, what)}: listings() ${wf.join()} vs model's well-formed ${modelWf.join()}`);
    for (const ml of listings.values()) {
      const u = utxoAt(ml.ref)!;
      if (!ml.malformed) {
        const units = u.output.amount.map((a) => a.unit).sort();
        if (units.join() !== ["lovelace", lessorUnit(ml.leaseId)].sort().join() || qty(u, lessorUnit(ml.leaseId)) !== 1n)
          fail(`${where(step, what)}: listing ${ml.ref} holds ${units.join()}`);
        const expect = serializeData(
          listingDatumData({ seller: { kind: "key", hash: A[ml.seller].pkh }, leaseId: ml.leaseId, payTo: ml.payTo, currency: currencyOf(ml.unit), price: ml.price }),
        );
        if (!sameData(u.output.plutusData, expect)) fail(`${where(step, what)}: listing ${ml.ref} datum differs from the model's`);
      }
    }
    // The treasury: exactly the fees (and the ada that token outputs must carry).
    const tr: Record<string, bigint> = {};
    for (const u of utxos.filter((x) => x.output.address === TREASURY))
      for (const a of u.output.amount) tr[a.unit] = (tr[a.unit] ?? 0n) + BigInt(a.quantity);
    for (const unit of new Set([...Object.keys(tr), ...Object.keys(treasury)]))
      if ((tr[unit] ?? 0n) !== (treasury[unit] ?? 0n))
        fail(`${where(step, what)}: treasury holds ${tr[unit] ?? 0n} ${unit === "lovelace" ? "lovelace" : "test tokens"}, model ${treasury[unit] ?? 0n}`);
    // No ada or test token created or lost beyond transaction fees.
    if (total("lovelace") + fees !== ada0) fail(`${where(step, what)}: ada not conserved: ${total("lovelace") + fees - ada0}`);
    if (total(TEST_UNIT) !== test0) fail(`${where(step, what)}: test token not conserved`);
  };
  const currencyOf = (unit: string) =>
    unit === "lovelace" ? { policyId: "", assetName: "" } : { policyId: unit.slice(0, 56), assetName: unit.slice(56) };

  /** Checks one market payment of a sale and books it. */
  const checkPaid = (step: number, what: string, txHex: string, locked: bigint, ml: MListing) => {
    const outs = deserializeTx(txHex).body().outputs();
    const toTreasury = ml.payTo === TREASURY;
    const { seller, fee } = split(ml.price, feeBps, toTreasury);
    const tag = tagCbor(ml.ref);
    const tagged = (address: string) =>
      outs
        .map((o, i) => ({ o, i }))
        .filter(({ o }) => o.address().toBech32() === address && sameData(o.datum()?.asInlineData()?.toCbor(), tag));
    // `extra`: the ada the seller locked in the listing, which an honest buy
    // returns to the seller with the price (off-chain fairness; the validator
    // only asks for at least price - fee).
    const book = (address: string, amount: bigint, label: string, extra: bigint) => {
      const got = tagged(address);
      if (got.length !== 1) return fail(`${where(step, what)}: ${got.length} ${label} outputs tagged with ${ml.ref}, expected 1`);
      const o = got[0]!.o;
      const coin = o.amount().coin();
      const units = o.amount().multiasset();
      const min = (160n + BigInt(o.toCbor().length / 2)) * COINS_PER_BYTE;
      if (ml.unit === "lovelace") {
        const want = amount + extra;
        if (coin !== want && !(want < min && coin === min)) fail(`${where(step, what)}: ${label} received ${coin} lovelace, expected ${amount} + ${extra}`);
        if (coin !== want) raisedToMin++;
      } else {
        const q = units?.get(ml.unit as never) ?? 0n;
        if (q !== amount) fail(`${where(step, what)}: ${label} received ${q} test tokens, expected ${amount}`);
        const want = extra > min ? extra : min;
        if (coin !== want) fail(`${where(step, what)}: ${label} carries ${coin} lovelace, expected ${want} (listing ada ${extra}, ledger minimum ${min})`);
      }
      if (address === TREASURY) {
        for (const [u, q] of units?.entries() ?? []) treasury[String(u)] = (treasury[String(u)] ?? 0n) + q;
        treasury.lovelace = (treasury.lovelace ?? 0n) + coin;
      }
    };
    book(ml.payTo, seller, toTreasury ? "treasury (pay_to)" : "seller", locked);
    if (!toTreasury && fee > 0n) book(TREASURY, fee, "treasury fee", 0n);
    else if (!toTreasury && tagged(TREASURY).length) fail(`${where(step, what)}: a treasury output for a zero fee`);
    if (fee === 0n && !toTreasury) feeZeroSales++;
    if (toTreasury) treasurySales++;
    if (ml.unit !== "lovelace") tokenSales++;
  };

  /** A Listing object for a model listing (well-formed or not). */
  const listingObj = (ml: MListing): Listing => ({
    utxo: utxoAt(ml.ref)!,
    datum: { seller: { kind: "key", hash: A[ml.seller].pkh }, leaseId: ml.leaseId, payTo: ml.payTo, currency: currencyOf(ml.unit), price: ml.price },
  });
  /**
   * A token price with a seller share of 0 (a 100% fee): the seller output
   * holds the listing's ada only, with no zero-quantity token (found by this
   * fuzzer at seed 1, fixed in MarketContract.buyParts). Counted separately.
   */
  const zeroTokenShare = (ml: MListing) => ml.unit !== "lovelace" && ml.payTo !== TREASURY && split(ml.price, feeBps, false).seller === 0n;
  const buyPartsOf = (ml: MListing, lease: Lease, buyer: Actor, setPayout: boolean): unknown[] => {
    return market.buyParts(listingObj(ml), lease, buyer.address, buyer.address, { setPayout }) as unknown[];
  };
  const build = (payer: Actor, parts: unknown[]) => new TxBuilder({ network: NETWORK, provider: chain }).build(parts.filter(Boolean) as never, { payer: payer.w as never });
  // Zero quantities dropped: the ledger refuses them in an output.
  const nz = (value: Record<string, bigint>) => Object.fromEntries(Object.entries(value).filter(([, q]) => q !== 0n));
  const tagOut = (address: string, value: Record<string, bigint>, ref: string) =>
    output({ address, value: nz(value), datum: { type: "inline", data: mOutputReference(ref.split("#")[0]!, Number(ref.split("#")[1])) } });

  /** A tampered transaction: must be rejected. */
  const tamper = async (step: number, what: string, kind: string, build: () => Promise<{ tx: string }>, requireMarket = true) => {
    const v = await attempt(build);
    tampers[kind] ??= { tried: 0, byMarket: 0 };
    tampers[kind].tried++;
    if (v.ok) {
      fail(`${where(step, what)}: tampered variant "${kind}" was ACCEPTED (tx ${v.hash})`);
      return;
    }
    if (blames(v) === "market") tampers[kind].byMarket++;
    else if (requireMarket && blames(v) === "builder")
      fail(`${where(step, what)}: tampered variant "${kind}" never reached the validator: ${v.reason}`);
    if (VERBOSE) console.log(`      tamper ${kind}: rejected (${blames(v)})${blames(v) === "market" ? "" : ": " + v.reason}`);
  };

  /** The parts that close a lease (by `kind`), as Canon must see them valid. */
  const closeParts = async (l: MLease, lease: Lease, kind: "purchase" | "return" | "terminate" | "expire") => {
    const spendLease = (red: unknown) => spend.plutus({ utxo: lease.utxo, script: canon.script, redeemer: { data: red as never }, label: "lease" });
    const burn = mint.plutus({ script: canon.script, redeemer: { data: R.Burn }, assets: { ["01" + l.id]: -1n } });
    const settingsRef = l.terms.indexed ? referenceInput({ utxo: (await canon.indexNow()).utxo }) : null;
    const w = { from: slotDown(T), until: slotDown(T + 60 * SEC) };
    if (kind === "purchase")
      return [
        spendLease(R.Purchase),
        burn,
        tagOut(l.payout, { lovelace: indexed(l, st, l.terms.purchasePrice) }, refOf(lease.utxo)),
        guard.pubKey({ keyHash: A.lessee.pkh }),
        settingsRef,
      ];
    if (kind === "return") return [spendLease(R.Return), burn, guard.pubKey({ keyHash: A.lessee.pkh })];
    if (kind === "terminate") return [spendLease(R.Terminate), burn, validity(w), settingsRef];
    return [spendLease(R.Expire), burn, validity(w)];
  };
  const closeValid = (l: MLease, kind: string) => {
    const lower = slotDown(T);
    const upper = slotDown(T + 60 * SEC);
    if (!l.open) return false;
    if (kind === "purchase" || kind === "return") return l.paid === l.terms.installments;
    if (kind === "terminate")
      return l.declared !== null && lower > l.declared + l.terms.terminationDelay && (!l.terms.indexed || live(st, l.terms.indexTolerance, lower, upper));
    return l.paid === l.terms.installments && l.terms.optionWindow != null && lower > due(l.terms, l.terms.installments) + l.terms.optionWindow;
  };

  /** Tampered variants of an honest buy of `ml` by `buyer`. */
  const buyTampers = async (step: number, what: string, ml: MListing, buyer: Actor, lease: Lease) => {
    const lst = listingObj(ml);
    const honest = () => buyPartsOf(ml, lease, buyer, false);
    const toTreasury = ml.payTo === TREASURY;
    const { seller, fee } = split(ml.price, feeBps, toTreasury);
    const min = ada(1.2); // safely above any tagged output's ledger minimum
    const tokenPrice = ml.unit !== "lovelace";
    const others = [...listings.values()].filter((x) => x.ref !== ml.ref);
    const kinds: string[] = ["untagged", "wrong-tag"];
    if ((tokenPrice && seller >= 2n) || (!tokenPrice && seller - 1n >= min)) kinds.push("seller-short");
    if (fee > 0n && ((tokenPrice && fee >= 2n) || (!tokenPrice && fee - 1n >= min))) kinds.push("fee-short");
    if (fee > 0n) kinds.push("fee-missing");
    const l = leaseOf(ml.leaseId);
    const closable = (["purchase", "return", "terminate", "expire"] as const).filter((k) => closeValid(l, k));
    if (closable.length) kinds.push("buy+close");
    for (const kind of shuffle(kinds).slice(0, 2)) {
      const sellerLabel = "seller: price net of fee";
      if (kind === "untagged" || kind === "wrong-tag") {
        const other = kind === "wrong-tag" ? (others.length && chance(0.6) ? pick(others).ref : refOf(lease.utxo)) : null;
        const target = chance(0.5) || fee === 0n || toTreasury ? sellerLabel : "treasury: fee";
        await tamper(step, what, kind === "untagged" ? "payment untagged" : "payment tagged with another ref", () =>
          build(
            buyer,
            honest().map((p) => {
              if (!p || (p as { label?: string }).label !== target) return p;
              const o = (p as unknown as { output: { address: string } }).output;
              const amount = target === sellerLabel ? seller : fee;
              const value = { [ml.unit]: amount, ...(tokenPrice ? {} : { lovelace: amount < min ? min : amount }) };
              return other ? tagOut(o.address, value, other) : output({ address: o.address, value: nz(value) });
            }),
          ),
        );
      } else if (kind === "seller-short" || kind === "fee-short") {
        const target = kind === "seller-short" ? sellerLabel : "treasury: fee";
        const amount = (kind === "seller-short" ? seller : fee) - 1n;
        await tamper(step, what, kind === "seller-short" ? "seller underpaid by 1" : "fee underpaid by 1", () =>
          build(
            buyer,
            honest().map((p) =>
              p && (p as { label?: string }).label === target
                ? tagOut((p as unknown as { output: { address: string } }).output.address, { [ml.unit]: amount }, ml.ref)
                : p,
            ),
          ),
        );
      } else if (kind === "fee-missing") {
        await tamper(step, what, "fee missing", () => build(buyer, honest().filter((p) => !(p && (p as { label?: string }).label === "treasury: fee"))));
      } else if (kind === "buy+close") {
        const k = pick(closable);
        const close = await closeParts(l, lease, k);
        // Control: the closing alone is valid (Terminate/Expire with the seller
        // cancelling the listing as the lessor's presence).
        const seller = A[ml.seller];
        const control =
          k === "purchase" || k === "return"
            ? await attempt(async () => {
                await build(A.lessee, close);
                throw new Error("control ok");
              })
            : await attempt(async () => {
                await build(seller, [
                  ...close,
                  spend.plutus({ utxo: lst.utxo, script: market.script, redeemer: { data: R.MarketCancel } }),
                  output({ address: seller.address, value: { [lessorUnit(ml.leaseId)]: 1n } }),
                  guard.pubKey({ keyHash: seller.pkh }),
                ]);
                throw new Error("control ok");
              });
        closeControls++;
        if (control.ok || !control.reason.includes("control ok")) {
          fail(`${where(step, what)}: the model says ${k} alone is valid, the validator refused it: ${control.ok ? "?" : control.reason}`);
          return;
        }
        await tamper(step, what, `buy+${k} together`, () =>
          build(buyer, [...honest().filter((p) => !(p && (p as { label?: string }).label === "lease")), ...close]),
        );
      }
      if (dead) return;
    }
  };

  // ------------------------------------------------------------------ the action loop
  const weights: [string, number][] = [
    ["list", 14],
    ["cancel", 6],
    ["buy", 18],
    ["buy-pair", 4],
    ["pay", 14],
    ["time", 10],
    ["declare", 5],
    ["terminate", 3],
    ["expire", 3],
    ["purchase", 3],
    ["return", 2],
    ["index", 2],
    ["craft", 3],
    ["thief", 4],
  ];
  const wsum = weights.reduce((t, [, w]) => t + w, 0);
  const nextAction = () => {
    let x = rnd() * wsum;
    for (const [a, w] of weights) if ((x -= w) < 0) return a;
    return "time";
  };

  for (let step = 1; step <= STEPS && !dead; step++) {
    let action = nextAction();
    const open = leases.filter((l) => l.open);
    const l = pick(leases);
    // Mostly declare before trying to terminate, so terminations reach the validator.
    if (action === "terminate" && l.declared === null && chance(0.7)) action = "declare";
    const what = `${action} T+${((T - T0 - r * 7 * 86_400_000) / SEC).toFixed(0)}s`;

    if (action === "time") {
      const t = l.terms;
      const edges = [
        due(t, l.paid + 1),
        due(t, l.paid + 1) + t.grace,
        due(t, t.installments) + (t.optionWindow ?? 0),
        ...(l.declared !== null ? [l.declared + t.terminationDelay] : []),
        ...(t.prepayWindow != null ? [due(t, l.paid + 1) - t.prepayWindow] : []),
      ];
      const target = chance(0.7) ? pick(edges) + pick([-SEC, 0, 1, SEC, 2 * SEC]) : T + int(1, 600) * SEC;
      T = target > T ? target : T + int(0, 30) * SEC;
      count("time", "accepted");
      continue;
    }

    if (action === "index") {
      const value = BigInt(int(60_000, 200_000));
      const observedAt = Math.min(T, Math.max(st.observed + SEC, T - int(0, 300) * SEC));
      const current = (await settings.read()).config;
      let applyAfter = T;
      const p = await attempt(async () => {
        const res = await settings.propose(withIndex(current, value, observedAt), T);
        applyAfter = res.applyAfter;
        return res.built;
      });
      if (!p.ok) {
        fail(`${where(step, what)}: index proposal rejected: ${p.reason}`);
        break;
      }
      checkTx(step, what, p.tx);
      T = Math.max(T, applyAfter + SEC);
      const a = await attempt(() => settings.apply(T));
      if (!a.ok) {
        fail(`${where(step, what)}: index apply rejected: ${a.reason}`);
        break;
      }
      checkTx(step, what, a.tx);
      st.previous = st.observed;
      st.observed = observedAt;
      st.index = value;
      count("index", "accepted");
      await checkAll(step, what);
      continue;
    }

    if (action === "list") {
      // Mostly the holder; sometimes someone who does not hold the token.
      const holder = holderOf(l);
      const who = holder && chance(0.85) ? A[holder] : A[pick(names)];
      const unit = chance(0.3) ? TEST_UNIT : "lovelace";
      const tiny = feeBps > 0 ? Math.max(1, Math.floor(10_000 / feeBps) - 1) : 50;
      const price =
        unit === TEST_UNIT
          ? BigInt(pick([1, int(1, tiny), int(1, 1_000), int(1_000, 10_000_000)]))
          : pick([1n, BigInt(int(1, tiny)), BigInt(int(1, 3_000_000)), ada(int(1, 500)), ada(int(1, 500)), ada(int(1, 500))]);
      const payTo = chance(0.1) ? TREASURY : chance(0.15) ? A[pick(names)].address : who.address;
      const expect = l.open && l.loc.at === "wallet" && l.loc.who === who.name;
      const v = await attempt(() => who.market.list({ leaseId: l.id, price, currency: currencyOf(unit), payTo }));
      if (!expect) {
        count("list", "refused");
        if (v.ok) fail(`${where(step, what)}: listing by ${who.name}, who does not hold an open lease's token, was built and accepted`);
        else if (v.script) fail(`${where(step, what)}: a refused listing reached a script: ${v.reason}`);
        continue;
      }
      if (!v.ok) {
        fail(`${where(step, what)}: listing by the holder ${who.name} rejected: ${v.reason}`);
        continue;
      }
      count("list", "accepted");
      checkTx(step, what, v.tx);
      const outs = await chain.fetchUTxOs(v.hash);
      const lu = outs.filter((u) => u.output.address === market.address);
      if (lu.length !== 1) {
        fail(`${where(step, what)}: ${lu.length} outputs at the market`);
        continue;
      }
      const ref = refOf(lu[0]!);
      listings.set(ref, { ref, leaseId: l.id, seller: who.name, payTo, unit, price, holds: [l.id], malformed: null });
      l.loc = { at: "listing", ref };
      if (VERBOSE) console.log(`    ${step}. ${who.name} lists ${l.id.slice(0, 8)} for ${price} ${unit === "lovelace" ? "lovelace" : "TEST"}${payTo === TREASURY ? " (to treasury)" : ""}`);
      await checkAll(step, what);
      continue;
    }

    if (action === "craft") {
      // A malformed listing, made directly with an output (list() refuses these).
      const holder = holderOf(l);
      if (!holder || !l.open) {
        count("craft", "refused");
        continue;
      }
      const who = A[holder];
      const mine = leases.filter((x) => x.id !== l.id && x.loc.at === "wallet" && x.loc.who === holder);
      const variant = mine.length && chance(0.5) ? "extra Canon token" : pick(["price in a Canon token", "price in a Canon token", "zero price"]);
      const extra = variant === "extra Canon token" ? pick(mine) : null;
      // A Canon-token price is the listing's own lessor token: the buyer would pay the seller with the very token it takes (audit M4).
      const unit = variant === "price in a Canon token" ? lessorUnit(l.id) : "lovelace";
      const price = variant === "zero price" ? 0n : variant === "price in a Canon token" ? 1n : ada(int(1, 50));
      const datum = listingDatumData({ seller: { kind: "key", hash: who.pkh }, leaseId: l.id, payTo: who.address, currency: currencyOf(unit), price });
      const value: Record<string, bigint> = { [lessorUnit(l.id)]: 1n, ...(extra ? { [lessorUnit(extra.id)]: 1n } : {}) };
      const v = await attempt(() => build(who, [output({ address: market.address, value, datum: { type: "inline", data: datum } })]));
      if (!v.ok) {
        fail(`${where(step, what)}: crafting a listing failed: ${v.reason}`);
        continue;
      }
      count("craft", "accepted");
      checkTx(step, what, v.tx);
      const ref = refOf((await chain.fetchUTxOs(v.hash)).find((u) => u.output.address === market.address)!);
      const ml: MListing = { ref, leaseId: l.id, seller: holder, payTo: who.address, unit, price, holds: [l.id, ...(extra ? [extra.id] : [])], malformed: variant };
      listings.set(ref, ml);
      l.loc = { at: "listing", ref };
      if (extra) extra.loc = { at: "listing", ref };
      if (VERBOSE) console.log(`    ${step}. ${holder} crafts a listing with ${variant}`);
      await checkAll(step, what);
      continue;
    }

    if (action === "cancel") {
      if (!listings.size) {
        count("cancel", "refused");
        continue;
      }
      const ml = pick([...listings.values()]);
      const bySeller = chance(0.6);
      const who = bySeller ? A[ml.seller] : A[pick(names.filter((n) => n !== ml.seller))];
      if (!bySeller) {
        // Someone else signs a Cancel (or nobody does): the validator must refuse.
        const signer = chance(0.7) ? who.pkh : null;
        await tamper(step, what, signer ? `cancel by ${who.name === "thief" ? "the thief" : "a non-seller"}` : "cancel with no signer", () =>
          build(who, [
            spend.plutus({ utxo: utxoAt(ml.ref)!, script: market.script, redeemer: { data: R.MarketCancel } }),
            output({ address: who.address, value: { [lessorUnit(ml.leaseId)]: 1n } }),
            signer && guard.pubKey({ keyHash: signer }),
          ]),
        );
        count("cancel", "rejected");
        continue;
      }
      const v = await attempt(() => who.market.cancel(listingObj(ml)));
      if (!v.ok) {
        count("cancel", "rejected");
        fail(`${where(step, what)}: the seller's cancel rejected: ${v.reason}`);
        continue;
      }
      count("cancel", "accepted");
      checkTx(step, what, v.tx);
      listings.delete(ml.ref);
      for (const id of ml.holds) leaseOf(id).loc = { at: "wallet", who: ml.seller };
      if (VERBOSE) console.log(`    ${step}. ${ml.seller} cancels ${ml.ref.slice(0, 8)}`);
      await checkAll(step, what);
      continue;
    }

    if (action === "buy" || action === "buy-pair") {
      const all = [...listings.values()];
      if (!all.length) {
        count(action, "refused");
        continue;
      }
      const buyer = A[pick(["inv1", "inv1", "inv2", "inv2", "inv3", "thief", "lessor", "lessee"] as const)];
      if (action === "buy") {
        const ml = pick(all);
        const ll = leaseOf(ml.leaseId);
        const expect = !ml.malformed && ll.open;
        if (!expect) {
          // The validator alone must refuse it: a raw buy, paying in full.
          const ref = ll.open ? await fetchLease(ll.id) : open.length ? await fetchLease(pick(open).id) : undefined;
          const kind = ml.malformed ? `buy of a listing with ${ml.malformed}` : "buy of a closed lease's listing";
          const lst = listingObj(ml);
          if (ml.malformed === "price in a Canon token") {
            // The buyer pays the seller with the very token it takes.
            await tamper(step, what, kind, () =>
              build(buyer, [
                spend.plutus({ utxo: lst.utxo, script: market.script, redeemer: { data: R.MarketBuy } }),
                tagOut(ml.payTo, { [ml.unit]: ml.price }, ml.ref),
                ref && referenceInput({ utxo: ref.utxo }),
              ]),
            );
          } else if (ref) {
            await tamper(step, what, kind, () => build(buyer, [...market.buyParts(lst, ref, buyer.address, buyer.address, { setPayout: false }), validity({ until: T + 600_000 })]));
          }
          // The off-chain buy must refuse it too.
          const off = await attempt(() => buyer.market.buy(lst, { now: T }));
          if (off.ok) fail(`${where(step, what)}: MarketContract.buy built and the chain accepted ${kind}`);
          count("buy", "rejected");
          continue;
        }
        const lease = (await fetchLease(ll.id))!;
        await buyTampers(step, what, ml, buyer, lease);
        if (dead) break;
        const setPayout = chance(0.7);
        const locked = qty(utxoAt(ml.ref)!, "lovelace");
        let v: Verdict;
        // A 100% fee on a token price leaves the seller only the listing's ada:
        // MarketContract.buy builds that share without a zero-quantity token.
        if (zeroTokenShare(ml)) knownOffchain++;
        v = await attempt(() => buyer.market.buy(listingObj(ml), { now: T, setPayout }));
        if (!v.ok) {
          count("buy", "rejected");
          fail(`${where(step, what)}: model expects ${buyer.name}'s buy of ${ml.ref.slice(0, 8)} to be accepted: ${v.reason}`);
          continue;
        }
        count("buy", "accepted");
        checkTx(step, what, v.tx);
        checkPaid(step, what, v.tx, locked, ml);
        listings.delete(ml.ref);
        ll.loc = { at: "wallet", who: buyer.name };
        if (setPayout) ll.payout = buyer.address;
        if (VERBOSE) console.log(`    ${step}. ${buyer.name} buys ${ml.leaseId.slice(0, 8)} (${setPayout ? "SetPayout" : "reference"}) from ${ml.seller}`);
        await checkAll(step, what);
        continue;
      }
      // buy-pair: two well-formed listings in one transaction
      const good = all.filter((x) => !x.malformed && leaseOf(x.leaseId).open);
      if (good.length < 2) {
        count("buy-pair", "refused");
        continue;
      }
      const [a, b] = shuffle(good).slice(0, 2) as [MListing, MListing];
      const la = (await fetchLease(a.leaseId))!;
      const lb = (await fetchLease(b.leaseId))!;
      const setA = chance(0.6);
      const setB = chance(0.6);
      const partsA = buyPartsOf(a, la, buyer, setA);
      const partsB = buyPartsOf(b, lb, buyer, setB);
      // Double satisfaction: one output, tagged with A, sized for both listings' share.
      const target = chance(0.5) ? "seller: price net of fee" : "treasury: fee";
      const sa = split(a.price, feeBps, a.payTo === TREASURY);
      const sb = split(b.price, feeBps, b.payTo === TREASURY);
      const amtA = target === "seller: price net of fee" ? sa.seller : sa.fee;
      const amtB = target === "seller: price net of fee" ? sb.seller : sb.fee;
      const hasB = partsB.some((p) => p && (p as { label?: string }).label === target);
      const hasA = partsA.some((p) => p && (p as { label?: string }).label === target);
      if (hasA && hasB) {
        const addr = (partsA.find((p) => p && (p as { label?: string }).label === target) as unknown as { output: { address: string } }).output.address;
        const both: Record<string, bigint> = {};
        both[a.unit] = (both[a.unit] ?? 0n) + amtA;
        both[b.unit] = (both[b.unit] ?? 0n) + amtB;
        if (both.lovelace !== undefined && both.lovelace < ada(2.5)) both.lovelace = ada(2.5);
        await tamper(step, what, "one output pays two listings", () =>
          build(buyer, [
            ...partsA.map((p) => (p && (p as { label?: string }).label === target ? tagOut(addr, both, a.ref) : p)),
            ...partsB.filter((p) => !(p && (p as { label?: string }).label === target)),
            validity({ until: T + 600_000 }),
          ]),
        );
        if (dead) break;
      }
      const v = await attempt(() => build(buyer, [...partsA, ...partsB, validity({ until: T + 600_000 })]));
      if (!v.ok) {
        count("buy-pair", "rejected");
        fail(`${where(step, what)}: model expects the pair buy to be accepted: ${v.reason}`);
        continue;
      }
      count("buy-pair", "accepted");
      checkTx(step, what, v.tx);
      for (const [ml, set, lz] of [[a, setA, la], [b, setB, lb]] as const) {
        checkPaid(step, what, v.tx, qty(utxoAt(ml.ref)!, "lovelace"), ml);
        listings.delete(ml.ref);
        const mm = leaseOf(ml.leaseId);
        mm.loc = { at: "wallet", who: buyer.name };
        if (set && lz.datum.payout !== buyer.address) mm.payout = buyer.address;
        if (set) mm.payout = buyer.address;
      }
      if (VERBOSE) console.log(`    ${step}. ${buyer.name} buys two listings in one transaction`);
      await checkAll(step, what);
      continue;
    }

    if (action === "thief") {
      // The thief uses a listing input as the lessor's presence to SetPayout to itself without buying.
      // Not its own listings: a thief that bought a position and listed it again is that listing's seller.
      const cands = [...listings.values()].filter((x) => leaseOf(x.leaseId).open && x.seller !== "thief");
      if (!cands.length) {
        count("thief", "refused");
        continue;
      }
      const ml = pick(cands);
      const lease = (await fetchLease(ml.leaseId))!;
      const u = utxoAt(ml.ref)!;
      const thief = A.thief;
      const variant = pick(["Buy, token re-locked", "Buy, token taken", "Cancel"] as const);
      const datum = { type: "inline" as const, data: u.output.plutusData! };
      await tamper(step, what, `thief SetPayout via listing (${variant})`, () =>
        build(thief, [
          spend.plutus({ utxo: u, script: market.script, redeemer: { data: variant === "Cancel" ? R.MarketCancel : R.MarketBuy } }),
          variant === "Buy, token re-locked"
            ? output({ address: market.address, value: Object.fromEntries(u.output.amount.filter((x) => x.unit !== "lovelace").map((x) => [x.unit, BigInt(x.quantity)])), datum: datum as never })
            : output({ address: thief.address, value: { [lessorUnit(ml.leaseId)]: 1n } }),
          ...canon.setPayoutParts(lease, thief.address),
          guard.pubKey({ keyHash: thief.pkh }),
        ]),
      );
      count("thief", "rejected");
      continue;
    }

    if (action === "pay") {
      if (!l.open || l.paid >= l.terms.installments) {
        count("pay", "refused");
        continue;
      }
      const lease = (await fetchLease(l.id))!;
      const next = l.paid + 1;
      const opens = l.terms.prepayWindow == null ? null : due(l.terms, next) - l.terms.prepayWindow;
      const expect = (opens === null || slotDown(T) >= opens) && (!l.terms.indexed || st.index > 0n);
      const v = await attempt(() => A.lessee.canon.pay(lease, T));
      if (!expect) {
        count("pay", "refused");
        if (v.ok) fail(`${where(step, what)}: a payment before its prepayment window was accepted`);
        continue;
      }
      if (!v.ok) {
        count("pay", "rejected");
        fail(`${where(step, what)}: model expects installment ${next} to be accepted: ${v.reason}`);
        continue;
      }
      count("pay", "accepted");
      checkTx(step, what, v.tx);
      const { upper } = bounds(v.tx);
      const lateAt = due(l.terms, next) + l.terms.grace;
      const lateFee = l.terms.lateFee ?? 0n;
      const late = lateFee > 0n && upper !== null && upper > lateAt;
      const amount = indexed(l, st, l.terms.installment) + (late ? indexed(l, st, lateFee) : 0n);
      // The installment goes to the CURRENT holder's payout, tagged with the lease.
      const outs = await chain.fetchUTxOs(v.hash);
      const tagged = outs.filter((x) => sameData(x.output.plutusData, tagCbor(refOf(lease.utxo))));
      if (tagged.length !== 1 || tagged[0]!.output.address !== l.payout || qty(tagged[0]!, "lovelace") !== amount)
        fail(
          `${where(step, what)}: installment ${next} paid ${tagged.map((x) => `${qty(x, "lovelace")} to ${nameOf(x.output.address) ?? x.output.address}`).join(", ")}, ` +
            `model ${amount} to ${nameOf(l.payout)}`,
        );
      if (l.declared !== null) {
        const cured = next === l.terms.installments || (upper !== null && due(l.terms, next + 1) >= upper);
        if (cured) l.declared = null;
      }
      l.paid = next;
      if (VERBOSE) console.log(`    ${step}. lessee pays #${next} of ${l.id.slice(0, 8)}: ${amount} to ${nameOf(l.payout)}`);
      await checkAll(step, what);
      continue;
    }

    if (action === "declare" || action === "terminate" || action === "expire") {
      const holder = holderOf(l);
      if (!l.open || !holder || (action === "terminate" && l.declared === null)) {
        count(action, "refused");
        continue;
      }
      const lease = (await fetchLease(l.id))!;
      const c = A[holder].canon;
      const span = pick([SEC, 30 * SEC, 90 * SEC, 600 * SEC]);
      const lower = slotDown(T);
      const upper = slotDown(T + span);
      const raw = c as unknown as {
        defaultWindow: unknown;
        checkExpirable: unknown;
        window: (now: number, span: number) => { from: number; until: number };
      };
      const savedW = raw.defaultWindow;
      const savedE = raw.checkExpirable;
      raw.defaultWindow = async () => ({ w: raw.window(T, span), settings: l.terms.indexed ? (await c.indexNow()).utxo : null });
      raw.checkExpirable = () => {};
      const liveNow = !l.terms.indexed || live(st, l.terms.indexTolerance, lower, upper);
      let expect: boolean;
      let v: Verdict;
      if (action === "declare") {
        expect = l.declared === null && l.paid < l.terms.installments && lower > due(l.terms, l.paid + 1) + l.terms.grace && liveNow;
        v = await attempt(() => c.declareDefault(lease, T));
      } else if (action === "terminate") {
        expect = lower > l.declared! + l.terms.terminationDelay && liveNow;
        v = await attempt(() => c.terminate(lease, T));
      } else {
        const lowerE = slotDown(T);
        const w = l.terms.optionWindow;
        expect = l.paid === l.terms.installments && w != null && lowerE > due(l.terms, l.terms.installments) + w;
        v = l.paid < l.terms.installments || w == null ? { ok: false, reason: "builder", script: false } : await attempt(() => c.expire(lease, T));
      }
      raw.defaultWindow = savedW;
      raw.checkExpirable = savedE;
      count(action, v.ok ? "accepted" : "rejected");
      if (v.ok !== expect) {
        fail(`${where(step, what)}: model says ${expect ? "ACCEPT" : "REJECT"}, validator ${v.ok ? "accepted" : "rejected: " + v.reason}`);
        continue;
      }
      if (v.ok) {
        checkTx(step, what, v.tx);
        if (action === "declare") l.declared = bounds(v.tx).upper;
        else l.open = false;
        if (VERBOSE) console.log(`    ${step}. ${holder} ${action}s ${l.id.slice(0, 8)}`);
        await checkAll(step, what);
      }
      continue;
    }

    // purchase / return by the lessee (the lessor token may be listed: the sale is unaffected)
    if (!l.open) {
      count(action, "refused");
      continue;
    }
    const lease = (await fetchLease(l.id))!;
    const expect = l.paid === l.terms.installments;
    const v = await attempt(() => (action === "purchase" ? A.lessee.canon.purchase(lease) : A.lessee.canon.returnLease(lease)));
    count(action, v.ok ? "accepted" : "rejected");
    if (v.ok !== expect) {
      fail(`${where(step, what)}: model says ${expect ? "ACCEPT" : "REJECT"}, validator ${v.ok ? "accepted" : "rejected: " + v.reason}`);
      continue;
    }
    if (v.ok) {
      checkTx(step, what, v.tx);
      if (action === "purchase") {
        const amount = indexed(l, st, l.terms.purchasePrice);
        const tagged = (await chain.fetchUTxOs(v.hash)).filter((x) => sameData(x.output.plutusData, tagCbor(refOf(lease.utxo))));
        if (tagged.length !== 1 || tagged[0]!.output.address !== l.payout || qty(tagged[0]!, "lovelace") !== amount)
          fail(`${where(step, what)}: the purchase price did not reach the current payout (${nameOf(l.payout)}) in full`);
      }
      l.open = false;
      if (VERBOSE) console.log(`    ${step}. lessee ${action}s ${l.id.slice(0, 8)}${l.loc.at === "listing" ? " (its position is listed)" : ""}`);
      await checkAll(step, what);
    }
  }
}

// ------------------------------------------------------------------ main
console.log(`Canon Market fuzz · seed ${SEED} · ${RUNS} runs × ${STEPS} steps`);
const t0 = Date.now();
for (let r = 1; r <= RUNS; r++) {
  await run(r);
  if (failures.length) break;
}
console.log("");
for (const [a, n] of Object.entries(stats).sort())
  console.log(`  ${a.padEnd(10)} ${String(n.accepted).padStart(4)} accepted  ${String(n.rejected).padStart(4)} rejected  ${String(n.refused).padStart(4)} refused before the chain`);
const tt = Object.entries(tampers).sort();
console.log(`  tampered variants: ${tt.reduce((t, [, n]) => t + n.tried, 0)}, all rejected:`);
for (const [k, n] of tt) console.log(`    ${k.padEnd(52)} ${String(n.tried).padStart(4)}  (${n.byMarket} named the market validator)`);
console.log(`  closings first shown valid on their own (controls): ${closeControls}`);
console.log(`  token sales with a 0 seller share (100% fee), the seller getting the listing's ada only: ${knownOffchain}`);
console.log(
  `  sales: ${tokenSales} priced in a test token, ${feeZeroSales} with a fee rounded to 0, ${treasurySales} paid to the treasury, ${raisedToMin} ada payments raised to the ledger minimum`,
);
console.log(`  invariant checks: ${invariants} states, ${txChecks} transactions (value conservation, minimum ada)`);
console.log(`  ${((Date.now() - t0) / 1000).toFixed(0)} s`);
if (failures.length) {
  console.log(`\n✗ ${failures.length} disagreement(s) between the model and the validators`);
  process.exit(1);
}
console.log("\n✓ the validators agreed with the model on every action");
process.exit(0);
