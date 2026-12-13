// Sesión = red + wallet + builder. Tres modos, misma interfaz para el resto de la app:
//
//   demo    → SimChain en el navegador. Cero instalación; los scripts se
//             ejecutan de verdad (evaluador Scalus del TxBuilder de Mesh v2).
//   devnet  → Yaci DevKit local (vía proxy de Vite) + wallet de desarrollo
//             (mnemónico en localStorage, con faucet). Sin extensiones.
//   wallet  → Preprod vía Blockfrost (o Demeter) por el proxy de Vite (la key
//             queda en el servidor) + wallet del navegador (Lace, Eternl, …) por CIP-30.
//
// Con Mesh v2 los contratos arman las tx con `TxBuilder` (parts). La sesión le
// da a cada contrato lo que pide: `provider`, `network` y `wallet`.

import {
  BlockfrostProvider,
  BrowserWallet,
  MeshWallet,
  TxBuilder,
  YaciProvider,
  customNetwork,
  type NetworkInput,
  type TxWallet,
} from "@meshsdk/core";
import { CachedFetcher, type IFetcher, type ISubmitter, type UTxO } from "@meshsdk/common";
import { SimChain } from "./simchain";
import { t } from "../i18n";

export type Mode = "demo" | "devnet" | "wallet";

/**
 * Demo identities. The demo has two wallets in this browser on the same
 * simulated chain: "main" plays lessee, lessor and protocol admin; "investor"
 * is a second, independent wallet that buys positions on Canon Market.
 */
export type DemoRole = "main" | "investor";

/**
 * Lo que la app usa de una wallet (MeshWallet y BrowserWallet lo cumplen).
 * A los contratos se la pasamos como `TxWallet` con `payerOf(session)`.
 */
export type SessionWallet = {
  getUtxos(): Promise<UTxO[]>;
  getChangeAddress(): Promise<string>;
  signTx(unsignedTx: string, partialSign?: boolean): Promise<string>;
};

/** Lo que piden los contratos de cardano-init 0.6+ y ContractsLibrary 0.2+. */
export type ChainProvider = IFetcher & ISubmitter;

export type Session = {
  mode: Mode;
  networkLabel: string;
  walletLabel: string;
  walletIcon?: string;
  networkId: 0 | 1;
  /** "preprod" o, en una devnet, su `customNetwork(...)` (reloj de slots propio). */
  network: NetworkInput;
  address: string;
  provider: ChainProvider;
  wallet: SessionWallet;
  /** Un TxBuilder de Mesh v2 para esta red y este provider. */
  builder(): TxBuilder;
  tip(): Promise<{ height: number; slot: number } | null>;
  /** Hora de la cadena en ms POSIX: la del último bloque (no la del reloj local). */
  chainNowMs(): Promise<number>;
  awaitTx(hash: string, timeoutMs?: number): Promise<void>;
  /** Olvida el caché de UTxOs de la wallet. Llamar después de enviar/confirmar. */
  invalidate(): void;
  topup?(): Promise<void>;
  reset?(): void;
  sim?: SimChain;
  /** Demo only: which demo identity this session signs as, and both identities' addresses. */
  demo?: { role: DemoRole; addresses: Record<DemoRole, string> };
  /** Suscripción a cambios (solo demo; las otras redes se refrescan por polling). */
  onChange?(fn: () => void): () => void;
};

/** La wallet de la sesión en el formato que piden los builders de Mesh v2. */
export const payerOf = (s: Session) => s.wallet as unknown as TxWallet;

const origin = () => window.location.origin;

/**
 * MeshWallet envuelve el fetcher en un CachedFetcher COMPARTIDO que guarda
 * UTxOs ~10 s. Si enviás la tx por el provider (no por la wallet), la wallet
 * sigue viendo los UTxOs ya gastados. `wrap` devuelve la misma instancia, así
 * que limpiarla acá alcanza.
 */
function invalidate(fetcher: unknown) {
  try {
    CachedFetcher.wrap(fetcher as IFetcher).clearVolatile();
  } catch {
    /* sin caché: nada que limpiar */
  }
}

function mnemonic(storageKey: string): string[] {
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved) return saved.split(" ");
  } catch {
    /* sin storage: mnemónico efímero */
  }
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  try {
    localStorage.setItem(storageKey, words.join(" "));
  } catch {
    /* noop */
  }
  return words;
}

const ada = (n: number) => BigInt(n) * 1_000_000n;

type Latest = { height?: number; slot?: number; time?: number };
type GetProvider = ChainProvider & { get(path: string): Promise<Latest> };

function realTip(p: GetProvider) {
  return async () => {
    try {
      const b = await p.get("blocks/latest");
      return { height: Number(b.height ?? 0), slot: Number(b.slot ?? 0) };
    } catch {
      return null;
    }
  };
}

/**
 * Espera a que la tx esté en cadena consultando sus salidas cada segundo
 * (igual que los tests de integración de cardano-init).
 */
