/**
 * One tenant-bound row per deal. Resolve lifecycle and visibility separately:
 * a later edit cannot undo a close or archive, and restoring a won deal does
 * not reopen it. Replays share a stable tie-breaker, independent of insert order.
 * Project money and currency from the same snapshot before applying report FX.
 */
export function dealRecords(state: 'open' | 'closed'): string {
  const terminal = "e.event_type IN ('deal.won', 'deal.lost')";
  const order = `tuple(e.occurred_at, e.deal_version,
    multiIf(${terminal}, 4, e.event_type = 'deal.reopened', 3,
      e.event_type = 'deal.stage_changed', 2, e.event_type = 'deal.updated', 1, 0),
    e.event_type, e.stage_id, e.owner_id, e.account_id, e.pipeline_id,
    e.amount_set, e.amount, e.currency, e.probability_set, e.probability,
    e.expected_close_date_set, e.expected_close_date, e.forecast_category,
    e.base_amount, e.base_currency)`;
  const money = state === 'closed' ? terminal :
    "e.amount_set = 1 AND e.event_type IN ('deal.created', 'deal.updated')";
  const outcome = state === 'closed' ? "('deal.won', 'deal.lost')" : "('deal.created', 'deal.reopened')";
  const latest = (name: string, where = `e.${name} != ''`) =>
    `argMaxIf(e.${name}, ${order}, ${where}) AS ${name}`;
  return `(
    SELECT e.tenant_id AS tenant_id, e.deal_id AS deal_id,
      ${latest('event_type', state === 'closed' ? terminal : undefined)},
      ${latest('owner_id', state === 'closed' ? terminal : undefined)},
      ${latest('stage_id')}, ${latest('pipeline_id')}, ${latest('account_id')},
      ${latest('amount', money)}, ${latest('currency', money)},
      ${latest('base_amount', money)}, ${latest('base_currency', money)},
      ${latest('probability', `NOT (${terminal}) AND (e.probability_set = 1 OR e.probability != 0)`)},
      max(e.probability_set) AS has_explicit_probability,
      ${latest('forecast_category')},
      ${latest('expected_close_date', `NOT (${terminal}) AND (e.expected_close_date_set = 1 OR e.expected_close_date != '')`)},
      minIf(e.occurred_at, e.event_type = 'deal.created') AS created_at,
      ${latest('occurred_at', state === 'closed' ? terminal : '1')}
    FROM deal_events AS e
    WHERE e.tenant_id = {tenantId:String} AND e.deal_id != ''
    GROUP BY e.tenant_id, e.deal_id
    HAVING argMaxIf(e.event_type, ${order}, e.event_type IN ('deal.created', 'deal.reopened', 'deal.won', 'deal.lost')) IN ${outcome}
      AND argMaxIf(e.event_type, ${order}, e.event_type IN ('deal.archived', 'deal.deleted', 'deal.restored')) NOT IN ('deal.archived', 'deal.deleted')
  ) AS records`;
}
