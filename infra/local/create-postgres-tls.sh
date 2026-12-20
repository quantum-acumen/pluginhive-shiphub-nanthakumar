#!/usr/bin/env bash
set -euo pipefail
umask 077

cd "$(dirname "$0")/../.."
destination=secrets/compose-postgres-tls
if [[ -d "$destination" ]]; then
  for service in postgres tracking-postgres; do
    test -s "$destination/$service/server.key"
    openssl verify -CAfile "$destination/ca.crt" -verify_hostname "$service" "$destination/$service/server.crt"
  done
  exit
fi

mkdir -p secrets
staging=$(mktemp -d secrets/.compose-postgres-tls.XXXXXX)
trap 'rm -rf -- "$staging"' EXIT

openssl req -x509 -newkey rsa:3072 -noenc -sha256 -days 365 \
  -subj '/CN=ShipHub local PostgreSQL CA' \
  -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$staging/ca.key" -out "$staging/ca.crt" 2> /dev/null

for service in postgres tracking-postgres; do
  mkdir "$staging/$service"
  openssl req -new -newkey rsa:2048 -noenc -subj "/CN=$service" \
    -keyout "$staging/$service/server.key" -out "$staging/$service.csr" 2> /dev/null
  cat > "$staging/$service.ext" <<CONFIG
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:$service
CONFIG
  openssl x509 -req -in "$staging/$service.csr" -days 365 -sha256 \
    -CA "$staging/ca.crt" -CAkey "$staging/ca.key" \
    -CAcreateserial -extfile "$staging/$service.ext" -out "$staging/$service/server.crt"
  openssl verify -CAfile "$staging/ca.crt" -verify_hostname "$service" "$staging/$service/server.crt"
done

# Only the CA certificate and each service's own key pair are mounted in Compose.
chmod 0444 "$staging/ca.crt"
mv -T -- "$staging" "$destination"
