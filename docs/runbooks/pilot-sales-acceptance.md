# Sales pilot controls

Use synthetic identities in staging. The compose default for public registration requires both NEXUS_TERMS_URL and NEXUS_PRIVACY_URL to name distinct approved HTTPS publications. Set NEXUS_LEGAL_APPROVAL to the document owner's approval record after checking both links in a private browser. Keep this unset until approval. NEXUS_REGISTRATION_MODE=pilot is reserved for isolated synthetic workspaces. It permits registration without the published documents and must never be used for public onboarding.

For regulated deals, the manager must be independent of the owner. Record compliance evidence and the committee decision before closing the current revision. A change invalidates the approval. Audit legacy renamed templates and designate regulated pipelines before importing live opportunities.

## Forecast recovery

1. Verify the deployed planning-service revision, migration and database backup. Stop DLQ replay and exclude concurrent operators. Review errors by topic, workspace and source event. Confirm the dedicated planning consumer is the only source of the missing FX error.
2. Pipe scripts/prod/recover-pilot-forecast.mjs to node --input-type=module inside the planning image. The default inspection reports the starting offset and exclusive ending offset. The script refuses multiple partitions, duplicate event identities and gaps.
3. Review the preview, then repeat with REPAIR_WINDOW set to the reviewed start-end range in that process. This applies only forecast projections. It verifies the persisted source version and commits unrelated records back to the same dead-letter topic with the group cursor in one Kafka transaction. No CRM event is re-published. If interrupted, inspect committed offsets before resuming.
4. Verify aggregate totals and unique tenant/deal counts. The native value remains pending where a base or exchange rate is unavailable. Repair only from approved rates. The rollup read and daily snapshot retry those rows. Never invent a conversion or count a pending amount as revenue.
5. Review unrelated failures separately. A plan denial must not trigger retrospective automation. Verify subscription terms and customer, source id, plan amount, tax, quantity and provider state before any billing recovery. Keep providers disabled in staging. Require the normal deployment health gate without changing its threshold.
