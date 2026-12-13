# Canon: business model

**The platform for tokenized financial leasing on Cardano: originate, collect,
trade, exit.**

This page explains who Canon is for, how it makes money, what is already
enforced by the code and what is a plan. Every market figure has a source
(listed at the end as [S1]–[S19]). Every projection is an **assumption** and
is labelled as one. Nothing here is legal or financial advice.

## 1. The problem

- **Leasing is large, but its receivables are illiquid.** Leasing companies
  wrote US$ 1.54 trillion of new business worldwide in 2024, across the 50
  largest markets, and North America, Europe and Asia make up 96% of that
  volume [S1]. Latin America is a small part of it. A lessor's money stays
  locked in each contract until the last installment. Banks and large lessors
  get liquidity through securitisation: in December 2026 a single US equipment
  lessor issued US$ 735.3 million of notes, rated up to AAA, backed by its
  leases and loans [S15]. A small lessor in Argentina has no such option.
- **SMEs are short of credit.** MSMEs in developing economies face a
  US$ 4 trillion finance gap [S3]. In Latin America and the Caribbean the gap
  is US$ 1.8 trillion, about 35% of the region's GDP [S4].
- **Argentina shows both the need and the habit.** The Argentine leasing
  portfolio was AR$ 1,406,661 million (US$ 927 million) at the end of
  September 2026, up from US$ 802 million in June, and SMEs held 49.2% of it,
  the largest segment [S2]. Inflation was 2.2% in October 2026 and 33.1% over
  twelve months [S16], so a fixed-peso lease loses real value every month.
  Indexed credit already exists there, mainly bank loans in UVA under the
  exceptions to the indexation ban (Ley 23.928). Doing any adjustment by hand,
  off chain, for each installment is error-prone and opaque to a buyer of the
  receivable.
- **Credit is moving on chain, but not leases.** Real-world assets on public
  chains reached US$ 41.07 billion of distributed value (and US$ 446.27
  billion represented) by 13 December 2026 [S5]; tokenized credit alone is
  US$ 7.79 billion distributed, with Maple (US$ 884.4 M) and Centrifuge
  (US$ 673.9 M) among the largest platforms [S6]. These platforms tokenize
  pools of loans whose rules live off chain. On Cardano, RWA work so far
  includes regulated fund tokens through Archax [S17] and tokenized physical
  assets such as Toto Finance [S18]. We found no protocol that puts the
  financial lease itself, with indexation and default rules, on chain.

## 2. What Canon is

A lease is **one UTxO** on Cardano that enforces its own schedule, arrears,
explicit and curable default, termination, the purchase option and its
deadline, the late fee and the prepayment window. Installments can be fixed or
**indexed** to an index published through contracts-library Settings (UVA,
CER, a CPI). The lessor's position is a **native token**: whoever holds it
collects the installments and exercises the lessor's rights. See
[`spec/canon.md`](../spec/canon.md).

The lifecycle Canon covers:

| Step | What happens | Status |
|---|---|---|
| **Originate** | Lessee and lessor both sign the terms; the lessor receives the lessor token; the SHA-256 of the signed agreement goes in the datum | Live on preprod |
| **Collect** | Anyone pays the next installment at today's index; arrears, late fee, default and cure are enforced by the validator | Live on preprod |
| **Trade** | The lessor position is listed and bought atomically: the buyer pays, receives the token and becomes the payout in one transaction; 1% fee to the treasury | Built: validator, off-chain, app tab and MCP tools ([`spec/market.md`](../spec/market.md)); first listing and sale on preprod (`2c65c66d…cb40`) |
| **Exit** | Purchase at the residual price, return, termination after default, or expiry of the option | Live on preprod |

## 3. Users

