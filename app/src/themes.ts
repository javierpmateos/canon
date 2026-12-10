// Los tres temas. Cada uno cambia paleta, tipografía (CSS) y también el
// VOCABULARIO de la interfaz y la identidad generativa de UTxOs y transacciones.
//
// Inspiraciones (todas de dominio público, nada de marca registrada):
//  · Nota G     — las notas de Ada Lovelace (1843) sobre la Máquina Analítica,
//                 con su famosa tabla de operaciones. Papel, tinta, márgenes.
//  · Telar      — las tarjetas perforadas del telar de Jacquard, que inspiraron
//                 a Babbage. La máquina tenía un "Almacén" (memoria) y un
//                 "Molino" (procesador): acá los UTxOs son tarjetas y la tx
//                 pasa por el Molino.
//  · Ouroboros  — la serpiente que se muerde la cola (nombre del protocolo de
//                 consenso de Cardano). Noche, órbitas, el reloj de slots.

export type ThemeId = "notag" | "telar" | "ouroboros";

export type ThemeCopy = {
  name: string;
  blurb: string;
  sections: { wallet: string; contract: string; tx: string; log: string };
  anatomy: { inputs: string; middle: string; outputs: string };
  utxo: string; // cómo se llama un UTxO en este tema
  steps: [string, string, string, string]; // armada, firmada, enviada, confirmada
  sign: string;
};

export const THEMES: Record<ThemeId, ThemeCopy> = {
  notag: {
    name: "Nota G",
    blurb: "Papel y tinta. Cada transacción se lee como una tabla de operaciones.",
    sections: { wallet: "§ A · Billetera", contract: "§ B · Contrato", tx: "§ C · Operación", log: "§ D · Bitácora" },
    anatomy: { inputs: "Variables que entran", middle: "Operación", outputs: "Resultados" },
    utxo: "asiento",
    steps: ["Planteada", "Firmada", "Enviada", "Asentada"],
    sign: "Firmar y asentar",
  },
  telar: {
    name: "Telar",
    blurb: "Tarjetas perforadas. Los UTxOs entran al Molino y salen tarjetas nuevas.",
    sections: { wallet: "Almacén", contract: "Patrón", tx: "Molino", log: "Registro de pasadas" },
    anatomy: { inputs: "Tarjetas que entran", middle: "Molino", outputs: "Tarjetas que salen" },
    utxo: "tarjeta",
    steps: ["Perforada", "Sellada", "En el telar", "Tejida"],
    sign: "Sellar y pasar por el telar",
  },
  ouroboros: {
    name: "Ouroboros",
    blurb: "Noche y órbitas. El reloj de slots gira; cada UTxO es una constelación.",
    sections: { wallet: "Órbita propia", contract: "Contrato", tx: "Trayectoria", log: "Eventos" },
    anatomy: { inputs: "Entradas", middle: "Ejecución", outputs: "Salidas" },
    utxo: "nodo",
    steps: ["Trazada", "Firmada", "En vuelo", "En cadena"],
    sign: "Firmar y lanzar",
  },
};

export const THEME_ORDER: ThemeId[] = ["notag", "telar", "ouroboros"];

/** Con ?disenio en la URL se muestra el selector de temas (para comparar). */
export const DESIGN_MODE = new URLSearchParams(location.search).has("disenio");

export function initialTheme(): ThemeId {
  const fromUrl = new URLSearchParams(location.search).get("tema") as ThemeId | null;
  if (fromUrl && fromUrl in THEMES) return fromUrl;
  if (DESIGN_MODE) {
    try {
      const saved = localStorage.getItem("tema") as ThemeId | null;
      if (saved && saved in THEMES) return saved;
    } catch {
      /* noop */
    }
  }
  return (import.meta.env.VITE_THEME as ThemeId) in THEMES ? (import.meta.env.VITE_THEME as ThemeId) : "ouroboros";
}
