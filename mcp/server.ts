// Canon MCP server: lets an AI agent read Canon leases on preprod, quote
// installments and yields, and explain the rules before a user signs.
//
// Read only. It holds no wallet and builds no transaction: every tool reads the
// chain through a Blockfrost-compatible API (Demeter or Blockfrost) and runs
// the same pure functions the app and the CLI use (off-chain/src).
//
//   npx tsx server.ts           MCP over stdio (Claude Desktop, Claude Code…)
//   npx tsx server.ts --http    MCP over Streamable HTTP on $PORT (default 8787), path /mcp
//
// Environment: DEMETER_API_KEY or BLOCKFROST_PROJECT_ID (preprod). The key
// stays on this server; agents never see it.

import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { BlockfrostProvider } from "@meshsdk/core";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

import { decodeLeaseDatum, dueAt, indexedAmount, type LeaseDatum, leaseStatus, stateName } from "../off-chain/src/canon.js";
import { type CanonConfig, decodeCanonSettings } from "../off-chain/src/canon-settings.js";
import { annualizedIrr, remainingFlows, totalOf } from "../off-chain/src/yield.js";

// ------------------------------------------------------------------ chain access

/** What the server needs from a chain API (a Blockfrost-compatible provider). */
export type Fetcher = {
  fetchAddressUTxOs(address: string, asset?: string): Promise<
    { input: { txHash: string; outputIndex: number }; output: { amount: { unit: string; quantity: string }[]; plutusData?: string } }[]
  >;
  get(path: string): Promise<{ time?: number }>;
};

export type Deployment = {
  network: string;
  settings: { policyId: string; tokenName: string; address: string };
  canon: { scriptAddress: string; policyId: string };
};

const here = dirname(fileURLToPath(import.meta.url));
export const loadDeployment = (): Deployment =>
  JSON.parse(readFileSync(resolve(here, "../deployments/preprod.json"), "utf8"));

const EXPLORER = "https://preprod.cardanoscan.io";
const ada = (lovelace: bigint) => (Number(lovelace) / 1_000_000).toFixed(6).replace(/\.?0+$/, "");
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

export class CanonReader {
  constructor(
    private readonly fetcher: Fetcher,
    readonly dep: Deployment,
  ) {}

  async now(): Promise<number> {
    return Number((await this.fetcher.get("blocks/latest")).time ?? 0) * 1000;
  }

  async settings(): Promise<{ config: CanonConfig; pending: { index: bigint; applyAfter: number } | null }> {
    const s = this.dep.settings;
    const utxos = await this.fetcher.fetchAddressUTxOs(s.address, s.policyId + s.tokenName);
    const u = utxos.find((x) => x.output.plutusData);
    if (!u) throw new Error("Canon Settings UTxO not found on chain");
    const { state } = decodeCanonSettings(u.output.plutusData!);
    return {
      config: state.config,
      pending: state.pending ? { index: state.pending.config.index, applyAfter: state.pending.applyAfter } : null,
    };
  }

  /** Every genuine lease: a UTxO at the script carrying its own state token. */
  async leases(): Promise<{ datum: LeaseDatum; deposit: bigint; at: string }[]> {
    const { scriptAddress, policyId } = this.dep.canon;
    const out = [];
    for (const u of await this.fetcher.fetchAddressUTxOs(scriptAddress)) {
      if (!u.output.plutusData) continue;
      let datum: LeaseDatum;
      try {
        datum = decodeLeaseDatum(u.output.plutusData, 0);
      } catch {
        continue; // not a lease
      }
      const qty = (unit: string) => BigInt(u.output.amount.find((a) => a.unit === unit)?.quantity ?? "0");
      if (qty(policyId + stateName(datum.leaseId)) !== 1n) continue;
      out.push({ datum, deposit: qty("lovelace"), at: `${u.input.txHash}#${u.input.outputIndex}` });
    }
    return out;
  }

