import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, deserializeAddress, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { CanonContract, firstSlotFrom, type LeaseTerms, leaseStatus } from "./canon.js";
import { CanonSettings, initialConfig, launchCanonSettings } from "./canon-settings.js";
import { hasBundledBlueprint } from "./contract.js";
import { chainTime } from "./settings.js";
import { resolveNetwork, waitForTx } from "./node.js";

// End-to-end lease lifecycle against a local Yaci devnet, two parties:
//   lessor: launches Canon Settings, declares the default, terminates.
//   lessee: originates (signs the terms, posts the deposit), pays, cures,
//           exercises the purchase option.
// Gated like the template's integration test: runs only with a live devnet
// (INDEXER_URL) and a built blueprint; skips otherwise.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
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

(canRun ? describe : describe.skip)("Canon lease lifecycle on a Yaci devnet", () => {
  it("originates, defaults, cures, completes, purchases — terminates a second lease, sells a third, charges it a late fee and lets its new lessor close it", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    async function party() {
      const brewed = MeshWallet.brew();
      const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
      const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
      await wallet.init();
      const address = await wallet.getChangeAddress();
      // The faucet can fail while one of its own top-ups is still settling.
      for (const ada of ["10", "5000"]) {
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

    const network = await resolveNetwork(
      { network: "preview", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: lessor.words },
      provider,
    );

    // Canon Settings: index 1000, observed now, after a value published 13 h
    // earlier. The leases below tolerate a 24 h old index, so the recovery
    // grace (12 h) is already covered by that history and the lessor may act
    // at once (ERC-8348 liveness rule B).
    const launchedAt = await chainTime(provider);
    const launch = await launchCanonSettings({
      provider,
      wallet: lessor.wallet,
      network,
      config: initialConfig(1000n, launchedAt, { previousObservedAt: launchedAt - 13 * 3_600_000 }),
    });
    await waitForTx(provider, await signAndSubmit(launch.built));
    const settings = new CanonSettings({ provider, wallet: lessor.wallet, network, deployment: launch.deployment });
    expect((await settings.read()).config.index).toBe(1000n);

    const asLessee = new CanonContract({ provider, network, wallet: lessee.wallet, settings: settings.ref });
    const asLessor = new CanonContract({ provider, network, wallet: lessor.wallet, settings: settings.ref });

    // A 3-installment indexed lease whose schedule is already overdue.
    const now = await chainTime(provider);
    const terms: LeaseTerms = {
      currency: { policyId: "", assetName: "" },
      installment: 20_000_000n,
      installments: 3,
      firstDue: now - 180_000,
      period: 60_000,
      grace: 5_000,
      purchasePrice: 10_000_000n,
      indexed: true,
      indexTolerance: 86_400_000,
      terminationDelay: 5_000,
    };
    const legal = { agreementHash: "ab".repeat(32), jurisdiction: "AR", assetReference: "tractor-0001" };

    const orig = await asLessee.originate({
      lesseeKeyHash: lessee.keyHash,
      lessorAddress: lessor.address,
      terms,
      legal,
      deposit: 30_000_000n,
    });
    // Two-party origination: the lessor co-signs.
    await orig.built.sign({ signers: lessor.wallet });
    await waitForTx(provider, await signAndSubmit(orig.built));
    let lease = await poll("lease originated", () => asLessee.lease(orig.leaseId), (l) => l !== undefined);

    // Rule B, off-chain view: with no history (a fresh launch) the same lease
    // could not be defaulted for 12 h.
    const noHistory = initialConfig(1000n, launchedAt);
    expect(leaseStatus(lease!.datum, launchedAt, noHistory).defaultableFrom).toBe(firstSlotFrom(launchedAt + 12 * 3_600_000));
    expect(lease!.datum.legal.jurisdiction).toBe("AR");
    expect(leaseStatus(lease!.datum, await chainTime(provider)).status).toBe("arrears");

    // The lessor (holder of the lessor token) declares the default.
    await waitForTx(provider, await signAndSubmit(await asLessor.declareDefault(lease!, await chainTime(provider))));
    lease = await poll("default declared", () => asLessor.lease(orig.leaseId), (l) => l?.datum.defaultDeclaredAt !== null);
    expect(leaseStatus(lease!.datum, await chainTime(provider)).status).toBe("defaulted");

    // A stranger cannot pay as the lessor token holder... but anyone can pay
    // installments: the lessee pays all three, which cures the default.
    for (let k = 1; k <= 3; k++) {
      await waitForTx(provider, await signAndSubmit(await asLessee.pay(lease!, await chainTime(provider))));
      lease = await poll("installment paid", () => asLessee.lease(orig.leaseId), (l) => l?.datum.paid === k);
    }
    expect(lease!.datum.defaultDeclaredAt).toBeNull();
    expect(leaseStatus(lease!.datum, await chainTime(provider)).status).toBe("completed");

    // Only the lessee may exercise the purchase option.
    await expect(asLessor.purchase(lease!).then((b) => signAndSubmit(b))).rejects.toThrow();
    await waitForTx(provider, await signAndSubmit(await asLessee.purchase(lease!)));
    await poll("lease closed by purchase", () => asLessee.lease(orig.leaseId), (l) => l === undefined);

    // Second lease, with a prepayment window of 0 (each installment payable
    // only from its due date): pay one, then default and terminate.
    const orig2 = await asLessee.originate({
      lesseeKeyHash: lessee.keyHash,
      lessorAddress: lessor.address,
      terms: { ...terms, indexed: false, prepayWindow: 0 },
      legal: { ...legal, assetReference: "tractor-0002" },
      deposit: 30_000_000n,
    });
    await orig2.built.sign({ signers: lessor.wallet });
    await waitForTx(provider, await signAndSubmit(orig2.built));
    let lease2 = await poll("second lease originated", () => asLessor.lease(orig2.leaseId), (l) => l !== undefined);
    expect(lease2!.datum.terms.prepayWindow).toBe(0);
    // Installment 1 is past due, so the window is open: the script checks the
    // lower bound against due(1) - 0.
    await waitForTx(provider, await signAndSubmit(await asLessee.pay(lease2!, await chainTime(provider))));
    lease2 = await poll("windowed installment paid", () => asLessor.lease(orig2.leaseId), (l) => l?.datum.paid === 1);
    // Before the window the builder refuses (the script would too, see canon_prepay.test.ak).
    const future = { ...lease2!, datum: { ...lease2!.datum, terms: { ...lease2!.datum.terms, firstDue: (await chainTime(provider)) + 3_600_000 } } };
    await expect(asLessee.pay(future, await chainTime(provider))).rejects.toThrow("Too early");
    await waitForTx(provider, await signAndSubmit(await asLessor.declareDefault(lease2!, await chainTime(provider))));
    lease2 = await poll("second default declared", () => asLessor.lease(orig2.leaseId), (l) => l?.datum.defaultDeclaredAt !== null);
    // Terminating before the delay is rejected by the script.
    const terminableFrom = leaseStatus(lease2!.datum, 0).terminableFrom!;
    const waitS = Math.ceil((terminableFrom - (await chainTime(provider))) / 1000) + 30;
    await poll("termination delay elapsed", () => chainTime(provider), (t) => t >= terminableFrom + 1_000, waitS);
    await waitForTx(provider, await signAndSubmit(await asLessor.terminate(lease2!, await chainTime(provider))));
    await poll("second lease terminated", () => asLessor.lease(orig2.leaseId), (l) => l === undefined);

    // A third lease with a late fee and a deadline for the purchase option:
    // its only installment is already past the grace, so paying it owes the
    // fee; once paid, the option has lapsed (window 0) and the lessor closes it.
    const orig3 = await asLessee.originate({
      lesseeKeyHash: lessee.keyHash,
      lessorAddress: lessor.address,
      terms: { ...terms, indexed: false, installments: 1, lateFee: 3_000_000n, optionWindow: 0 },
      legal: { ...legal, assetReference: "tractor-0003" },
      deposit: 30_000_000n,
    });
    await orig3.built.sign({ signers: lessor.wallet });
    await waitForTx(provider, await signAndSubmit(orig3.built));
    let lease3 = await poll("third lease originated", () => asLessor.lease(orig3.leaseId), (l) => l !== undefined);

    // A buyer takes over the lessor position in one transaction: it pays the
    // lessor 15 ada, receives the lessor token and becomes the payout. The
    // seller co-signs, since its UTxO holding the token is spent.
    const buyer = await party();
    const asBuyer = new CanonContract({ provider, network, wallet: buyer.wallet, settings: settings.ref });
    const sale = await asBuyer.buyLessorPosition(lease3!, { sellerAddress: lessor.address, price: 15_000_000n, buyerAddress: buyer.address });
    await sale.sign({ signers: lessor.wallet });
    await waitForTx(provider, await signAndSubmit(sale));
    lease3 = await poll("lessor position sold", () => asBuyer.lease(orig3.leaseId), (l) => l?.datum.payout === buyer.address);
    // The seller no longer holds the position; the buyer does.
    await expect(asLessor.setPayout(lease3!, lessor.address)).rejects.toThrow("does not hold the lessor token");
    expect(lease3!.datum.terms.lateFee).toBe(3_000_000n);
    expect(await asLessee.amountDue(lease3!, "installment", await chainTime(provider))).toBe(23_000_000n);
    // The lessor cannot close it while the installment is unpaid.
    await expect(asLessor.expire(lease3!, await chainTime(provider))).rejects.toThrow("unpaid");
    await waitForTx(provider, await signAndSubmit(await asLessee.pay(lease3!, await chainTime(provider))));
    lease3 = await poll("late installment paid", () => asLessor.lease(orig3.leaseId), (l) => l?.datum.paid === 1);
    expect(leaseStatus(lease3!.datum, await chainTime(provider)).expirableFrom).not.toBeNull();
    // The late installment went to the buyer, tagged for this lease.
    const toBuyer = await provider.fetchAddressUTxOs(buyer.address);
    expect(toBuyer.some((u) => u.output.plutusData && BigInt(u.output.amount.find((a) => a.unit === "lovelace")!.quantity) === 23_000_000n)).toBe(true);
    await waitForTx(provider, await signAndSubmit(await asBuyer.expire(lease3!, await chainTime(provider))));
    await poll("third lease closed after the option lapsed", () => asLessor.lease(orig3.leaseId), (l) => l === undefined);
  }, 600_000);
});
