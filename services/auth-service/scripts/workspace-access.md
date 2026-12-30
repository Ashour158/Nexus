# Workspace access operations

Use a named Auth maintenance identity with full visibility over the affected tables. Run this command on an isolated rehearsal first. The access change affects one workspace only. Settings administrators cannot use it to act on another company. A business line must have its own workspace.

1. Verify the workspace ID and slug against the approved change record. Confirm retention, pending jobs, connected Desk access and federation with the owners. Drain requests, background workers and external sign-in for this workspace before making the change. This command controls Auth access only.
2. With the Auth database selected through the maintenance connection profile, use a unique change reference. Choose `suspend` for an active workspace. Choose `restore` to resume a suspended workspace, or `archive` to retire a suspended business line. Archive preserves records and blocks routine restoration. Never use archive as a substitute for a retention or legal review.

   ```sh
   psql -X -v workspace_id="$WORKSPACE_ID" -v workspace_slug="$WORKSPACE_SLUG" -v change_ref="$CHANGE_REF" -v operation="$OPERATION" -f services/auth-service/scripts/workspace-access.sql
   ```
3. Confirm the WorkspaceAccess audit record, user count, state and closed sessions. Keep ingress closed through the access cache lifetime (30 seconds). Verify old credentials and linked Desk sessions fail before reopening ingress. Restore requires new sessions, API keys and invitations. Disabled employees remain disabled. Check an unaffected company separately.
4. If any step fails, keep ingress drained and inspect the audit record before retrying. The database transaction rolls back on error. No customer data is purged.