function realAwait(p: GetProvider) {
  return async (hash: string, timeoutMs = 180_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      try {
        if ((await p.fetchUTxOs(hash)).length > 0) return;
      } catch {
        /* 404 hasta que el indexador la incluye */
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error(t("err.timeout"));
  };
}

const latestTime = async (p: GetProvider) => Number((await p.get("blocks/latest")).time ?? 0) * 1000;

// ------------------------------------------------------------------ demo
let simSingleton: SimChain | null = null;

const DEMO_MNEMONIC: Record<DemoRole, string> = { main: "demo:mnemonic", investor: "demo:mnemonic:investor" };
const DEMO_FUNDS: Record<DemoRole, bigint[]> = {
  main: [ada(1000), ada(420), ada(150), ada(25), ada(8)],
  investor: [ada(1500), ada(300), ada(40)],
};

async function demoWallet(sim: SimChain, role: DemoRole) {
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: sim,
    submitter: sim,
    key: { type: "mnemonic", words: mnemonic(DEMO_MNEMONIC[role]) },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  if ((await sim.fetchAddressUTxOs(address)).length === 0) sim.fund(address, DEMO_FUNDS[role]);
  return { wallet, address };
}

export async function demoSession(role: DemoRole = "main"): Promise<Session> {
  const sim = (simSingleton ??= new SimChain());
  const main = await demoWallet(sim, "main");
  const investor = await demoWallet(sim, "investor");
  const { wallet, address } = role === "main" ? main : investor;
  // La SimChain usa el reloj de slots de preprod: las mismas fechas que verías en preprod.
  const network: NetworkInput = "preprod";
  return {
    mode: "demo",
    networkLabel: "Simulada",
    walletLabel: role === "main" ? "Billetera demo" : "Inversor demo",
    networkId: 0,
    network,
    address,
    provider: sim,
    wallet: wallet as unknown as SessionWallet,
    builder: () => new TxBuilder({ network, provider: sim }),
    sim,
    demo: { role, addresses: { main: main.address, investor: investor.address } },
    invalidate: () => invalidate(sim),
    tip: async () => sim.tip(),
    chainNowMs: async () => sim.nowMs(),
    awaitTx: (hash, timeoutMs = 30_000) =>
      new Promise((resolve, reject) => {
        const t0 = Date.now();
        const iv = setInterval(() => {
          if (sim.isConfirmed(hash)) {
            clearInterval(iv);
            resolve();
          } else if (Date.now() - t0 > timeoutMs) {
            clearInterval(iv);
            reject(new Error(t("err.timeout")));
          }
        }, 200);
      }),
    topup: async () => void sim.fund(address, [ada(500), ada(10)]),
    reset: () => {
      sim.reset();
      try {
        for (const k of Object.keys(localStorage)) if (k.endsWith(":demo") || k.startsWith("demo:mnemonic")) localStorage.removeItem(k);
      } catch {
        /* noop */
      }
    },
    onChange: (fn) => {
      const off = sim.onChange(fn);
      return () => void off();
    },
  };
}

// ------------------------------------------------------------------ devnet (Yaci)
/** Reloj de slots de la devnet: arranca en su génesis (mismo cálculo que off-chain/src/node.ts). */
async function devnetNetwork(p: GetProvider): Promise<NetworkInput> {
  const b = await p.get("blocks/latest");
  const slot = Number(b.slot ?? 0);
  const time = Number(b.time ?? 0);
  return customNetwork({ name: "devnet", systemStart: time * 1000 - slot * 1000, slotLengthMs: 1000, epochLength: 432000 });
}

export async function devnetSession(): Promise<Session> {
  const yaci = new YaciProvider(`${origin()}/api/indexer/`, `${origin()}/api/devnet-admin/`);
  const provider = yaci as unknown as GetProvider;
  const tip = realTip(provider);
  if ((await tip()) === null) {
    throw new Error(t("err.noDevnet"));
  }
  const network = await devnetNetwork(provider);
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: yaci,
    submitter: yaci,
    key: { type: "mnemonic", words: mnemonic("devnet:mnemonic") },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return {
    mode: "devnet",
    networkLabel: "Yaci devnet",
    walletLabel: "Billetera de desarrollo",
    networkId: 0,
    network,
    address,
    provider,
    wallet: wallet as unknown as SessionWallet,
    builder: () => new TxBuilder({ network, provider }),
    invalidate: () => invalidate(yaci),
    tip,
    chainNowMs: () => latestTime(provider),
    awaitTx: realAwait(provider),
    topup: async () => {
      await yaci.addressTopup(address, "1000");
    },
  };
}

// ------------------------------------------------------------------ wallet del navegador (preprod)
export type InstalledWallet = { id: string; name: string; icon: string };

export function installedWallets(): InstalledWallet[] {
  try {
    return BrowserWallet.getInstalledWallets().map((w) => ({ id: w.id, name: w.name, icon: w.icon }));
  } catch {
    return [];
  }
}

export async function browserWalletSession(w: InstalledWallet): Promise<Session> {
  const wallet = await BrowserWallet.enable(w.id);
  const networkId = (await wallet.getNetworkId()) as 0 | 1;
  if (networkId !== 0) throw new Error(t("err.mainnet"));
  // Proxy de Vite → Blockfrost (o Demeter, compatible). La key no llega al navegador.
  // En el sitio estático (GitHub Pages) no hay proxy de Vite: VITE_CHAIN_URL apunta
  // al relay /chain del servidor público de Canon (mcp/server.ts), que tiene la key.
  const chainUrl = (import.meta.env.VITE_CHAIN_URL as string | undefined) || `${origin()}/api/chain`;
  const provider = new BlockfrostProvider(chainUrl) as unknown as GetProvider;
  const tip = realTip(provider);
  if ((await tip()) === null) {
    throw new Error(t("err.provider"));
  }
  const network: NetworkInput = "preprod";
  return {
    mode: "wallet",
    networkLabel: "Preprod",
    walletLabel: w.name,
    walletIcon: w.icon,
    networkId: 0,
    network,
    address: await wallet.getChangeAddress(),
    provider,
    wallet: wallet as unknown as SessionWallet,
    builder: () => new TxBuilder({ network, provider }),
    invalidate: () => invalidate(provider),
    tip,
    chainNowMs: () => latestTime(provider),
    awaitTx: realAwait(provider),
  };
}
