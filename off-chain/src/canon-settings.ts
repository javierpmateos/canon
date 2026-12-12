import {
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  mBool,
  mConStr0,
  networkConfig,
  toMeshUtxo,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";
import {
  applyParts,
  launchParts,
  proposalTiming,
  proposeParts,
  type SettingsDatum,
} from "@contracts-library/meshjs";

import { findSettingsUtxo, type SettingsRef } from "./contract.js";
import {
  chainTime,
  PROPOSE_TTL_MS,
  type SettingsDeployment,
  type SettingsInput,
  settingsRefFor,
  settingsScriptFor,
} from "./settings.js";

// Canon's protocol values, published through a contracts-library Settings
// instance (the same typed Settings validator the template uses for the gift
// card). On chain they are `CanonSettings { config: CanonConfig { ... } }`
// (see on-chain/lib/canon/types.ak). Changing them is the library's two-step
// propose/apply, so a new index value is announced before it applies.

export type CanonConfig = {
  /** Blocks new originations. Never blocks payments. */
  originationsPaused: boolean;
  /** The reference index (e.g. UVA × 100). Must be > 0. */
  index: bigint;
  /** When that index value was observed, POSIX ms. */
  indexObservedAt: number;
  /** When the previous index value was observed (liveness rule B). */
  indexPreviousObservedAt: number;
};

/**
 * Initial values. Without a known earlier observation the previous one is the
 * current, so default actions on indexed leases wait one recovery grace after
 * launch (fail-closed). An admin who can attest an earlier published value of
 * the same series (e.g. yesterday's UVA) passes its observation time.
 */
export function initialConfig(
  index: bigint,
  observedAt: number,
  opts: { originationsPaused?: boolean; previousObservedAt?: number } = {},
): CanonConfig {
  return {
    originationsPaused: opts.originationsPaused ?? false,
    index,
    indexObservedAt: observedAt,
    indexPreviousObservedAt: opts.previousObservedAt ?? observedAt,
  };
}

/** A new index observation; the current one becomes the previous. */
/**
 * The next config after publishing `index`, observed at `observedAt`.
 *
 * Rule B sees observation times only, not values. If the index being replaced
 * is unusable (zero or negative), indexed payments were closed while it was in
 * force, so the outage must count as a gap: the previous observation is set to
 * the new one, and defaults then wait the full recovery grace (fail-closed).
 */
export function withIndex(current: CanonConfig, index: bigint, observedAt: number): CanonConfig {
  const previous = current.index > 0n ? current.indexObservedAt : observedAt;
  return { ...current, index, indexObservedAt: observedAt, indexPreviousObservedAt: previous };
}

export type CanonSettingsState = {
  config: CanonConfig;
  pending: { config: CanonConfig; applyAfter: number } | null;
};

/** `CanonSettings { config: CanonConfig { paused, index, observed_at, previous_observed_at } }`. */
export function canonSettingsData(config: CanonConfig): Data {
  return mConStr0([
    mConStr0([
      mBool(config.originationsPaused),
      config.index,
      BigInt(config.indexObservedAt),
      BigInt(config.indexPreviousObservedAt),
    ]),
  ]);
}

type Json = { constructor?: number | bigint; fields?: Json[]; int?: number | bigint };

const constr = (v: Json | undefined) =>
  typeof v?.constructor === "number" || typeof v?.constructor === "bigint" ? Number(v.constructor) : null;

function decodeConfig(v: Json | undefined): CanonConfig {
  const inner = v?.fields?.[0];
  const [paused, index, observedAt, previous] = inner?.fields ?? [];
  if (
    constr(v) !== 0 ||
    constr(inner) !== 0 ||
    index?.int === undefined ||
    observedAt?.int === undefined ||
    previous?.int === undefined
  ) {
    throw new Error("Settings value is not a CanonSettings record");
  }
  return {
    originationsPaused: constr(paused) === 1,
    index: BigInt(index.int),
    indexObservedAt: Number(observedAt.int),
    indexPreviousObservedAt: Number(previous.int),
  };
}

const option = (v: Json | undefined): Json | null => (constr(v) === 0 ? (v?.fields?.[0] ?? null) : null);

export function decodeCanonSettings(datumCbor: string): { state: CanonSettingsState; datum: SettingsDatum } {
  const json = deserializeDatum<Json>(datumCbor);
  const [current, next, nextApply] = json.fields ?? [];
  const config = decodeConfig(current);
  const nextValue = option(next);
  const nextApplyValue = option(nextApply);
  const pending =
    nextValue && nextApplyValue?.int !== undefined
      ? { config: decodeConfig(nextValue), applyAfter: Number(nextApplyValue.int) }
      : null;
  return {
    state: { config, pending },
    datum: {
      current: canonSettingsData(config),
      next: pending ? canonSettingsData(pending.config) : null,
      nextApply: pending ? pending.applyAfter : null,
    },
  };
}

/** The payment key hash behind a change address. */
function keyHashOf(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error("The wallet's change address has no payment key");
  return pubKeyHash;
}

/**
 * Launch Canon's Settings instance, owned by the wallet's key. Returns the
 * UNSIGNED transaction and the deployment to persist once submitted.
 */
export async function launchCanonSettings(
  input: SettingsInput & { config: CanonConfig; applyDelay?: number },
): Promise<{ built: BuiltTx; deployment: SettingsDeployment }> {
  if (input.config.index <= 0n) throw new Error("The index must be > 0");
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");
  const authKeyHash = keyHashOf(changeAddress);
  const deployment: SettingsDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    authKeyHash,
    applyDelay: input.applyDelay ?? 0,
  };
  const parts = launchParts({
    script: settingsScriptFor(deployment),
    seedUtxo: toMeshUtxo(seed),
    datum: { current: canonSettingsData(input.config), next: null, nextApply: null },
    applyAuth: { kind: "key", hash: authKeyHash },
    networkId: networkConfig(input.network).networkId === 1 ? 1 : 0,
  });
  return { built: await builder.build(parts, { payer: input.wallet }), deployment };
}

