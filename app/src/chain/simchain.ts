// SimChain: una mini-blockchain dentro del navegador para el modo demo.
//
// Implementa fetcher/submitter/evaluator de Mesh. Las transacciones se arman
// con el MeshTxBuilder de siempre y los scripts se EJECUTAN de verdad con el
// evaluador offline (Scalus) contra el contrato compilado: si el contrato
// rechaza, la demo también rechaza. Al "enviar", aplica la tx al ledger
// (consume inputs, crea outputs) y la confirma después de un bloque.
//
// Usa el reloj de slots de PREPROD y respeta el rango de validez de cada tx
// (como un nodo). No verifica firmas ni comisiones exactas: es para demos y
// desarrollo de UI, no reemplaza a Yaci para tests de integración.

import {
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  type IEvaluator,
  type IFetcher,
  type ISubmitter,
  type Protocol,
  type UTxO,
  slotAt,
} from "@meshsdk/common";
import {
  OfflineEvaluatorScalus,
  TransactionInput,
  TransactionUnspentOutput,
  deserializeTx,
  fromTxUnspentOutput,
  resolveTxHash,
} from "@meshsdk/core-cst";

type Entry = { utxo: UTxO; spent: boolean };
type Snapshot = { entries: Entry[]; height: number; genesisAt: number };

const key = (txHash: string, index: number) => `${txHash}#${index}`;
const STORAGE = "simchain:v1";
const BLOCK_MS = 1400;

export class SimChain implements IFetcher, ISubmitter, IEvaluator {
  private entries = new Map<string, Entry>();
  private pending = new Map<string, number>(); // txHash → confirmado en (ms)
  private height = 1;
  private genesisAt = Date.now();
  private listeners = new Set<() => void>();
  private evaluator: OfflineEvaluatorScalus;

  /**
   * @param persist   guarda el estado en localStorage (la demo del navegador)
   * @param checkValidity rechaza tx fuera de su rango de validez según el reloj
   *   real. Los tests que simulan horas futuras lo apagan.
   */
  constructor(
    private persist = true,
    private checkValidity = true,
  ) {
    this.evaluator = new OfflineEvaluatorScalus(this as unknown as IFetcher, "preprod");
    if (persist) this.load();
  }

  // ---------------------------------------------------------------- estado
  private load() {
    try {
      const raw = localStorage.getItem(STORAGE);
      if (!raw) return;
      const s: Snapshot = JSON.parse(raw);
      for (const e of s.entries) this.entries.set(key(e.utxo.input.txHash, e.utxo.input.outputIndex), e);
      this.height = s.height;
      this.genesisAt = s.genesisAt;
    } catch {
      /* storage no disponible o corrupto: arrancamos de cero */
    }
  }

  private save() {
    if (!this.persist) return;
    try {
      const s: Snapshot = { entries: [...this.entries.values()], height: this.height, genesisAt: this.genesisAt };
      localStorage.setItem(STORAGE, JSON.stringify(s));
    } catch {
      /* ignoramos: la demo sigue en memoria */
    }
  }

  reset() {
    this.entries.clear();
    this.pending.clear();
    this.height = 1;
    this.genesisAt = Date.now();
    try {
      localStorage.removeItem(STORAGE);
    } catch {
      /* noop */
    }
    this.emit();
  }

  get isEmpty() {
    return this.entries.size === 0;
  }

  onChange(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit() {
    this.save();
    this.listeners.forEach((f) => f());
  }

  /** "Faucet": crea UTxOs de génesis para una dirección (montos en lovelace). */
  fund(address: string, amounts: bigint[]) {
    const fakeHash = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    amounts.forEach((q, i) =>
      this.entries.set(key(fakeHash, i), {
        spent: false,
        utxo: {
          input: { txHash: fakeHash, outputIndex: i },
          output: { address, amount: [{ unit: "lovelace", quantity: q.toString() }] },
        },
      }),
    );
    this.emit();
    return fakeHash;
  }

  /** "Ahora" de la cadena: un segundo atrás, como el último bloque de una red real. */
  nowMs() {
    return Date.now() - 1000;
  }

  tip() {
    return { height: this.height, slot: slotAt("preprod", this.nowMs()) };
  }

  /** Lo único de la API de Blockfrost que usan los contratos: el último bloque. */
  async get(path: string): Promise<{ height: number; slot: number; time: number }> {
    if (!/blocks\/latest/.test(path)) throw new Error(`SimChain: get(${path}) no implementado`);
    const now = this.nowMs();
    return { height: this.height, slot: slotAt("preprod", now), time: Math.floor(now / 1000) };
  }

  isConfirmed(txHash: string) {
    const at = this.pending.get(txHash);
    if (at === undefined) return [...this.entries.keys()].some((k) => k.startsWith(txHash + "#"));
    return Date.now() >= at;
  }

  // ---------------------------------------------------------------- IFetcher
  async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    return [...this.entries.values()]
      .filter((e) => !e.spent && e.utxo.output.address === address)
      .filter((e) => !asset || e.utxo.output.amount.some((a) => a.unit === asset))
      .map((e) => e.utxo);
  }

