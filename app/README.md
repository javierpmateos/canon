# app — frontend base

Frontend en Vite + React + **Mesh v2**. Vive dentro de un proyecto generado por **cardano-init 0.6 con `--contracts-library`**, al lado de `on-chain/` y `off-chain/`. Importa el off-chain directamente desde `../off-chain/src` (gift card, Settings y blueprint), así que usa exactamente lo que generó la herramienta.

```bash
just frontend      # desde la raíz del proyecto → http://localhost:5173
```

Antes tiene que haber corrido `just build` al menos una vez, porque eso empaqueta el blueprint en el off-chain.

## Qué lo hace distinto

- **Anatomía antes de firmar.** Cada transacción se decodifica y se muestra antes de firmar:
  - qué entra
  - qué ejecuta el contrato, con su costo en mem/cpu
  - qué sale
  - un resumen en castellano

  Funciona con cualquier contrato.
- **Tres redes, misma app:**
  - *Demo*: una cadena simulada en el navegador que usa el reloj de preprod y respeta los rangos de validez. El contrato se ejecuta de verdad.
  - *Yaci devnet*: billetera de desarrollo con faucet, sin extensiones.
  - *Preprod*: Lace, Eternl, etc., vía **Blockfrost** (o Demeter, compatible).
- **Identidad propia.** Tema Ouroboros con tipografía pixel. Cada UTxO y cada transacción tiene una constelación generada a partir de su hash.

## Redes

| Modo | Qué necesita |
|---|---|
| Demo | Nada |
| Yaci devnet | En otra terminal: `just -f devnet/Justfile dev`. En la app, tocá **Cargar ADA de prueba**. |
| Preprod | `cp .env.example .env` y pegá tu `BLOCKFROST_PROJECT_ID` de **preprod** (o una `DEMETER_API_KEY`). La key la usa solo el proxy de Vite y nunca llega al navegador. |

## Contratos de ejemplo

- **Gift card + Settings** (`src/contract/gift.ts`): es el ejemplo de cardano-init 0.6. El canje está atado al protocolo **Settings** de ContractsLibrary.
  - La tarjeta *Protocolo* permite lanzarlo, pausarlo y reanudarlo.
  - Cada cambio lleva dos transacciones: proponer y, después de unos 3 minutos, aplicar.
  - Con el protocolo pausado, el contrato rechaza los canjes.
- **Linear Vesting** (`src/contract/vesting.ts`): viene de `@contracts-library/meshjs` 0.2.0, con duraciones cortas (2, 5 o 15 minutos) para verlo liberarse en vivo.

## Adaptar al desafío

1. **`src/contract/*.ts`**: escribí el adaptador de tu contrato. Cada acción devuelve una transacción **sin firmar** en hex, o `{ tx, save }` si hay algo que guardar recién cuando la transacción se envía. Para armarla usá `session.builder()` (un `TxBuilder` de Mesh v2) con `{ payer: payerOf(session) }`.
2. **`src/App.tsx`**: cambiá `APP` (nombre y bajada) y el panel del contrato.
3. **No se toca:** `chain/` (sesiones, SimChain, anatomía), `ui/Anatomy.tsx` ni los temas.

## Estructura

```
src/
├── chain/
│   ├── session.ts    demo / devnet / preprod: provider + network + wallet + builder()
│   ├── simchain.ts   mini-cadena en el navegador (reloj de preprod, rangos de validez)
│   ├── anatomy.ts    decodificador de transacciones + resumen en castellano
│   └── format.ts
├── contract/         ← lo único específico del contrato (gift + Settings, vesting)
├── ui/               Anatomy, ProtocolCard, VestingPanel, Chrome, Glyph
├── themes/  themes.ts
└── App.tsx
security/vesting-fuzz.ts   fuzz diferencial y con estado contra el validador real (ver ../SECURITY.md)
```

## Trampas ya resueltas

- **Caché de UTxOs de MeshWallet.** La wallet comparte un `CachedFetcher` con un TTL de unos 10 segundos. `session.invalidate()` lo limpia después de enviar y de confirmar.
- **Paquetes duplicados.** El off-chain trae su propio `node_modules`. `vite.config.ts` hace `dedupe` de `@meshsdk/*` y `@contracts-library/meshjs`, porque sin eso falla el build.
- **CORS y API keys.** Yaci y Blockfrost/Demeter pasan por el proxy de `vite.config.ts`.
- **Cancel del vesting.** El validador exige `validFrom > recoveryTime` y la librería acepta `>=`; el adaptador usa `recoveryTime + 1`. Es el hallazgo T-F4 de `SECURITY.md`.

## Limitaciones

- La cadena simulada no verifica firmas ni calcula comisiones exactas. Sirve para demos y desarrollo de UI. Los tests de integración van contra Yaci (`just test`).
- Los proxies existen solo en el servidor de desarrollo. En un build estático, el modo demo funciona igual, pero los otros necesitan un backend.
