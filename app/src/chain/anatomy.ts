// Anatomía de una transacción: decodifica el CBOR (firmado o no) en algo que
// una persona pueda leer ANTES de firmar. Funciona con cualquier contrato:
// el día del hackathon no hay que tocarlo.

import type { IFetcher, UTxO } from "@meshsdk/common";
import { Address, CredentialType, deserializeTx, resolveTxHash } from "@meshsdk/core-cst";
import { ada, hexToUtf8 } from "./format";
import { t } from "../i18n";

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

export type ScriptRun = { purpose: "spend" | "mint" | "cert" | "reward" | "vote" | "propose"; index: number; mem: bigint; steps: bigint };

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
  if (!name) return t("tok.noname");
  if (name.length === 58 && (name.startsWith("00") || name.startsWith("01"))) {
    const id = name.slice(2);
    return `${t(name.startsWith("00") ? "tok.lessor" : "tok.state")} ${id.slice(0, 6)}…${id.slice(-4)}`;
  }
  const text = hexToUtf8(name);
  // eslint-disable-next-line no-control-regex
  const printable = text !== name && !/[\u0000-\u001f\u007f-\u009f\ufffd]/.test(text);
  if (printable && text.length <= 24) return text;
  return name.length > 16 ? `${name.slice(0, 8)}…${name.slice(-4)}` : name;
}

const PURPOSES: ScriptRun["purpose"][] = ["spend", "mint", "cert", "reward", "vote", "propose"];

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
    purpose: PURPOSES[r.tag()] ?? "spend",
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

/** What the transaction does, in the interface language, from `me`'s side. */
export function explain(a: Anatomy, me?: string): string[] {
  const lines: string[] = [];
  for (const m of a.mint) {
    lines.push(t(m.qty > 0n ? "ex.mint" : "ex.burn", { n: m.qty > 0n ? m.qty : -m.qty, label: m.label }));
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
          ? t("ex.same", { ada: ada(o.lovelace), tok: o.tokens.length ? t("ex.sameTok") : "" })
          : t("ex.changed", { from: ada(i.resolved!.lovelace), to: ada(o.lovelace) }),
      );
    } else {
      lines.push(t("ex.release", { ada: ada(i.resolved!.lovelace), tok: i.resolved!.tokens.length ? t("ex.releaseTok") : "" }));
    }
  }
  scriptOuts.forEach((o, n) => {
    if (continuing.has(n)) return;
    lines.push(
      t("ex.lock", {
        ada: ada(o.lovelace),
        tok: o.tokens.length ? t("ex.lockTok", { n: o.tokens.length }) : "",
        datum: o.datum ? t("ex.lockDatum") : "",
      }),
    );
  });
  if (a.scripts.length) lines.push(t("ex.runs", { n: a.scripts.length }));
  if (me) {
    const back = a.outputs.filter((o) => o.address === me).reduce((s, o) => s + o.lovelace, 0n);
    if (back > 0n) lines.push(t("ex.back", { ada: ada(back) }));
  }
  lines.push(t("ex.fee", { fee: ada(a.fee, 4) }));
  return lines;
}
