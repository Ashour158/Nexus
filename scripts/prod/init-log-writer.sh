#!/usr/bin/env bash
# Provision the single-node Compose log sink. Run as root on the Docker host.
# Only the OpenSearch container uses the admin credential. The collector
# receives a separate index writer and a public CA certificate.
set +x
set -euo pipefail
umask 077
os=${1:-nexus-opensearch-1}
root=/etc/nexus/log-shipper
test "$(id -u)" = 0
install -d -m 0700 "$root" "$root/ca"
tls_name=${NEXUS_LOG_TLS_NAME:-node-0.example.com}
[[ "$tls_name" =~ ^[a-zA-Z0-9.-]+$ ]]
docker exec "$os" cat config/root-ca.pem > "$root/ca/root-ca.pem.tmp"
openssl x509 -in "$root/ca/root-ca.pem.tmp" -noout -checkend 86400
docker exec "$os" cat config/esnode.pem | openssl verify -CAfile "$root/ca/root-ca.pem.tmp" -verify_hostname "$tls_name"
mv "$root/ca/root-ca.pem.tmp" "$root/ca/root-ca.pem"
if [[ -s "$root/writer.env" ]]; then
  writer=$(sed -n 's/^NEXUS_LOG_WRITER_PASSWORD=//p' "$root/writer.env")
  [[ "$writer" =~ ^Nx9![a-f0-9]{48}$ ]]
else
  writer="Nx9!$(openssl rand -hex 24)"
fi
# Never pass a password in a command argument or print a response body.
put() {
  docker exec -i "$os" bash -ec '
    curl -sfS --cacert config/root-ca.pem --config <(printf "user = \"admin:%s\"\n" "$OPENSEARCH_INITIAL_ADMIN_PASSWORD") \
      -H "Content-Type: application/json" -X PUT --data-binary @- "https://localhost:9200/_plugins/_security/api/$1" -o /dev/null
  ' bash "$1"
}
put roles/nexus_fluent_writer <<'JSON'
{"cluster_permissions":["indices:data/write/bulk"],"index_permissions":[{"index_patterns":["nexus-logs"],"allowed_actions":["create_index","index","indices:data/write/bulk*"]}]}
JSON
put internalusers/nexus_fluent_writer <<JSON
{"password":"$writer"}
JSON
put rolesmapping/nexus_fluent_writer <<'JSON'
{"users":["nexus_fluent_writer"]}
JSON
printf 'NEXUS_LOG_TLS_NAME=%s\nNEXUS_LOG_WRITER_PASSWORD=%s\n' "$tls_name" "$writer" > "$root/writer.env.tmp"
mv "$root/writer.env.tmp" "$root/writer.env"
echo "Log writer ready. Set NEXUS_LOG_PROFILE=prod in the Compose dotenv before starting fluent-bit."
