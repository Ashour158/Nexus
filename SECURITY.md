# Security Policy

## Reporting a vulnerability

Report security issues privately through GitHub Security Advisories: open the
**Security** tab of this repository and choose **Report a vulnerability**. Do
not open a public issue, and do not include exploit details in a pull request
description.

If advisories are unavailable to you, contact the maintainer directly through
the GitHub account that owns this repository.

## What to include

- The affected service, route or file.
- What an attacker can do, and what they need first (an account, a token, a
  specific role).
- Reproduction steps, or a proof of concept if you have one.
- Whether the issue affects a tenant's data, and whether it crosses tenants.

## What to expect

- Acknowledgement within 3 working days.
- An initial assessment within 10 working days, including whether we consider
  it in scope and what we intend to do.
- Credit in the fix commit or release note if you want it, and silence if you
  prefer.

We will not pursue legal action against anyone who reports in good faith,
tests against their own tenant, and does not access, modify or exfiltrate
another tenant's data.

## Scope

In scope: the services under `services/`, the web app under `apps/web/`, the
shared packages under `packages/`, the deployment configuration in this
repository, and the authentication and authorisation model.

Out of scope: findings that require a compromised host or database
credentials, reports from automated scanners with no demonstrated impact,
denial of service by volume, and social engineering of staff.

## Handling of secrets

No credential belongs in this repository. Configuration examples use
`.env.example` with placeholder values only. If you find a real credential
committed anywhere in the history, report it privately and treat it as urgent:
it must be rotated, not just deleted.

## Dependency advisories

Accepted dependency advisories, each with its mitigation and exit plan, are
recorded in [`docs/SECURITY-EXCEPTIONS.md`](docs/SECURITY-EXCEPTIONS.md). A new
critical or high advisory without an entry there is a release blocker.
