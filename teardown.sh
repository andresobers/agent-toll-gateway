#!/usr/bin/env bash
# Tear down everything deploy.sh created: HTTP API, Lambda function, IAM role.
# Run this in AWS CloudShell:  chmod +x teardown.sh && ./teardown.sh
# Optional env overrides: AWS_REGION, FUNC_NAME, API_NAME, ROLE_NAME.
set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
FUNC_NAME="${FUNC_NAME:-agent-toll-gateway}"
API_NAME="${API_NAME:-agent-toll-gateway}"
ROLE_NAME="${ROLE_NAME:-agent-toll-gateway-exec}"

echo "==> Region: $REGION"

# 1. Delete the HTTP API (stops all traffic immediately)
API_ID=$(aws apigatewayv2 get-apis --region "$REGION" \
  --query "Items[?Name=='$API_NAME'].ApiId | [0]" --output text)
if [ "$API_ID" != "None" ] && [ -n "$API_ID" ]; then
  aws apigatewayv2 delete-api --api-id "$API_ID" --region "$REGION"
  echo "==> Deleted HTTP API $API_ID"
else
  echo "==> No HTTP API named $API_NAME found"
fi

# 2. Delete the Lambda function
if aws lambda get-function --function-name "$FUNC_NAME" --region "$REGION" >/dev/null 2>&1; then
  aws lambda delete-function --function-name "$FUNC_NAME" --region "$REGION"
  echo "==> Deleted Lambda function $FUNC_NAME"
else
  echo "==> No Lambda function named $FUNC_NAME found"
fi

# 3. Detach policy and delete the IAM role
if aws iam get-role --role-name "$ROLE_NAME" >/dev/null 2>&1; then
  aws iam detach-role-policy --role-name "$ROLE_NAME" \
    --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole 2>/dev/null || true
  aws iam delete-role --role-name "$ROLE_NAME"
  echo "==> Deleted IAM role $ROLE_NAME"
else
  echo "==> No IAM role named $ROLE_NAME found"
fi

echo "==> Teardown complete. Nothing left running."
