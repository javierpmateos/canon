// Stateful fuzzing + differential testing of ContractsLibrary linear vesting.
//
// Runs the REAL compiled validator (Plutus V3, from @contracts-library/meshjs
// 0.2.0) through Mesh v2's local Scalus evaluator (TxBuilder), on the in-memory
// SimChain the demo uses. No node, no network.
//
// History: against 0.1.0, part A found that `buildClaimTx` built partial claims
// the validator rejected (remainder computed at ms `now`, validator at the slot
// start). 0.2.0 rounds `validFrom` UP to a slot start; part A is now the
// regression test for that fix, and also probes the cancel boundary.
//
// Three parts (method adapted from an EVM audit framework, phases 3-4, and
// from differential testing against a reference implementation):
//
//   A. Differential: for random millisecond times, compare what the OFF-CHAIN
//      library believes is a valid claim with what the ON-CHAIN validator
//      accepts. Every disagreement is a bug in one of the two.
//   B. Stateful fuzzing: random sequences of honest claims and a final
//      cancel/claim, checking invariants after every step.
//   C. Adversarial: tampered transactions that must ALL be rejected.
//
// Usage:  npx tsx security/vesting-fuzz.ts [--seed N] [--runs N]
// Exit code 1 if an invariant breaks or an attack is accepted.

import {
  MeshWallet,
  TxBuilder,
  deserializeAddress,
  guard,
  output,
  serializeData,
  spend,
  validity,
  type UTxO,
} from "@meshsdk/core";
import {
  cancelParts,
  cancelRedeemer,
  claimParts,
  claimRedeemer,
  lockParts,
  requiredRemainder,
  vestedQuantity,
  vestingDatumToData,
  vestingScript,
  vestingScriptAddress,
  type VestingDatum,
} from "@contracts-library/meshjs";
import { SimChain } from "../src/chain/simchain";

// ------------------------------------------------------------------ setup
const arg = (name: string, d: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : d;
};
const SEED = arg("seed", 20261210);
const RUNS = arg("runs", 40);

