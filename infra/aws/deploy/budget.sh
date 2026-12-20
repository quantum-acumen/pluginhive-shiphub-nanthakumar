#!/usr/bin/env bash
set -euo pipefail

name=shiphub-day41-monthly
recipient=${BUDGET_EMAIL:?Set BUDGET_EMAIL to the approved recipient}
limit=${BUDGET_LIMIT_USD:-5}
notification='{"NotificationType":"ACTUAL","ComparisonOperator":"GREATER_THAN","Threshold":80,"ThresholdType":"PERCENTAGE"}'
[[ $recipient =~ ^[^[:space:]@]+@[^[:space:]@]+$ && $limit =~ ^[0-9]+([.][0-9]{1,2})?$ ]] || exit 2
export AWS_PAGER=""
account=$(aws sts get-caller-identity --query Account --output text)
budget() { aws budgets "$@" --region us-east-1 --account-id "$account" --output json; }

if [[ ${1:-} == create ]]; then
  if ! budget describe-budget --budget-name "$name" >/dev/null 2>&1; then
    budget create-budget --budget "$(jq -cn --arg name "$name" --arg limit "$limit" '
      {BudgetName:$name,BudgetLimit:{Amount:$limit,Unit:"USD"},TimeUnit:"MONTHLY",BudgetType:"COST"}'
    )" --notifications-with-subscribers "$(jq -cn --arg email "$recipient" --argjson rule "$notification" '
      [{Notification:$rule,Subscribers:[{SubscriptionType:"EMAIL",Address:$email}]}]'
    )" >/dev/null
  fi
fi

budget describe-budget --budget-name "$name" | jq -e --argjson limit "$limit" '
  .Budget | select(.BudgetType == "COST" and .TimeUnit == "MONTHLY"
      and .BudgetLimit.Unit == "USD" and (.BudgetLimit.Amount | tonumber) == $limit)
    | {BudgetName, BudgetLimit, TimeUnit}'
budget describe-subscribers-for-notification --budget-name "$name" --notification "$notification" |
  jq -e --arg email "$recipient" 'any(.Subscribers[]; .SubscriptionType == "EMAIL" and .Address == $email)' >/dev/null
echo 'Verified actual-cost email alert at 80%.'
