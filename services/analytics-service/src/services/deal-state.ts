/**
 * Sequence numbers win even when clocks regress. Legacy (version 0) events
 * supply missing history, ordered by time, but never override versioned fields.
 * At equal versions prefer a verified ledger snapshot, then lifecycle facts,
 * then timestamp and a deterministic payload tie-break (never the insert UUID).
 */
const terminal = "e.event_type IN ('deal.won', 'deal.lost')";
export const dealOrder = `tuple(e.deal_version, e.is_baseline,
  if(e.deal_version = 0, e.occurred_at, toDateTime64(0, 3)),
  multiIf(e.event_type IN ('deal.deleted', 'deal.archived'), 6,
    ${terminal}, 5, e.event_type = 'deal.reopened', 4,
    e.event_type = 'deal.restored', 3, e.event_type = 'deal.stage_changed', 2,
    e.event_type = 'deal.updated', 1, 0),
  e.occurred_at, e.event_type, e.status, e.stage_id, e.owner_id, e.account_id, e.pipeline_id,
  e.amount_set, e.amount, e.currency, e.probability_set, e.probability,
  e.expected_close_date_set, e.expected_close_date, e.forecast_category,
  e.base_amount, e.base_currency)`;

const restoredOpen = "(e.event_type = 'deal.restored' AND e.status = 'OPEN' AND e.amount_set = 1)";
export const openMoney = `e.amount_set = 1 AND (e.event_type IN ('deal.created', 'deal.updated') OR ${restoredOpen})`;

/**
 * One tenant-bound row per deal. Lifecycle and visibility are independent.
 * A sparse restore only lifts an archive. A full OPEN restore can establish
 * its own baseline without inventing a creation or a historical close.
 * Both the forecast and its per-record reports use the same eligible IDs.
 */
export function dealRecords(state: 'open' | 'closed'): string {
  const closed = state === 'closed';
  const money = closed ? terminal : openMoney;
  const outcome = closed ? "('deal.won', 'deal.lost')" : "('deal.created', 'deal.reopened', 'deal.restored')";
  const latest = (name: string, where = `e.${name} != ''`) =>
    `argMaxIf(e.${name}, ${dealOrder}, ${where}) AS ${name}`;
  const closeDate = `NOT (${terminal}) AND (e.expected_close_date_set = 1 OR e.expected_close_date != '')`;
  // Legacy deals have neither a status nor a category. Their lifecycle
  // establishes OPEN and their category defaults to PIPELINE.
  const eligible = closed ? '' : `
      AND argMaxIf(e.status, ${dealOrder}, e.status != '') IN ('', 'OPEN')
      AND argMaxIf(e.forecast_category, ${dealOrder}, e.forecast_category != '') IN ('', 'PIPELINE', 'BEST_CASE', 'COMMIT')`;
  return `(
    SELECT e.tenant_id AS tenant_id, e.deal_id AS deal_id,
      ${latest('event_type', closed ? terminal : undefined)},
      ${latest('owner_id', closed ? terminal : undefined)},
      ${latest('stage_id')}, ${latest('pipeline_id')}, ${latest('account_id')},
      ${latest('amount', money)}, ${latest('currency', money)},
      ${latest('base_amount', money)}, ${latest('base_currency', money)},
      ${latest('probability', `NOT (${terminal}) AND (e.probability_set = 1 OR e.probability != 0)`)},
      max(e.probability_set) AS has_explicit_probability,
      ${latest('forecast_category')}, ${latest('status')},
      ${latest('expected_close_date', closeDate)}, ${latest('expected_close_date_set', closeDate)},
      minIf(e.occurred_at, e.event_type = 'deal.created') AS created_at,
      ${latest('occurred_at', closed ? terminal : '1')}
    FROM deal_events AS e
    WHERE e.tenant_id = {tenantId:String} AND e.deal_id != ''
    GROUP BY e.tenant_id, e.deal_id
    HAVING argMaxIf(e.event_type, ${dealOrder},
      e.event_type IN ('deal.created', 'deal.reopened', 'deal.won', 'deal.lost') OR ${restoredOpen}) IN ${outcome}
      AND argMaxIf(e.event_type, ${dealOrder},
        e.event_type IN ('deal.archived', 'deal.deleted', 'deal.restored') OR e.is_baseline = 1)
        NOT IN ('deal.archived', 'deal.deleted')${eligible}
  ) AS records`;
}
