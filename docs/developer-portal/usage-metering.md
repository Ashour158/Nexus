# Usage metering

Deploy the auth migration and tenant policies before enabling the callers. Set AUTH_SERVICE_URL and the internal service credential on every service that records usage. Provision each workspace before rollout. Unconfigured plans, disabled plans and omitted metrics deny new work. An unavailable ledger returns 503.

Billing operations can PUT a plan to /api/v1/internal/usage/plan using the service token and x-tenant-id. GET /api/v1/internal/usage returns that workspace's plan and current counters. The following is an example for a test tenant. Set production thresholds from the signed plan.

```json
{
  "plan": "test",
  "enabled": true,
  "limits": {
    "custom_modules": {"mode": "hard", "limit": 10},
    "sandboxes": {"mode": "hard", "limit": 1},
    "workflow_runs": {"mode": "soft", "limit": 1000},
    "whatsapp_conversations": {"mode": "hard", "limit": 500},
    "e_invoices": {"mode": "hard", "limit": 500},
    "ai_agent_runs": {"mode": "hard", "limit": 50}
  }
}
```

Soft overages emit PLAN_SOFT_LIMIT. Hard limits reject the reservation. A plan change can take 15 seconds to reach other identity replicas. Counters are updated in PostgreSQL for every decision. Capacity is reserved before dispatch, so failed provider attempts may count. Retry with the same event or document identity. WhatsApp outbound sessions are counted once per business and destination for 24 hours, including across month boundaries. Monthly periods use UTC. Child branches belong to their parent workflow run.

For existing tenants, seed active modules and sandboxes before enabling quotas. POST /api/v1/internal/usage with the metric, operation "reserve" and key set to the lowercase hex SHA-256 digest of the module API name or sandbox name. Repeating an identity returns the prior reservation. Deactivation or deletion of a module releases capacity. Restrict plan changes and ledger operations to the trusted service network.

### Production upgrade check

After migration, the production deploy checks all six policies above for every active tenant. It reconciles active custom modules and non-production environments with their usage receipts and counters in a single identity transaction. Verify that inventory changes have settled before rollout. Missing policies, stale receipts and hard-limit overages stop deployment. Resolve stale receipts against the source inventory before releasing them through the usage API. Soft overages produce warnings. Repeat the deployment check after correction. Provision new workspaces through the same plan API before enabling metered actions.
