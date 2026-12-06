# Agent Toll Gateway — Observability plan

**Status: plan, not applied infra.** Nothing in this doc has been created in
AWS yet. The only monitoring running today is the daily `monitor.sh` cron,
which counts requests from CloudWatch Logs and checks the USDC balance.

## What exists today

- One structured JSON log line per request → CloudWatch Logs
  (`/aws/lambda/agent-toll-gateway`):
  `{t, endpoint, status, lane, rail, cost_usd}`
- Daily cron (~09:44 ET) tallies total / paid / challenged / failed requests
  and the USDC balance, and reports only on notable activity.

## Alarms worth adding (CloudWatch)

All alarms on the `agent-toll-gateway` Lambda and its HTTP API, us-east-1.
Route notifications to an SNS topic (email) — do not page anyone; this is a
side project, not prod on-call.

| Alarm | Metric / filter | Threshold | Why it matters |
|---|---|---|---|
| Lambda errors | `AWS/Lambda`, `Errors`, function `agent-toll-gateway` | ≥ 1 in 5 min | Handler crashes — nothing serves while this fires |
| Lambda throttles | `AWS/Lambda`, `Throttles` | ≥ 1 in 5 min | Concurrency pressure; upstream of user-visible 429s |
| API 5xx rate | `AWS/ApiGatewayV2`, `5xx`, ApiId of the gateway | ≥ 5% of requests over 10 min | Backend failures surfacing to clients |
| API 4xx spike | `AWS/ApiGatewayV2`, `4xx` | > 100 in 10 min | 402s are *normal* here (unpaid first calls), so alarm on volume, not presence — a sudden 4xx flood is abuse or a broken client |
| Paid-lane 403 rate | Log filter: `status=403, lane=paid` | > 20 in 1 hour | Replay/fake-payment attempts — the threat model's spoofing category |
| Latency p95 | `AWS/ApiGatewayV2`, `IntegrationLatency`, p95 | > 5 s for 15 min | Upstream data engines (Yahoo/ESPN) slowing down; the Lambda timeout is 15 s |
| Daily cost guardrail | `AWS/Billing`, `EstimatedCharges`, USD | > $5 in a day | This stack should cost pennies; anything above that is runaway traffic |

## Dashboard worth adding (CloudWatch, one page)

- Requests by endpoint and status (stacked, from the structured log lines)
- 402 challenges vs paid 200s — the funnel that shows whether anyone is
  actually paying
- Lambda duration (p50/p95) and concurrent executions
- 4xx / 5xx counts
- USDC balance (from `monitor.sh` output — not a CloudWatch metric; a
  daily note on the dashboard is enough at this scale)

## Metric filters to create (from the existing log lines)

The handler already logs everything needed — no code change required:

- `{ $.status = 402 }` → `TollChallenges`
- `{ $.status = 200 && $.lane = "paid" }` → `PaidCalls`
- `{ $.status = 403 }` → `RejectedPayments`
- `{ $.status = 502 }` → `DataEngineFailures`

## Deliberately not doing (yet)

- **X-Ray tracing** — one Lambda, no downstream services worth tracing.
- **Per-client rate limiting** — needs the DynamoDB quota counter from the
  threat model first; the alarms above surface abuse in the meantime.
- **PagerDuty / on-call rotation** — email via SNS is proportionate for a
  personal project.
