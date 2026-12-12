// Adapter between the app session and the Canon off-chain library
// (../off-chain/src/canon.ts). Every action returns an UNSIGNED tx in hex (or
// `{ tx, save }` when something must be stored once the tx is submitted); the
// app shows its anatomy, has the wallet sign, submits and waits.

import { deserializeAddress } from "@meshsdk/core";
import { CanonContract, type Lease, type LeaseTerms, type LegalRef } from "@offchain/canon";
import { CanonSettings, launchCanonSettings, withIndex, type CanonConfig, type CanonSettingsState } from "@offchain/canon-settings";
import type { SettingsDeployment } from "@offchain/settings";
import { payerOf, type Session } from "../chain/session";

// Deployments committed to the repo by `just deploy` (deployments/<network>.json).
const committed = import.meta.glob("../../../deployments/*.json", { eager: true, import: "default" }) as Record<
  string,
  { network: string; settings: SettingsDeployment }
>;

const storageKey = (s: Session) => `canon-settings:${s.mode}`;

export function savedDeployment(s: Session): SettingsDeployment | null {
  if (s.mode === "wallet") {
    const file = Object.values(committed).find((d) => d.network === "preprod");
    if (file) return file.settings;
  }
  try {
    const raw = localStorage.getItem(storageKey(s));
    return raw ? (JSON.parse(raw) as SettingsDeployment) : null;
  } catch {
    return null;
  }
}

export type CanonView =
  | { kind: "none" }
  | { kind: "missing"; deployment: SettingsDeployment }
  | { kind: "live"; deployment: SettingsDeployment; state: CanonSettingsState };

export const keyHashOf = (address: string) => deserializeAddress(address).pubKeyHash;

export function canonApi(s: Session, deployment: SettingsDeployment) {
  const base = { provider: s.provider, wallet: payerOf(s), network: s.network };
  const settings = new CanonSettings({ ...base, deployment });
  const contract = new CanonContract({ ...base, settings: settings.ref });
  const now = () => s.chainNowMs();

  return {
    settings,
    contract,
    leases: (): Promise<Lease[]> => contract.leases(),
    amountDue: (l: Lease, what: "installment" | "purchase" = "installment") => contract.amountDue(l, what),

    originate: async (p: {
      terms: LeaseTerms;
      legal: LegalRef;
      deposit: bigint;
      lessorAddress: string;
    }) => {
      const { built, leaseId } = await contract.originate({
        lesseeKeyHash: keyHashOf(s.address),
        lessorAddress: p.lessorAddress,
        terms: p.terms,
        legal: p.legal,
        deposit: p.deposit,
      });
      return { tx: built.tx, leaseId };
    },
    pay: async (l: Lease) => (await contract.pay(l, await now())).tx,
    purchase: async (l: Lease) => (await contract.purchase(l)).tx,
    returnLease: async (l: Lease) => (await contract.returnLease(l)).tx,
    declareDefault: async (l: Lease) => (await contract.declareDefault(l, await now())).tx,
    terminate: async (l: Lease) => (await contract.terminate(l, await now())).tx,
    expire: async (l: Lease) => (await contract.expire(l, await now())).tx,
    setPayout: async (l: Lease, payout: string) => (await contract.setPayout(l, payout)).tx,

    proposeIndex: async (current: CanonConfig, index: bigint) => {
      const { built, applyAfter } = await settings.propose(
        withIndex(current, index, await now()),
        await now(),
      );
      return { tx: built.tx, applyAfter };
    },
    proposeOriginations: async (current: CanonConfig, paused: boolean) => {
      const { built } = await settings.propose({ ...current, originationsPaused: paused }, await now());
      return built.tx;
    },
    apply: async () => (await settings.apply(await now())).tx,
  };
}

export type CanonApi = ReturnType<typeof canonApi>;

export async function canonView(s: Session): Promise<CanonView> {
  const d = savedDeployment(s);
  if (!d) return { kind: "none" };
  try {
    return { kind: "live", deployment: d, state: await canonApi(s, d).settings.read() };
  } catch {
    return { kind: "missing", deployment: d };
  }
}

/** Launch Canon Settings from the app (demo / devnet, or an operator on preprod). */
export async function buildLaunch(s: Session, config: CanonConfig) {
  const { built, deployment } = await launchCanonSettings({
    provider: s.provider,
    wallet: payerOf(s),
    network: s.network,
    config,
  });
  return {
    tx: built.tx,
    save: () => {
      try {
        localStorage.setItem(storageKey(s), JSON.stringify(deployment));
      } catch {
        /* noop */
      }
    },
  };
}
