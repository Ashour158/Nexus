# Compose log forwarding

The OpenSearch sink and Fluent Bit collector use the rotating Docker local driver. Their diagnostic output must stay outside the JSON files being collected. Continue to monitor disk utilization, failed bulk requests and index growth.

## Provisioning

1. Start the single-node Compose OpenSearch service with the deployment environment. Keep its data volume. Wait for the node to initialize and check host capacity. Read-only disk protection must have cleared before provisioning.
2. As root on the Docker host run `bash scripts/prod/init-log-writer.sh nexus-opensearch-1` with the actual container name. The helper is for the packaged single-node layout. It checks the configured certificate name, provisions the reserved nexus_fluent_writer account and role and writes the CA and restricted environment file under /etc/nexus/log-shipper. The admin secret stays in OpenSearch. Do not commit the generated files.
3. Set `NEXUS_LOG_PROFILE=prod` in the deployment dotenv. Recreate fluent-bit with the regular production compose files and profile. Without this setting log shipping requires the explicit log-shipping profile. An unprovisioned installation keeps local logs only.
4. Confirm the collector remains running without TLS or bulk errors and that a synthetic application log increases the document count in nexus-logs. Verify only the expected internal network can access the sink.

## Production checks

The staging single-node image uses its bundled certificates. For production, replace those certificates with private cluster certificates, set NEXUS_LOG_TLS_NAME to the name on the node certificate, and adapt the provisioning helper for the site's authentication and CA paths. Set retention, capacity alerts, log redaction and restricted log access before processing real customer data. Keep any incident archives restricted and apply the operator's retention schedule.
