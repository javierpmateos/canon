import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

import { deserializeAddress } from "@meshsdk/core";

import { CanonContract, type LeaseTerms, leaseStatus } from "./canon.js";
import { CanonSettings, initialConfig, launchCanonSettings, withIndex } from "./canon-settings.js";
import { hasBundledBlueprint } from "./contract.js";
import { type Listing, MarketContract, type MarketDeployment, marketDeploymentFor, marketFee } from "./market.js";
import { createWalletFromEnv, loadEnv, resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime, type SettingsDeployment } from "./settings.js";
import { quotePosition } from "./valuation.js";

// Canon operator CLI (`just -f off-chain/Justfile canon-<command>`):
//
//   deploy [index]        launch Canon Settings (once) and write
//                         ../deployments/<network>.json with the script
//                         address and policy ids for the README
//   wallet                this wallet: address and balance (fund it first)
//   status                Settings values and every lease with its status
//   index <value>         publish a new index value (propose, wait, apply)
//   demo-lease            originate a small demo lease (this wallet is both
//                         lessee and lessor) to show the protocol on chain
//   pay <leaseId>         pay the next installment of a lease
//   purchase <leaseId>    exercise the purchase option
//
// Canon Market (spec/market.md):
//   market-deploy [network] [feeBps] [treasury]
//                         compute the market script for the deployed Canon
//                         (offline: no wallet, no transaction) and write the
//                         `market` block of ../deployments/<network>.json.
//                         Treasury default: the enterprise address of the
//                         Settings owner key (authKeyHash); fee default 100 bps
//   demo-listing <leaseId> <priceLovelace>
//                         list this wallet's lessor position of a lease
//   market-status         every listing, with its fee and a quote (IRR)
//   market-buy <txHash#ix>     buy a listing (and SetPayout to this wallet)
//   market-cancel <txHash#ix>  take this wallet's listing back

const deploymentPath = (network: string) => `../deployments/${network}.json`;

type DeploymentFile = {
  network: string;
  settings: SettingsDeployment & { policyId: string; tokenName: string; address: string; launchTx: string };
  canon: { scriptAddress: string; policyId: string };
  demoLeases?: { leaseId: string; originateTx: string }[];
  market?: MarketDeployment;
};

/** "txHash#index" → the listing at that output reference. */
function findListing(listings: Listing[], ref: string | undefined): Listing {
  const [txHash, ix] = (ref ?? "").split("#");
  const l = listings.find((x) => x.utxo.input.txHash === txHash && x.utxo.input.outputIndex === Number(ix));
  if (!l) throw new Error(`No listing at ${ref ?? "(none given)"}: see market-status`);
  return l;
}

function readDeployment(network: string): DeploymentFile | null {
  const p = deploymentPath(network);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf-8")) as DeploymentFile) : null;
}

function writeDeployment(d: DeploymentFile): void {
  mkdirSync("../deployments", { recursive: true });
  // Non-ASCII escaped, as the file has always been written (stable diffs).
  const json = JSON.stringify(d, null, 2).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  writeFileSync(deploymentPath(d.network), `${json}\n`);
}

