/**
 * Whether this process may hand an invitation token back through the API.
 *
 * The invitation token is the whole of the authentication at accept time: the
 * holder becomes an account carrying the invited address. It is therefore
 * delivered only by the email that proves the invitee controls that address, and
 * the create response does not include it.
 *
 * A deployment that has to drive the invite flow end to end, such as the
 * production smoke test, needs the token. It gets it from a route that exists
 * only when this returns true: an environment flag set in that deployment's
 * manifest, checked here on the server, never a header or query parameter a
 * caller could send. Production refuses even with the flag set, because a
 * staging manifest copied into production should not turn it on.
 */
export function invitationTokenEchoEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = String(env.NEXUS_EXPOSE_INVITATION_TOKEN ?? '').trim().toLowerCase();
  const on = flag === 'true' || flag === '1' || flag === 'yes' || flag === 'on';
  if (!on) return false;
  return String(env.NODE_ENV ?? '').trim().toLowerCase() !== 'production';
}
