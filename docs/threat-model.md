# Agent Toll Gateway — Threat Model

STRIDE-lite for the pay-per-call API (API Gateway HTTP API → single Lambda,
`index.mjs`, no DB, USDC-via-Solana live, Lightning parked). Status notes are
accurate as of 2026-11-02.

## Trust boundaries

1. **Public internet → API Gateway.** Unauthenticated clients can reach
   `/health` and discovery endpoints free; everything else requires payment.
2. **Lambda → Solana RPC.** Read-only; the Lambda holds no private keys and
   signs nothing.
3. **Lambda → upstream data APIs** (Yahoo, CoinGecko, ESPN, the-odds-api,
   arbitrary scrape targets). Unauthenticated, trusted only as data sources.
4. **Payer wallets.** Client-controlled; treated as hostile input.

## Threats, by category

### Spoofing — fake payment claims
- *Mitigated:* a token is only accepted after on-chain verification:
  `getTransaction` at `finalized` commitment, `tx.meta.err == null`, USDC
  mint match, and credited amount ≥ the toll for **the endpoint being called**.
  The L402 path (parked) checks charge status server-side with OpenNode.
- *Residual:* relies on the public RPC endpoint's honesty — a compromised RPC
  could lie about a transaction. Accepted risk at this scale; a self-hosted or
  paid RPC endpoint removes it.

### Tampering — token modification
- *Mitigated:* tokens are verified against chain state, not trusted on their
  face. A tampered signature/reference fails lookup or amount checks → 403.

### Repudiation — "I didn't make that call"
- *Mitigated:* every request emits one structured log line to CloudWatch Logs
  (`endpoint`, `status`, `lane`, `rail`, `cost_usd`); the paid tx signature is
  on-chain forever. Billing disputes are answerable from two sources.

### Information disclosure
- *Handled:* only the receiving address (`USDC_ADDRESS`) is public — by
  design, it's a payment destination. No secrets in the Lambda environment
  beyond an optional odds-API key. Error messages are capped (300 chars) and
  leak no stack details.
- *Intentional:* `Access-Control-Allow-Origin: *` — agent clients come from
  anywhere; there are no cookies or sessions to protect.

### Denial of service / cost runaway
- *Partially mitigated:* per-request unit cost is tiny (Lambda + HTTP API);
  upstream fetches have 10s timeouts and 600KB caps. **No per-client rate
  limiting is implemented in the handler** — API Gateway default throttling is
  the only guard. A DynamoDB daily counter with a 403 past a quota is the
  documented next step (HTTP APIs have no usage plans).
- *Residual:* a flood of 402 challenges still costs invocations. Low risk at
  this traffic level; the daily monitor would surface it.

### Elevation of privilege / SSRF — `/v1/scrape`
- *Mitigated:* protocol allowlist (`http`/`https` only); hostname blocklist
  (localhost, `*.localhost`, 169.254.169.254, 127.0.0.0/8, ::1).
- *Known gap (honest):* the blocklist matches on the **hostname string**, not
  the resolved IP. Decimal/octal/hex IP encodings or DNS rebinding could
  bypass it and reach instance metadata or internal services. The paid-lane
  SSRF battery from the authorized self-pentest is still inconclusive (needs a
  real $0.003 USDC payment to exercise the paid lane). Fix before claiming
  SSRF-proof: resolve the hostname and validate the IP against
  RFC 1918 / link-local / metadata ranges before fetching.

### Supply chain
- *Mitigated:* zero npm dependencies — stdlib only. Nothing to typosquat.

## Self-pentest results (authorized — own API, own AWS account)

- Kali box on EC2 (us-east-1), Nov 1–2: recon (nmap, TLS), wfuzz route
  fuzzing — **4,750 requests, all 404/403, no hidden routes found**.
- Paid-lane battery (SSRF payloads, BOLA, replay): **inconclusive** —
  placeholder token only; needs one real $0.003 USDC payment from the owner's
  Phantom wallet to run the paid lane for real.
- Cleanup: terminate the Kali instance + `kali-pentest-sg` security group when
  the pentest and the LinkedIn post are done. (RDP 3389 was temp-open to
  0.0.0.0/0 during the test — close it with the SG.)

## What I'd harden next (interview-ready answer)

1. Resolve-and-validate the scrape target's IP before fetching (the SSRF gap).
2. DynamoDB daily spend counter → 403 past quota (budget guardrail).
3. Optional: signed receipts (HMAC) so clients can prove payment without
   re-presenting a tx signature.
