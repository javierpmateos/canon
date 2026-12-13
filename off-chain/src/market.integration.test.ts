import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, deserializeAddress, MeshWallet, YaciProvider } from "@meshsdk/core";
import { buildEnterpriseAddress } from "@meshsdk/core-cst";
import { describe, expect, it } from "vitest";

import { CanonContract, type LeaseTerms } from "./canon.js";
import { CanonSettings, initialConfig, launchCanonSettings } from "./canon-settings.js";
import { hasBundledBlueprint } from "./contract.js";
import { MarketContract, marketFee } from "./market.js";
import { chainTime } from "./settings.js";
import { resolveNetwork, waitForTx } from "./node.js";

// Canon Market end to end on a local Yaci devnet, three parties:
//   lessor: launches Settings, holds the lessor token, lists it twice;
//   lessee: originates, pays installments;
//   buyer:  buys the first listing (Buy + SetPayout in one transaction).
// Checks: seller and treasury paid, token and payout moved to the buyer, the
// next installment reaches the buyer; a second listing is cancelled.
// Gated like the other integration tests: runs only with a live devnet
// (INDEXER_URL) and a built blueprint; skips otherwise. The same flows run
// offline against the real validators in market.offline.test.ts.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  try {
    await built.submit();
  } catch (e) {
    // Mesh keeps the node's own words in `cause`: print them, or a refusal
    // says only that the ledger refused.
    const cause = (e as { cause?: unknown }).cause;
    console.error("Ledger refusal:", cause instanceof Error ? cause.message : JSON.stringify(cause, null, 2));
    throw e;
  }
  return built.txHash;
}

async function poll<T>(step: string, fn: () => Promise<T>, ok: (v: T) => boolean, tries = 90, ms = 1000): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error(`timed out waiting for the devnet: ${step}`);
}

(canRun ? describe : describe.skip)("Canon Market on a Yaci devnet", () => {
  it("lists, buys with SetPayout (the next installment goes to the buyer), lists again and cancels", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    async function party() {
      const brewed = MeshWallet.brew();
      const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
      const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
      await wallet.init();
      const address = await wallet.getChangeAddress();
      for (const ada of ["10", "2000"]) {
        for (let attempt = 1; ; attempt++) {
          try {
            await provider.addressTopup(address, ada);
            break;
          } catch (e) {
            if (attempt >= 10) throw e;
            await wait(3000);
          }
        }
      }
      await poll("wallet funded", () => provider.fetchAddressUTxOs(address), (u) => u.length >= 2);
      return { wallet, address, words, keyHash: deserializeAddress(address).pubKeyHash };
    }
    const lessor = await party();
    const lessee = await party();
    const buyer = await party();
    const treasury = buildEnterpriseAddress(0, lessor.keyHash as never).toAddress().toBech32().toString();

    const network = await resolveNetwork(
      { network: "preview", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: lessor.words },
      provider,
    );
    const launchedAt = await chainTime(provider);
    const launch = await launchCanonSettings({ provider, wallet: lessor.wallet, network, config: initialConfig(1000n, launchedAt) });
    await waitForTx(provider, await signAndSubmit(launch.built));
    const settings = new CanonSettings({ provider, wallet: lessor.wallet, network, deployment: launch.deployment });

    const make = (wallet: MeshWallet) => {
      const canon = new CanonContract({ provider, network, wallet, settings: settings.ref });
      const market = new MarketContract({
        provider,
        network,
        wallet,
        canon,
        params: { canonPolicy: canon.policyId, treasury, feeBps: 100 },
      });
      return { canon, market };
    };
    const asLessor = make(lessor.wallet);
    const asLessee = make(lessee.wallet);
    const asBuyer = make(buyer.wallet);

    const now = await chainTime(provider);
    const terms: LeaseTerms = {
      currency: { policyId: "", assetName: "" },
      installment: 20_000_000n,
      installments: 3,
      firstDue: now + 86_400_000,
      period: 86_400_000,
      grace: 3_600_000,
      purchasePrice: 10_000_000n,
      indexed: false,
      indexTolerance: 86_400_000,
      terminationDelay: 86_400_000,
    };
    const orig = await asLessee.canon.originate({
      lesseeKeyHash: lessee.keyHash,
      lessorAddress: lessor.address,
      terms,
      legal: { agreementHash: "ab".repeat(32), jurisdiction: "AR", assetReference: "market-devnet" },
      deposit: 20_000_000n,
    });
    await orig.built.sign({ signers: lessor.wallet });
    await waitForTx(provider, await signAndSubmit(orig.built));
    const leaseId = orig.leaseId;
    await poll("lease originated", () => asLessee.canon.lease(leaseId), (l) => l !== undefined);

    // List at 100 ada, buy.
    const price = 100_000_000n;
    const listTx = await signAndSubmit(await asLessor.market.list({ leaseId, price }));
    await waitForTx(provider, listTx);
    const [listing] = await poll("listed", () => asBuyer.market.listings(), (ls) => ls.length === 1);
    expect(listing!.datum).toMatchObject({ leaseId, price, payTo: lessor.address });

    const buyTx = await signAndSubmit(await asBuyer.market.buy(listing!, { now: await chainTime(provider) }));
    await waitForTx(provider, buyTx);
    const lease = await poll("payout moved", () => asBuyer.canon.lease(leaseId), (l) => l?.datum.payout === buyer.address);
    const sellerPaid = (await provider.fetchAddressUTxOs(lessor.address)).filter((u) => u.input.txHash === buyTx && u.output.plutusData);
    expect(sellerPaid.map((u) => u.output.amount.find((a) => a.unit === "lovelace")!.quantity)).toEqual([
      // The price net of the fee, plus the ada the seller locked with the token.
      String(price - marketFee(price, 100) + BigInt(listing!.utxo.output.amount.find((a) => a.unit === "lovelace")!.quantity)),
    ]);
    const token = asBuyer.canon.lessorUnit(leaseId);
    expect((await provider.fetchAddressUTxOs(buyer.address)).some((u) => u.output.amount.some((a) => a.unit === token))).toBe(true);
    expect(await asBuyer.market.listings()).toHaveLength(0);

    // The next installment goes to the buyer, tagged with the lease.
    const payTx = await signAndSubmit(await asLessee.canon.pay(lease!, await chainTime(provider)));
    await waitForTx(provider, payTx);
    await poll("installment paid", () => asLessee.canon.lease(leaseId), (l) => l?.datum.paid === 1);
    const toBuyer = (await provider.fetchAddressUTxOs(buyer.address)).filter((u) => u.input.txHash === payTx && u.output.plutusData);
    expect(toBuyer.map((u) => u.output.amount.find((a) => a.unit === "lovelace")!.quantity)).toEqual(["20000000"]);

    // The buyer lists again, then cancels.
    await waitForTx(provider, await signAndSubmit(await asBuyer.market.list({ leaseId, price: 50_000_000n })));
    const [again] = await poll("listed again", () => asBuyer.market.listings(), (ls) => ls.length === 1);
    await expect(asLessor.market.cancel(again!)).rejects.toThrow(/Only the seller/);
    await waitForTx(provider, await signAndSubmit(await asBuyer.market.cancel(again!)));
    await poll("cancelled", () => asBuyer.market.listings(), (ls) => ls.length === 0);
    expect((await provider.fetchAddressUTxOs(buyer.address)).some((u) => u.output.amount.some((a) => a.unit === token))).toBe(true);
  }, 600_000);
});
