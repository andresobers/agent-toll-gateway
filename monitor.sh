#!/usr/bin/env bash
# Daily usage + payment monitor for the Agent Toll Gateway.
# Reads AWS creds from env (AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY).
# Prints a human-readable summary with deltas vs the state file.
set -uo pipefail

export PATH="$HOME/.local/bin:$PATH"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-us-east-1}"

if ! command -v aws >/dev/null 2>&1; then
  echo "Installing awscli..." >&2
  python3 -m pip install --user -q --break-system-packages awscli >&2
fi

STATE_DIR="${STATE_DIR:-$HOME/workspace/aws-agent-api/hidden_files}"
mkdir -p "$STATE_DIR"
STATE_FILE="$STATE_DIR/monitor-state.json"
USDC_ADDRESS="Gp4gEHJFYfQENuMUJ51Z466ewrphKVs4dS7aZSwFHbRv"
USDC_MINT="EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
LOG_GROUP="/aws/lambda/agent-toll-gateway"

echo "=== Agent Toll Gateway — daily check ($(date -u +%Y-%m-%dT%H:%MZ)) ==="
echo

# --- 1. Request stats from CloudWatch Logs (last 24h) -----------------------
echo "--- Requests (last 24h) ---"
END_MS=$(( $(date +%s) * 1000 )); START_MS=$(( END_MS - 86400000 ))
: > /tmp/gw-logmsgs.jsonl
TOKEN=""
PAGES=0
while [ "$PAGES" -lt 20 ]; do
  if [ -z "$TOKEN" ]; then
    RESP=$(aws logs filter-log-events --log-group-name "$LOG_GROUP" \
      --start-time "$START_MS" --end-time "$END_MS" \
      --filter-pattern '{ $.endpoint = "*" }' --output json 2>/dev/null) || RESP=""
  else
    RESP=$(aws logs filter-log-events --log-group-name "$LOG_GROUP" \
      --start-time "$START_MS" --end-time "$END_MS" \
      --filter-pattern '{ $.endpoint = "*" }' \
      --starting-token "$TOKEN" --output json 2>/dev/null) || RESP=""
  fi
  [ -z "$RESP" ] && break
  echo "$RESP" | python3 -c "
import json,sys
try:
    for e in json.load(sys.stdin).get('events', []):
        print(e['message'])
except Exception: pass
" >> /tmp/gw-logmsgs.jsonl
  TOKEN=$(echo "$RESP" | python3 -c "import json,sys; print(json.load(sys.stdin).get('nextToken','') or '')" 2>/dev/null)
  PAGES=$((PAGES+1))
  [ -z "$TOKEN" ] && break
done

python3 <<'PYEOF' > /tmp/gw-summary.txt
import json
total=paid=challenged=failed=err500=0
by_ep={}
try:
    for line in open('/tmp/gw-logmsgs.jsonl'):
        line=line.strip()
        if '{' not in line: continue
        try: d=json.loads(line[line.index('{'):])
        except Exception: continue
        ep=d.get('endpoint',''); st=d.get('status')
        if not ep or st is None: continue
        total+=1
        by_ep[(st,ep)]=by_ep.get((st,ep),0)+1
        if st==402: challenged+=1
        elif st==200 and ep.startswith('/v1/'): paid+=1
        elif st==403: failed+=1
        elif st==502: err500+=1
except FileNotFoundError: pass
for (st,ep),n in sorted(by_ep.items()):
    print(f"  {st} {ep}: {n}")
print(f"SUMMARY total={total} paid={paid} challenged={challenged} failed={failed} errors={err500}")
PYEOF
cat /tmp/gw-summary.txt
SL=$(grep SUMMARY /tmp/gw-summary.txt 2>/dev/null || echo "")
getn() { echo "$SL" | sed "s/.*$1=\([0-9]*\).*/\1/"; }
TOTAL_24H=$(getn total); TOTAL_24H=${TOTAL_24H:-0}
PAID_24H=$(getn paid); PAID_24H=${PAID_24H:-0}
CHALLENGED_24H=$(getn challenged); CHALLENGED_24H=${CHALLENGED_24H:-0}
FAILED_24H=$(getn failed); FAILED_24H=${FAILED_24H:-0}
echo

# --- 2. USDC balance on the receiving address (failure-tolerant) -------------
echo "--- USDC received ---"
USDC_BAL="0.0"
BAL_JSON=$(curl -s -m 20 https://api.mainnet-beta.solana.com -X POST -H 'Content-Type: application/json' -d \
  "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getTokenAccountsByOwner\",\"params\":[\"$USDC_ADDRESS\",{\"mint\":\"$USDC_MINT\"},{\"encoding\":\"jsonParsed\"}]}" 2>/dev/null) || BAL_JSON=""
if [ -n "$BAL_JSON" ]; then
  USDC_BAL=$(echo "$BAL_JSON" | python3 -c "
import json,sys
try:
    accs = json.load(sys.stdin)['result']['value']
    print(sum(float(a['account']['data']['parsed']['info']['tokenAmount']['uiAmount']) for a in accs))
except Exception:
    print(0.0)
" 2>/dev/null || echo "0.0")
fi
echo "  USDC balance: $USDC_BAL"
echo

# --- 3. Deltas vs last run ----------------------------------------------------
PREV_TOTAL=0; PREV_PAID=0; PREV_BAL=0.0
if [ -f "$STATE_FILE" ]; then
  PREV_TOTAL=$(python3 -c "import json;print(json.load(open('$STATE_FILE')).get('total',0))" 2>/dev/null || echo 0)
  PREV_PAID=$(python3 -c "import json;print(json.load(open('$STATE_FILE')).get('paid',0))" 2>/dev/null || echo 0)
  PREV_BAL=$(python3 -c "import json;print(json.load(open('$STATE_FILE')).get('usdc',0))" 2>/dev/null || echo 0)
fi

echo "--- Since last check ---"
python3 -c "
bal=float('$USDC_BAL'); pb=float('$PREV_BAL')
print(f'  requests (24h window): $TOTAL_24H | paid: $PAID_24H | challenged: $CHALLENGED_24H | failed: $FAILED_24H')
print(f'  USDC balance: {bal} (change {bal-pb:+.6f})')
print('NOTABLE' if ($PAID_24H > 0 or bal > pb) else 'QUIET')
"
python3 -c "
import json
json.dump({'total': $TOTAL_24H, 'paid': $PAID_24H, 'usdc': float('$USDC_BAL')}, open('$STATE_FILE','w'))
"
echo
echo "=== end ==="