  async lease(id: string) {
    const l = (await this.leases()).find((x) => x.datum.leaseId === id.trim().toLowerCase());
    if (!l) throw new Error(`No live Canon lease with id ${id} (it may be closed, or the id is wrong)`);
    return l;
  }
}

// ------------------------------------------------------------------ views

const indexNow = (d: LeaseDatum, config: CanonConfig) => (d.terms.indexed ? config.index : d.originIndex);

function summary(l: { datum: LeaseDatum; deposit: bigint; at: string }, now: number, config: CanonConfig) {
  const d = l.datum;
  const t = d.terms;
  const st = leaseStatus(d, now, config);
  const idx = indexNow(d, config);
  return {
    leaseId: d.leaseId,
    asset: d.legal.assetReference,
    jurisdiction: d.legal.jurisdiction,
    status: st.status,
    paid: `${d.paid}/${t.installments}`,
    indexed: t.indexed,
    nextDue: iso(st.nextDue),
    overdueInstallments: st.overdue,
    nextInstallmentAda: st.status === "completed" ? null : ada(indexedAmount(t.installment, t, d.originIndex, idx)),
    purchasePriceAda: ada(indexedAmount(t.purchasePrice, t, d.originIndex, idx)),
    depositAda: ada(l.deposit),
    prepayment: t.prepayWindow == null ? "any time" : `from ${t.prepayWindow / 86_400_000} days before each due date`,
    nextPayableFrom: iso(st.payableFrom),
    defaultPossibleFrom: iso(st.defaultableFrom),
    terminationPossibleFrom: iso(st.terminableFrom),
    defaultDeclaredAt: iso(d.defaultDeclaredAt),
    blockedByStaleIndex: st.blockedByIndex,
    utxo: `${EXPLORER}/transaction/${l.at.split("#")[0]}`,
  };
}

function detail(l: { datum: LeaseDatum; deposit: bigint; at: string }, now: number, config: CanonConfig) {
  const d = l.datum;
  const t = d.terms;
  const idx = indexNow(d, config);
  const schedule = [];
  for (let k = 1; k <= Math.min(t.installments, 120); k++)
    schedule.push({
      installment: k,
      due: iso(dueAt(t, k)),
      amountAdaAtTodaysIndex: ada(indexedAmount(t.installment, t, d.originIndex, idx)),
      paid: k <= d.paid,
    });
  return {
    ...summary(l, now, config),
    lessee: d.lessee,
    payout: d.payout,
    agreementHash: d.legal.agreementHash,
    originIndex: d.originIndex.toString(),
    indexNow: idx.toString(),
    terms: {
      installmentAdaBeforeIndexation: ada(t.installment),
      installments: t.installments,
      periodDays: t.period / 86_400_000,
      graceDays: t.grace / 86_400_000,
      terminationDelayDays: t.terminationDelay / 86_400_000,
      indexToleranceDays: t.indexed ? t.indexTolerance / 86_400_000 : null,
      currency: t.currency.policyId === "" ? "ada" : `${t.currency.policyId}.${t.currency.assetName}`,
    },
    schedule,
    scheduleTruncated: t.installments > 120,
  };
}

