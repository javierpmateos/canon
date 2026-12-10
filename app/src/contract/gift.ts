// Adaptador del contrato de ejemplo (gift card de cardano-init 0.6 con
// `--contracts-library`): el canje está atado al protocolo **Settings** de
// ContractsLibrary (un flag `pause_protocol`).
//
// EL DÍA DEL HACKATHON este es el archivo que se reemplaza: importás las clases
// del contrato que generaste en ../off-chain/src y exponés acá las acciones
// que la UI necesita (cada una devuelve una tx SIN firmar, en hex). Todo lo
// demás (sesiones, anatomía, firmar/enviar/confirmar, temas) no se toca.

import type { UTxO } from "@meshsdk/common";
import { GiftCardContract } from "@offchain/contract";
import { launchSettings, ProtocolSettings, settingsRefFor, type SettingsDeployment, type SettingsState } from "@offchain/settings";
import { payerOf, type Session } from "../chain/session";

export type GiftRecord = {
  txHash: string; // tx que creó la tarjeta
  name: string;
  lovelace: string;
  createdAt: number;
  redeemedTx?: string;
  external?: boolean; // agregada por hash (no la creaste vos)
};

export type GiftStatus = "pendiente" | "activa" | "canjeada";

const storageKey = (s: Session) => `gift:${s.mode}`;
const settingsKey = (s: Session) => `settings:${s.mode}`;
const proposalKey = (s: Session) => `settings-proposal:${s.mode}`;

function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function save(key: string, value: unknown) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* noop */
  }
}

export const loadGifts = (s: Session): GiftRecord[] => load(storageKey(s), []);
export const saveGifts = (s: Session, gifts: GiftRecord[]) => save(storageKey(s), gifts);

// ------------------------------------------------------------------ Settings (ContractsLibrary)

export type ProtocolView =
  | { kind: "none" } // todavía no lanzaste el Settings en esta red
  | { kind: "missing"; deployment: SettingsDeployment } // guardado, pero su UTxO no está (devnet reiniciada)
  | { kind: "live"; deployment: SettingsDeployment; state: SettingsState };

export function protocol(s: Session) {
  const input = () => ({ provider: s.provider, wallet: payerOf(s), network: s.network });
  const deployment = (): SettingsDeployment | null => load(settingsKey(s), null);
  const settings = (d: SettingsDeployment) => new ProtocolSettings({ ...input(), deployment: d });

  return {
    deployment,

    async view(): Promise<ProtocolView> {
      const d = deployment();
      if (!d) return { kind: "none" };
      try {
        return { kind: "live", deployment: d, state: await settings(d).read() };
      } catch {
        return { kind: "missing", deployment: d };
      }
    },

    /** Lanza un Settings nuevo, sin pausar. Tu wallet es la única que lo puede cambiar. */
    async buildLaunch(): Promise<{ tx: string; save: () => void }> {
      const { built, deployment: d } = await launchSettings({ ...input(), applyDelay: 0, paused: false });
      return {
        tx: built.tx,
        save: () => {
          save(settingsKey(s), d);
          save(proposalKey(s), null);
        },
      };
    },

    /** Paso 1 de 2: propone el nuevo valor. Se puede aplicar cuando vence su ventana (~3 min). */
    async buildPropose(paused: boolean): Promise<{ tx: string; save: () => void }> {
      const d = deployment();
      if (!d) throw new Error("Primero lanzá el protocolo.");
      const { built, applyAfter } = await settings(d).proposePaused(paused, await s.chainNowMs());
      return { tx: built.tx, save: () => save(proposalKey(s), { paused, applyAfter }) };
    },

    /** Paso 2 de 2: aplica la propuesta pendiente. */
    async buildApply(): Promise<{ tx: string; save: () => void }> {
      const d = deployment();
      if (!d) throw new Error("Primero lanzá el protocolo.");
      const built = await settings(d).apply(await s.chainNowMs());
      return { tx: built.tx, save: () => save(proposalKey(s), null) };
    },
  };
}

// ------------------------------------------------------------------ gift card

export function giftContract(s: Session, deployment: SettingsDeployment) {
  const contract = new GiftCardContract({
    provider: s.provider,
    network: s.network,
    wallet: payerOf(s),
    settings: settingsRefFor(deployment, s.networkId),
  });

  return {
    /** Tx sin firmar que acuña la tarjeta y bloquea `lovelace`. */
    buildCreate: async (name: string, lovelace: bigint) => (await contract.createGiftCard(name, { lovelace })).tx,

    /** UTxO bloqueado de una tarjeta (o undefined si la tx no existe todavía). */
    findUtxo: (txHash: string): Promise<UTxO | undefined> => contract.getGiftCardUtxo(txHash),

    /** Tx sin firmar que quema el token y libera el regalo. Falla si el protocolo está pausado. */
    buildRedeem: async (utxo: UTxO) => (await contract.redeemGiftCard(utxo)).tx,

    async status(g: GiftRecord): Promise<{ status: GiftStatus; utxo?: UTxO }> {
      const utxo = await contract.getGiftCardUtxo(g.txHash).catch(() => undefined);
      if (!utxo) return { status: "pendiente" };
      if (s.sim) return { status: s.sim.isUnspent(utxo.input.txHash, utxo.input.outputIndex) ? "activa" : "canjeada", utxo };
      const here: UTxO[] = await s.provider.fetchAddressUTxOs(utxo.output.address).catch(() => [] as UTxO[]);
      const alive = here.some((u) => u.input.txHash === utxo.input.txHash && u.input.outputIndex === utxo.input.outputIndex);
      return { status: alive ? "activa" : "canjeada", utxo };
    },
  };
}