async function main() {
  const [cmd = "status", arg, arg2, arg3] = process.argv.slice(2);
  if (!hasBundledBlueprint()) throw new Error("No blueprint bundled: run `just build` first.");
  if (cmd === "market-deploy") {
    // Offline: reads the deployment file only.
    loadEnv();
    const networkName = arg || ((process.env.INDEXER_URL ?? "").trim() ? "devnet" : (process.env.CARDANO_NETWORK ?? "preview"));
    const dep = readDeployment(networkName);
    if (!dep) throw new Error(`No deployment for ${networkName}: run \`canon-deploy\` first.`);
    dep.market = marketDeploymentFor(dep, { feeBps: arg2 ? Number(arg2) : undefined, treasury: arg3 || undefined });
    writeDeployment(dep);
    console.log(JSON.stringify(dep.market, null, 2));
    return;
  }
  const env = loadEnv();
  if (!env.ok) throw new Error(`Missing configuration: ${env.missing.join(", ")} (see off-chain/.env.example)`);
  const { wallet, provider } = await createWalletFromEnv(env.env);
  const network = await resolveNetwork(env.env, provider);
  const networkName = env.env.provider.kind === "yaci" ? "devnet" : env.env.network;
  const address = await wallet.getChangeAddress();
  const keyHash = deserializeAddress(address).pubKeyHash;
  const submit = async (built: { sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string }) => {
    await built.sign();
    await built.submit();
    await waitForTx(provider, built.txHash, address);
    return built.txHash;
  };

  if (cmd === "wallet") {
    const utxos = await provider.fetchAddressUTxOs(address);
    const lovelace = utxos.reduce(
      (sum, u) => sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
      0n,
    );
    console.log(`Network ${networkName}\nWallet  ${address}\nBalance ${Number(lovelace) / 1e6} ADA in ${utxos.length} UTxO(s)`);
    return;
  }

  let dep = readDeployment(networkName);

  if (cmd === "deploy") {
    if (!dep) {
      const index = BigInt(arg ?? "100000");
      const { built, deployment } = await launchCanonSettings({
        provider,
        wallet,
        network,
        config: initialConfig(index, await chainTime(provider)),
      });
      const launchTx = await submit(built);
      const settings = new CanonSettings({ provider, wallet, network, deployment });
      const canon = new CanonContract({ provider, network, wallet, settings: settings.ref });
      dep = {
        network: networkName,
        settings: { ...deployment, ...settings.ref, launchTx },
        canon: { scriptAddress: canon.address, policyId: canon.policyId },
      };
      writeDeployment(dep);
      console.log(`Canon Settings launched in ${launchTx}`);
    }
    console.log(JSON.stringify(dep, null, 2));
    return;
  }

  if (!dep) throw new Error(`No deployment for ${networkName}: run \`canon-deploy\` first.`);
  const settings = new CanonSettings({ provider, wallet, network, deployment: dep.settings });
  const canon = new CanonContract({ provider, network, wallet, settings: settings.ref });

  const market = dep.market
    ? new MarketContract({ provider, network, wallet, canon, params: dep.market.params })
    : null;
  const needMarket = () => {
    if (!market) throw new Error(`No market for ${networkName}: run \`market-deploy\` first.`);
    return market;
  };
  const record = (listTx: string, outcome: { kind: "bought" | "cancelled"; tx: string }) => {
    const entry = dep!.market?.listings.find((x) => x.listTx === listTx);
    if (entry) {
      entry.outcome = outcome;
      writeDeployment(dep!);
    }
  };

  switch (cmd) {
    case "demo-listing": {
      if (!arg || !arg2) throw new Error("usage: demo-listing <leaseId> <priceLovelace>");
      const m = needMarket();
      const tx = await submit(await m.list({ leaseId: arg, price: BigInt(arg2) }));
      dep.market!.listings.push({ leaseId: arg, price: arg2, listTx: tx });
      writeDeployment(dep);
      console.log(`Listed the lessor position of ${arg} at ${Number(arg2) / 1e6} ADA in ${tx} (listing ${tx}#0)`);
      return;
    }
    case "market-status": {
      const m = needMarket();
      const { config } = await settings.read();
      const now = await chainTime(provider);
      const leases = new Map((await canon.leases()).map((l) => [l.datum.leaseId, l]));
      console.log(`Market ${m.address} (fee ${dep.market!.params.feeBps} bps to ${dep.market!.params.treasury})`);
      for (const l of await m.listings()) {
        const d = l.datum;
        const fee = marketFee(d.price, dep.market!.params.feeBps);
        const ccy = d.currency.policyId === "" ? "lovelace" : `${d.currency.policyId}.${d.currency.assetName}`;
        console.log(`Listing ${l.utxo.input.txHash}#${l.utxo.input.outputIndex}  lease ${d.leaseId}`);
        console.log(`  price ${d.price} ${ccy} (seller ${d.price - fee}, fee ${fee})  seller ${d.seller.kind} ${d.seller.hash}`);
        const lease = leases.get(d.leaseId);
        if (!lease) {
          console.log("  lease closed: cannot be bought");
          continue;
        }
        const q = quotePosition(lease, d.price, now, config);
        const irr = q.irr === null ? "n/a" : `${(q.irr * 100).toFixed(2)}%`;
        console.log(`  ${q.status}, ${q.flows.length} flow(s) totalling ${q.total}; IRR at this price ${irr}${q.risks.length ? `; risks: ${q.risks.join(", ")}` : ""}`);
      }
      return;
    }
    case "market-buy": {
      const m = needMarket();
      const listing = findListing(await m.listings(), arg);
      const tx = await submit(await m.buy(listing, { now: await chainTime(provider) }));
      record(listing.utxo.input.txHash, { kind: "bought", tx });
      console.log(`Bought ${arg} in ${tx}: the lessor token and the payout of lease ${listing.datum.leaseId} are this wallet's`);
      return;
    }
    case "market-cancel": {
      const m = needMarket();
      const listing = findListing(await m.listings(), arg);
      const tx = await submit(await m.cancel(listing));
      record(listing.utxo.input.txHash, { kind: "cancelled", tx });
      console.log(`Cancelled ${arg} in ${tx}`);
      return;
    }
    case "status": {
      const s = await settings.read();
      console.log(`Settings: index ${s.config.index} (observed ${new Date(s.config.indexObservedAt).toISOString()}), originations ${s.config.originationsPaused ? "PAUSED" : "open"}`);
      if (s.pending) console.log(`  pending: index ${s.pending.config.index}, apply after ${new Date(s.pending.applyAfter).toISOString()}`);
      const now = await chainTime(provider);
      for (const l of await canon.leases()) {
        const st = leaseStatus(l.datum, now, s.config);
        console.log(`Lease ${l.datum.leaseId}  ${st.status}  paid ${l.datum.paid}/${l.datum.terms.installments}  ${l.datum.legal.jurisdiction} ${l.datum.legal.assetReference}`);
        console.log(`  at ${l.utxo.input.txHash}#${l.utxo.input.outputIndex}`);
        if (st.payableFrom !== null && st.payableFrom > now)
          console.log(`  next installment payable from ${new Date(st.payableFrom).toISOString()} (prepayment window)`);
        if (st.lateAfter !== null)
          console.log(`  late fee ${l.datum.terms.lateFee} if paid after ${new Date(st.lateAfter).toISOString()}`);
        if (st.expirableFrom !== null)
          console.log(`  purchase option lapses: the lessor may close it from ${new Date(st.expirableFrom).toISOString()}`);
      }
      return;
    }
    case "index": {
      if (!arg) throw new Error("usage: index <value>");
      const current = (await settings.read()).config;
      const { built, applyAfter } = await settings.propose(withIndex(current, BigInt(arg), await chainTime(provider)));
      console.log(`proposed in ${await submit(built)}; applying after ${new Date(applyAfter).toISOString()}…`);
      await waitUntil(provider, applyAfter + 1_000);
      console.log(`applied in ${await submit(await settings.apply())}`);
      return;
    }
    case "demo-lease": {
      const now = await chainTime(provider);
      const day = 86_400_000;
      const terms: LeaseTerms = {
        currency: { policyId: "", assetName: "" },
        installment: 5_000_000n,
        installments: 3,
        firstDue: now + day,
        period: 30 * day,
        grace: 5 * day,
        purchasePrice: 2_000_000n,
        indexed: true,
        indexTolerance: 30 * day,
        terminationDelay: 30 * day,
        // Installments payable from 60 days before their due date: the first
        // two right away, the third a day from now (the window at work).
        prepayWindow: 60 * day,
        // 0.5 ada on top of an installment paid after its 5-day grace.
        lateFee: 500_000n,
        // After the last installment the lessee has 30 days to buy or return;
        // then the lessor may close the lease and keep the deposit.
        optionWindow: 30 * day,
      };
      const { built, leaseId } = await canon.originate({
        lesseeKeyHash: keyHash,
        lessorAddress: address,
        terms,
        deposit: 5_000_000n,
        legal: { agreementHash: "00".repeat(32), jurisdiction: "AR", assetReference: "demo-asset-0001" },
      });
      const tx = await submit(built);
      dep.demoLeases = [...(dep.demoLeases ?? []), { leaseId, originateTx: tx }];
      writeDeployment(dep);
      console.log(`Demo lease ${leaseId} originated in ${tx}`);
      return;
    }
    case "pay":
    case "purchase":
    case "expire": {
      const lease = await canon.lease(arg ?? "");
      if (!lease) throw new Error(`Lease ${arg} not found`);
      const now = await chainTime(provider);
      const built =
        cmd === "pay" ? await canon.pay(lease, now) : cmd === "purchase" ? await canon.purchase(lease) : await canon.expire(lease, now);
      console.log(`${cmd} submitted in ${await submit(built)}`);
      return;
    }
    default:
      throw new Error(`Unknown command ${cmd}`);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
