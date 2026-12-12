# Canon MCP server (read only)

An [MCP](https://modelcontextprotocol.io) server that lets an AI agent read
Canon leases on preprod and explain them to a user before they sign: what a
lease owes, when, at today's index, what the lessor token yields, and the
rules behind each step.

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
| `canon_explain` | The rules in plain language: lifecycle, prepayment, default, indexation, lessor token, security |

Only UTxOs carrying their own state token count as leases, as in the app.
Amounts are given in the lease's own currency: ada, or a native token in its
smallest unit (never labelled ada). `canon_yield` is the contractual IRR: it
assumes every installment is paid on its due date and the option exercised at
the last one, warns when installments are overdue, and is refused for leases
paid in a token.

The HTTP server caches chain reads for 15 seconds, allows 60 requests a minute
per client address, refuses bodies over 64 KB, and binds to localhost unless
`HOST` is set (the hosted service sets `0.0.0.0`).

## Run it locally

The key comes from the environment or, if absent, from `app/.env` (the same
`DEMETER_API_KEY` or `BLOCKFROST_PROJECT_ID` the app uses).

```bash
just mcp        # stdio, for Claude Desktop or Claude Code
just mcp-http   # Streamable HTTP at http://localhost:8787/mcp
just test-mcp   # every tool, in memory and over HTTP, against a fake chain (no network)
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

No tool signs or submits. Paying, originating or defaulting stays in the app
and the CLI, where the user sees the transaction and signs it with their own
wallet.