  async fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    return [...this.entries.values()]
      .filter((e) => e.utxo.input.txHash === hash && (index === undefined || e.utxo.input.outputIndex === index))
      .map((e) => e.utxo);
  }

  /** ¿Sigue sin gastar? (Blockfrost/Yaci no lo exponen igual; la app lo usa solo en demo). */
  isUnspent(txHash: string, index: number) {
    const e = this.entries.get(key(txHash, index));
    return !!e && !e.spent;
  }

  async fetchProtocolParameters(): Promise<Protocol> {
    return DEFAULT_PROTOCOL_PARAMETERS;
  }

  async fetchCostModels(): Promise<number[][]> {
    return [DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST];
  }

  async fetchAccountInfo(): Promise<never> {
    throw new Error("SimChain: fetchAccountInfo no implementado");
  }
  async fetchAddressTxs(): Promise<never> {
    throw new Error("SimChain: fetchAddressTxs no implementado");
  }
  async fetchAssetAddresses(): Promise<never> {
    throw new Error("SimChain: fetchAssetAddresses no implementado");
  }
  async fetchAssetMetadata(): Promise<never> {
    throw new Error("SimChain: fetchAssetMetadata no implementado");
  }
  async fetchBlockInfo(): Promise<never> {
    throw new Error("SimChain: fetchBlockInfo no implementado");
  }
  async fetchCollectionAssets(): Promise<never> {
    throw new Error("SimChain: fetchCollectionAssets no implementado");
  }
  async fetchTxInfo(): Promise<never> {
    throw new Error("SimChain: fetchTxInfo no implementado");
  }
  async fetchGovernanceProposal(): Promise<never> {
    throw new Error("SimChain: fetchGovernanceProposal no implementado");
  }

  // ---------------------------------------------------------------- IEvaluator
  evaluateTx(tx: string, additionalUtxos?: UTxO[], additionalTxs?: string[]) {
    return this.evaluator.evaluateTx(tx, additionalUtxos, additionalTxs);
  }

  // ---------------------------------------------------------------- ISubmitter
  async submitTx(txHex: string): Promise<string> {
    const tx = deserializeTx(txHex);
    const body = tx.body();
    const hash = resolveTxHash(txHex);

    const inputs = body.inputs().values();
    for (const i of inputs) {
      const e = this.entries.get(key(i.transactionId(), Number(i.index())));
      if (!e) throw new Error(`BadInputsUTxO: el input ${i.transactionId()}#${i.index()} no existe`);
      if (e.spent) throw new Error(`BadInputsUTxO: el input ${i.transactionId()}#${i.index()} ya fue gastado`);
    }

    // Rango de validez contra el slot actual, como hace el nodo.
    const slot = slotAt("preprod", Date.now());
    const from = body.validityStartInterval();
    const until = body.ttl();
    if (this.checkValidity && from !== undefined && Number(from) > slot)
      throw new Error(`OutsideValidityIntervalUTxO: la tx vale desde el slot ${from} y vamos por el ${slot}`);
    if (this.checkValidity && until !== undefined && Number(until) <= slot)
      throw new Error(`OutsideValidityIntervalUTxO: la tx venció en el slot ${until} (vamos por el ${slot})`);

    // Re-ejecutamos los scripts al enviar: un nodo real también lo hace.
    if (tx.witnessSet().redeemers()?.values().length) await this.evaluateTx(txHex);

    for (const i of inputs) this.entries.get(key(i.transactionId(), Number(i.index())))!.spent = true;
    body.outputs().forEach((out, idx) => {
      const input = new TransactionInput(hash as never, BigInt(idx));
      const utxo = fromTxUnspentOutput(new TransactionUnspentOutput(input, out));
      this.entries.set(key(hash, idx), { spent: false, utxo });
    });

    this.pending.set(hash, Date.now() + BLOCK_MS);
    setTimeout(() => {
      this.height += 1;
      this.emit();
    }, BLOCK_MS);
    this.emit();
    return hash;
  }
}
