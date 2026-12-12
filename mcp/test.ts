// Tests for the Canon MCP server, with no network: a fake chain API serves a
// Settings UTxO and two leases encoded by the real off-chain encoders, and an
// MCP client calls every tool, in memory and over HTTP.
//
//   npx tsx test.ts

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { serializeData } from "@meshsdk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { type LeaseDatum, leaseDatumData, leaseIdOf, stateName } from "../off-chain/src/canon.js";
import { canonSettingsData } from "../off-chain/src/canon-settings.js";
import { CanonReader, type Fetcher, loadDeployment, makeServer, startHttp } from "./server.js";

const dep = loadDeployment();
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 12, 0, 0, 0);

const lease = (paid: number, window: number | null, n: number): LeaseDatum => ({
  leaseId: leaseIdOf({ txHash: "aa" + "00".repeat(31), outputIndex: n }),
  lessee: { kind: "key", hash: "1e55ee" + "00".repeat(25) },
  payout: "addr_test1vq092qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqm97pm2",
  terms: {
    currency: { policyId: "", assetName: "" },
    installment: 5_000_000n,
    installments: 3,
    firstDue: NOW + DAY,
    period: 30 * DAY,
    grace: 5 * DAY,
    purchasePrice: 2_000_000n,
    indexed: true,
    indexTolerance: 30 * DAY,
    terminationDelay: 30 * DAY,
    prepayWindow: window,
  },
  legal: { agreementHash: "ab".repeat(32), jurisdiction: "BR", assetReference: `trator-${n}` },
  originIndex: 100_000n,
  paid,
  defaultDeclaredAt: null,
});

const settingsDatum = serializeData({
  alternative: 0,
  fields: [
    canonSettingsData({ originationsPaused: false, index: 103_000n, indexObservedAt: NOW - DAY, indexPreviousObservedAt: NOW - 31 * DAY }),
    { alternative: 1, fields: [] },
    { alternative: 1, fields: [] },
  ],
});
const utxo = (n: number, d: LeaseDatum, withState = true) => ({
  input: { txHash: "cc".repeat(31) + n.toString(16).padStart(2, "0"), outputIndex: 0 },
  output: {
    amount: [
      { unit: "lovelace", quantity: "5000000" },
      ...(withState ? [{ unit: dep.canon.policyId + stateName(d.leaseId), quantity: "1" }] : []),
    ],
    plutusData: serializeData(leaseDatumData(d)),
  },
});
const windowed = lease(2, 60 * DAY, 1);
const usd = { policyId: "ab".repeat(28), assetName: "555344" };
const inToken: LeaseDatum = { ...lease(0, null, 4), terms: { ...lease(0, null, 4).terms, currency: usd, indexed: false, installment: 250_000_000n } };
const late: LeaseDatum = { ...lease(0, null, 5), terms: { ...lease(0, null, 5).terms, firstDue: NOW - 40 * DAY } };
const fake: Fetcher = {
  async fetchAddressUTxOs(address) {
    if (address === dep.settings.address)
      return [{ input: { txHash: "dd".repeat(32), outputIndex: 0 }, output: { amount: [], plutusData: settingsDatum } }];
    if (address === dep.canon.scriptAddress)
      return [utxo(1, windowed), utxo(2, lease(0, null, 2)), utxo(3, lease(0, null, 3), false), utxo(4, inToken), utxo(5, late)]; // #3 is a fake lease
    return [];
  },
  async get() {
    return { time: NOW / 1000 };
  },
};
const reader = new CanonReader(fake, dep);

async function exercise(client: Client, how: string) {
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { text: string }[])[0]!.text;
    return { r, text, json: () => JSON.parse(text) };
  };
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map((t) => t.name).sort(), ["canon_explain", "canon_lease", "canon_leases", "canon_protocol", "canon_quote", "canon_yield"]);
  assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true), "every tool is read only");

  const p = (await call("canon_protocol")).json();
  assert.equal(p.index, "103000");
  assert.equal(p.canonScript, dep.canon.policyId);

  const list = (await call("canon_leases")).json();
  assert.equal(list.leases.length, 4, "a UTxO without its state token is not a lease");
  const tk = list.leases.find((l: { leaseId: string }) => l.leaseId === inToken.leaseId);
  assert.deepEqual(tk.nextInstallment, { amount: "250000000", unit: `${usd.policyId}.${usd.assetName}`, note: "smallest unit of that token" }, "a token lease is never labelled ada");
  const noIrr = await call("canon_yield", { lease_id: inToken.leaseId, price_ada: 100 });
  assert.equal(noIrr.r.isError, true, "no IRR in ada for a lease paid in a token");
  const lateY = (await call("canon_yield", { lease_id: late.leaseId, price_ada: 10 })).json();
  assert.equal(lateY.status, "arrears");
  assert.match(lateY.warning, /overdue/, "an overdue lease's IRR carries a warning");
  const w = list.leases.find((l: { leaseId: string }) => l.leaseId === windowed.leaseId);
  assert.equal(w.paid, "2/3");
  assert.deepEqual(w.nextInstallment, { amount: "5.15", unit: "ada" }); // 5 ada x 103000 / 100000
  assert.equal(w.prepayment, "from 60 days before each due date");
  assert.equal(w.nextPayableFrom, new Date(NOW + DAY + 2 * 30 * DAY - 60 * DAY).toISOString());

  const d = (await call("canon_lease", { lease_id: windowed.leaseId })).json();
  assert.equal(d.schedule.length, 3);
  assert.deepEqual(d.schedule.map((s: { paid: boolean }) => s.paid), [true, true, false]);

  const y = (await call("canon_yield", { lease_id: windowed.leaseId, price_ada: 6.5 })).json();
  assert.equal(y.totalAda, "7.21"); // 5.15 + 2.06
  assert.match(y.contractualIrr, /^\d+\.\d\d%$/);
  assert.equal(y.warning, undefined, "no warning when nothing is overdue");

  assert.equal((await call("canon_quote", { amount_ada: 40, origin_index: 100000, index: 103000 })).json().amountAda, "41.2");
  assert.match((await call("canon_explain", { topic: "prepayment" })).text, /only a floor/);

  const missing = await call("canon_lease", { lease_id: "ab".repeat(28) });
  assert.equal(missing.r.isError, true);
  assert.match(missing.text, /No live Canon lease/);
  console.log(`✓ ${how}: 6 read-only tools, every answer checked`);
}

