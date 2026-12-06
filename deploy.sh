#!/usr/bin/env bash
# Deploy the Agent Toll Gateway: Lambda + API Gateway HTTP API.
# Run this in AWS CloudShell (already signed in, AWS CLI v2 preinstalled).
#   1. Upload this folder to CloudShell (Actions -> Upload file, or git clone).
#   2. chmod +x deploy.sh && ./deploy.sh
# Optional env overrides: AWS_REGION (default us-east-1), FUNC_NAME, API_NAME.
#   USDC_ADDRESS     — your Solana address receiving USDC (Phantom). THE live rail.
#   OPENNODE_API_KEY — Lightning lane is parked (no US-compatible self-serve
#                      provider); only set this if you get an OpenNode key later.
# Set as env vars before running, e.g.:
#   USDC_ADDRESS=Gp4g... ./deploy.sh
set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
FUNC_NAME="${FUNC_NAME:-agent-toll-gateway}"
API_NAME="${API_NAME:-agent-toll-gateway}"
ROLE_NAME="${ROLE_NAME:-agent-toll-gateway-exec}"

echo "==> Region: $REGION"

# --- 1. Lambda execution role ---------------------------------------------
if aws iam get-role --role-name "$ROLE_NAME" >/dev/null 2>&1; then
  echo "==> Role $ROLE_NAME already exists"
else
  echo "==> Creating execution role $ROLE_NAME"
  TRUST='{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
  aws iam create-role --role-name "$ROLE_NAME" \
    --assume-role-policy-document "$TRUST" --output text >/dev/null
  aws iam attach-role-policy --role-name "$ROLE_NAME" \
    --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
  echo "==> Waiting for role propagation..."
  sleep 10
fi
ROLE_ARN=$(aws iam get-role --role-name "$ROLE_NAME" --query 'Role.Arn' --output text)

# --- 2. Package ------------------------------------------------------------
WORKDIR=$(mktemp -d)
cp index.mjs package.json openapi.json "$WORKDIR/"
(cd "$WORKDIR" && zip -q -r function.zip index.mjs package.json openapi.json)

# --- 3. Lambda function (create or update) ---------------------------------
if aws lambda get-function --function-name "$FUNC_NAME" --region "$REGION" >/dev/null 2>&1; then
  echo "==> Updating function $FUNC_NAME"
  aws lambda update-function-code --function-name "$FUNC_NAME" \
    --zip-file "fileb://$WORKDIR/function.zip" --region "$REGION" \
    --output text >/dev/null
  aws lambda wait function-updated --function-name "$FUNC_NAME" --region "$REGION"
else
  echo "==> Creating function $FUNC_NAME"
  aws lambda create-function \
    --function-name "$FUNC_NAME" \
    --runtime nodejs22.x \
    --role "$ROLE_ARN" \
    --handler index.handler \
    --zip-file "fileb://$WORKDIR/function.zip" \
    --timeout 15 --memory-size 256 \
    --region "$REGION" --output text >/dev/null
fi

# --- 3b. Payment env vars --------------------------------------------------
ENV_VARS=""
[ -n "${OPENNODE_API_KEY:-}" ] && ENV_VARS="OPENNODE_API_KEY=$OPENNODE_API_KEY"
[ -n "${USDC_ADDRESS:-}" ] && ENV_VARS="${ENV_VARS:+,}USDC_ADDRESS=$USDC_ADDRESS"
if [ -n "$ENV_VARS" ]; then
  echo "==> Setting payment env vars on $FUNC_NAME"
  aws lambda update-function-configuration --function-name "$FUNC_NAME" \
    --region "$REGION" \
    --environment "Variables={$ENV_VARS}" \
    --output text >/dev/null
  aws lambda wait function-updated --function-name "$FUNC_NAME" --region "$REGION"
else
  echo "==> (no payment keys passed — set OPENNODE_API_KEY / USDC_ADDRESS in the Lambda console later)"
fi

