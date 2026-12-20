#!/bin/sh
set -eu

# Copy the bind-mounted key into the container with PostgreSQL's required ownership and mode.
install -d -m 0700 -o postgres -g postgres /run/shiphub-postgres
install -m 0600 -o postgres -g postgres /run/shiphub-postgres-source/server.key /run/shiphub-postgres/server.key
install -m 0644 -o postgres -g postgres /run/shiphub-postgres-source/server.crt /run/shiphub-postgres/server.crt
exec docker-entrypoint.sh postgres \
  -c ssl=on \
  -c ssl_cert_file=/run/shiphub-postgres/server.crt \
  -c ssl_key_file=/run/shiphub-postgres/server.key