// In memory.
{
  const [a, b] = InMemoryTransport.createLinkedPair();
  await makeServer(reader).connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  await exercise(client, "in memory");
  await client.close();
}

// Over HTTP, as a hosted agent would connect.
{
  const http = startHttp(reader, 0);
  await new Promise((r) => http.once("listening", r));
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  await exercise(client, "over HTTP");
  await client.close();
  assert.equal((await fetch(`${base}/`)).status, 200);
  assert.equal((await fetch(`${base}/nope`)).status, 404);
  assert.equal((await fetch(`${base}/chain/blocks/latest`)).status, 404, "no relay unless a provider is set");
  const page = await fetch(`${base}/mcp`, { headers: { accept: "text/html,application/xhtml+xml" } });
  assert.equal(page.status, 200, "a browser gets a page that says how to connect");
  assert.match(await page.text(), /claude mcp add/);
  assert.equal((await fetch(`${base}/mcp`, { headers: { accept: "text/event-stream" } })).status, 405, "an MCP client's GET still gets 405");
  const big = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "x".repeat(70_000) });
  assert.equal(big.status, 413, "large bodies are refused");
  let limited = 0;
  for (let i = 0; i < 70; i++) if ((await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status === 429) limited++;
  assert.ok(limited > 0, "one client is rate limited");
  http.close();
}
// The /chain relay, against a fake provider that records what reaches it.
{
  const seen: { method: string; url: string; key?: string; type?: string; size: number }[] = [];
  const fake = createServer(async (req, res) => {
    let size = 0;
    for await (const c of req) size += (c as Buffer).length;
    seen.push({ method: req.method!, url: req.url!, key: req.headers.project_id as string | undefined, type: req.headers["content-type"], size });
    if (req.url === "/api/v0/tx/submit") return void res.writeHead(200, { "content-type": "application/json" }).end('"ab12"');
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ path: req.url }));
  }).listen(0, "127.0.0.1");
  await new Promise((r) => fake.once("listening", r));
  const upstream = { base: `http://127.0.0.1:${(fake.address() as AddressInfo).port}/api/v0`, headers: { project_id: "secret" } };
  const http = startHttp(reader, 0, "127.0.0.1", upstream);
  await new Promise((r) => http.once("listening", r));
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}/chain`;

  const utxos = await fetch(`${base}/addresses/addr_test1abc/utxos?page=2`);
  assert.equal(utxos.status, 200);
  assert.equal(utxos.headers.get("access-control-allow-origin"), "*", "a browser on another origin may read it");
  assert.deepEqual(await utxos.json(), { path: "/api/v0/addresses/addr_test1abc/utxos?page=2" }, "reads are relayed with their query");
  assert.equal(seen.at(-1)!.key, "secret", "the relay adds the key");
  assert.ok(!JSON.stringify(await (await fetch(`${base}/blocks/latest`)).text()).includes("secret"), "the key never comes back");
  const before = seen.length;
  await fetch(`${base}/blocks/latest`);
  assert.equal(seen.length, before, "the tip is served from a short cache");

  const tx = await fetch(`${base}/tx/submit`, { method: "POST", headers: { "content-type": "application/cbor" }, body: new Uint8Array(300) });
  assert.equal(tx.status, 200);
  assert.equal(await tx.json(), "ab12");
  assert.deepEqual([seen.at(-1)!.method, seen.at(-1)!.type, seen.at(-1)!.size], ["POST", "application/cbor", 300], "a signed transaction goes through as is");

  const refused = async (path: string, init?: RequestInit) => (await fetch(base + path, init)).status;
  const n = seen.length;
  assert.equal(await refused("/pools/extended"), 404, "only the reads the app makes");
  assert.equal(await refused("/addresses/../../health"), 404);
  assert.equal(await refused("/network"), 404);
  assert.equal(await refused("/addresses/x/utxos", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), 405, "no other writes");
  assert.equal(await refused("/tx/submit", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), 415);
  assert.equal(await refused("/tx/submit", { method: "POST", headers: { "content-type": "application/cbor" }, body: new Uint8Array(40_000) }), 413, "transactions are at most 16 KB");
  assert.equal(seen.length, n, "nothing refused reaches the provider");

  let limited = 0;
  for (let i = 0; i < 620; i++) if ((await fetch(`${base}/txs/aa${i}`)).status === 429) limited++;
  assert.ok(limited > 0, "one client is rate limited");
  http.close();
  fake.close();
}
console.log("✓ all MCP tests passed");