/** A launched Canon Settings instance: read it, propose new values, apply them. */
export class CanonSettings {
  readonly ref: SettingsRef;
  private readonly builder: TxBuilder;

  constructor(
    private readonly input: SettingsInput & { deployment: SettingsDeployment },
  ) {
    this.ref = settingsRefFor(input.deployment, networkConfig(input.network).networkId);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  async fetch(): Promise<{ utxo: UTxO; state: CanonSettingsState; datum: SettingsDatum }> {
    const utxo = await findSettingsUtxo(this.input.provider, this.ref);
    if (utxo === undefined) {
      throw new Error(`Canon Settings not found at ${this.ref.address}. Launch it first.`);
    }
    return { utxo, ...decodeCanonSettings(utxo.output.plutusData!) };
  }

  async read(): Promise<CanonSettingsState> {
    return (await this.fetch()).state;
  }

  /** Propose new values (e.g. a fresh index). Apply them after `applyAfter`. */
  async propose(config: CanonConfig, now?: number): Promise<{ built: BuiltTx; applyAfter: number }> {
    if (config.index <= 0n) throw new Error("The index must be > 0");
    const validFrom = now ?? (await chainTime(this.input.provider));
    // The liveness rules trust these times: refuse an observation from the
    // future (beyond a minute of clock skew) or one older than the previous.
    if (config.indexObservedAt > validFrom + 60_000) throw new Error("The index observation is in the future");
    if (config.indexPreviousObservedAt > config.indexObservedAt)
      throw new Error("The index observation is older than the previous one");
    const { utxo, datum, state } = await this.fetch();
    // Nor one older than the observation already published: the liveness
    // rules read these times, so they must only move forward.
    if (config.indexObservedAt < state.config.indexObservedAt)
      throw new Error("The index observation is older than the one already published");
    const timing = { validFrom, applyDelay: this.input.deployment.applyDelay, ttlMs: PROPOSE_TTL_MS };
    const parts = proposeParts({
      ...timing,
      script: settingsScriptFor(this.input.deployment),
      settingsUtxo: utxo,
      datum,
      newValue: canonSettingsData(config),
      proposeAuth: { kind: "key", hash: this.input.deployment.authKeyHash },
    });
    const built = await this.builder.build(parts, { payer: this.input.wallet });
    return { built, applyAfter: proposalTiming(timing).nextApply };
  }

  async apply(now?: number): Promise<BuiltTx> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const parts = applyParts({
      script: settingsScriptFor(this.input.deployment),
      settingsUtxo: utxo,
      datum,
      validFrom,
      applyAuth: { kind: "key", hash: this.input.deployment.authKeyHash },
    });
    return this.builder.build(parts, { payer: this.input.wallet });
  }
}
