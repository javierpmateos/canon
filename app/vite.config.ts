import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// La app importa el off-chain directamente desde ../off-chain/src (alias @offchain),
// así usa exactamente lo que generó cardano-init: contratos (gift card +
// Settings) y el blueprint. Si regenerás el proyecto, la app queda sincronizada.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const yaci = env.YACI_URL ?? "http://localhost:8080/api/v1";
  const yaciAdmin = env.YACI_ADMIN_URL ?? "http://localhost:10000";
  // Proveedor de la red pública (API de Blockfrost). La key la pone quien corre la app:
  //   BLOCKFROST_PROJECT_ID → blockfrost.io (va en el header project_id)
  //   DEMETER_API_KEY       → Demeter, compatible con Blockfrost (va en el hostname)
  // Si están las dos, gana Blockfrost. La key queda en el servidor de Vite.
  const network = env.CARDANO_NETWORK ?? "preprod";
  const blockfrostKey = (env.BLOCKFROST_PROJECT_ID ?? "").trim();
  const demeterKey = (env.DEMETER_API_KEY ?? "").trim();
  const chain = blockfrostKey
    ? { target: `https://cardano-${network}.blockfrost.io/api/v0`, headers: { project_id: blockfrostKey } }
    : { target: `https://${demeterKey || "falta-BLOCKFROST_PROJECT_ID"}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`, headers: {} };

  return {
    // Ruta base: "/" en local; "/canon/" en GitHub Pages (VITE_BASE, ver .github/workflows/pages.yml).
    base: env.VITE_BASE || "/",
    plugins: [
      react(),
      nodePolyfills({ include: ["buffer", "crypto", "stream", "util"], globals: { Buffer: true } }),
    ],
    resolve: {
      alias: { "@offchain": fileURLToPath(new URL("../off-chain/src", import.meta.url)) },
      dedupe: ["@meshsdk/core", "@meshsdk/core-cst", "@meshsdk/common", "@meshsdk/transaction", "@meshsdk/wallet", "@meshsdk/provider", "@contracts-library/meshjs", "react", "react-dom"],
    },
    server: {
      fs: { allow: [".."] },
      // Proxies: evitan CORS y mantienen la API key (Blockfrost o Demeter) fuera del navegador.
      proxy: {
        // Ojo: Vite compara por prefijo. Ningún nombre puede ser prefijo de otro.
        "/api/indexer": { target: yaci, changeOrigin: true, rewrite: (p) => p.replace(/^\/api\/indexer/, "") },
        "/api/devnet-admin": { target: yaciAdmin, changeOrigin: true, rewrite: (p) => p.replace(/^\/api\/devnet-admin/, "") },
        // La API key de Demeter queda en el servidor de Vite: nunca llega al navegador.
        "/api/chain": { ...chain, changeOrigin: true, rewrite: (p) => p.replace(/^\/api\/chain/, "") },
      },
    },
    build: { chunkSizeWarningLimit: 6000 },
  };
});
