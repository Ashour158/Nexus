# Pull request reconciliation

Reviewed against main at 06e68447 and the enterprise candidate in [PR 447](https://github.com/Ashour158/Nexus/pull/447). The original branches remain in their respective PR histories.

| PR | Reviewed head | Treatment |
| --- | --- | --- |
| [#37](https://github.com/Ashour158/Nexus/pull/37) | `0003bfc9` | Retained the launch and settings checks from 7b978f53. Added an in-process data service permission matrix for nine routes, including both export forms. |
| [#38](https://github.com/Ashour158/Nexus/pull/38) | `ca1b7a48` | Retained the guided setup, BFF error handling and stakeholder implementation on main. Rechecked settings, setup and deal room behavior. |
| [#54](https://github.com/Ashour158/Nexus/pull/54) | `cb2b71f2` | Retained the internal approval and simulation handling from #76, #78 and #79, including later quote recovery logic. |
| [#55](https://github.com/Ashour158/Nexus/pull/55) | `cb3ef0d8` | Retained the chatbot internal contract ported by #393 and its current quote error handling. |
| [#181](https://github.com/Ashour158/Nexus/pull/181) | `33539bf8` | Retained the invitation delivery and restricted QA behavior ported in #393. |
| [#183](https://github.com/Ashour158/Nexus/pull/183) | `d69ce40b` | Retained current workspace provisioning from #393 and later pipeline and sample-data changes. |
| [#184](https://github.com/Ashour158/Nexus/pull/184) | `12d08005` | Ported duplicate match displays into the current deal form. Applied record sharing, field restrictions and edit exclusions to the checks. |
| [#186](https://github.com/Ashour158/Nexus/pull/186) | `63204943` | Retained the working profile and password routes. The obsolete feedback widget and unused connection read were already removed. |
| [#189](https://github.com/Ashour158/Nexus/pull/189) | `11140f63` | Retained the current quote portal with localized amounts, direction, evidence and decisions. Reran the portal regression tests. |
| [#196](https://github.com/Ashour158/Nexus/pull/196) | `3fc9e5a3` | Replaced the original sweep script with an isolated database regression using synthetic tenants, a simulated bucket and the restricted application role. |
| [#265](https://github.com/Ashour158/Nexus/pull/265) | `06fc4a18` | The A11 timer rule and exception register in scripts/check-tenant-binding.mjs cover this check. |
| [#278](https://github.com/Ashour158/Nexus/pull/278) | `5b894397` | Added scripts/dev/scratch-postgres.sh with a private loopback cluster and generated credentials. Verified against storage migrations and tenant policies. |
| [#388](https://github.com/Ashour158/Nexus/pull/388) | `b21ed273` | The affected services now run tenant suites. Restoring the legacy exclusion descriptions would be inaccurate. |
| [#389](https://github.com/Ashour158/Nexus/pull/389) | `c5366a8a` | The current tenant suite runner already maps the canonical database URLs to service-specific settings and includes the former pending suites. |
| [#418](https://github.com/Ashour158/Nexus/pull/418) | `9a85db2e` | Preserved the December reports and CSVs in docs/history/december-2026-reviews, with original screenshots and workbooks linked by commit. The older application code was reconciled in #405. |
| [#419](https://github.com/Ashour158/Nexus/pull/419) | `d0f4c187` | The validation report matches #418 byte for byte and is archived once. |
| [#429](https://github.com/Ashour158/Nexus/pull/429) | `07b4a210` | Applied the deterministic amount fixture to the current report distribution test. The focused test passed. |
