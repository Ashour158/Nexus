# Operator rollout for commercial access

This is an optional access policy over existing Auth tenant plans. It is separate from
the customer subscriptions a business sells through Billing. Changing a product,
a customer subscription or a user's role cannot change the platform plan.

1. Check the intended tenant with Auth's authenticated GET /api/v1/internal/usage.
   Use the exact value of data.plan.plan and verify that the plan is enabled.
   Continue provisioning through the existing operator-only usage plan path.
2. Set NEXUS_COMMERCIAL_POLICY_JSON in the deployment environment for all four services.
   This example illustrates the format. Substitute existing tenant IDs and actual plan names.
   Do not use these example identifiers as production tiers.

    {"tenants":["example-id"],"plans":{"example-plan":["crm-service","finance-service","workflow-service","chatbot-service"]}}

3. Roll out the same policy, internal service token and Auth service URL to each replica.
   Missing or blank policy leaves existing access unchanged. Invalid policy stops startup.
   An explicit tenants array containing only "*" opts in all tenants. Only enable this
   after inventorying existing, trial and signup plans. An empty grant array denies all
   four services. Unknown or disabled plans, or no platform plan, deny access for enrolled
   tenants. Verify the operator provisioning process before enrolling new workspaces.
4. Run the signed user journeys for one enrolled and one excluded tenant. Confirm a
   disabled plan denies access with FEATURE_NOT_ENTITLED, an unavailable Auth lookup
   returns ENTITLEMENT_UNAVAILABLE and a valid plan still respects RBAC. Test downgrade
   and restore. Auth caches plan data for up to 15 seconds per replica. Same-process
   provisioning invalidates its cache. To roll back remove the tenant from the rollout
   and redeploy all four services.

The shared hook covers authenticated REST and GraphQL requests including reads.
The AI scoring endpoints under /api/v1/ai also require chatbot-service.
Anonymous web chat checks after resolving the conversation's tenant. Reservations for
workflow_runs, e_invoices and ai_agent_runs also check the service grant. Existing
quantity limits remain in force and compensation can release reservations.
This is a service-level policy, not independent pricing per endpoint. Unmetered internal
callbacks, direct background jobs and separate public integration adapters are not
covered by the JWT hook. Review those entry points before general release.
