# Read deployment defaults as data. Explicit environment variables take precedence.
config_file="$(dirname -- "${BASH_SOURCE[0]}")/../../../.env.deploy"
if [[ -f $config_file ]]; then
  while IFS='=' read -r key value || [[ -n $key ]]; do
    case "$key" in
      AWS_PROFILE|AWS_REGION|ADMIN_EMAIL|BUDGET_EMAIL|BUDGET_LIMIT_USD|MONGO_PARAMETER_NAME|SHIPHUB_DEPLOY_STATE|SHIPHUB_MAPPLS_ENABLED)
        [[ -v $key ]] || export "$key=${value%$'\r'}"
        ;;
    esac
  done < "$config_file"
fi
unset config_file key value
