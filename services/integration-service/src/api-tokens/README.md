# Public API credentials

All paths below start at `/api/v1`. Serve the API through HTTPS. A signed-in user with `integrations:manage` registers and authorizes a confidential application. OAuth clients cannot issue admin requests using a public bearer token.

## Registration

POST `/integrations/oauth/clients` using a user JWT. Choose the required grants and exact public scopes from `scopes.ts`. Only HTTPS callback URLs without fragments, embedded credentials or reserved authorization response parameters are accepted.

```json
{
  "name": "Warehouse reports",
  "scopes": ["reports:read"],
  "grant_types": ["authorization_code"],
  "redirect_uris": ["https://warehouse.example/callback"]
}
```

Store the returned `client_secret` and `client_id` in your secret manager. The secret is displayed once. Server-to-server integrations use `["client_credentials"]` and can omit redirects. DELETE `/integrations/oauth/clients/{id}` disables the registration and revokes its outstanding access tokens.

## Authorization and exchange

1. Generate a high-entropy PKCE verifier, its base64url SHA-256 challenge without padding, and a random single-use state. Keep the verifier in the client session.
2. GET `/integrations/oauth/authorize` with the user's JWT and query fields `response_type=code`, `client_id`, `redirect_uri`, `scope` (space separated), `state`, `code_challenge`, `code_challenge_method=S256`. Show the returned client name, exact scopes and destination URI to the approver.
3. POST those same fields as JSON to the same URL with the user's JWT and an explicit boolean `approve`. The 303 response targets the registered URI with `state` and either `code` or `error=access_denied`. Verify state on return before exchanging the code.
4. POST `/ext/v1/oauth/token` using HTTP Basic with the client ID and secret, and an `application/x-www-form-urlencoded` body. Use `grant_type=authorization_code` plus `code`, `redirect_uri`, and `code_verifier`. Codes expire in five minutes. A valid replay revokes the associated access token.

For service accounts, skip steps 1–3 and use `grant_type=client_credentials` with an optional narrower `scope`. Both flows issue one-hour scoped access tokens. Use `Authorization: Bearer <access_token>` on `/ext/v1/*` object routes. Repeat the authorized grant when it expires.

## Request budget

Every verified token has its own rolling 60-second Redis window. Set `REDIS_URL` and optionally `PUBLIC_API_REQUESTS_PER_MINUTE` (default 300). Watch `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset` (seconds until the oldest request expires). HTTP 429 supplies `Retry-After`. Redis errors cause HTTP 503. Anonymous requests and token exchange retain the IP ceiling.
