// Tests for the Canon MCP server, with no network: a fake chain API serves a
// Settings UTxO, leases and Canon Market listings encoded by the real
// off-chain encoders (plus junk at both scripts), and an MCP client calls
// every tool, in memory and over HTTP.
//
//   npx tsx test.ts

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { serializeData } from "@meshsdk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { type Lease, type LeaseDatum, leaseDatumData, leaseIdOf, lessorName, stateName } from "../off-chain/src/canon.js";
import { canonSettingsData } from "../off-chain/src/canon-settings.js";
import { type ListingDatum, listingDatumData } from "../off-chain/src/market.js";
import { quotePosition } from "../off-chain/src/valuation.js";
import { buyLink, CanonReader, type Fetcher, loadDeployment, MARKET_LINK_BASE, makeServer, startHttp } from "./server.js";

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
// An indexed lease whose index is older than its tolerance (one day observed, half a day allowed).
const stale: LeaseDatum = { ...lease(0, null, 6), terms: { ...lease(0, null, 6).terms, indexTolerance: DAY / 2 } };
const fresh = lease(0, null, 2);
const forToken = lease(1, null, 7); // an ada lease whose position is priced in a token
const forTreasury = lease(0, null, 8); // listed with the price paid to the treasury itself

// ---------------------------------------------------------------- Canon Market
const market = dep.market!;
const SELLER_PAY = "addr_test1vq092qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqm97pm2";
const ADA = { policyId: "", assetName: "" };
const listingOf = (d: LeaseDatum, price: bigint, more: Partial<ListingDatum> = {}): ListingDatum => ({
  seller: { kind: "key", hash: "5e11e5" + "00".repeat(25) },
  leaseId: d.leaseId,
  payTo: SELLER_PAY,
  currency: ADA,
  price,
  ...more,
});
const lessorUnit = (leaseId: string) => market.params.canonPolicy + lessorName(leaseId);
const LISTING_TX = (n: number) => "ee".repeat(31) + n.toString(16).padStart(2, "0");
/** A listing UTxO: by default ada plus exactly its lessor token. */
const listingUtxo = (n: number, l: ListingDatum | null, amount = [{ unit: lessorUnit(l!.leaseId), quantity: "1" }], plutusData?: string) => ({
  input: { txHash: LISTING_TX(n), outputIndex: n % 3 },
  output: { amount: [{ unit: "lovelace", quantity: "1500000" }, ...amount], plutusData: plutusData ?? (l ? serializeData(listingDatumData(l)) : undefined) },
});
const L = {
  windowed: listingOf(windowed, 6_500_000n),
  fresh: listingOf(fresh, 15_000_000n),
  late: listingOf(late, 10_000_000n),
  inToken: listingOf(inToken, 100_000_000n), // ada price, token lease: no IRR
  stale: listingOf(stale, 16_000_000n),
  forToken: listingOf(forToken, 12_000_000n, { currency: usd }),
  forTreasury: listingOf(forTreasury, 16_500_000n, { payTo: market.params.treasury }),
};
const good = [
  listingUtxo(1, L.windowed),
  listingUtxo(2, L.fresh),
  listingUtxo(3, L.late),
  listingUtxo(4, L.inToken),
  listingUtxo(5, L.stale),
  listingUtxo(6, L.forToken),
  listingUtxo(7, L.forTreasury),
];
const ref = (u: { input: { txHash: string; outputIndex: number } }) => `${u.input.txHash}#${u.input.outputIndex}`;
const ghost = listingOf(lease(0, null, 3), 3_000_000n); // lease #3 has no state token: not live
const junk = [
  listingUtxo(20, L.fresh, [{ unit: lessorUnit(fresh.leaseId), quantity: "1" }], serializeData(leaseDatumData(fresh))), // a lease datum, not a listing
  listingUtxo(21, L.fresh, []), // no token
  listingUtxo(22, L.fresh, [{ unit: lessorUnit(fresh.leaseId), quantity: "1" }, { unit: lessorUnit(windowed.leaseId), quantity: "1" }]), // a second position (M3)
  listingUtxo(23, L.fresh, [{ unit: lessorUnit(fresh.leaseId), quantity: "1" }, { unit: usd.policyId + usd.assetName, quantity: "5" }]), // another token
  listingUtxo(24, L.fresh, [{ unit: lessorUnit(fresh.leaseId), quantity: "2" }]),
  listingUtxo(25, L.fresh, [{ unit: lessorUnit(windowed.leaseId), quantity: "1" }]), // not the token it advertises
  listingUtxo(26, null, [{ unit: lessorUnit(fresh.leaseId), quantity: "1" }]), // no datum
  listingUtxo(27, listingOf(fresh, 5_000_000n, { currency: { policyId: dep.canon.policyId, assetName: lessorName(fresh.leaseId) } })), // priced in a Canon token (M4)
  listingUtxo(28, listingOf(fresh, 0n)), // no price
  listingUtxo(29, null, [{ unit: lessorUnit(fresh.leaseId), quantity: "1" }], serializeData({ alternative: 0, fields: [1n, 2n] })),
];
const unbuyable = listingUtxo(30, ghost);

