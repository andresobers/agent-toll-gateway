# Agent Toll Gateway

A pay-per-call API on serverless AWS. Clients pay a micro-fee in USDC (Solana)
before the API serves them — **the payment itself is the auth token**. No user
database, no API keys, no sessions.

Built and deployed by Andre Sobers, Nov 2026.

**Live:** `https://jf2wcw0tvb.execute-api.us-east-1.amazonaws.com`

## Try it

```bash
# Free health check — shows which payment rails are live
curl https://jf2wcw0tvb.execute-api.us-east-1.amazonaws.com/health

# A paid endpoint without payment returns 402 with a Solana Pay URL
curl -i "https://jf2wcw0tvb.execute-api.us-east-1.amazonaws.com/v1/scrape?url=https://example.com"

# Pay the toll from any Solana wallet, then retry with the tx signature:
curl "https://jf2wcw0tvb.execute-api.us-east-1.amazonaws.com/v1/scrape?url=https://example.com" \
  -H "Authorization: Bearer USDC-[txSignature]:[reference]"

# Machine-readable schema
curl https://jf2wcw0tvb.execute-api.us-east-1.amazonaws.com/openapi.json
```

## Endpoints

| Endpoint | Price | Auth |
|---|---|---|
| `/health`, `/openapi.json` | free | none |
| `/v1/scrape?url=` | $0.003 | paid |
| `/v1/market-data?symbol=` / `?coin=` | $0.005 | paid |
| `/v1/sports?league=` | $0.005 | paid |

## How it works

1. Call any paid endpoint without credentials → `402 Payment Required` with
   the price and a Solana Pay URL (fresh one-time reference key).
2. Pay from any Solana wallet (~$0.003–0.005 per call). Payments go to the
   project's USDC address:
   `Gp4gEHJFYfQENuMUJ51Z466ewrphKVs4dS7aZSwFHbRv`
   (a public payment destination — it can only receive, never spend).
3. Retry with `Authorization: Bearer USDC-[txSignature]:[reference]`.
4. The Lambda verifies the transaction on-chain (finalized commitment,
   reference key bound to the challenge, USDC amount covers the toll) and
   serves the request.

The one-time reference key binds each payment to its challenge, so a tx
signature can't be replayed against a different request. The Lambda holds no
private keys — verification is read-only RPC against a public Solana node.

## Stack

- **AWS:** API Gateway (HTTP API) → Lambda (Node.js 22, ESM), us-east-1
- **Payments:** Solana Pay + public RPC verification (Lightning/L402 code
  path parked — no US-compatible self-serve provider)
- **Data engines:** web scrape, stock/crypto market data, sports scores
- **Ops:** structured JSON logs → CloudWatch; daily usage monitor cron
  (`monitor.sh`)
- **Dependencies:** zero npm packages — stdlib only

## Deploy your own

Prerequisites: an AWS account and the AWS CLI (the script is written for
[AWS CloudShell](https://console.aws.amazon.com/cloudshell), which has the
CLI preinstalled).

```bash
git clone https://github.com/andresobers/agent-toll-gateway.git
cd agent-toll-gateway
chmod +x deploy.sh
USDC_ADDRESS=<your Solana address> ./deploy.sh
```

`deploy.sh` is idempotent — re-running it updates the function and API in
place. It creates the Lambda execution role, packages and uploads the
function, creates the HTTP API with `$default` stage, wires the routes, and
prints the base URL. To tear everything down: `./teardown.sh`.

### Environment variables (Lambda)

| Variable | Required | What it does |
|---|---|---|
| `USDC_ADDRESS` | yes (live rail) | Solana address receiving USDC tolls |
| `SOLANA_RPC` | no | RPC endpoint (default: `https://api.mainnet-beta.solana.com`) |
| `ODDS_API_KEY` | no | the-odds-api.com key — adds moneyline odds to `/v1/sports` |
| `OPENNODE_API_KEY` | no | Lights up the parked Lightning/L402 lane |
| `PRICING_JSON` | no | Override per-endpoint prices, e.g. `{"\/v1\/scrape": 0.001}` |

## Security

- On-chain payment verification — Lambda holds no private keys
- Anti-replay: one-time reference key binds each payment to its challenge
- SSRF guards on the scrape engine (allowlisted protocols, blocked hosts)
- Authorized self-pentest from a Kali EC2 box: 4,750 fuzzed requests, no
  hidden routes
- Full writeup: [`docs/architecture.md`](docs/architecture.md) ·
  [`docs/threat-model.md`](docs/threat-model.md) ·
  [`docs/observability.md`](docs/observability.md)

## Status

- USDC toll gating verified on all three paid endpoints (402 challenge,
  invalid-token 403).
- Paid-lane end-to-end test with a real USDC payment is still outstanding.
- Traffic so far is the owner's own testing — no paid calls from anyone else
  yet.