const EXPLAIN: Record<string, string> = {
  lifecycle: `A Canon lease is one UTxO at the canon script, holding the lessee's deposit and a unique state token. Origination mints that state token and a lessor token; both parties sign (the lessee signs the terms and the lessor's key signs and receives the lessor token). Anyone may pay installment paid+1 to the payout address; each payment is tagged with the lease's output reference so one payment cannot count twice. After the last installment the lessee either buys the asset (pays the purchase price) or returns it; both close the lease. If an installment is not paid by its due date plus the grace period, the lessor-token holder may declare a default; paying everything due cures it. After a further termination delay with the default still standing, the lessor may terminate and keep the deposit.`,
  prepayment: `Whether installments may be paid ahead is a term chosen at origination (prepay_window). None: any installment may be paid at any time, in full, at the index of the day, with no discount. A window w: installment k may be paid only from due(k) - w, judged at the transaction's validity lower bound (a time the ledger guarantees has passed), so a payment cannot be back-dated into the window. The window is only a floor: overdue installments can always be paid, so a window of zero never traps a lessee in arrears. A fixed window makes the flows bought with the lessor token predictable. Where the lessee is a consumer, local law may grant a right to prepay; such leases should be originated without a window.`,
  default: `Arrears are automatic, default is an explicit act. The lessor-token holder may declare default only when the validity lower bound is past the due date of the first unpaid installment plus the grace. The default is recorded at the validity upper bound, so it cannot be back-dated. Paying everything due cures it; "everything due" is judged at the upper bound, so a wide validity interval cannot make a late payment look on time. Termination needs a further delay after the declaration. For indexed leases, no default action is possible while the index is stale or unusable, nor during a recovery grace after it comes back (ERC-8348 liveness rules A and B), so a lessee who could not pay because of an index outage is never defaulted for it.`,
  indexation: `Indexed leases follow an index published in a contracts-library Settings instance (for example UVA in Argentina, IPCA in Brazil). Each amount is ceil(base x index_now / origin_index): rounding favours the party being paid. The index is changed through Settings' propose/apply timelock, so changes are public before they apply. Payments use the index in force when they are made; a pending proposal does not count until applied.`,
  lessor_token: `The lessor position is a native token. Whoever holds it can declare default, terminate, and redirect payments (SetPayout). It can be sold like any asset, so a lessor can assign a lease or a portfolio; the investor view prices it by the annualized IRR of the remaining installments plus the purchase option, valued at today's index (a real return).`,
  security: `Every rule is in one Aiken validator (canon.ak + logic.ak): 164 Canon tests (34 behaviour, 78 attacks, 22 from two independent reviews, 13 on the prepayment window, 17 property-based), mutation testing (204 mutants; every one that compiles is killed except 4 provably equivalent), a lifecycle fuzzer against the compiled validator, and a full lifecycle on a Yaci devnet. See SECURITY.md in https://github.com/javierpmateos/canon.`,
};

// ------------------------------------------------------------------ the MCP server

const json = (v: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 2) }],
});

