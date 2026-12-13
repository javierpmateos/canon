// Identidad generativa: cada UTxO / transacción tiene una "firma visual"
// derivada de su hash. Así dos cosas distintas nunca se ven iguales y la misma
// cosa se reconoce en todos lados (billetera, anatomía, bitácora).

import type { ThemeId } from "../themes";
import { hashBits, hashFloats } from "../chain/format";

type Props = { hash: string; theme: ThemeId; size?: number; title?: string };

export function Glyph({ hash, theme, size = 40, title }: Props) {
  if (theme === "telar") return <PunchCard hash={hash} size={size} title={title} />;
  if (theme === "ouroboros") return <Constellation hash={hash} size={size} title={title} />;
  return <Seal hash={hash} size={size} title={title} />;
}

/** Nota G: un sello de tinta con marcas radiales. */
function Seal({ hash, size, title }: { hash: string; size: number; title?: string }) {
  const bits = hashBits(hash, 32);
  const f = hashFloats(hash, 3);
  const r = 15;
  return (
    <svg className="glyph glyph-seal" width={size} height={size} viewBox="0 0 40 40" role={title ? "img" : undefined} aria-label={title} aria-hidden={title ? undefined : true}>
      {title && <title>{title}</title>}
      <circle cx="20" cy="20" r="18" className="g-ring" />
      {bits.map((b, i) => {
        const a = (i / bits.length) * Math.PI * 2;
        const len = b ? 5 : 2;
        return (
          <line
            key={i}
            x1={20 + Math.cos(a) * r}
            y1={20 + Math.sin(a) * r}
            x2={20 + Math.cos(a) * (r - len)}
            y2={20 + Math.sin(a) * (r - len)}
            className={b ? "g-ink" : "g-ink-light"}
          />
        );
      })}
      <circle cx={16 + f[0]! * 8} cy={16 + f[1]! * 8} r={2 + f[2]! * 2.2} className="g-accent" />
    </svg>
  );
}

/** Telar: una tarjeta perforada de 10×4. */
function PunchCard({ hash, size, title }: { hash: string; size: number; title?: string }) {
  const cols = 10;
  const rows = 4;
  const bits = hashBits(hash, cols * rows);
  const w = size * 1.45;
  return (
    <svg className="glyph glyph-card" width={w} height={size} viewBox="0 0 58 40" role={title ? "img" : undefined} aria-label={title} aria-hidden={title ? undefined : true}>
      {title && <title>{title}</title>}
      <path d="M2 2 H50 L56 8 V38 H2 Z" className="g-card" />
      {bits.map((b, i) => {
        const c = i % cols;
        const rr = Math.floor(i / cols);
        return b ? (
          <rect key={i} x={6 + c * 4.8} y={9 + rr * 7} width="2.6" height="4.2" rx="0.6" className="g-hole" />
        ) : (
          <rect key={i} x={6.9 + c * 4.8} y={10.7 + rr * 7} width="0.8" height="0.8" className="g-dot" />
        );
      })}
    </svg>
  );
}

/** Ouroboros: una constelación de 6 estrellas. */
function Constellation({ hash, size, title }: { hash: string; size: number; title?: string }) {
  const f = hashFloats(hash, 14);
  const pts = Array.from({ length: 6 }, (_, i) => {
    const a = (i / 6) * Math.PI * 2 + f[i]! * 0.9;
    const d = 7 + f[i + 6]! * 10;
    return [20 + Math.cos(a) * d, 20 + Math.sin(a) * d] as const;
  });
  const order = [0, 2, 1, 3, 5, 4].map((i) => pts[(i + Math.floor(f[12]! * 6)) % 6]!);
  return (
    <svg className="glyph glyph-stars" width={size} height={size} viewBox="0 0 40 40" role={title ? "img" : undefined} aria-label={title} aria-hidden={title ? undefined : true}>
      {title && <title>{title}</title>}
      <circle cx="20" cy="20" r="19" className="g-orbit" />
      <polyline points={order.map((p) => p.join(",")).join(" ")} className="g-line" />
      {pts.map(([x, y], i) => (
        <circle key={i} cx={x} cy={y} r={i === 0 ? 2.4 : 1.4 + f[i + 3]! * 0.8} className={i === 0 ? "g-star-main" : "g-star"} />
      ))}
    </svg>
  );
}

/** Marca del producto: cambia con el tema. */
export function BrandMark({ theme, size = 34 }: { theme: ThemeId; size?: number }) {
  if (theme === "telar")
    return (
      <svg width={size} height={size} viewBox="0 0 34 34" className="brand-mark" aria-hidden>
        <rect x="3" y="5" width="28" height="24" rx="2" className="bm-a" />
        {[0, 1, 2, 3].map((c) => [0, 1, 2].map((r) => ((c + r) % 2 === 0 ? <rect key={`${c}${r}`} x={7 + c * 6} y={10 + r * 6} width="3" height="4" rx="0.6" className="bm-b" /> : null)))}
      </svg>
    );
  if (theme === "ouroboros")
    return (
      <svg width={size} height={size} viewBox="0 0 34 34" className="brand-mark" aria-hidden>
        <circle cx="17" cy="17" r="12" className="bm-a" />
        <path d="M17 5 a12 12 0 1 1 -10.4 6" className="bm-b" />
        <circle cx="6.6" cy="11" r="2.6" className="bm-c" />
      </svg>
    );
  return (
    <svg width={size} height={size} viewBox="0 0 34 34" className="brand-mark" aria-hidden>
      <circle cx="17" cy="17" r="14" className="bm-a" />
      <path d="M10 22 C 12 10, 22 10, 24 20" className="bm-b" />
      <circle cx="17" cy="17" r="3" className="bm-c" />
    </svg>
  );
}
