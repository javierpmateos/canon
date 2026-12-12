// Stateful differential fuzzing of the Canon lease lifecycle.
//
// Runs the REAL compiled Canon validator (Plutus V3, from blueprint/plutus.json)
// through Mesh v2's local Scalus evaluator, on the in-memory SimChain the demo
// uses. No node, no network.
//
// Each run launches a Settings instance, originates one random lease (fixed or
// indexed; random schedule, grace, delays and tolerance; due dates that may
// fall between slots) and then plays a random sequence of actions: time jumps
// (biased to the exact edges of every rule), payments, default declarations,
// terminations, purchases, returns and index publications.
//
// Before each action an independent MODEL, written from the spec (README,
// spec/ and ERC-8348 PR #2140) and not reusing the off-chain helpers, predicts
// whether the validator must accept it and what the lease must look like
// after. The validator then decides. Every disagreement is a bug in one of the
// two, and is reported with the seed to replay it.
//
// The off-chain pre-checks of `declareDefault` and `terminate` would refuse
// most bad windows before the validator sees them, so the fuzzer bypasses them:
// it sends those actions with random windows (1 s to 1 h) and lets the
// validator alone judge the schedule and the index liveness rules.
//
// Payments are also tampered: next to each honest payment the fuzzer tries the
// same transaction with the opposite cure decision, a skipped installment or
// one unit less, and every such variant must be rejected.
//
// After each accepted action it checks: the lease datum equals the model's,
// the lease UTxO still holds exactly its deposit and state token, the state
// token exists exactly while the lease lives and the lessor token stays one,
// in the lessor's wallet (token conservation), and the
// payment reached the payout address, tagged with the lease's output
// reference, for exactly the (indexed) amount due.
//
// Usage:  npx tsx security/canon-lifecycle-fuzz.ts [--seed N] [--runs N] [--steps N] [--verbose]
// Exit code 1 on any disagreement.

import { MeshWallet, TxBuilder, deserializeAddress, type UTxO } from "@meshsdk/core";
import { CachedFetcher } from "@meshsdk/common";
import { deserializeTx } from "@meshsdk/core-cst";
import { SimChain } from "../src/chain/simchain";
import {
  CanonContract,
  CanonSettings,
  initialConfig,
  launchCanonSettings,
  settingsRefFor,
  withIndex,
  type Lease,
  type LeaseDatum,
  type LeaseTerms,
} from "../../off-chain/src/index";

// ------------------------------------------------------------------ setup
const arg = (name: string, d: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : d;
};
const SEED = arg("seed", 20261211);
const RUNS = arg("runs", 40);
const STEPS = arg("steps", 25);
const VERBOSE = process.argv.includes("--verbose");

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
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
const ada = (n: number) => BigInt(Math.round(n * 1_000_000));
const SEC = 1000;

const NETWORK = "preprod" as const;
const MNEMONIC = {
  lessor: "legal winner thank year wave sausage worth useful legal winner thank yellow",
  lessee: "letter advice cage absurd amount doctor acoustic avoid letter advice cage above",
};

// ------------------------------------------------------------------ the model (from the spec)
type Model = {
  terms: LeaseTerms;
  deposit: bigint;
  originIndex: bigint;
  paid: number;
  declared: number | null;
  open: boolean;
  index: bigint;
  observed: number;
  previous: number;
};

const due = (m: Model, k: number) => m.terms.firstDue + (k - 1) * m.terms.period;