# --- 4. HTTP API (create or reuse) -----------------------------------------
API_ID=$(aws apigatewayv2 get-apis --region "$REGION" \
  --query "Items[?Name=='$API_NAME'].ApiId | [0]" --output text)
if [ "$API_ID" = "None" ] || [ -z "$API_ID" ]; then
  echo "==> Creating HTTP API $API_NAME"
  API_ID=$(aws apigatewayv2 create-api --name "$API_NAME" --protocol-type HTTP \
    --cors-configuration 'AllowOrigins=["*"],AllowMethods=["*"],AllowHeaders=["*"]' \
    --query 'ApiId' --output text --region "$REGION")
else
  echo "==> Reusing HTTP API $API_ID"
fi

# --- 4b. $default stage (auto-deploy) ----------------------------------------
# create-api does not always leave a $default stage behind; without one the
# API answers {"message":"Not Found"} on every route.
STAGE=$(aws apigatewayv2 get-stages --api-id "$API_ID" --region "$REGION" \
  --query "Items[?StageName=='\$default'].StageName | [0]" --output text)
if [ "$STAGE" = "None" ] || [ -z "$STAGE" ]; then
  echo "==> Creating \$default stage"
  aws apigatewayv2 create-stage --api-id "$API_ID" --stage-name '$default' \
    --auto-deploy --region "$REGION" --output text >/dev/null
else
  echo "==> \$default stage already exists"
fi

# --- 5. Lambda proxy integration -------------------------------------------
FUNC_ARN=$(aws lambda get-function --function-name "$FUNC_NAME" \
  --query 'Configuration.FunctionArn' --output text --region "$REGION")
INT_ID=$(aws apigatewayv2 get-integrations --api-id "$API_ID" --region "$REGION" \
  --query "Items[?IntegrationUri=='$FUNC_ARN'].IntegrationId | [0]" --output text)
if [ "$INT_ID" = "None" ] || [ -z "$INT_ID" ]; then
  INT_ID=$(aws apigatewayv2 create-integration --api-id "$API_ID" \
    --integration-type AWS_PROXY --integration-uri "$FUNC_ARN" \
    --payload-format-version 2.0 --query 'IntegrationId' \
    --output text --region "$REGION")
fi

# --- 6. Routes --------------------------------------------------------------
for R in "GET /v1/scrape" "GET /v1/market-data" "GET /v1/sports" "GET /openapi.json" "GET /.well-known/ai-plugin.json" "GET /health"; do
  EXISTS=$(aws apigatewayv2 get-routes --api-id "$API_ID" --region "$REGION" \
    --query "Items[?RouteKey=='$R'].RouteId | [0]" --output text)
  if [ "$EXISTS" = "None" ] || [ -z "$EXISTS" ]; then
    aws apigatewayv2 create-route --api-id "$API_ID" --route-key "$R" \
      --target "integrations/$INT_ID" --output text --region "$REGION" >/dev/null
    echo "==> Route created: $R"
  fi
done

# --- 7. Let API Gateway invoke the function ---------------------------------
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
STMT_ID="apigw-invoke-$(echo "$API_ID" | cut -c1-8)"
aws lambda add-permission --function-name "$FUNC_NAME" --statement-id "$STMT_ID" \
  --action lambda:InvokeFunction --principal apigateway.amazonaws.com \
  --source-arn "arn:aws:execute-api:$REGION:$ACCOUNT_ID:$API_ID/*/*/*" \
  --region "$REGION" >/dev/null 2>&1 || true

# --- 8. Done ----------------------------------------------------------------
ENDPOINT=$(aws apigatewayv2 get-apis --region "$REGION" \
  --query "Items[?ApiId=='$API_ID'].ApiEndpoint | [0]" --output text)
echo ""
echo "==================================================="
echo " DEPLOYED"
echo " Base URL: $ENDPOINT"
echo ""
echo " Try:      curl $ENDPOINT/health"
echo " 402 demo: curl -i \"$ENDPOINT/v1/scrape?url=https://example.com\""
echo " Schema:   $ENDPOINT/openapi.json"
echo "==================================================="

rm -rf "$WORKDIR"