const fake: Fetcher = {
  async fetchAddressUTxOs(address) {
    if (address === dep.settings.address)
      return [{ input: { txHash: "dd".repeat(32), outputIndex: 0 }, output: { amount: [], plutusData: settingsDatum } }];
    if (address === dep.canon.scriptAddress)
      return [
        utxo(1, windowed),
        utxo(2, fresh),
        utxo(3, lease(0, null, 3), false), // #3 is a fake lease
        utxo(4, inToken),
        utxo(5, late),
        utxo(6, stale),
        utxo(7, forToken),
        utxo(8, forTreasury),
      ];
    if (address === market.scriptAddress) return [...good, ...junk, unbuyable];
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
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    "canon_explain",
    "canon_lease",
    "canon_leases",
    "canon_market",
    "canon_market_listing",
    "canon_market_stats",
    "canon_protocol",
    "canon_quote",
    "canon_screen",
    "canon_yield",
  ]);
  assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true), "every tool is read only");
  assert.match(client.getInstructions() ?? "", /never compute yields yourself/);
  assert.match(client.getInstructions() ?? "", /buyLink/);

  const p = (await call("canon_protocol")).json();
  assert.equal(p.index, "103000");
  assert.equal(p.canonScript, dep.canon.policyId);

  const list = (await call("canon_leases")).json();
  assert.equal(list.leases.length, 7, "a UTxO without its state token is not a lease");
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

  await exerciseMarket(call, y.contractualIrr);
  console.log(`✓ ${how}: 10 read-only tools, every answer checked`);
}


type Call = (name: string, args?: Record<string, unknown>) => Promise<{ r: Record<string, unknown>; text: string; json: () => any }>;
type Row = { listing: string; [k: string]: any };
const quote = (d: LeaseDatum, price: bigint) =>
  quotePosition({ datum: d } as Lease, price, NOW, { originationsPaused: false, index: 103_000n, indexObservedAt: NOW - DAY, indexPreviousObservedAt: NOW - 31 * DAY });

