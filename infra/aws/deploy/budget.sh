#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/lab-env.sh"

name=${SHIPHUB_BUDGET_NAME:-shiphub-budget-monthly}
recipient=${BUDGET_EMAIL:?Set BUDGET_EMAIL to the approved recipient}
limit=${BUDGET_LIMIT_USD:-5}
notification='{"NotificationType":"ACTUAL","ComparisonOperator":"GREATER_THAN","Threshold":80,"ThresholdType":"PERCENTAGE"}'
[[ $recipient =~ ^[^[:space:]@]+@[^[:space:]@]+$ && $limit =~ ^[0-9]+([.][0-9]{1,2})?$ ]] || exit 2
export AWS_PAGER=""
account=$(aws sts get-caller-identity --query Account --output text)
budget() { aws budgets "$@" --region us-east-1 --account-id "$account" --output json; }

# Keep an existing alert when no explicit Budget name was selected.
if ! description=$(budget describe-budget --budget-name "$name" 2>&1); then
  if [[ $description != *NotFoundException* ]]; then
    printf '%s\n' "$description" >&2
    exit 1
  fi
  if [[ -z ${SHIPHUB_BUDGET_NAME:-} ]]; then
    legacy_name=shiphub-day41-monthly
    if legacy_description=$(budget describe-budget --budget-name "$legacy_name" 2>&1); then
      name=$legacy_name
      description=$legacy_description
    elif [[ $legacy_description != *NotFoundException* ]]; then
      printf '%s\n' "$legacy_description" >&2
      exit 1
    fi
  fi
fi

if [[ $description == *NotFoundException* ]]; then
  if [[ ${1:-} == create ]]; then
    budget create-budget --budget "$(jq -cn --arg name "$name" --arg limit "$limit" '
      {BudgetName:$name,BudgetLimit:{Amount:$limit,Unit:"USD"},TimeUnit:"MONTHLY",BudgetType:"COST"}'
    )" --notifications-with-subscribers "$(jq -cn --arg email "$recipient" --argjson rule "$notification" '
      [{Notification:$rule,Subscribers:[{SubscriptionType:"EMAIL",Address:$email}]}]'
    )" >/dev/null
    description=$(budget describe-budget --budget-name "$name")
  else
    printf '%s\n' "$description" >&2
    exit 1
  fi
fi

jq -e --argjson limit "$limit" '
  .Budget | select(.BudgetType == "COST" and .TimeUnit == "MONTHLY"
      and .BudgetLimit.Unit == "USD" and (.BudgetLimit.Amount | tonumber) == $limit)
    | {BudgetName, BudgetLimit, TimeUnit}' <<< "$description"
budget describe-subscribers-for-notification --budget-name "$name" --notification "$notification" |
  jq -e --arg email "$recipient" 'any(.Subscribers[]; .SubscriptionType == "EMAIL" and .Address == $email)' >/dev/null
echo 'Verified actual-cost email alert at 80%.'
