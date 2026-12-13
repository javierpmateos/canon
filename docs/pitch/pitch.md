<!-- Source of canon-pitch.pdf. One slide per section separated by a line with three dashes. Build: python3 docs/pitch/build.py -->

# Canon

## Tokenized financial leasing on Cardano

Originate, collect, trade, exit. Fixed or indexed to inflation.

Javier Mateos · Mar del Plata, Argentina · Cardano DevX Hackathon, December 2026

javierpmateos.github.io/canon · github.com/javierpmateos/canon

---

# The problem

- An SME that needs a tractor or a truck leases it. The lessor's money stays locked until the last installment.
- Big lessors securitise their receivables; small ones cannot. One US equipment lessor issued **US$ 735 M** of notes backed by its leases and loans in December 2026 [S15].
- Latin American SMEs face a **US$ 1.8 trillion** finance gap, 35% of regional GDP [S4].
- In Argentina inflation runs **33% a year** [S16]: indexed credit uses UVA, and every adjustment is done by hand, off chain, opaque to any buyer.

Sources: see the last slide.

---

# The solution

- **Each lease is one UTxO** that enforces its own schedule, arrears, curable default, termination and purchase option.
- **Indexed installments**: amounts follow a published index (UVA, CER, CPI), computed by the validator.
- **The lessor position is a native token**: whoever holds it collects and acts as lessor.
- **A market for positions**: anyone buys a listed position in one transaction and becomes the payout. 1% to the treasury.
- **Agents can read it**: an MCP server prices positions and explains the rules before anyone signs.

---

# One lease, on chain

```figure lease-on-chain
```

---

# How it works

```flow
Originate | both parties sign; lessor token minted; agreement hash in the datum
Collect | anyone pays at today's index; late fee, default after grace, cure
Trade | list the lessor token; a buyer pays, takes it and becomes the payout
Exit | purchase, return, termination after default, or expiry of the option
```

- Index and originations switch come from **contracts-library Settings**, read as a reference input, changed through a timelock.
- No default while the index is stale, and a recovery grace after it comes back.

---

# Demo: what you can click

- **App** (no install): javierpmateos.github.io/canon. Demo mode runs the real validator in the browser; English, Spanish, Portuguese.
- **Preprod**: connect Lace or Eternl and pay a live lease; each card shows the transaction's anatomy before you sign.
- **Market tab**: list a lessor position, buy it as the demo "Investor" wallet, then pay the next installment and watch it reach the investor. A 6-step guide, no wallet needed.
- **MCP for agents**: read-only server at `canon-mcp-urmd.onrender.com/mcp`. Ask "positions over 25% a year in ada, no arrears": it screens, explains the purchase and returns a link to buy in the app.
- **Run it**: `just build`, `just test` (Aiken, off-chain, Yaci devnet lifecycle).

---

# Security, in numbers

```stats
317 | validator tests: 214 Canon, 103 Market
270 | mutants; every one that compiles is killed but 4 equivalent
2,992 | tampered transactions in differential fuzzing, all rejected
5 | independent reviews by AI agents that had not seen the code
```

- **Tests**: over 100 attacks, 37 property-based, 12 that run both validators on one transaction. Market mutants: **38 of 38**.
- **Fuzzing** against independent models: lifecycle (40 runs) and market (380 runs).
- **Reviews**: R1–R7 in Canon, M1–M5 in the market, fixed before deployment; CI runs it all on every push.
- Trust declared: the index publisher, as any oracle. Bounded on chain: no zero index, defaults wait while it is stale.

No external audit yet: it is the first roadmap item. Details: SECURITY.md

---

# Business model

- **Live on preprod: 1% market fee.** The `market` validator refuses a purchase unless the treasury receives `price × fee_bps / 10000` (100 bps).
- Example: a lessor token with US$ 52,800 of flows left sells for US$ 42,000. Treasury: **US$ 420**.

```figure sale
```

- **Roadmap**: origination fee, SaaS/API for leasing companies, index/oracle service, MCP premium analytics.
- Comparables charge similar small percentages: Goldfinch 0.5% withdrawal [S12], Maple service and management fees [S11].

