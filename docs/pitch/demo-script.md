# Demo script: the 20-minute call

For the Business Phase (14–15 December 2026). The pitch deck is
[`canon-pitch.pdf`](canon-pitch.pdf) (source: [`pitch.md`](pitch.md)); the
numbers and their sources are in [`../business.md`](../business.md).

**Before the call (10 minutes earlier)**

- Open the hosted MCP endpoint once (or the app's start screen) so the free
  Render service is awake: the first call after a sleep takes about a minute.
- Browser tabs: the app ([javierpmateos.github.io/canon](https://javierpmateos.github.io/canon/)),
  the demo lease's origination on Cardanoscan (link in the README's preprod
  table), `SECURITY.md` on GitHub, the pitch PDF.
- Lace or Eternl on **preprod**, funded, with the demo lease's payer ready.
  Installment 3 of the demo lease is payable from **14 Dec 2026, 00:03 UTC**,
  so it can be paid live during the call.
- A terminal in the repository with `just test-on-chain` already run once
  (it is fast to re-run; mutation testing is not: about 40 minutes).
- An MCP client connected to `https://canon-mcp-urmd.onrender.com/mcp`.

## Minute by minute

| Time | What to show | What to say |
|---|---|---|
| 0:00–1:30 | Slides 1–2 (title, problem) | A lessor's capital is locked until the last installment. Small lessors cannot securitise. In Argentina, inflation makes fixed leases lose value, and any adjustment is done by hand. |
| 1:30–3:00 | Slides 3–5 (solution, one lease on chain, how it works) | One lease is one UTxO. Originate, collect, trade, exit. The lessor position is a native token. The index comes from contracts-library Settings. |
| 3:00–4:00 | App start screen | The live numbers come from preprod through the MCP server. The simulator is the same IRR function as the investor view. |
| 4:00–7:00 | App, demo mode: originate a lease, pay, let it go late, declare default, cure, purchase | Point at the transaction anatomy before each signature. Show that default is refused before the grace and that a payment cures it. |
| 7:00–9:00 | App, wallet mode on preprod: pay installment 3 of the demo lease with Lace; open the transaction on Cardanoscan | This is the real validator on preprod, through the hosted relay; the browser never sees a provider key. |
| 9:00–10:30 | Investor view, then the Market tab: list, buy (deployed on preprod; first sale `2c65c66d…cb40`, a test within one wallet that reused the existing payout, so it has no `SetPayout`) | The buyer pays, takes the token and becomes the payout in one transaction; 1% goes to the treasury, enforced by the script. |
| 10:30–11:30 | MCP client: "list the live leases and price the lessor token of the demo lease at X" | Read-only: it never signs or submits. Agents can screen positions for a fund. |
| 11:30–13:30 | Slide 7 and `SECURITY.md` | 317 validator tests, 270 mutants (4 equivalent survivors, all in Canon; market 38/38), differential fuzzing of the lifecycle and the market (2,992 tampered transactions rejected), five independent reviews by AI agents (not an external audit) with R1–R7 and M1–M5 fixed. Name one finding (R6, then M3: the same trap in the market, caught by two agents independently) and its test. |
| 13:30–16:00 | Slides 8–10 (business model, scenarios, market) | The 1% fee is real; the other streams are roadmap. Every input in the table is an assumption, and the formula is on the slide. |
| 16:00–17:30 | Slides 11–13 (status, roadmap, ask) | What is true today on preprod; what a ship grant pays for; no users or partners yet. |
| 17:30–20:00 | Questions | See below. |

If something fails live (the Render service sleeps, the wallet will not
connect), switch to demo mode: it runs the same compiled validator in the
browser.

## Questions to expect

### From a security firm (alwaystrue)

**What do you trust?** The Settings administrator, for the index and its
observation time, as any oracle. It is declared in `SECURITY.md`. The
contract bounds it: no zero index, no default while the index is stale or
during the recovery grace, changes go through the Settings timelock (0 on the
preprod demo). Next: an oracle feed, a multisig publisher and a cap per change.

**Double satisfaction?** Every payment carries the spent lease's output
reference as its inline datum, so one output pays one lease. The market tags
its payments with the listing's own reference, so a market payment cannot be
mistaken for an installment. Tests: `attack_double_satisfaction_one_payment_two_leases`,
`attack_pay_untagged`, and nine tests that spend two leases in one transaction.

**The lessor token is authority wherever it sits. Isn't a market listing
exactly the R6 trap?** Yes, by design: whoever spends the listing acts as the
lessor in that transaction, and the only way to spend it without the seller
is `Buy`, which requires the price to the seller and the fee to the treasury.
That is what lets the buyer `SetPayout` to itself in the same transaction.
Inside a Canon lease, by contrast, a lessor token authorises nobody (the R6
fix), and `SECURITY.md` warns integrators not to park the token in other
scripts that anyone can spend.

**Time?** Each rule uses the bound that cannot be abused: the lower bound for
"after" (defaults, the prepayment window), the upper bound for "fresh until",
the cure and the late fee. A late payment cannot look on time through a wide
validity interval (`late_payment_cannot_backdate_via_validity_interval`).

**What did mutation testing leave alive?** Four mutants, each shown to be
equivalent in `SECURITY.md` (for example `quantity < 0` vs `<= 0` on burn: the
ledger never carries a zero mint). The checks added after the full run were
weakened by hand, one at a time (11 mutants), and all were caught.

**Worst finding?** R1: a lessor could set an unpayable payout, make every
payment fail, then default the lessee and keep the deposit. Fixed by
requiring payable addresses; R7 is the same attack through the currency.

**Formal verification?** None for Canon; stated in *Limits*. The Settings
validator from contracts-library ships Lean proofs; Canon only reads it. An
external audit is the first mainnet item.

**The fee rounds down: can a seller avoid it?** For a price under 100
lovelace the fee is zero, which is dust. A seller can always transfer the
token privately, outside the market: it is a free native asset. The fee pays
for the atomic, trustless sale (price, token and payout in one transaction),
not for a monopoly on transfers.

### From the Cardano Foundation

**Is this ready for mainnet?** Not yet, and we say so. The grant would pay
for an external review, the oracle feed and a multisig publisher, and a
gradual opening through the originations switch that already exists.

**Who uses it?** Nobody yet. The target is Argentine SME lessors and
equipment dealers that finance their own sales; SMEs hold 49.2% of the
Argentine leasing portfolio. The first step is one pilot originator.

**Is it legally enforceable?** The lease is a contract between the parties;
its SHA-256 is in the datum, and the courts enforce the contract. Argentine
law lets a lessor always assign its present or future canon credits,
including to securitise them (Ley 25.248 art. 19; Civil and Commercial Code
art. 1247). Retail access to positions would go through the CNV
tokenization regime. Not legal advice; counsel per country.

**Why not a stablecoin?** The validator already accepts any native token as
the lease currency (R7 checks it is a currency an output can carry). The demo
uses ada; the pilot would use a stablecoin.

**How does this make money?** 1% of each market sale, enforced on chain.
Roadmap: origination fee, SaaS for leasing companies, the index service,
premium analytics. The scenario table shows the formula and every
assumption.

### From TxPipe

**How did the scaffold help?** Blueprint as the on-chain/off-chain contract,
`just` recipes per component, the Yaci devnet for a real end-to-end test, and
contracts-library Settings for the index without writing an admin contract.
Friction is written up in the README (*Building with cardano-init*): the
version pair of contracts-library, and the devnet faucet failing under two
parallel top-ups.

**How do you find leases and listings?** By script address and the state
token: a UTxO without its own state token is not a lease. Listings are UTxOs
at the market address with a well-formed inline datum that hold their token.
Reads go through a Blockfrost-compatible API (Demeter's port, as the
organizers recommend); the hosted server caches reads for 15 seconds.

**Throughput and contention?** Every lease is its own UTxO, so payments to
different leases never contend. The only shared input is Settings, read as a
reference input, which does not contend either.

**Can an agent move funds?** No. The MCP server is read-only: no wallet, no
signing, no submission. The `/chain` relay only forwards reads and the
submission of a transaction the visitor already signed in their own wallet.
