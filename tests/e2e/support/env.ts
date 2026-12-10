/**
 * Environment for the core-loop walk. Loaded before any service module so that
 * nothing boots against the wrong database or logs into the test output.
 */
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = process.env.E2E_LOG_LEVEL ?? 'silent';
process.env.AUDIT_TRAIL = 'off';
// Three services in one process, each with a read and a write pool. The
// production default (3) is sized for one service per process.
process.env.DATABASE_CONNECTION_LIMIT = process.env.DATABASE_CONNECTION_LIMIT ?? '10';
process.env.JWT_SECRET = 'test-secret-value-that-is-long-enough-32';
process.env.INTERNAL_SERVICE_TOKEN = 'e2e-internal-service-token';
// Approver resolution calls auth-service; there is none in this walk, and the
// resolver is documented to fall back when it cannot be reached.
process.env.AUTH_SERVICE_URL = 'http://127.0.0.1:9';
// Pollers that would otherwise fire mid-walk and publish events the assertions
// do not expect.
process.env.AI_SCORING_INTERVAL_MS = '0';
process.env.STALE_ENRICHMENT_INTERVAL_MS = '0';
process.env.ROTTEN_DEALS_INTERVAL_MS = '3600000';