/** ERC-8348 PR #2140 liveness for default actions, on the window [lower, upper]. */
function live(m: Model, lower: number, upper: number): boolean {
  const tol = m.terms.indexTolerance;
  const g = Math.floor(tol / 2);
  if (m.index <= 0n) return false;
  const ruleA = upper - m.observed <= tol;
  const ruleB = m.observed <= lower - g || (m.previous <= lower - g && m.observed - m.previous <= tol);
  return ruleA && ruleB;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const amountDue = (m: Model, base: bigint) => (m.terms.indexed ? ceilDiv(base * m.index, m.originIndex) : base);

// ------------------------------------------------------------------ helpers
const chainBox: { chain: SimChain } = { chain: new SimChain(false, false) };
const slots = new TxBuilder({ network: NETWORK, provider: chainBox.chain });
const slotDown = (ms: number) => slots.timeAt(slots.slotAt(ms, "down"));

function bounds(txHex: string): { lower: number | null; upper: number | null } {
  const body = deserializeTx(txHex).body();
  const from = body.validityStartInterval();
  const ttl = body.ttl();
  return {
    lower: from === undefined ? null : slots.timeAt(Number(from)),
    upper: ttl === undefined ? null : slots.timeAt(Number(ttl)),
  };
}

const lovelaceOf = (u: UTxO) => BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

type Verdict = { ok: true; hash: string; tx: string } | { ok: false; reason: string };

async function attempt(build: () => Promise<{ tx: string }>): Promise<Verdict> {
  const chain = chainBox.chain;
  try {
    const { tx } = await build();
    const hash = await chain.submitTx(tx);
    CachedFetcher.wrap(chain as never).clearVolatile();
    return { ok: true, hash, tx };
  } catch (e) {
    return { ok: false, reason: String((e as Error)?.message ?? e).replace(/\s+/g, " ").slice(0, 180) };
  }
}

// ------------------------------------------------------------------ bookkeeping
const failures: string[] = [];
const stats: Record<string, { accepted: number; rejected: number }> = {};
let tampers = 0;
let earlyPays = 0;
let unpaidFees = 0;
const count = (action: string, ok: boolean) => {
  stats[action] ??= { accepted: 0, rejected: 0 };
  stats[action][ok ? "accepted" : "rejected"]++;
};

// ------------------------------------------------------------------ one run
async function run(r: number) {
  const chain = new SimChain(false, false);
  chainBox.chain = chain;
  const mk = async (words: string) => {
    const w = new MeshWallet({ networkId: 0, fetcher: chain, submitter: chain, key: { type: "mnemonic", words: words.split(" ") } });
    await w.init();
    const address = await w.getChangeAddress();
    return { w, address, pkh: deserializeAddress(address).pubKeyHash };
  };
  const lessor = await mk(MNEMONIC.lessor);
  const lessee = await mk(MNEMONIC.lessee);
  for (const x of [lessor, lessee]) chain.fund(x.address, [ada(20_000), ada(5_000), ada(500), ada(50)]);

  // Whole seconds, like slot starts, so equalities at the rules' edges can happen.
  let T = Math.floor(chain.nowMs() / SEC) * SEC;
  const where = (step: number | string, what: string) => `run ${r} step ${step} (${what}) [seed ${SEED}]`;
  const fail = (msg: string) => {
    failures.push(msg);
    console.log("  ✗ " + msg);
  };

  // --- Settings: the index observed a little in the past, maybe with an earlier observation
  // An even number of seconds, so the recovery grace (tolerance / 2) lands on a slot start.
  const tolMs = int(5, 3_600) * 2 * SEC;
  const observed0 = T - int(0, Math.floor(tolMs / 2 / SEC)) * SEC;
  const previous0 = pick([observed0, observed0 - tolMs, observed0 - int(1, Math.floor((tolMs * 3) / 2 / SEC)) * SEC]);
  const cfg0 = initialConfig(100_000n, observed0, { previousObservedAt: previous0 });
  let deployment!: Parameters<typeof settingsRefFor>[0];
  const launch = await attempt(async () => {
    const res = await launchCanonSettings({ provider: chain, wallet: lessor.w as never, network: NETWORK, config: cfg0 });
    deployment = res.deployment;
    return res.built;
  });
  if (!launch.ok) throw new Error("Settings launch failed: " + launch.reason);
  const ref = settingsRefFor(deployment, 0);
  const settings = new CanonSettings({ provider: chain, wallet: lessor.w as never, network: NETWORK, deployment });
  const asLessee = new CanonContract({ provider: chain, network: NETWORK, wallet: lessee.w as never, settings: ref });
  const asLessor = new CanonContract({ provider: chain, network: NETWORK, wallet: lessor.w as never, settings: ref });

  // --- A random lease
  const period = int(60, 3_600) * SEC;
  const terms: LeaseTerms = {
    currency: { policyId: "", assetName: "" },
    installment: ada(int(5, 60)),
    installments: int(1, 4),
    // Due dates may fall between slots, to exercise the slot rounding.
    firstDue: T + int(-3, 2) * period + (rnd() < 0.3 ? int(1, 999) : 0),
    period,
    grace: pick([0, int(1, 120) * SEC, int(1, Math.floor(period / SEC)) * SEC]),
    purchasePrice: ada(int(3, 30)),
    indexed: rnd() < 0.6,
    indexTolerance: tolMs,
    terminationDelay: int(1, 3_600) * SEC,
    // Prepayment policy: any time, or a window (0 = only from the due date).
    prepayWindow: rnd() < 0.4 ? null : pick([0, int(1, 120) * SEC, period, int(1, 999)]),
    // Late fee: none, or a few ada on top of an installment paid after its grace.
    lateFee: rnd() < 0.4 ? 0n : ada(int(1, 5)),
    // Purchase-option deadline: none, or a window after the last due date.
    optionWindow: rnd() < 0.4 ? null : pick([0, int(1, 120) * SEC, period, int(1, 999)]),
  };
  const deposit = ada(int(3, 20));
  let leaseId = "";
  const o = await attempt(async () => {
    const res = await asLessee.originate({
      lesseeKeyHash: lessee.pkh,
      lessorAddress: lessor.address,
      terms,
      deposit,
      legal: { agreementHash: "ab".repeat(32), jurisdiction: "AR", assetReference: `fuzz-${r}` },
    });
    leaseId = res.leaseId;
    return res.built;
  });
  if (!o.ok) {
    fail(`${where(0, "originate")}: valid origination rejected: ${o.reason}`);
    return;
  }
  const m: Model = {
    terms,
    deposit,
    originIndex: cfg0.index,
    paid: 0,
    declared: null,
    open: true,
    index: cfg0.index,
    observed: cfg0.indexObservedAt,
    previous: cfg0.indexPreviousObservedAt,
  };
  if (VERBOSE) {
    console.log(
      `  run ${r}: ${terms.indexed ? "indexed" : "fixed"} ${terms.installments}× every ${period / SEC}s, grace ${terms.grace / SEC}s, ` +
        `delay ${terms.terminationDelay / SEC}s, tolerance ${tolMs / SEC}s, first due ${((terms.firstDue - T) / SEC).toFixed(3)}s`,
    );
  }

  const fetchLease = async (): Promise<Lease | undefined> => {
    CachedFetcher.wrap(chain as never).clearVolatile();
    return asLessee.lease(leaseId);
  };

  /** After an accepted action: the chain must match the model. */
  const checkState = async (step: number, what: string, payment?: { hash: string; leaseRef: Lease; amount: bigint }) => {
    const l = await fetchLease();
    if (!m.open) {
      if (l) fail(`${where(step, what)}: the lease should be closed, but its UTxO is still there`);
    } else if (!l) {
      fail(`${where(step, what)}: the lease vanished`);
    } else {
      const d: LeaseDatum = l.datum;
      if (d.paid !== m.paid) fail(`${where(step, what)}: paid ${d.paid}, model ${m.paid}`);
      if (d.defaultDeclaredAt !== m.declared)
        fail(`${where(step, what)}: default declared at ${d.defaultDeclaredAt}, model ${m.declared}`);
      const units = l.utxo.output.amount;
      const state = units.find((a) => a.unit === asLessee.stateUnit(leaseId));
      if (lovelaceOf(l.utxo) !== m.deposit || state?.quantity !== "1" || units.length !== 2)
        fail(`${where(step, what)}: the lease UTxO no longer holds exactly its deposit and state token`);
    }
    // Token conservation: one state token while the lease lives and none once it
    // closes; the lessor token stays exactly one, in the lessor's wallet.
    const holders = [lessor.address, lessee.address, asLessee.address];
    const count = async (unit: string) => {
      let n = 0n;
      for (const a of holders)
        for (const u of await chain.fetchAddressUTxOs(a))
          n += BigInt(u.output.amount.find((x) => x.unit === unit)?.quantity ?? "0");
      return n;
    };
    const states = await count(asLessee.stateUnit(leaseId));
    if (states !== (m.open ? 1n : 0n)) fail(`${where(step, what)}: ${states} state tokens exist, expected ${m.open ? 1 : 0}`);
    let lessorTokens = 0n;
    for (const u of await chain.fetchAddressUTxOs(lessor.address))
      lessorTokens += BigInt(u.output.amount.find((x) => x.unit === asLessee.lessorUnit(leaseId))?.quantity ?? "0");
    if (lessorTokens !== 1n || (await count(asLessee.lessorUnit(leaseId))) !== 1n)
      fail(`${where(step, what)}: the lessor token is not exactly one, in the lessor's wallet`);
    if (payment) {
      const outs = await chain.fetchUTxOs(payment.hash);
      const tagged = outs.filter((u) => u.output.address === lessor.address && u.output.plutusData);
      const total = tagged.reduce((t, u) => t + lovelaceOf(u), 0n);
      if (total !== payment.amount)
        fail(`${where(step, what)}: the payout received ${total} lovelace tagged, expected ${payment.amount}`);
    }
  };

  // --- The action loop
  for (let step = 1; step <= STEPS && m.open; step++) {
    const l = await fetchLease();
    if (!l) {
      fail(`${where(step, "fetch")}: the lease vanished`);
      return;
    }

    // The action first, then a time jump aimed at the edges of ITS rules.
    const actions = m.terms.indexed
      ? (["pay", "pay", "declare", "declare", "terminate", "terminate", "purchase", "return", "expire", "expire", "index"] as const)
      : (["pay", "pay", "declare", "declare", "terminate", "terminate", "purchase", "return", "expire", "expire"] as const);
    let action: (typeof actions)[number] = pick(actions);
    // Mostly declare before trying to terminate, so terminations reach the validator.
    if (action === "terminate" && m.declared === null && rnd() < 0.7) action = "declare";
    // Window of a default action, chosen before the jump so it can aim at its end.
    const span = pick([SEC, 30 * SEC, 90 * SEC, 300 * SEC, 3_600 * SEC]);
    const g = Math.floor(m.terms.indexTolerance / 2);
    const liveness = m.terms.indexed
      ? [
          m.observed + g,
          m.previous + g,
          m.observed + m.terms.indexTolerance - span, // rule A: the window ends at the tolerance
          // anywhere in the liveness window, where rules A and B interact
          m.previous + int(0, Math.floor((m.observed - m.previous + m.terms.indexTolerance) / SEC)) * SEC,
        ]
      : [];
    const edges =
      action === "declare"
        ? [due(m, m.paid + 1) + m.terms.grace, ...liveness]
        : action === "terminate"
          ? [...(m.declared !== null ? [m.declared + m.terms.terminationDelay, m.declared + m.terms.terminationDelay] : []), ...liveness]
          : action === "pay"
            ? [
                due(m, m.paid + 1),
                due(m, m.paid + 2),
                due(m, m.paid + 1) + m.terms.grace,
                ...(m.terms.prepayWindow != null
                  ? [due(m, m.paid + 1) - m.terms.prepayWindow, due(m, m.paid + 1) - m.terms.prepayWindow - int(1, 600) * SEC]
                  : []),
              ]
            : action === "expire" && m.terms.optionWindow != null
              ? [due(m, m.terms.installments) + m.terms.optionWindow, due(m, m.terms.installments) + m.terms.optionWindow]
              : [];
    // A payment while its prepayment window is still closed: stay before it.
    const opensAt = m.terms.prepayWindow != null ? due(m, m.paid + 1) - m.terms.prepayWindow : null;
    const early = action === "pay" && opensAt !== null && opensAt - T > 2 * SEC && rnd() < 0.5;
    const target = early
      ? T + int(0, Math.floor((opensAt! - T) / SEC) - 2) * SEC
      : edges.length && rnd() < 0.85
        ? pick(edges) + pick([-2 * SEC, -SEC, -1, 0, 0, 1, SEC, 2 * SEC])
        : T + int(1, Math.floor(m.terms.period / SEC)) * SEC;
    // The clock only moves forward: an edge already behind is a short step.
    if (target > T) T = target;
    else T += int(0, 30) * SEC;

    const what = `${action} at T${T >= m.terms.firstDue ? "+" : ""}${((T - m.terms.firstDue) / SEC).toFixed(3)}s from first due`;

    if (action === "index") {
      // Publish a new index observation (propose, then apply after the delay).
      const value = BigInt(int(60_000, 200_000));
      // Usually fresh; sometimes exactly one tolerance after the last observation (rule B's edge).
      const observedAt =
        rnd() < 0.25 && m.observed + m.terms.indexTolerance <= T
          ? m.observed + m.terms.indexTolerance
          : Math.min(T, Math.max(m.observed + SEC, T - int(0, Math.floor(m.terms.indexTolerance / 3 / SEC)) * SEC));
      const current = (await settings.read()).config;
      let applyAfter = T;
      const p = await attempt(async () => {
        const res = await settings.propose(withIndex(current, value, observedAt), T);
        applyAfter = res.applyAfter;
        return res.built;
      });
      if (!p.ok) {
        fail(`${where(step, what)}: index proposal rejected: ${p.reason}`);
        continue;
      }
      T = Math.max(T, applyAfter + SEC);
      const a = await attempt(() => settings.apply(T));
      if (!a.ok) {
        fail(`${where(step, what)}: index apply rejected: ${a.reason}`);
        continue;
      }
      m.previous = m.observed;
      m.observed = observedAt;
      m.index = value;
      count("index", true);
      if (VERBOSE) console.log(`    ${step}. index → ${value} observed ${((observedAt - m.terms.firstDue) / SEC).toFixed(0)}s`);
      continue;
    }

    if (action === "pay") {
      const expect = m.paid < m.terms.installments && (!m.terms.indexed || m.index > 0n);
      if (!expect) {
        // The builder refuses to pay past the last installment: nothing to send.
        count("pay", false);
        continue;
      }
      const next = m.paid + 1;
      const fee = m.terms.lateFee ?? 0n;
      const lateAt = due(m, next) + m.terms.grace;

      // Prepayment window: the script judges the slot-aligned lower bound.
      const opens = m.terms.prepayWindow == null ? null : due(m, next) - m.terms.prepayWindow;
      if (opens !== null && Math.floor(T / SEC) * SEC < opens) {
        // Too early: bypass the builder's own check so the validator decides.
        const g = asLessee as unknown as { checkPayable: (...a: unknown[]) => void };
        const honestCheck = g.checkPayable.bind(asLessee);
        g.checkPayable = () => {};
        const early = await attempt(() => asLessee.pay(l, T));
        g.checkPayable = honestCheck;
        count("pay", false);
        earlyPays++;
        if (early.ok) {
          fail(`${where(step, what)}: payment of installment ${next} before its prepayment window was ACCEPTED`);
          return;
        }
        continue;
      }

      // Tampered variants first: each must be rejected by the validator.
      const tamper = pick(["cure-flip", "skip", "short"] as const);
      const c = asLessee as unknown as {
        continuing: (lease: Lease, d: LeaseDatum) => unknown;
        tagged: (lease: Lease, amount: bigint) => unknown;
      };
      const honestContinuing = c.continuing.bind(asLessee);
      const honestTagged = c.tagged.bind(asLessee);
      if (tamper === "cure-flip" && m.declared !== null) {
        c.continuing = (lease, d) => honestContinuing(lease, { ...d, defaultDeclaredAt: d.defaultDeclaredAt === null ? m.declared : null });
      } else if (tamper === "skip") {
        c.continuing = (lease, d) => honestContinuing(lease, { ...d, paid: d.paid + 1 });
      } else {
        c.tagged = (lease, amt) => honestTagged(lease, amt - 1n);
      }
      const bad = await attempt(() => asLessee.pay(l, T));
      c.continuing = honestContinuing;
      c.tagged = honestTagged;
      tampers++;
      if (bad.ok) {
        fail(`${where(step, what)}: tampered payment (${tamper}) was ACCEPTED`);
        return;
      }
      // Late for sure (even the lower bound is past the grace): leaving out the
      // late fee must be rejected.
      if (fee > 0n && slotDown(T) > lateAt) {
        const a = asLessee as unknown as { amountDue: (lease: Lease, what?: string, until?: number) => Promise<bigint> };
        const honestAmount = a.amountDue.bind(asLessee);
        a.amountDue = (lease, what) => honestAmount(lease, what);
        const noFee = await attempt(() => asLessee.pay(l, T));
        a.amountDue = honestAmount;
        unpaidFees++;
        if (noFee.ok) {
          fail(`${where(step, what)}: a late installment paid without its late fee was ACCEPTED`);
          return;
        }
      }

      const v = await attempt(() => asLessee.pay(l, T));
      count("pay", v.ok);
      if (!v.ok) {
        fail(`${where(step, what)}: model expects the payment of installment ${next} to be accepted: ${v.reason}`);
        continue;
      }
      // The late fee is owed iff the window ends after the grace (as the spec says).
      const { upper: payUpper } = bounds(v.tx);
      const late = fee > 0n && payUpper !== null && payUpper > lateAt;
      if (fee > 0n && payUpper === null) fail(`${where(step, what)}: a payment under a late fee had no upper bound`);
      const amount = amountDue(m, m.terms.installment) + (late ? amountDue(m, fee) : 0n);
      // The cure rule: the default clears iff nothing is overdue at the window's end.
      if (m.declared !== null) {
        const { upper } = bounds(v.tx);
        const cured = next === m.terms.installments || (upper !== null && due(m, next + 1) >= upper);
        if (cured) m.declared = null;
      }
      m.paid = next;
      if (VERBOSE) console.log(`    ${step}. pay #${next} ${amount} → paid ${m.paid}, default ${m.declared}`);
      await checkState(step, what, { hash: v.hash, leaseRef: l, amount });
      continue;
    }

    if (action === "declare" || action === "terminate") {
      // Raw window: bypass the off-chain pre-checks so only the validator judges.
      const lower = slotDown(T);
      const upper = slotDown(T + span);
      const raw = asLessor as unknown as { defaultWindow: unknown; window: (now: number, span: number) => { from: number; until: number } };
      const saved = raw.defaultWindow;
      raw.defaultWindow = async () => ({
        w: raw.window(T, span),
        settings: m.terms.indexed ? (await asLessor.indexNow()).utxo : null,
      });
      let expect: boolean;
      let v: Verdict;
      if (action === "declare") {
        expect =
          m.declared === null &&
          m.paid < m.terms.installments &&
          lower > due(m, m.paid + 1) + m.terms.grace &&
          (!m.terms.indexed || live(m, lower, upper));
        v = await attempt(() => asLessor.declareDefault(l, T));
      } else {
        expect = m.declared !== null && lower > m.declared + m.terms.terminationDelay && (!m.terms.indexed || live(m, lower, upper));
        v = m.declared === null ? { ok: false, reason: "builder: no default declared" } : await attempt(() => asLessor.terminate(l, T));
      }
      raw.defaultWindow = saved;
      count(action, v.ok);
      if (v.ok !== expect) {
        fail(
          `${where(step, what)}: window [${lower}, ${upper}] (${span / SEC}s), model says ${expect ? "ACCEPT" : "REJECT"}, ` +
            `validator ${v.ok ? "accepted" : "rejected: " + v.reason}`,
        );
        return;
      }
      if (v.ok) {
        if (action === "declare") m.declared = upper;
        else m.open = false;
        if (VERBOSE) console.log(`    ${step}. ${action} in [${lower}, ${upper}] accepted`);
        await checkState(step, what);
      }
      continue;
    }

    if (action === "expire") {
      // The lessor closes a fully paid lease once its purchase option lapsed.
      // The builder's own time check is bypassed so the validator decides.
      const lower = slotDown(T);
      const w = m.terms.optionWindow;
      const expect = m.paid === m.terms.installments && w != null && lower > due(m, m.terms.installments) + w;
      const g = asLessor as unknown as { checkExpirable: (...a: unknown[]) => void };
      const honestCheck = g.checkExpirable.bind(asLessor);
      g.checkExpirable = () => {};
      const v = await attempt(() => asLessor.expire(l, T));
      g.checkExpirable = honestCheck;
      count("expire", v.ok);
      if (v.ok !== expect) {
        fail(`${where(step, what)}: model says ${expect ? "ACCEPT" : "REJECT"}, validator ${v.ok ? "accepted" : "rejected: " + v.reason}`);
        return;
      }
      if (v.ok) {
        m.open = false;
        if (VERBOSE) console.log(`    ${step}. expire at ${lower} accepted`);
        await checkState(step, what);
      }
      continue;
    }

    // purchase / return (lessee, after the last installment)
    const expect = m.paid === m.terms.installments && m.declared === null;
    const v = await attempt(() => (action === "purchase" ? asLessee.purchase(l) : asLessee.returnLease(l)));
    count(action, v.ok);
    if (v.ok !== expect) {
      fail(`${where(step, what)}: model says ${expect ? "ACCEPT" : "REJECT"}, validator ${v.ok ? "accepted" : "rejected: " + v.reason}`);
      return;
    }
    if (v.ok) {
      m.open = false;
      if (VERBOSE) console.log(`    ${step}. ${action} accepted`);
      const amount = action === "purchase" ? amountDue(m, m.terms.purchasePrice) : 0n;
      await checkState(step, what, action === "purchase" ? { hash: v.hash, leaseRef: l, amount } : undefined);
    }
  }
}

// ------------------------------------------------------------------ main
console.log(`Canon lifecycle fuzz · seed ${SEED} · ${RUNS} runs × up to ${STEPS} steps`);
const t0 = Date.now();
for (let r = 1; r <= RUNS; r++) {
  await run(r);
  if (failures.length) break;
}
console.log("");
for (const [a, n] of Object.entries(stats)) console.log(`  ${a.padEnd(10)} ${String(n.accepted).padStart(4)} accepted  ${String(n.rejected).padStart(4)} rejected`);
console.log(`  tampered payments: ${tampers}, all must be rejected`);
console.log(`  payments before their prepayment window: ${earlyPays}, all must be rejected`);
console.log(`  late installments paid without their late fee: ${unpaidFees}, all must be rejected`);
console.log(`  ${((Date.now() - t0) / 1000).toFixed(0)} s`);
if (failures.length) {
  console.log(`\n✗ ${failures.length} disagreement(s) between the model and the validator`);
  process.exit(1);
}
console.log("\n✓ the validator agreed with the model on every action");