// mulberry32: small, seedable, reproducible PRNG
let s = SEED >>> 0;
const rnd = () => {
  s = (s + 0x6d2b79f5) >>> 0;
  let t = s;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
const ada = (n: number) => BigInt(Math.round(n * 1_000_000));

const NETWORK = "preprod" as const; // the SimChain and the evaluator use preprod's slot clock
const SCRIPT = vestingScriptAddress(0);
const script = vestingScript();
// Fuzz times are minutes or hours ahead of the real clock: turn off the
// SimChain's validity check (the validator still sees each tx's own range).
const chain = new SimChain(false, false);
const builder = new TxBuilder({ network: NETWORK, provider: chain });
const slotStartMs = (ms: number) => builder.timeAt(builder.slotAt(ms));

async function wallet(words: string[]) {
  const w = new MeshWallet({ networkId: 0, fetcher: chain, submitter: chain, key: { type: "mnemonic", words } });
  await w.init();
  const address = await w.getChangeAddress();
  return { address, pkh: deserializeAddress(address).pubKeyHash };
}
type Actor = Awaited<ReturnType<typeof wallet>>;

const lovelaceOf = (u: UTxO) => BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
const balance = async (addr: string) => (await chain.fetchAddressUTxOs(addr)).reduce((t, u) => t + lovelaceOf(u), 0n);

/** The payer as a fresh snapshot read from the chain (no wallet cache in the way). */
async function payer(who: Actor) {
  return { changeAddress: who.address, utxos: await chain.fetchAddressUTxOs(who.address) };
}

type Verdict = { ok: true; hash: string } | { ok: false; reason: string };

/** Build (TxBuilder evaluates the scripts) and submit. Script failures → ok:false. */
async function attempt(build: () => Promise<string>, submit = true): Promise<Verdict> {
  let tx: string;
  try {
    tx = await build();
  } catch (e) {
    return { ok: false, reason: String((e as Error)?.message ?? e).slice(0, 140) };
  }
  if (!submit) return { ok: true, hash: "" };
  return { ok: true, hash: await chain.submitTx(tx) };
}

const planUtxo = async (datum: VestingDatum): Promise<UTxO | undefined> => {
  const cbor = serializeData(vestingDatumToData(datum));
  return (await chain.fetchAddressUTxOs(SCRIPT)).find((u) => u.output.plutusData === cbor);
};

// ------------------------------------------------------------------ a hand-written claim, with tamper knobs
type Tamper = {
  remainderDelta?: bigint; // added to the continuing output's lovelace
  signer?: string; // pkh that "authorizes" the claim
  continuingDatum?: VestingDatum; // datum written to the continuing output
  continuingAddress?: string; // where the continuing output goes
  redeemer?: "claim" | "cancel";
  extraInputs?: UTxO[]; // more script inputs spent in the same tx
  omitContinuing?: boolean;
};

async function manualSpend(
  datum: VestingDatum,
  utxo: UTxO,
  validFrom: number,
  who: Actor,
  t: Tamper = {},
): Promise<string> {
  const parts: unknown[] = [];
  for (const u of [utxo, ...(t.extraInputs ?? [])]) {
    parts.push(
      spend.plutus({
        utxo: u,
        script,
        redeemer: { data: t.redeemer === "cancel" ? cancelRedeemer() : claimRedeemer() },
      }),
    );
  }
  const remainder = requiredRemainder(datum, slotStartMs(validFrom))[0]?.total ?? 0n;
  if (remainder > 0n && !t.omitContinuing) {
    const q = (remainder < ada(1.5) ? ada(1.5) : remainder) + (t.remainderDelta ?? 0n);
    parts.push(
      output({
        address: t.continuingAddress ?? utxo.output.address,
        value: { lovelace: q },
        datum: { type: "inline", data: vestingDatumToData(t.continuingDatum ?? datum) },
      }),
    );
  }
  parts.push(guard.pubKey({ keyHash: t.signer ?? who.pkh }), validity({ from: validFrom }));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (await builder.build(parts as any, { payer: await payer(who) })).tx;
}

// ------------------------------------------------------------------ reporting
const failures: string[] = [];
const check = (cond: boolean, msg: string) => {
  if (!cond) failures.push(msg);
};

async function lock(locker: Actor, beneficiary: { pkh: string }, total: bigint, start: number, durMs: number) {
  const datum: VestingDatum = {
    beneficiary: { kind: "key", hash: beneficiary.pkh },
    locker: { kind: "key", hash: locker.pkh },
    vesting: [{ policyId: "", assetName: "", total }],
    startTime: start,
    endTime: start + durMs,
    recoveryTime: start + 2 * durMs,
  };
  const built = await builder.build(lockParts({ datum, networkId: 0 }), { payer: await payer(locker) });
  const hash = await chain.submitTx(built.tx);
  return { datum, hash };
}

const claimTx = async (datum: VestingDatum, vestingUtxo: UTxO, validFrom: number, who: Actor) =>
  (await builder.build(claimParts({ datum, vestingUtxo, validFrom }), { payer: await payer(who) })).tx;
const cancelTx = async (datum: VestingDatum, vestingUtxo: UTxO, validFrom: number, who: Actor) =>
  (await builder.build(cancelParts({ datum, vestingUtxo, validFrom }), { payer: await payer(who) })).tx;

async function main() {
  const t0 = Date.now();
  const locker = await wallet("legal winner thank year wave sausage worth useful legal winner thank yellow".split(" "));
  const benef = await wallet("letter advice cage absurd amount doctor acoustic avoid letter advice cage above".split(" "));
  const thief = await wallet("zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong".split(" "));
  for (const w of [locker, benef, thief]) chain.fund(w.address, [ada(10_000_000), ada(50), ada(20), ada(10)]);

  const base = slotStartMs(Date.now() - 60_000);

  // ================================================================ A. differential
  // A1 claims at random ms times (library's own builder, raw ms validFrom).
  let rawOk = 0;
  const disagreements: string[] = [];
  for (let i = 0; i < RUNS; i++) {
    const total = ada(int(5, 5000)) + BigInt(int(0, 999_999));
    const dur = int(60, 3600) * 1000 + int(0, 999);
    const { datum } = await lock(locker, benef, total, base, dur);
    const utxo = (await planUtxo(datum))!;
    const validFrom = base + int(1000, dur - 1000) + int(1, 999); // ms noise on purpose
    const v = await attempt(() => claimTx(datum, utxo, validFrom, benef), false);
    if (v.ok) rawOk++;
    else if (disagreements.length < 3) disagreements.push(`claim validFrom=${validFrom}: ${v.reason}`);
    check(v.ok, `A1 library claim rejected on-chain at validFrom=${validFrom}: ${!v.ok && v.reason}`);
  }

  // A2 cancel boundary: what the library accepts vs what the validator accepts
  // around recoveryTime (the README says the validator rejects equality).
  const boundary: { offset: number; lib: boolean; chain: boolean }[] = [];
  for (const recoveryOffset of [0, 1, 500, 999]) {
    // recoveryTime = slot start + offset, so validFrom = recoveryTime + d rounds up differently
    const start = base;
    const dur = 60_000;
    const datum: VestingDatum = {
      beneficiary: { kind: "key", hash: benef.pkh },
      locker: { kind: "key", hash: locker.pkh },
      vesting: [{ policyId: "", assetName: "", total: ada(100) }],
      startTime: start,
      endTime: start + dur,
      recoveryTime: start + 2 * dur + recoveryOffset,
    };
    const lockBuilt = await builder.build(lockParts({ datum, networkId: 0 }), { payer: await payer(locker) });
    await chain.submitTx(lockBuilt.tx);
    const utxo = (await planUtxo(datum))!;
    for (const d of [0, 1]) {
      const validFrom = datum.recoveryTime + d;
      let lib = true;
      try {
        cancelParts({ datum, vestingUtxo: utxo, validFrom });
      } catch {
        lib = false;
      }
      const v = await attempt(() => cancelTx(datum, utxo, validFrom, locker), false);
      boundary.push({ offset: recoveryOffset * 10 + d, lib, chain: v.ok });
      // The off-chain check must never accept what the chain rejects. One case
      // is a KNOWN finding (F4 in SECURITY.md): validFrom == recoveryTime when
      // recoveryTime is a slot start. Any other disagreement fails the suite.
      const known = d === 0 && recoveryOffset === 0;
      if (lib && !v.ok && !known)
        check(false, `A2 cancel at recoveryTime+${d} (recovery = slot start + ${recoveryOffset} ms): library accepts, validator rejects`);
      if (known && !(lib && !v.ok)) console.log("   note: F4 no longer reproduces — the library may have fixed it; update SECURITY.md");
    }
  }

  // ================================================================ B. stateful
  let steps = 0;
  for (let r = 0; r < Math.max(4, RUNS / 4); r++) {
    const total = ada(int(10, 2000));
    const dur = int(5, 120) * 60_000;
    const { datum } = await lock(locker, benef, total, base, dur);
    let t = base;
    let prevLocked = total;
    const benefBefore = await balance(benef.address);
    for (;;) {
      const utxo = await planUtxo(datum);
      if (!utxo) break;
      t = t + int(1, Math.ceil(dur / 3)) * (rnd() < 0.15 ? 3 : 1) + int(0, 999); // raw ms on purpose
      if (t > datum.recoveryTime && rnd() < 0.5) {
        const v = await attempt(() => cancelTx(datum, utxo, t, locker));
        check(v.ok, `cancel after recovery rejected: ${!v.ok && v.reason}`);
        check(!(await planUtxo(datum)), "plan still alive after cancel");
        steps++;
        break;
      }
      const v = await attempt(() => claimTx(datum, utxo, t, benef));
      steps++;
      check(v.ok, `honest claim rejected at t=${t}: ${!v.ok && v.reason}`);
      if (!v.ok) break;
      const seen = slotStartMs(t) < t ? builder.timeAt(builder.slotAt(t) + 1) : t; // what the validator sees
      const after = await planUtxo(datum);
      const locked = after ? lovelaceOf(after) : 0n;
      const mustRemain = requiredRemainder(datum, seen)[0]?.total ?? 0n;
      check(locked >= mustRemain, `I1 locked ${locked} < remainder ${mustRemain}`);
      check(locked <= prevLocked + ada(1.5), `I2 locked grew ${prevLocked} → ${locked}`);
      check(seen < datum.endTime || !after, `I3 plan alive after endTime`);
      const claimed = total - (locked > total ? total : locked);
      check(claimed <= vestedQuantity(total, datum.startTime, datum.endTime, seen), `I4 claimed ${claimed} > vested`);
      prevLocked = locked;
    }
    check((await balance(benef.address)) - benefBefore <= total, "I5 beneficiary got more than total");
  }

  // ================================================================ C. adversarial
  const attacks: { name: string; v: Verdict }[] = [];
  const fresh = async () => {
    const { datum } = await lock(locker, benef, ada(1000), base, 600_000);
    return { datum, utxo: (await planUtxo(datum))! };
  };
  const mid = slotStartMs(base + 300_000 + 777);
  {
    const { datum, utxo } = await fresh();
    const after = (ms: number) => slotStartMs(ms) + 1000;
    attacks.push({ name: "over-claim by 1 lovelace (continuing output short)", v: await attempt(() => manualSpend(datum, utxo, mid, benef, { remainderDelta: -1n }), false) });
    attacks.push({ name: "thief claims (signs as itself)", v: await attempt(() => manualSpend(datum, utxo, mid, thief), false) });
    attacks.push({ name: "locker claims as beneficiary", v: await attempt(() => manualSpend(datum, utxo, mid, locker), false) });
    attacks.push({ name: "locker cancels before recoveryTime", v: await attempt(() => manualSpend(datum, utxo, after(datum.endTime), locker, { redeemer: "cancel", omitContinuing: true }), false) });
    attacks.push({ name: "beneficiary cancels after recoveryTime", v: await attempt(() => manualSpend(datum, utxo, after(datum.recoveryTime), benef, { redeemer: "cancel", omitContinuing: true }), false) });
    attacks.push({ name: "continuing datum redirects beneficiary to thief", v: await attempt(() => manualSpend(datum, utxo, mid, benef, { continuingDatum: { ...datum, beneficiary: { kind: "key", hash: thief.pkh } } }), false) });
    attacks.push({ name: "continuing datum shortens endTime", v: await attempt(() => manualSpend(datum, utxo, mid, benef, { continuingDatum: { ...datum, endTime: mid + 1000 } }), false) });
    attacks.push({ name: "continuing datum lowers total (to 1 ada)", v: await attempt(() => manualSpend(datum, utxo, mid, benef, { continuingDatum: { ...datum, vesting: [{ policyId: "", assetName: "", total: ada(1) }] } }), false) });
    attacks.push({ name: "continuing output sent to thief's address", v: await attempt(() => manualSpend(datum, utxo, mid, benef, { continuingAddress: thief.address }), false) });
    attacks.push({ name: "claim with no continuing output mid-schedule", v: await attempt(() => manualSpend(datum, utxo, mid, benef, { omitContinuing: true }), false) });
  }
  {
    // Double satisfaction: two plans with IDENTICAL datum, one continuing output.
    const { datum, utxo } = await fresh();
    await chain.submitTx((await builder.build(lockParts({ datum, networkId: 0 }), { payer: await payer(locker) })).tx);
    const twin = (await chain.fetchAddressUTxOs(SCRIPT)).find(
      (u) => u.output.plutusData === utxo.output.plutusData && u.input.txHash !== utxo.input.txHash,
    )!;
    attacks.push({ name: "double satisfaction: 2 identical plans, 1 continuing output", v: await attempt(() => manualSpend(datum, utxo, mid, benef, { extraInputs: [twin] }), false) });
  }
  {
    // Control: the same hand-written builder, untampered, must be ACCEPTED.
    const { datum, utxo } = await fresh();
    const v = await attempt(() => manualSpend(datum, utxo, mid, benef), false);
    check(v.ok, `CONTROL honest manual claim rejected: ${!v.ok && v.reason}`);
  }
  for (const a of attacks) {
    check(!a.v.ok, `ATTACK ACCEPTED: ${a.name}`);
    if (!a.v.ok) check(/script|eval|plutus|validat|redeemer|budget|fail/i.test(a.v.reason), `attack "${a.name}" rejected for a non-script reason: ${a.v.reason}`);
  }

  // ================================================================ report
  console.log(`\nVesting security fuzz (ContractsLibrary 0.2.0, Mesh v2) — seed ${SEED}, runs ${RUNS}, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  console.log(`\nA1. Differential, claims at random ms times (library builder vs validator)`);
  console.log(`   accepted on-chain: ${rawOk}/${RUNS}   (0.1.0 scored 0/40 here; the fix holds if this is ${RUNS}/${RUNS})`);
  disagreements.forEach((d) => console.log(`   - ${d}`));
  console.log(`\nA2. Cancel boundary around recoveryTime (library check vs validator)`);
  for (const b of boundary) {
    const recOff = Math.floor(b.offset / 10);
    const d = b.offset % 10;
    console.log(`   recovery = slot start +${String(recOff).padStart(3)} ms, validFrom = recovery +${d}: library ${b.lib ? "accepts" : "refuses"}, validator ${b.chain ? "accepts" : "rejects"}${b.lib && !b.chain ? "  ⚠ disagreement (F4, known)" : ""}`);
  }
  console.log(`\nB. Stateful: ${steps} steps (raw ms times), invariants I1-I5 checked after each`);
  console.log(`\nC. Adversarial (must all be rejected; control tx accepted)`);
  for (const a of attacks) {
    console.log(`   ${a.v.ok ? "✗ ACCEPTED" : "✓ rejected"}  ${a.name}`);
    if (!a.v.ok && process.argv.includes("--why")) console.log(`              ${a.v.reason.replace(/\s+/g, " ").slice(0, 110)}`);
  }
  console.log(failures.length ? `\nFAILURES (${failures.length}):\n - ${failures.join("\n - ")}` : `\nAll invariants held; all attacks rejected.`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