export function makeServer(reader: CanonReader): McpServer {
  const server = new McpServer(
    { name: "canon", version: "0.1.0" },
    {
      instructions:
        "Canon: on-chain financial leasing on Cardano preprod (fixed or inflation-indexed installments, purchase option, curable default). " +
        "These tools are read only: they never sign or submit. Use canon_explain before advising a user, and quote amounts from canon_lease rather than computing them yourself.",
    },
  );
  const ro = { readOnlyHint: true, openWorldHint: true } as const;

  server.registerTool(
    "canon_protocol",
    {
      title: "Canon protocol state",
      description: "The deployed Canon script and Settings on preprod: index, when it was observed, pending index proposal, whether originations are open.",
      inputSchema: {},
      annotations: ro,
    },
    async () => {
      const [{ config, pending }, now] = await Promise.all([reader.settings(), reader.now()]);
      return json({
        network: reader.dep.network,
        chainTime: iso(now),
        canonScript: reader.dep.canon.policyId,
        canonAddress: reader.dep.canon.scriptAddress,
        settingsPolicy: reader.dep.settings.policyId,
        index: config.index.toString(),
        indexObservedAt: iso(config.indexObservedAt),
        indexPreviousObservedAt: iso(config.indexPreviousObservedAt),
        originationsOpen: !config.originationsPaused,
        pendingIndex: pending ? { index: pending.index.toString(), appliesFrom: iso(pending.applyAfter) } : null,
        explorer: `${EXPLORER}/address/${reader.dep.canon.scriptAddress}`,
      });
    },
  );

  server.registerTool(
    "canon_leases",
    {
      title: "List Canon leases",
      description: "Every live lease on the Canon script with its status (active, arrears, defaulted, completed), installments paid, next due date and amount at today's index, prepayment window and default dates.",
      inputSchema: {},
      annotations: ro,
    },
    async () => {
      const [leases, { config }, now] = await Promise.all([reader.leases(), reader.settings(), reader.now()]);
      return json({ chainTime: iso(now), leases: leases.map((l) => summary(l, now, config)) });
    },
  );

  server.registerTool(
    "canon_lease",
    {
      title: "One Canon lease in detail",
      description: "Full terms, parties, legal reference and the installment schedule of one lease, with each amount at today's index.",
      inputSchema: { lease_id: z.string().regex(/^[0-9a-fA-F]{56}$/).describe("The 28-byte lease id, hex (56 characters)") },
      annotations: ro,
    },
    async ({ lease_id }) => {
      const [l, { config }, now] = await Promise.all([reader.lease(lease_id), reader.settings(), reader.now()]);
      return json(detail(l, now, config));
    },
  );

  server.registerTool(
    "canon_yield",
    {
      title: "Yield of buying a lessor token",
      description: "What the lessor token of a lease still collects (remaining installments plus the purchase option, at today's index) and the annualized IRR of buying it at a given price. A real return for indexed leases.",
      inputSchema: {
        lease_id: z.string().regex(/^[0-9a-fA-F]{56}$/),
        price_ada: z.number().positive().describe("Price paid for the lessor token, in ada"),
      },
      annotations: ro,
    },
    async ({ lease_id, price_ada }) => {
      const [l, { config }, now] = await Promise.all([reader.lease(lease_id), reader.settings(), reader.now()]);
      const flows = remainingFlows(l.datum, indexNow(l.datum, config));
      if (!flows) return json({ error: "Too many installments left to value" });
      const irr = annualizedIrr(flows, BigInt(Math.round(price_ada * 1_000_000)), now);
      return json({
        remainingFlows: flows.map((f) => ({ at: iso(f.at), ada: ada(f.amount) })),
        totalAda: ada(totalOf(flows)),
        priceAda: price_ada,
        annualizedIrr: irr === null ? null : `${(irr * 100).toFixed(2)}%`,
        assumes: "every installment paid on its due date and the purchase option exercised",
      });
    },
  );

  server.registerTool(
    "canon_quote",
    {
      title: "Quote an indexed amount",
      description: "Pure calculation, no chain access: an installment or price indexed from origin_index to index, rounded up as the validator does.",
      inputSchema: {
        amount_ada: z.number().positive(),
        origin_index: z.number().int().positive(),
        index: z.number().int().positive(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ amount_ada, origin_index, index }) => {
      const terms = { indexed: true } as LeaseDatum["terms"];
      const amount = indexedAmount(BigInt(Math.round(amount_ada * 1_000_000)), terms, BigInt(origin_index), BigInt(index));
      return json({ amountAda: ada(amount), lovelace: amount.toString(), rule: "ceil(amount x index / origin_index)" });
    },
  );

  server.registerTool(
    "canon_explain",
    {
      title: "Explain Canon's rules",
      description: "Plain-language rules of a Canon lease, from the spec, to explain to a user before they sign.",
      inputSchema: { topic: z.enum(["lifecycle", "prepayment", "default", "indexation", "lessor_token", "security"]) },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ topic }) => ({ content: [{ type: "text" as const, text: EXPLAIN[topic]! }] }),
  );

  return server;
}

// ------------------------------------------------------------------ entry point

/** A key from the environment, else from app/.env (the same key the app uses). */
function envKey(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  try {
    const line = readFileSync(resolve(here, "../app/.env"), "utf8")
      .split("\n")
      .find((l) => l.trim().startsWith(`${name}=`));
    return line?.split("=").slice(1).join("=").trim() || undefined;
  } catch {
    return undefined;
  }
}

