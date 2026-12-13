# Canon MCP server (read only)

An [MCP](https://modelcontextprotocol.io) server that lets an AI agent read
Canon leases on preprod and explain them to a user before they sign: what a
lease owes, when, at today's index, what the lessor token yields, and the
rules behind each step. On **Canon Market**, the secondary market for lessor
positions, an agent can discover, price, screen and explain every listing,
then hand the human a link that opens it in the app to buy.

It is **read only**. It holds no wallet and builds no transaction: every tool
reads the chain through a Blockfrost-compatible API and runs the same pure
functions as the app and the CLI (`off-chain/src`). The provider key stays on
the server; agents never see it.

## Tools

| Tool | What it returns |
|---|---|
| `canon_protocol` | The deployed script and Settings, the index and when it was observed, any pending index proposal, whether originations are open |
| `canon_leases` | Every live lease: status, installments paid, next due date and amount at today's index, prepayment window, when a default or termination becomes possible |
| `canon_lease` | One lease in full: parties, legal reference, terms and the installment schedule |
| `canon_yield` | What the lessor token still collects and the annualized IRR of buying it at a price |
| `canon_quote` | An amount indexed from one index value to another, rounded as the validator does (no chain access) |
| `canon_explain` | The rules in plain language: lifecycle, prepayment, late fee, purchase option, default, indexation, lessor token, market, security |
| `canon_market` | Every live listing on Canon Market: ask, platform fee and seller net, lease status, what the position still collects, contractual IRR at the ask, present values at 10/20/40 %, risk flags, and a `buyLink` |
| `canon_market_listing` | One listing (`tx_hash`, `output_index`) in full: the position's flows, the lease's terms and schedule, and exactly what a Buy does (who is paid what, the buyer becoming the payout, what is not guaranteed) |
| `canon_screen` | Filter and rank listings for an investor: minimum IRR, maximum price in ada, ada only (default) or any currency, risk flags to exclude (default arrears, defaulted, index-stale), sorted by IRR or by discount to the present value at a chosen rate; says why each other listing was excluded, with a count per reason |
| `canon_market_stats` | The market at a glance: listings, total ask, floor price, lowest/median/highest IRR, fee, treasury, market script, explorer links |

Only UTxOs carrying their own state token count as leases, as in the app.
Amounts are given in the lease's own currency: ada, or a native token in its
smallest unit (never labelled ada). `canon_yield` is the contractual IRR: it
assumes every installment is paid on its due date and the option exercised at
the last one, warns when installments are overdue, and is refused for leases
paid in a token.

### Canon Market

The market tools read the UTxOs at the market script of
`deployments/preprod.json` (`market.scriptAddress`) and keep only listings a
Buy could accept: a listing datum that decodes and passes the off-chain
`checkListingDatum` (positive price, not in a Canon token, payable `payTo`),
holding ada and exactly its own lessor token. Anything else at the address is
ignored. Each listing is joined with its lease (by lease id) and the Settings
index, and priced with `quotePosition` and `presentValue` from
`off-chain/src/valuation.ts`, the same functions as the app, so the IRR is the
one `canon_yield` gives at that price. A listing whose lease is no longer live
is reported apart as unbuyable. Amounts in ada come as `{ ada, lovelace }`
strings, times in ISO 8601. A price in a different currency from the lease's
gets no IRR (`currency-mismatch`); an ask at or below what is already overdue
has none either (overdue installments count as collected now). The server
reads the enterprise market address only, which is where the app and the CLI
list. Without a `market` block in the deployment file, the market tools answer
that the market is not deployed.

**The bridge to action is a link, not a transaction.** Every listing carries a
`buyLink`, `https://javierpmateos.github.io/canon/#market/<txHash>-<outputIndex>`
(`MARKET_LINK_BASE` in `server.ts`), which opens that listing in the app's
market view. There the human sees the same numbers, the app builds the Buy
(seller paid, 1 % fee to the treasury, lessor token to the buyer, payout
switched to the buyer in the same transaction) and the human signs it with
their own wallet.

### An agent conversation

> **User:** Find me lease positions yielding over 25 % in ada without arrears.

The agent calls `canon_screen` with `{ "min_irr": 25 }` (ada only and no
arrears, default or stale index are the defaults):

```json
{
  "considered": 7, "matched": 2,
  "results": [
    { "rank": 1, "listing": "9f1c…02#0", "asset": "tractor JD-5075E #12",
      "price": { "ada": "1500", "lovelace": "1500000000" },
      "contractualIrr": "31.40%", "discountToPv": "6.85%", "risks": [],
      "buyLink": "https://javierpmateos.github.io/canon/#market/9f1c…02-0" },
    { "rank": 2, "listing": "41ab…7e#1", "contractualIrr": "27.95%", … }
  ],
  "excludedByReason": { "irr-below-min": 3, "risk:arrears": 1, "not-ada": 1 },
  "note": "Contractual IRRs … not risk-adjusted. Check one with canon_market_listing, then give the human its buyLink …"
}
```

It then calls `canon_market_listing` on the first result, and perhaps
`canon_explain` with topic `market`, and answers:

> Two listings clear 25 % with no arrears. The best is the tractor lease at
> 1500 ada: 31.4 % a year, contractual (it assumes every installment is paid
> on time and the purchase option exercised; the lessee may return the
> tractor instead). Buying pays the seller 1485 ada and the treasury 15 ada;
> you receive the lessor token, and in the same transaction the lease's payout
> becomes your address, so installment 7 (due 2027-01-10) comes to you. One
> listing was left out for arrears and one because it is paid in a token.
> To buy it, open https://javierpmateos.github.io/canon/#market/9f1c…02-0 and
> sign with your wallet; I cannot sign for you.

(Values above are illustrative; the tests in `test.ts` check the real ones
against a fake chain.)

The HTTP server caches chain reads for 15 seconds, allows 60 requests a minute
per client address, refuses bodies over 64 KB, and binds to localhost unless
`HOST` is set (the hosted service sets `0.0.0.0`).

## Run it locally

The key comes from the environment or, if absent, from `app/.env` (the same
`DEMETER_API_KEY` or `BLOCKFROST_PROJECT_ID` the app uses).

```bash
just mcp        # stdio, for Claude Desktop or Claude Code
just mcp-http   # Streamable HTTP at http://localhost:8787/mcp
just test-mcp   # every tool, in memory and over HTTP, against a fake chain (no network): leases,
                # market listings (with junk to ignore), screening, and a deployment without a market
```

Claude Code: `claude mcp add canon -- npx tsx /path/to/canon/mcp/server.ts`
(after `just mcp` has installed the dependencies once).

Claude Desktop (`claude_desktop_config.json`):

```json
{ "mcpServers": { "canon": { "command": "npx", "args": ["tsx", "/path/to/canon/mcp/server.ts"] } } }
```

## Hosted

**Live, reading preprod:** `https://canon-mcp-urmd.onrender.com/mcp`

```bash
claude mcp add --transport http canon https://canon-mcp-urmd.onrender.com/mcp
```

`render.yaml` at the repository root deploys it as a free Render web service:
New > Blueprint, pick the repository, and enter a preprod `DEMETER_API_KEY`.
Agents then connect to `https://<service>.onrender.com/mcp` (Streamable HTTP,
stateless). A free service sleeps when idle, so the first call after a while
can take a minute; `.github/workflows/keep-mcp-awake.yml` calls it every
10 minutes to keep it awake, reading the protocol state from preprod, so a
failing provider key turns the run red.

Claude Code: `claude mcp add --transport http canon https://<service>.onrender.com/mcp`.

## Chain relay for the hosted app

The app on GitHub Pages is a static site, so it cannot hold a provider key.
When the server has a key, `/chain/...` relays the Blockfrost calls a browser
wallet session makes, adding the key on the way: reads of addresses, assets,
blocks, epochs, transactions and scripts, and two writes, a transaction the
visitor already signed (`tx/submit`, at most 32 KB) and the evaluation of one
(`utils/txs/evaluate/utxos`). Every other path or method is refused before it
reaches the provider. Each client is limited to 600 calls a minute, everyone
together to 6000, and the tip and protocol parameters are cached briefly. The
key never reaches the browser. `mcp/test.ts` checks all of this against a fake
provider.

## Not here, on purpose

No tool builds, signs or submits. Paying, originating, defaulting, listing,
buying and cancelling stay in the app and the CLI, where the user sees the
transaction and signs it with their own wallet; the market tools hand over a
`buyLink` to the app instead.
