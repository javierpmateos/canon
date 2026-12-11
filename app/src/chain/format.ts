// Utilidades de formato. Sin dependencias de Mesh: se puede usar en cualquier lado.

import { getLang, t } from "../i18n";

export const LOVELACE = 1_000_000n;

export function ada(lovelace: bigint | string | number, digits = 2): string {
  const l = BigInt(lovelace);
  const neg = l < 0n;
  const abs = neg ? -l : l;
  const whole = abs / LOVELACE;
  const frac = (abs % LOVELACE).toString().padStart(6, "0").slice(0, digits);
  // English groups with "," and uses "." for decimals; Spanish and Portuguese the reverse.
  const [group, decimal] = getLang() === "en" ? [",", "."] : [".", ","];
  const wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, group);
  return `${neg ? "−" : ""}${wholeStr}${digits > 0 ? decimal + frac : ""}`;
}

export const toLovelace = (adaAmount: string): bigint => {
  const [w = "0", f = ""] = adaAmount.replace(",", ".").split(".");
  return BigInt(w || "0") * LOVELACE + BigInt((f + "000000").slice(0, 6));
};

export const short = (s: string, head = 6, tail = 4) =>
  s.length <= head + tail + 1 ? s : `${s.slice(0, head)}…${s.slice(-tail)}`;

export function hexToUtf8(hex: string): string {
  try {
    const bytes = new Uint8Array(hex.match(/.{1,2}/g)?.map((b) => parseInt(b, 16)) ?? []);
    const s = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return /^[\x20-\x7E -￿]*$/.test(s) ? s : hex;
  } catch {
    return hex;
  }
}

/** Bits deterministas a partir de un hash hex (para la identidad visual). */
export function hashBits(hex: string, count: number): boolean[] {
  const clean = (hex.replace(/[^0-9a-f]/gi, "") || "0").toLowerCase();
  const out: boolean[] = [];
  for (let i = 0; out.length < count; i++) {
    const nib = parseInt(clean[i % clean.length]!, 16);
    // mezcla con el índice para que hashes repetidos no generen patrones obvios
    const mixed = (nib ^ (i * 7 + (i >> 4))) & 0xf;
    for (let b = 0; b < 4 && out.length < count; b++) out.push(((mixed >> b) & 1) === 1);
  }
  return out;
}

/** Números deterministas en [0,1) a partir de un hash. */
export function hashFloats(hex: string, count: number): number[] {
  const clean = (hex.replace(/[^0-9a-f]/gi, "") || "0").toLowerCase();
  const out: number[] = [];
  for (let i = 0; out.length < count; i++) {
    const a = clean.charCodeAt((i * 2) % clean.length);
    const b = clean.charCodeAt((i * 2 + 1) % clean.length);
    const c = clean.charCodeAt((i * 5 + 3) % clean.length);
    out.push(((a * 31 + b * 17 + c * 7 + i * 13) % 997) / 997);
  }
  return out;
}

export const timeAgo = (at: number) => {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 5) return t("time.now");
  if (s < 60) return t("time.agoS", { n: s });
  const m = Math.round(s / 60);
  return m < 60 ? t("time.agoM", { n: m }) : t("time.agoH", { n: Math.round(m / 60) });
};