| User | Job to be done | What Canon gives them |
|---|---|---|
| **Lessors and leasing companies** (Argentine SME lessors, equipment dealers that finance their own sales) | Originate leases, keep their real value, recover capital before the last installment | Indexed leases that enforce themselves; a position they can sell in one transaction |
| **Lessees** (SMEs: farms, transport, small industry) | Use a tractor, truck or machine without buying it outright | Clear rules they can read before signing; a default only after the grace period, always curable; no default while the index is stale |
| **Investors** (funds, family offices, crypto-native credit buyers) | Buy short-duration, asset-backed cash flows with a known yield | A lessor token whose remaining flows and IRR are computed from the chain; an atomic purchase that also redirects the payout |
| **AI agents** (through the MCP server) | Read, compare and explain leases for a user | Read-only tools over preprod today (leases, schedule at today's index, IRR, and for the market: listings, quotes, risk flags, screening and a link to buy in the app) |

## 4. Revenue model

### 4.1 Live in the code: a 1% secondary-market fee

The `market` validator ([`spec/market.md`](../spec/market.md)) takes three
parameters at deployment: the Canon policy, a `treasury` address and
`fee_bps`. A **Buy** is accepted only if an output to the treasury carries at
least `fee = price × fee_bps / 10000` (rounded down), tagged with the
listing's own reference so that one output cannot pay for two listings. The
preprod deployment uses `fee_bps = 100`, that is **1% of the sale price**,
deducted from what the seller receives (the seller gets `price − fee`).

This fee is **enforced on chain**: a buyer cannot skip it, and nobody needs to
trust an operator to collect it.

Example (the illustrative tractor lease of the app's investor simulator: 24
monthly installments of US$ 1,950 left plus a US$ 6,000 purchase option, so
US$ 52,800 of remaining flows): a buyer pays US$ 42,000 for the lessor token,
a contractual IRR of about 23% a year (22.9% effective annual, 1.73% a
month, compounded) if every installment is paid on time.
The treasury receives US$ 420 and the seller US$ 41,580.

Comparable credit protocols also charge small, recurring percentages:
Maple charges service fees on outstanding principal and a management fee
deducted from interest [S11]; Goldfinch charges a 0.5% withdrawal fee to the
protocol [S12] and, historically, 10% of interest repaid [S13]; Centrifuge
voted on a 0.4% annual fee on outstanding capital in 2023 [S13] and its
protocol earned US$ 262,428 of revenue on US$ 2.65 million of fees over the
30 days before 12 December 2026 [S14]. A 1% one-off fee per trade is in the
same range and is simpler to explain.

### 4.2 Roadmap (not in the code)

| Stream | Idea | Basis |
|---|---|---|
| **Origination fee** | A fee in basis points on the financed amount, paid at origination, enforced by a future version of the validator or charged by the app | Roadmap. Today origination carries no fee |
| **SaaS / API for leasing companies** | Hosted origination, servicing dashboard, legal-hash workflow, bulk payments, accounting exports | Roadmap. The app and off-chain library are the starting point |
| **Index / oracle service** | Publishing UVA, CER or CPI through Settings, fed by an oracle network, for other Cardano protocols that need an inflation index | Roadmap. The publisher exists for the demo; an oracle feed (for example Orcfax) is the next step |
| **MCP premium analytics** | Portfolio valuation, arrears history, risk flags and alerts for funds and their agents | Roadmap. The free read-only MCP server is live on preprod |

## 5. Unit economics and scenarios

**All inputs below are assumptions**, chosen to be easy to check and change.
They are not forecasts, and no customer or pipeline stands behind them.

Formulas (per year):

```
Market fee revenue      = V × s × p × f
Origination revenue     = V × o                      (roadmap)
SaaS revenue            = N × m × 12                 (roadmap)
Total                   = sum of the three

V  face value of leases originated on Canon in the year (US$)
s  share of that face value whose lessor position is sold once on the market
p  sale price as a fraction of the position's face value
f  market fee = 1% (fee_bps = 100, the only rate set in code)
o  origination fee = 0.5% (assumption, roadmap)
N  leasing companies on a paid plan; m = US$ 500 a month (assumption, roadmap)
```

| Input | Conservative | Base | Upside |
|---|---|---|---|
| V, originated face value | US$ 2 M | US$ 10 M | US$ 50 M |
| V as % of the Argentine leasing portfolio (US$ 927 M [S2], a stock; V is a yearly flow), for scale only | 0.2% | 1.1% | 5.4% |
| s, share sold on the market | 20% | 40% | 60% |
| p, price / face | 0.90 | 0.90 | 0.90 |
| N, paying leasing companies | 3 | 10 | 25 |
| **Market fee (live)** = V·s·p·1% | US$ 3,600 | US$ 36,000 | US$ 270,000 |
| Origination fee (roadmap) = V·0.5% | US$ 10,000 | US$ 50,000 | US$ 250,000 |
| SaaS (roadmap) = N·500·12 | US$ 18,000 | US$ 60,000 | US$ 150,000 |
| **Total** | **US$ 31,600** | **US$ 146,000** | **US$ 670,000** |

Reading the table:

- p = 0.90 is a round assumption. The tractor example in 4.1 sells at
  42,000 / 52,800 ≈ 0.80 of its remaining flows, which would cut the market
  fee by about 12%.
- The **market fee alone** is small at low volume. It grows with the number of
  times a position changes hands (a position sold twice pays twice); the table
  counts one sale only.
- **Costs are low and mostly fixed.** Transaction fees are paid by the users
  who sign. The protocol has no servers on the payment path: the hosted MCP
  server and chain relay are conveniences. The main fixed costs are an
  external audit before mainnet, the index feed and a small team.
- **Break-even (assumption).** Take an operating cost of US$ 120,000 a year
  (assumption). The market fee alone covers it at US$ 12 M of secondary volume
  a year (120,000 / 1%). With the base scenario's mix, each dollar of
  originated face value earns 0.4 × 0.9 × 1% + 0.5% = 0.86 cents, and SaaS
  brings US$ 60,000, so break-even is at (120,000 − 60,000) / 0.0086 ≈
  US$ 7.0 M of originated face value. These illustrate the formula; they are
  not targets.

## 6. Go-to-market

1. **Argentina first, with indexed leases as the wedge.** Indexed credit in
   Argentina already uses UVA (for leases, subject to legal review),
   inflation stays high enough to matter (33.1% year on year in October 2026 [S16]), and the law already lets a lessor sell
   its receivables: "the lessor may always assign present or future credits
   for canon or for the price of the purchase option", including for
   securitisation (Ley 25.248, art. 19 [S7]; Civil and Commercial Code,
   art. 1247 [S8]). The first targets are small lessors and equipment dealers
   that finance their own sales, for whom a sellable position is new
   liquidity. SMEs already hold 49.2% of the Argentine portfolio [S2].
2. **Investors through a regulated wrapper.** Argentina's CNV opened a
   tokenization regime for securities in 2025 (RG 1060 for consultation,
   RG 1069/2025 in force as a one-year regulatory sandbox, extended to
   31 December 2027 and widened by RG 1150/2026 [S19]), which admits
   tokenized debt or participation certificates of public-offering financial
   trusts whose assets are mainly real-world assets, held through registered
   providers (PSAV) [S9][S10]. A trust holding lessor tokens is a natural fit
   for retail access; professional buyers can buy positions directly.
3. **Then Latin America.** The same indexed-lease design fits any economy
   with an official inflation unit. The regional SME gap (US$ 1.8 trillion
   [S4]) is the opportunity; each country needs its own legal review.
4. **Agents as a channel.** Funds increasingly use AI agents to screen credit.
   The MCP server lets an agent list positions, price them and explain the
   rules to its user before anyone signs.

## 7. Legal and regulatory notes (not legal advice)

- **The contract is off chain; the hash is on chain.** Each lease can carry
  the SHA-256 of the signed agreement in its datum, computed in the browser
  (the file is never uploaded). Canon enforces the payment rules; the courts
  enforce the agreement. Registration of the contract, which makes it
  opposable to third parties (Ley 25.248, art. 8 [S7]: in the registry of the
  goods, or the Registro de Créditos Prendarios for non-registrable movables) and delivery of the asset
  stay off chain.
- **Indexation needs legal review.** The amount and periodicity of each canon
  are set by agreement (Ley 25.248, art. 3 [S7]; CCyC art. 1229 [S8]), but
  Ley 23.928 (arts. 7 and 10) still restricts indexing prices, with sector
  exceptions such as UVA credit. Whether a given lease may be indexed, and to
  which index, is for counsel; a lease can also use a fixed schedule (an index
  that never moves). When it is indexed, Canon computes the amounts on chain
  from the published index, rounded up to the lovelace.
- **Assignment of receivables is allowed by law** (art. 19 / art. 1247 above).
  The formalities of the assignment and any notice to the lessee are for
  counsel and should be part of the signed agreement whose hash is on chain.
- **Public offering of positions** to the general public is a securities
  matter; the route above is the CNV tokenization regime [S10]. Transfer rules
  for regulated portfolios (CIP-113 programmable tokens) are on the roadmap.
- **The index publisher is trusted**, as any oracle is; this is declared in
  [`SECURITY.md`](../SECURITY.md) and bounded by the contract (no default while
  the index is stale, no zero index, timelocked changes).

## 8. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Smart-contract bug | 317 validator tests (214 Canon, 103 Market; over 100 attacks), 270 mutants with only 4 equivalent survivors, differential fuzzing of the lifecycle and the market against independent models, five independent reviews by AI agents (not an external audit), with findings R1–R7 and M1–M5 fixed and tested, M6–M7 accepted ([`SECURITY.md`](../SECURITY.md)); external audit before mainnet |
| Wrong or late index | Fail-safe rules on chain (payments keep working, defaults wait, recovery grace, no zero index); roadmap: oracle feed, multisig publisher, cap per change |
| Lessee credit risk | The investor view shows arrears; the market shows only live leases; risk flags in the MCP; pricing is the buyer's choice. Canon does not guarantee payment |
| Asset not returned | The deposit secures the return; `Expire` lets the lessor keep it after the option deadline; physical recovery is a legal process off chain |
| Legal enforceability | Agreement hash in the datum; assignment allowed by law [S7][S8]; local counsel per country |
| Currency risk for investors (ada) | The validator already accepts any native token as the lease currency, so leases can be paid in a stablecoin |
| Low liquidity in the market | Start with professional buyers and a small number of originators; the fee is only paid when a trade happens |
| Regulatory change | Keep the protocol neutral (no custody); offer retail access only through a regulated wrapper |

## 9. Roadmap to mainnet

What a Cardano Foundation ship-to-mainnet grant would fund, in order
(the amounts are a plan, not quotes):

1. **Focused external review** of `canon` and `market` as deployed, and fixes.
2. **Index from an oracle feed** (UVA from the official BCRA series through a
   Cardano oracle such as Orcfax), a multisig Settings administrator and a cap
   on each index change.
3. **Mainnet deployment** with originations switched on gradually through the
   Settings switch that already exists, the market with `fee_bps = 100` and a
   multisig treasury.
4. **Pilot** with one Argentine originator (target, none signed yet), using a
   stablecoin as the lease currency, and a lessor co-signing flow in the app.
5. **Legal template**: a model lease agreement whose hash goes on chain, with
   the assignment clause the market relies on.

## 10. Why Cardano

- **One lease, one UTxO.** A lease is a self-contained object with its own
  value and state; payments to different leases never contend, and the
  validator sees the whole transaction, so the atomic sale (pay, take the
  token, redirect the payout) is a single transaction.
- **Deterministic transactions.** A transaction's scripts and fee are known
  before it is signed; it either applies as built or does not apply. A lessee
  or a buyer sees exactly what will happen.
- **Native assets.** The lessor position is a ledger-native token: it moves to
  any wallet, vault or fund with no approvals and no token contract.
- **Low, predictable fees**, paid by the signer, which matters for monthly
  installments of a few hundred dollars.
- **The hackathon stack fits.** contracts-library Settings already gives a
  timelocked, typed index and an originations switch.

## Sources

- [S1] Solifi, *2026 Global Leasing Report* press release (23 March 2026): US$ 1.54 trillion of new leasing business in 2024 across 50 markets; North America, Europe and Asia 96%. https://www.solifi.com/news/solifi-releases-global-leasing-report-2026/
- [S2] Perfil, "Las pymes lideran la cartera de leasing que marcó un nuevo récord" (8 November 2026), citing Leasing Argentina: portfolio AR$ 1,406,661 M = US$ 927 M at September 2026; US$ 802 M in June; SMEs 49.2%. https://perfil.com/economia/las-pymes-lideran-la-cartera-de-leasing-que-marco-un-nuevo-record-aLSZN8U1wdDR
- [S3] IFC, *MSME Finance Gap in Emerging Markets and Developing Economies*: US$ 4 trillion gap. https://www.ifc.org/en/insights-reports/2026/msme-finance-gap-in-emerging-markets-and-developing-economies
- [S4] IDB (2023), *The Role of Capital Markets in Funding MSMEs in Latin America and the Caribbean*: gap of US$ 1.8 trillion, 35% of regional GDP. https://publications.iadb.org/publications/english/document/The-Role-of-Capital-Markets-in-Funding-MSMEs-in-Latin-America-and-the-Caribbean.pdf
- [S5] RWA.xyz dashboard (as of 13 December 2026): US$ 41.07 B of distributed and US$ 446.27 B of represented real-world assets on chain. https://app.rwa.xyz/
- [S6] RWA.xyz, tokenized credit (as of 12 December 2026): US$ 7.79 B distributed, US$ 44.78 B represented; Maple US$ 884.4 M, Centrifuge US$ 673.9 M. https://app.rwa.xyz/private-credit
- [S7] Ley 25.248 (Argentina), official text: arts. 1, 3, 8, 19. https://www.argentina.gob.ar/normativa/nacional/ley-25248-63283/texto
- [S8] Código Civil y Comercial de la Nación, arts. 1227, 1229, 1247 (reproduced by Law Insider; check against the official text). https://lawinsider.com/es/contracts/eLIrjIvF1It
- [S9] Argentina.gob.ar, "Nuevo régimen de tokenización" (CNV RG 1060, 10 April 2025). https://www.argentina.gob.ar/noticias/nuevo-regimen-de-tokenizacion
- [S10] Marval O'Farrell Mairal, "Nuevo régimen de tokenización de valores negociables" (CNV RG 1069/2025, 11 June 2025). https://www.marval.com/Publicacion/nuevo-regimen-de-tokenizacion-de-valores-negociables-17235?lang=es
- [S11] Maple documentation, Fees. https://docs.maple.finance/technical-resources/protocol-overview/fees
- [S12] Goldfinch documentation, FAQ (0.5% withdrawal fee). https://docs.goldfinch.finance/goldfinch/faq
- [S13] Wallfacer Labs, "Comparing Fees of Credit Protocols" (9 February 2023). https://wallfacerlabs.substack.com/p/comparing-fees-of-credit-protocols
- [S14] DefiLlama, Centrifuge Protocol fees and revenue (30 days to 12 December 2026). https://defillama.com/protocol/fees/centrifuge-protocol
- [S15] Dealroom, "PEAC Solutions closes record $735.3M equipment ABS deal" (2 December 2026). https://dealroom.co/news/177928-peac-solutions-closes-record-735-3m-equipment-abs-deal/
- [S16] Canal 26, INDEC CPI for October 2026: 2.2% monthly, 33.1% year on year (6 December 2026). https://www.canal26.com/economia/2026/12/06/tras-el-22-de-octubre-el-indec-se-prepara-para-difundir-la-inflacion-de-noviembre-que-estiman-los-analistas/
- [S17] Live Bitcoin News, "Cardano enters regulated RWA market with Archax integration" (March 2026). https://www.livebitcoinnews.com/cardano-enters-regulated-rwa-market-with-archax-integration
- [S18] Cardano Foundation, Toto Finance case study. https://cardanofoundation.org/case-studies/toto-finance
- [S19] CNV RG 1150/2026 (June 2026): tokenization sandbox extended to 31 December 2027 and opened to more instruments. https://www.argentina.gob.ar/normativa/nacional/norma-426586/texto ; summary: El Observador, "La CNV amplió el régimen de tokenización" (12 June 2026). https://www.elobservador.com/argentina/economia/la-cnv-amplio-el-regimen-tokenizacion-y-completo-el-bing-bang-regulatorio-n6047207
