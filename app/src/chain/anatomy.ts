// Anatomía de una transacción: decodifica el CBOR (firmado o no) en algo que
// una persona pueda leer ANTES de firmar. Funciona con cualquier contrato:
// el día del hackathon no hay que tocarlo.

import type { IFetcher, UTxO } from "@meshsdk/common";
import { Address, CredentialType, deserializeTx, resolveTxHash } from "@meshsdk/core-cst";
import { ada, hexToUtf8 } from "./format";

export type TokenAmount = { policy: string; name: string; label: string; qty: bigint };

export type AnatomyOutput = {
  address: string;
  isScript: boolean;
  lovelace: bigint;
  tokens: TokenAmount[];
  datum: "inline" | "hash" | null;
  hasScriptRef: boolean;
  /** Etiqueta amigable (ej.: "vos", "contrato") la pone quien renderiza. */
};

export type AnatomyInput = {
  ref: string;
  txHash: string;
  index: number;
  resolved?: { address: string; isScript: boolean; lovelace: bigint; tokens: TokenAmount[] };
};

export type ScriptRun = { purpose: "gasto" | "acuñación" | "certificado" | "retiro" | "voto" | "propuesta"; index: number; mem: bigint; steps: bigint };

export type Anatomy = {
  hash: string;
  inputs: AnatomyInput[];
  referenceInputs: AnatomyInput[];
  collateral: AnatomyInput[];
  outputs: AnatomyOutput[];
  mint: TokenAmount[];
  fee: bigint;
  signers: string[];
  scripts: ScriptRun[];
  signatures: number;
  sizeBytes: number;
};

/**
 * Readable token name. Canon lease tokens (0x00/0x01 ++ 28-byte lease id) get
 * their role and a short id; other names show as text when printable, and long
 * binary names are shortened so they never break the layout.
 */
export function tokenLabel(name: string): string {
  if (!name) return "(sin nombre)";
  if (name.length === 58 && (name.startsWith("00") || name.startsWith("01"))) {
    const id = name.slice(2);
    return `${name.startsWith("00") ? "dador" : "estado"} ${id.slice(0, 6)}…${id.slice(-4)}`;
  }
  const text = hexToUtf8(name);
  // eslint-disable-next-line no-control-regex
  const printable = text !== name && !/[\u0000-\u001f\u007f-\u009f\ufffd]/.test(text);
  if (printable && text.length <= 24) return text;
  return name.length > 16 ? `${name.slice(0, 8)}…${name.slice(-4)}` : name;
}

const PURPOSES: ScriptRun["purpose"][] = ["gasto", "acuñación", "certificado", "retiro", "voto", "propuesta"];

function tokensFromMap(map: Map<string, bigint> | undefined): TokenAmount[] {
  if (!map) return [];
  return [...map.entries()].map(([assetId, qty]) => {
    const policy = assetId.slice(0, 56);
    const name = assetId.slice(56);
    return { policy, name, label: tokenLabel(name), qty };
  });
}

export function isScriptAddress(bech32: string): boolean {
  try {
    return Address.fromBech32(bech32).getProps().paymentPart?.type === CredentialType.ScriptHash;
  } catch {
    return false;
  }
}

function resolvedOf(u: UTxO): AnatomyInput["resolved"] {
  const lovelace = BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
  const tokens = u.output.amount
    .filter((a) => a.unit !== "lovelace")
    .map((a) => ({
      policy: a.unit.slice(0, 56),
      name: a.unit.slice(56),
      label: tokenLabel(a.unit.slice(56)),
      qty: BigInt(a.quantity),
    }));
  return { address: u.output.address, isScript: isScriptAddress(u.output.address), lovelace, tokens };
}

