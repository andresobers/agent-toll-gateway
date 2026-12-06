# Agent Toll Gateway — Architecture

A pay-per-call API on AWS: API Gateway (HTTP API) + a single Lambda function
(Node.js 22, ESM, zero npm dependencies — only `node:crypto`, `node:fs`,
`node:url`, `node:path`). Deployed to us-east-1 via `deploy.sh` (idempotent;
re-running updates in place).

Live base: `https://jf2wcw0tvb.execute-api.us-east-1.amazonaws.com`

## Request flow

```
Client → API Gateway (HTTP API) → Lambda (index.mjs, one handler)
          │                              │
          │                              ├── /health, /openapi.json,
          │                              │   /.well-known/ai-plugin.json → FREE
          │                              │
          │                              ├── no Authorization header
          │                              │       → 402 challenge (payment options)
          │                              │
          │                              ├── valid payment token
          │                              │       → data engine → 200
          │                              │
          │                              └── invalid/missing token → 400/403
```

## Toll model

- Pricing (USD/call, overridable via `PRICING_JSON` env): `/v1/scrape` $0.003,
  `/v1/market-data` $0.005, `/v1/sports` $0.005. Unlisted paths default to $0.002.
- Two-step flow: first call has no token → `402 Payment Required` with the
  price and both payment-rail options. Client pays, then retries with the
  token in `Authorization`.

## Payment rails (stateless, no database)

**USDC lane (live).** The 402 serves a Solana Pay URL to `USDC_ADDRESS` with
a fresh 32-byte random reference key. Client pays from any Solana wallet,
then retries with `Authorization: Bearer USDC-[txSignature]:[reference]`.
Lambda verifies on-chain via public Solana RPC (`getTransaction`,
`commitment=finalized`): transaction valid, reference key present in the
transaction's account keys (binds the payment to this challenge — anti-replay),
and a USDC transfer (mint `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`,
6 decimals) to the receiving address covering the toll. No private keys ever
touch the Lambda — verification is read-only RPC.

**Lightning/L402 lane (parked).** No US-compatible self-serve provider found
(Alby needs your own node, Blink blocks US persons, ZBD invite-only,
OpenNode businesses-only). The code path works if `OPENNODE_API_KEY` is set:
server mints an OpenNode charge, client pays, then presents
`L402 [macaroon]:[preimage]`; Lambda checks the charge status with OpenNode.

## Data engines (what the toll buys)

- `/v1/scrape?url=` — fetches a URL, strips scripts/styles, returns
  title/meta description/text (10s timeout, 600KB response cap, 50K text cap).
  SSRF guard: http/https only, plus a hostname blocklist (localhost,
  `*.localhost`, 169.254.169.254, 127.0.0.0/8, ::1).
- `/v1/market-data?symbol=AAPL` or `?coin=bitcoin` — Yahoo Finance chart API
  (no key) for stocks; CoinGecko for crypto.
- `/v1/sports?league=nfl|nba|mlb|nhl` — ESPN scoreboard; merges moneyline odds
  from the-odds-api when `ODDS_API_KEY` is set.

## Observability

One structured JSON log line per request
(`{t, endpoint, status, lane, rail, cost_usd}`) → CloudWatch Logs. A daily
cron (~09:44 ET, `monitor.sh`) counts attempts, paid calls, and failures and
scans the Solana address for incoming USDC — reports only on notable activity,
stays silent on quiet days.

## How to talk about this in an interview

> "I built a pay-per-call API gateway on serverless AWS. The interesting part
> is the auth design: there's no user database — the payment itself is the
> token. A client gets a 402 challenge with a one-time reference key, pays in
> USDC over Solana, and we verify the transaction on-chain with finalized
> commitment before serving. The reference key binds the payment to the
> challenge so a signature can't be replayed against a different request, and
> the Lambda holds no secrets — verification is read-only RPC against a public
> node. I also ran an authorized self-pentest of it from a Kali box on EC2 —
> fuzzed ~4,750 requests, found no hidden routes — and documented the threat
> model in the repo."