async function exerciseMarket(call: Call, yieldIrrAt65: string) {
  const byRef = (rows: Row[], u: { input: { txHash: string; outputIndex: number } }) => rows.find((r) => r.listing === ref(u))!;

  // canon_market: the seven well-formed listings, junk ignored, a dead lease's listing apart.
  const m = (await call("canon_market")).json();
  assert.equal(m.listings.length, 7, "only well-formed listings holding ada and exactly their lessor token");
  assert.deepEqual(m.listings.map((l: Row) => l.listing).sort(), good.map(ref).sort());
  assert.deepEqual(m.unbuyable.map((u: Row) => u.listing), [ref(unbuyable)], "a listing whose lease is not live is shown as unbuyable");
  const a = byRef(m.listings, good[0]!);
  assert.deepEqual(a.price, { ada: "6.5", lovelace: "6500000" });
  assert.deepEqual(a.fee, { ada: "0.065", lovelace: "65000" }, "1% of the price, rounded down");
  assert.deepEqual(a.sellerNet, { ada: "6.435", lovelace: "6435000" });
  assert.equal(a.leaseStatus, "active");
  assert.deepEqual(a.remainingFlows.total, { ada: "7.21", lovelace: "7210000" });
  assert.equal(a.buyLink, `${MARKET_LINK_BASE}${good[0]!.input.txHash}-${good[0]!.input.outputIndex}`);
  assert.equal(a.buyLink, buyLink(good[0]!.input.txHash, good[0]!.input.outputIndex));
  assert.ok(a.buyLink.startsWith("https://javierpmateos.github.io/canon/#market/"));
  // IRR and present values: the same numbers as valuation.ts and canon_yield.
  const qa = quote(windowed, 6_500_000n);
  assert.equal(a.irr, qa.irr, "the IRR is valuation.ts's");
  assert.equal(a.contractualIrr, yieldIrrAt65, "and canon_yield's at the same price");
  assert.deepEqual(
    a.presentValues.map((v: Row) => v.value.lovelace),
    qa.presentValues.map((v) => String(Math.round(v.value))),
  );
  assert.deepEqual(a.presentValues.map((v: Row) => v.rate), ["10.00%", "20.00%", "40.00%"]);
  assert.deepEqual(a.risks, []);
  const c = byRef(m.listings, good[2]!);
  assert.deepEqual(c.risks, ["arrears", "near-term"]);
  assert.equal(c.irr, null, "asked below what is already overdue: no IRR");
  assert.match(c.irrNote, /already due/);
  assert.deepEqual(byRef(m.listings, good[4]!).risks, ["index-stale"]);
  const d = byRef(m.listings, good[3]!);
  assert.deepEqual(d.risks, ["not-ada", "currency-mismatch"]);
  assert.equal(d.irr, null, "no IRR when the price and the flows are in different currencies");
  assert.deepEqual(d.presentValues, []);
  const g = byRef(m.listings, good[5]!);
  assert.deepEqual(g.price, { amount: "12000000", unit: `${usd.policyId}.${usd.assetName}`, note: "smallest unit of that token" });
  assert.equal(g.irr, null);
  const h = byRef(m.listings, good[6]!);
  assert.deepEqual([h.fee.lovelace, h.sellerNet.lovelace], ["0", "16500000"], "paid to the treasury: the whole price there (M1)");

  // canon_market_listing: one listing and what a Buy does.
  const one = (u: (typeof good)[number]) => call("canon_market_listing", { tx_hash: u.input.txHash, output_index: u.input.outputIndex });
  const da = (await one(good[0]!)).json();
  assert.equal(da.irr, qa.irr);
  assert.equal(da.lease.schedule.length, 3);
  assert.deepEqual(da.lease.schedule.map((s: { paid: boolean }) => s.paid), [true, true, false]);
  assert.deepEqual(
    da.buyTransaction.pays.map((p: Row) => [p.to, p.amount.lovelace]),
    [
      [SELLER_PAY, "6435000"],
      [market.params.treasury, "65000"],
    ],
  );
  assert.match(da.buyTransaction.becomesPayout, /installment 3/);
  assert.match(da.buyTransaction.buyerReceives, new RegExp(lessorUnit(windowed.leaseId).slice(56)));
  assert.ok(da.buyTransaction.notGuaranteed.some((x: string) => /lessee pays/.test(x)));
  assert.ok(da.buyTransaction.notGuaranteed.some((x: string) => /purchase price \(2\.06 ada\).*return the asset/.test(x)));
  assert.match(da.buyTransaction.howToBuy, /never builds, signs or submits/);
  assert.equal(da.buyLink, a.buyLink);
  assert.equal(da.flows.length, 2);
  const dh = (await one(good[6]!)).json();
  assert.equal(dh.buyTransaction.pays.length, 1, "no separate fee output when the treasury is paid");
  const gone = await call("canon_market_listing", { tx_hash: "ab".repeat(32), output_index: 0 });
  assert.equal(gone.r.isError, true);
  assert.match(gone.text, /bought or cancelled/);
  const dead = await one(unbuyable);
  assert.equal(dead.r.isError, true);
  assert.match(dead.text, /not live/);

  // canon_screen: defaults are ada only, without arrears, default or a stale index.
  const sc = (await call("canon_screen")).json();
  const okRefs = [good[0]!, good[1]!, good[6]!].map(ref);
  assert.deepEqual(sc.results.map((r: Row) => r.listing).sort(), [...okRefs].sort());
  assert.deepEqual(sc.excludedByReason, { "risk:arrears": 1, "not-ada": 2, "risk:index-stale": 1 });
  assert.equal(sc.considered, 7);
  assert.equal(sc.unbuyable, 1);
  const irrs = sc.results.map((r: Row) => r.irr);
  assert.deepEqual(irrs, [...irrs].sort((x: number, y: number) => y - x), "ranked by IRR, highest first");
  assert.deepEqual(sc.results.map((r: Row) => r.rank), [1, 2, 3]);
  assert.ok(sc.results.every((r: Row) => r.buyLink.startsWith(MARKET_LINK_BASE)));
  // A minimum IRR between the best and the rest.
  const cut = ((irrs[0] + irrs[1]) / 2) * 100;
  const hi = (await call("canon_screen", { min_irr: cut })).json();
  assert.equal(hi.results.length, 1);
  assert.equal(hi.results[0].listing, sc.results[0].listing);
  for (const r of sc.results.slice(1))
    assert.deepEqual(hi.excluded.find((x: Row) => x.listing === r.listing).reasons, ["irr-below-min"]);
  assert.ok(hi.excludedByReason["irr-below-min"] >= 2, "counted by reason");
  // A maximum price.
  const cheap = (await call("canon_screen", { max_price_ada: 10 })).json();
  assert.deepEqual(cheap.results.map((r: Row) => r.listing), [ref(good[0]!)]);
  assert.equal(cheap.excludedByReason["price-above-max"], 4, "every ada ask above 10 ada, whatever else excludes it");
  assert.deepEqual(cheap.excluded.find((x: Row) => x.listing === ref(good[1]!)).reasons, ["price-above-max"]);
  // Everything, by discount to the present value at 10%.
  const all = (await call("canon_screen", { currency: "any", exclude_risks: [], sort: "discount", discount_rate: 10 })).json();
  assert.equal(all.results.length, 7);
  assert.deepEqual(all.excluded, []);
  const discounts = all.results.map((r: Row) => (r.discountToPv === null ? null : parseFloat(r.discountToPv)));
  const known = discounts.filter((x: number | null) => x !== null);
  assert.deepEqual(known, [...known].sort((x: number, y: number) => y - x), "largest discount first");
  assert.deepEqual(discounts.slice(known.length), [null, null], "listings with no comparable value last");
  const pv10 = quote(fresh, 15_000_000n).presentValues[0]!.value;
  assert.equal(byRef(all.results, good[1]!).discountToPv, `${(((pv10 - 15_000_000) / pv10) * 100).toFixed(2)}%`);
  const limited = (await call("canon_screen", { currency: "any", exclude_risks: [], limit: 2 })).json();
  assert.equal(limited.results.length, 2);
  assert.equal(limited.matched, 7);

  // canon_market_stats
  const st = (await call("canon_market_stats")).json();
  assert.equal(st.listings, 7);
  assert.equal(st.listingsPricedInTokens, 1);
  assert.equal(st.unbuyableListings, 1);
  const adaPrices = [6.5, 15, 10, 100, 16, 16.5];
  assert.equal(st.totalAsk.ada, String(adaPrices.reduce((x, y) => x + y)));
  assert.deepEqual(st.floorPrice, { ada: "6.5", lovelace: "6500000" });
  assert.equal(st.feeBps, 100);
  assert.equal(st.treasury, market.params.treasury);
  assert.equal(st.marketScript.address, market.scriptAddress);
  assert.equal(st.contractualIrr.over, 4, "ada listings with an IRR (not the token lease, nor the late one asked below what is already due)");
  assert.match(st.contractualIrr.median, /^-?\d+\.\d\d%$/);
  assert.match(st.explorer.market, /cardanoscan\.io\/address\//);

  const ex = (await call("canon_explain", { topic: "market" })).text;
  assert.match(ex, /SetPayout/);
  assert.match(ex, /M5/);
  assert.match(ex, /never builds, signs or submits/);
  assert.match((await call("canon_explain", { topic: "security" })).text, /independent audit/);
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

// A deployment without a market: the market tools say so.
{
  const { market: _m, ...noMarket } = dep;
  const [a, b] = InMemoryTransport.createLinkedPair();
  await makeServer(new CanonReader(fake, noMarket)).connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  for (const [name, args] of [
    ["canon_market", {}],
    ["canon_market_stats", {}],
    ["canon_screen", {}],
    ["canon_market_listing", { tx_hash: "ab".repeat(32), output_index: 0 }],
  ] as const) {
    const r = await client.callTool({ name, arguments: args });
    const j = JSON.parse((r.content as { text: string }[])[0]!.text);
    assert.equal(j.marketDeployed, false, `${name} says the market is not deployed`);
    assert.match(j.message, /not deployed/);
  }
  assert.equal(JSON.parse(((await client.callTool({ name: "canon_leases", arguments: {} })).content as { text: string }[])[0]!.text).leases.length, 7, "leases still read");
  await client.close();
  console.log("✓ no market in the deployment: the market tools say so");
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
  // The same body sent chunked (no Content-Length) is refused too.
  const chunks = new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode("x".repeat(70_000))), c.close()) });
  const chunked = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: chunks, duplex: "half" } as RequestInit);
  assert.equal(chunked.status, 413, "large chunked bodies are refused");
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

  // A client that aborts a submission mid-body must not take the server down.
  {
    const { connect } = await import("node:net");
    const port = (http.address() as AddressInfo).port;
    await new Promise<void>((done) => {
      const s = connect(port, "127.0.0.1", () => {
        s.write("POST /chain/tx/submit HTTP/1.1\r\nHost: x\r\nContent-Type: application/cbor\r\nContent-Length: 1000\r\n\r\nabc");
        setTimeout(() => (s.destroy(), done()), 100);
      });
    });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal((await fetch(`${base}/txs/after-abort`)).status, 200, "the relay still answers after an aborted upload");
  }

  let limited = 0;
  for (let i = 0; i < 620; i++) if ((await fetch(`${base}/txs/aa${i}`)).status === 429) limited++;
  assert.ok(limited > 0, "one client is rate limited");
  // One client hammering past its own limit must not use up everyone's budget.
  const from = (ip: string) => ({ headers: { "x-forwarded-for": ip } });
  for (let i = 0; i < 6100; i += 100) await Promise.all(Array.from({ length: 100 }, (_, j) => fetch(`${base}/txs/flood${i + j}`, from("203.0.113.9"))));
  assert.equal((await fetch(`${base}/txs/other`, from("198.51.100.7"))).status, 200, "another client is still served");
  http.close();
  fake.close();
}
// Hostile leases: anyone may originate a lease with sane but absurd terms (a
// first due date past what a Date holds, an installment no float can hold) and
// list it (here, three installments plus a 2-ada purchase price). The tools must still answer for every other lease and listing.
{
  const odd = (n: number, t: Partial<LeaseDatum["terms"]>): LeaseDatum => ({ ...lease(0, null, n), terms: { ...lease(0, null, n).terms, indexed: false, ...t } });
  const farFuture = odd(40, { firstDue: 10 ** 17 });
  const huge = odd(41, { installment: 10n ** 400n });
  const hostile: Fetcher = {
    async fetchAddressUTxOs(address) {
      if (address === market.scriptAddress) return [listingUtxo(40, listingOf(farFuture, 10_000_000n)), listingUtxo(41, listingOf(huge, 10_000_000n)), listingUtxo(2, L.fresh)];
      if (address === dep.canon.scriptAddress) return [utxo(40, farFuture), utxo(41, huge), utxo(2, fresh)];
      return fake.fetchAddressUTxOs(address);
    },
    get: fake.get,
  };
  const [a, b] = InMemoryTransport.createLinkedPair();
  await makeServer(new CanonReader(hostile, dep)).connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { text: string }[])[0]!.text;
    assert.ok(!r.isError, `${name} answers despite a hostile lease: ${text.slice(0, 200)}`);
    return JSON.parse(text);
  };
  assert.equal((await call("canon_leases")).leases.length, 3);
  assert.equal((await call("canon_lease", { lease_id: farFuture.leaseId })).nextDue, null, "a date out of range is shown as unknown");
  assert.equal((await call("canon_market")).listings.length, 3);
  const screened = await call("canon_screen", { exclude_risks: [], sort: "discount" });
  assert.equal(screened.matched, 3);
  for (const n of [40, 41]) await call("canon_market_listing", { tx_hash: LISTING_TX(n), output_index: n % 3 });
  const h = (await call("canon_market_listing", { tx_hash: LISTING_TX(41), output_index: 41 % 3 })).remainingFlows.total.ada;
  assert.equal(h, (10n ** 394n * 3n + 2n).toString(), "amounts beyond a float are shown exactly");
  await client.close();
  console.log("✓ hostile leases: every tool still answers");
}
console.log("✓ all MCP tests passed");