/** Decodifica y, si hay fetcher, resuelve de dónde viene cada input. */
export async function decodeTx(txHex: string, fetcher?: IFetcher, known: UTxO[] = []): Promise<Anatomy> {
  const tx = deserializeTx(txHex);
  const body = tx.body();

  const toInputs = (set: { values(): readonly { transactionId(): string; index(): bigint }[] } | undefined) =>
    (set?.values() ?? []).map((i) => ({
      ref: `${i.transactionId()}#${i.index()}`,
      txHash: i.transactionId() as string,
      index: Number(i.index()),
    })) as AnatomyInput[];

  const inputs = toInputs(body.inputs());
  const referenceInputs = toInputs(body.referenceInputs());
  const collateral = toInputs(body.collateral());

  if (fetcher || known.length) {
    await Promise.all(
      [...inputs, ...referenceInputs, ...collateral].map(async (inp) => {
        let u = known.find((k) => k.input.txHash === inp.txHash && k.input.outputIndex === inp.index);
        if (!u && fetcher) {
          try {
            u = (await fetcher.fetchUTxOs(inp.txHash, inp.index)).find((x) => x.input.outputIndex === inp.index);
          } catch {
            /* sin resolver: se muestra solo la referencia */
          }
        }
        if (u) inp.resolved = resolvedOf(u);
      }),
    );
  }

  const outputs: AnatomyOutput[] = body.outputs().map((o) => {
    const address = o.address().toBech32() as string;
    const d = o.datum();
    return {
      address,
      isScript: isScriptAddress(address),
      lovelace: o.amount().coin(),
      tokens: tokensFromMap(o.amount().multiasset() as Map<string, bigint> | undefined),
      datum: d ? (d.asInlineData() ? "inline" : "hash") : null,
      hasScriptRef: !!o.scriptRef(),
    };
  });

  const scripts: ScriptRun[] = (tx.witnessSet().redeemers()?.values() ?? []).map((r) => ({
    purpose: PURPOSES[r.tag()] ?? "gasto",
    index: Number(r.index()),
    mem: r.exUnits().mem(),
    steps: r.exUnits().steps(),
  }));

  return {
    hash: resolveTxHash(txHex),
    inputs,
    referenceInputs,
    collateral,
    outputs,
    mint: tokensFromMap(body.mint() as Map<string, bigint> | undefined),
    fee: body.fee(),
    signers: (body.requiredSigners()?.values() ?? []).map((s) => s.value() as string),
    scripts,
    signatures: tx.witnessSet().vkeys()?.values().length ?? 0,
    sizeBytes: txHex.length / 2,
  };
}

/** Resumen en castellano de lo que hace la tx, desde el punto de vista de `me`. */
export function explain(a: Anatomy, me?: string): string[] {
  const lines: string[] = [];
  for (const m of a.mint) {
    if (m.qty > 0n) lines.push(`Se acuña${m.qty > 1n ? "n" : ""} ${m.qty} token${m.qty > 1n ? "s" : ""} «${m.label}».`);
    else lines.push(`Se quema${-m.qty > 1n ? "n" : ""} ${-m.qty} token${-m.qty > 1n ? "s" : ""} «${m.label}».`);
  }
  // A script UTxO spent and recreated at the same address is a state update
  // (the contract continues), not funds being released.
  const scriptIns = a.inputs.filter((i) => i.resolved?.isScript);
  const scriptOuts = a.outputs.filter((o) => o.isScript);
  const continuing = new Set<number>();
  for (const i of scriptIns) {
    const k = scriptOuts.findIndex((o, n) => !continuing.has(n) && o.address === i.resolved!.address);
    if (k >= 0) {
      continuing.add(k);
      const o = scriptOuts[k];
      const same = o.lovelace === i.resolved!.lovelace && o.tokens.length === i.resolved!.tokens.length;
      lines.push(
        same
          ? `El contrato sigue con el mismo valor (${ada(o.lovelace)} ₳${o.tokens.length ? " y su token" : ""}) y datos actualizados.`
          : `El contrato pasa de ${ada(i.resolved!.lovelace)} ₳ a ${ada(o.lovelace)} ₳ y actualiza sus datos.`,
      );
    } else {
      lines.push(`Se liberan ${ada(i.resolved!.lovelace)} ₳ de un contrato${i.resolved!.tokens.length ? " (con su token)" : ""}.`);
    }
  }
  scriptOuts.forEach((o, n) => {
    if (continuing.has(n)) return;
    lines.push(
      `Se bloquean ${ada(o.lovelace)} ₳${o.tokens.length ? ` + ${o.tokens.length} token(s)` : ""} en un contrato${o.datum ? " con datos adjuntos (datum)" : ""}.`,
    );
  });
  if (a.scripts.length) {
    lines.push(`El contrato se ejecuta ${a.scripts.length} ${a.scripts.length === 1 ? "vez" : "veces"} antes de aceptar la transacción.`);
  }
  if (me) {
    const back = a.outputs.filter((o) => o.address === me).reduce((s, o) => s + o.lovelace, 0n);
    if (back > 0n) lines.push(`Te vuelven ${ada(back)} ₳ a tu billetera (cambio).`);
  }
  lines.push(`Comisión de red: ${ada(a.fee, 4)} ₳.`);
  return lines;
}
