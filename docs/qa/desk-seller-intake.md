# Seller handoff to Desk

The CRM service defaults to disabled. After approval, add the tenant identifier to the comma-separated `DESK_SELLER_INTAKE_TENANTS` setting. Restart the CRM service. Remove it and restart to withdraw the whole tenant. This setting only enables the restricted path for a sales rep. It grants no ticket history permission.

Both operators must have authorized the connection and the actor. The account must allow creation for a named, confirmed contact. The seller must be able to read the account and contact. A direct grant to the account alone is insufficient.

On the account, select Support Tickets, choose a contact, then open a case. Keep the same tab and details for an uncertain delivery. The recovery action checks the original actor, epoch, account, intent and contact. The seller receives only a case number. A support lead assigns the case in Desk.

In the private pilot directory, run `NEXUS_ACCEPTANCE=pilot26 python3 app/desk-deployed.py --seller-intake` after granting temporary read shares on the two fixtures named in the script. The probe writes one synthetic case and discards the first HTTP body. Check the Desk case receipt against the selected account and verify staff assignment. Withdraw both shares and confirm the picker and recovery now return 403. The separate CRM database test simulates loss of the upstream response before CRM confirms its receipt.