---

# Profitability: three scenarios

| | Conservative | Base | Upside |
|---|---|---|---|
| Face value originated (V) | US$ 2 M | US$ 10 M | US$ 50 M |
| Share sold on the market (s) | 20% | 40% | 60% |
| Market fee, V·s·0.9·1% (live) | US$ 3.6 k | US$ 36 k | US$ 270 k |
| Origination 0.5% (roadmap) | US$ 10 k | US$ 50 k | US$ 250 k |
| SaaS, US$ 500/month (roadmap) | US$ 18 k | US$ 60 k | US$ 150 k |
| **Total per year** | **US$ 32 k** | **US$ 146 k** | **US$ 670 k** |

All inputs are assumptions; no customer stands behind them. Base V = 1.1% of Argentina's leasing portfolio [S2]. Formulas: docs/business.md

---

# Market

```stats
US$ 1.54 T | new leasing business worldwide, 2024 [S1]
US$ 927 M | leasing portfolio in Argentina, Sept 2026; 49.2% SMEs [S2]
US$ 1.8 T | SME finance gap in Latin America [S4]
US$ 7.8 B | tokenized credit on chain, of US$ 41 B in real-world assets [S5][S6]
```

- Argentina's portfolio grew from **US$ 802 M** in June 2026 to US$ 927 M in September [S2].
- **US$ 4 trillion** MSME finance gap across developing economies [S3].
- We found no lease protocol among the tokenized assets with on-chain rules.
- Argentine law lets a lessor **always assign its canon credits**, including to securitise them (Ley 25.248 art. 19; CCyC art. 1247) [S7][S8].

---

# Status today (true as of code freeze)

- **Deployed on preprod**: Canon validator, contracts-library Settings with an index, a demo lease signed by both parties, 2 installments paid (one with Lace from GitHub Pages).
- **Redeployed six times** as review fixes and new terms landed; every earlier deployment is kept on record.
- **Hosted MCP server live**, reading preprod; the app's start screen reads live numbers through it.
- **Canon Market live on preprod**: validator (1% fee enforced by the script), app tab, off-chain SDK and 4 MCP tools. First sale, a test within one wallet: tx `2c65c66d…cb40`.
- **Design pedigree**: follows ERC-8348 (Financial Lease), authored by the same developer, merged as Draft in ethereum/ERCs.

No users, partners or revenue yet.

---

# Roadmap to mainnet

- **1. External review** of `canon` and `market` as deployed.
- **2. Index from an oracle feed** (official UVA series through a Cardano oracle such as Orcfax), multisig publisher, cap per change.
- **3. Mainnet**: originations opened gradually with the existing Settings switch; market at 1% to a multisig treasury.
- **4. Pilot** with one Argentine originator (target, none signed), paid in a stablecoin.
- **5. Legal template**: model agreement whose hash goes on chain, with the assignment clause the market relies on.
- **Then**: Latin America; CIP-113 transfer rules for regulated portfolios (CNV tokenization regime [S10]); a CIP for on-chain leases.

---

# Team and ask

- **Javier Mateos**, Mar del Plata, Argentina. Author of ERC-8348 (Financial Lease). Built Canon on cardano-init and contracts-library; security method from his own audit framework.
- AI assistants were used during development, as declared in the README.
- **Ask, Cardano Foundation ship grant**: fund the external review, the oracle feed and the mainnet deployment.
- **Ask, ecosystem**: an introduction to an oracle provider for the UVA series, and to one Argentine lessor willing to pilot.

Sources: [S1] Solifi 2026 Global Leasing Report · [S2] Perfil / Leasing Argentina, Nov 2026 · [S3] IFC MSME Finance Gap · [S4] IDB 2023 · [S5][S6] RWA.xyz, Dec 2026 · [S7] Ley 25.248 · [S8] CCyC · [S10] CNV RG 1069/2025 (Marval) · [S11] Maple docs · [S12] Goldfinch docs · [S15] Dealroom, Dec 2026 · [S16] INDEC via Canal 26, Dec 2026. Full list with links: docs/business.md