function readerFromEnv(): CanonReader {
  const dep = loadDeployment();
  // As in the app: a Blockfrost project id if set, otherwise Demeter.
  const blockfrost = envKey("BLOCKFROST_PROJECT_ID");
  const demeter = envKey("DEMETER_API_KEY");
  if (!demeter && !blockfrost) throw new Error("Set DEMETER_API_KEY or BLOCKFROST_PROJECT_ID (preprod), in the environment or in app/.env");
  const provider = blockfrost
    ? new BlockfrostProvider(blockfrost)
    : new BlockfrostProvider(`https://${demeter}.cardano-${dep.network}.blockfrost-m1.demeter.run/api/v0`);
  return new CanonReader(provider as unknown as Fetcher, dep);
}

async function main() {
  const reader = readerFromEnv();
  if (!process.argv.includes("--http")) {
    await makeServer(reader).connect(new StdioServerTransport());
    return;
  }
  startHttp(reader, Number(process.env.PORT ?? 8787));
}

const BROWSER_PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Canon MCP server</title>
<style>body{font:16px/1.55 system-ui,sans-serif;max-width:44rem;margin:3rem auto;padding:0 1.2rem;color:#1d2330}code,pre{background:#f1f3f6;border-radius:6px}code{padding:.1em .35em}pre{padding:.8rem 1rem;overflow:auto}</style>
<h1>Canon MCP server</h1>
<p>This address is an <a href="https://modelcontextprotocol.io">MCP</a> endpoint for AI agents, not a web page. It is <b>read only</b>: it lists the Canon leases on Cardano preprod, prices the lessor token and explains the rules. It never signs or submits.</p>
<p>Connect an MCP client to this URL (Streamable HTTP). With Claude Code:</p>
<pre>claude mcp add --transport http canon https://canon-mcp-urmd.onrender.com/mcp</pre>
<p>Tools: <code>canon_protocol</code>, <code>canon_leases</code>, <code>canon_lease</code>, <code>canon_yield</code>, <code>canon_quote</code>, <code>canon_explain</code>.</p>
<p>Try the app itself, nothing to install: <a href="https://javierpmateos.github.io/canon/">javierpmateos.github.io/canon</a> · Code: <a href="https://github.com/javierpmateos/canon">github.com/javierpmateos/canon</a></p>
</html>`;

/** MCP over Streamable HTTP (stateless, JSON responses) at /mcp. */
export function startHttp(reader: CanonReader, port: number) {
  return createServer(async (req, res) => {
    // CORS, so browser-based agents and inspectors can connect.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "content-type, mcp-session-id, mcp-protocol-version, accept");
    res.setHeader("Access-Control-Expose-Headers", "mcp-session-id");
    if (req.method === "OPTIONS") return void res.writeHead(204).end();
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      return void res.end("Canon MCP server (read only). Connect an MCP client to /mcp. https://github.com/javierpmateos/canon\n");
    }
    if (path !== "/mcp") return void res.writeHead(404).end();
    // A person opening the link in a browser gets a page that says how to
    // connect; MCP clients (which never ask for HTML) still get the 405 below.
    if (req.method === "GET" && (req.headers.accept ?? "").includes("text/html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return void res.end(BROWSER_PAGE);
    }
    if (req.method !== "POST") {
      // Stateless server: no server-sent stream to resume.
      res.writeHead(405, { allow: "POST" });
      return void res.end();
    }
    // Tool calls are small: refuse large bodies before parsing them.
    if (Number(req.headers["content-length"] ?? 0) > 64 * 1024) {
      res.writeHead(413);
      return void res.end();
    }
    // Stateless: a fresh server and transport per request.
    const server = makeServer(reader);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (e) {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: String(e) }, id: null }));
    }
  }).listen(port, () => console.error(`Canon MCP (read only) on http://localhost:${port}/mcp`));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
