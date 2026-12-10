# Marketing execution

How a marketing team segments an audience, runs a journey over it, and gets a
revenue number attached to the campaign. Three pieces, each owned by the service
that already owns the data.

## 1. Segments: a saved query, not a list

A segment (`services/campaign-service/src/segmentation/`) is stored data:

```json
{
  "module": "contact",
  "match": "ALL",
  "conditions": [{ "field": "email", "operator": "contains", "value": "@acme.com" }]
}
```

- The fields a segment may reference come from the metadata layer: the module's
  base fields plus the tenant's custom fields, fetched from metadata-service. A
  condition on a field the module does not have is refused at save time.
- Operators: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `contains`, `starts_with`,
  `in`, `exists`, `is_empty`. Numbers compare as numbers, dates as times.
- Evaluation asks the owning service for that module's records over HTTP (with
  the internal token and the tenant), matches them here, then writes the members
  it matched and removes the ones that stopped matching. The evaluation row
  records candidates, matched, added, removed, duration and any error.
- `POST /segments/preview` answers "who would this select right now" without
  saving anything.
- `POST /segments/:id/attach` hands the stored membership to a campaign, so what
  a campaign sends to is what the last evaluation actually found.

Named limit: evaluation pulls up to 5000 candidate records per module and matches
them in this service. That is fine for the sizes in play and honest about the
ceiling; a segment over a larger table needs the filter pushed into the owning
service's query.

## 2. Journeys: the workflow engine runs the steps

There is one execution engine in the platform and it is the workflow engine. A
marketing journey (`MarketingJourney` in campaign-service) holds the audience and
the campaign; the steps live in a workflow journey, and `workflowJourneyId` points
at it.

- `POST /marketing/journeys/:id/launch` reads the segment's stored membership and
  enrolls each person through the engine's `POST /journeys/:id/enroll`. The
  engine's own uniqueness keeps a person from being enrolled twice.
- A refused enrollment is recorded against that person with the reason and does
  not stop the rest; the response says how many enrolled and how many failed.
- `POST /marketing/journeys/:id/refresh` reads the engine's enrollment list back
  so the screen shows where people actually are (ACTIVE, COMPLETED, EXITED,
  FAILED) rather than where they started.

The marketing action is a workflow node: `SEND_CAMPAIGN`
(`services/workflow-service/src/engine/nodes/send-campaign.node.ts`), usable as a
journey `ACTION` step (`config.action: "send_campaign"`) and as a rule action. It
calls campaign-service's internal engage route, which records the member row and a
`campaign.sent` event. It throws on failure, so a journey enrollment that could not
be reached is marked FAILED with the reason instead of walking on as if the person
had been reached. A dry run reports `simulated` and calls nothing.

## 3. Attribution: the money, not the opens

`CampaignAttribution` is one won deal credited to one campaign, unique per
(tenant, campaign, deal), so an event that arrives twice cannot inflate the number.

- On `deal.won`, campaign-service credits every campaign whose member list
  contains the deal's contact, using the deal amount and currency from the event.
- `GET /campaigns/:id/attribution/summary` returns deals, revenue, average deal,
  members, converted members, conversion rate, and the deals behind the number.
- `GET /attribution/summary` returns every campaign ranked by revenue, which is
  what the attribution screen shows.
- `POST /campaigns/:id/attribution` credits a deal by hand, for backfill.

## API added

| Method | Path | Purpose |
| --- | --- | --- |
| GET/POST | `/api/v1/segments` | List, create |
| GET/PATCH/DELETE | `/api/v1/segments/:id` | Read, update, soft delete |
| POST | `/api/v1/segments/preview` | What would this select now |
| POST | `/api/v1/segments/:id/evaluate` | Run the query, store the membership |
| GET | `/api/v1/segments/:id/members` | The stored membership |
| GET | `/api/v1/segments/:id/evaluations` | Evaluation history |
| POST | `/api/v1/segments/:id/attach` | Add the membership to a campaign |
| GET/POST | `/api/v1/marketing/journeys` | List, create |
| POST | `/api/v1/marketing/journeys/:id/launch` | Enroll the audience in the engine |
| GET | `/api/v1/marketing/journeys/:id/enrollments` | Who is enrolled, and where |
| POST | `/api/v1/marketing/journeys/:id/refresh` | Re-read state from the engine |
| POST | `/api/v1/marketing/journeys/:id/status` | Pause, resume, archive |
| POST | `/api/v1/campaigns/:id/attribution` | Credit a deal |
| GET | `/api/v1/campaigns/:id/attribution` | Credited deals |
| GET | `/api/v1/campaigns/:id/attribution/summary` | The campaign's number |
| GET | `/api/v1/attribution/summary` | Every campaign by revenue |
| POST | `/api/v1/internal/campaigns/:id/engage` | Internal: the engine recording a send |

## Data model

Two migrations in `services/campaign-service/prisma/migrations`:

- `20261210130000_segments`: `Segment`, `SegmentMember`, `SegmentEvaluation`.
- `20261210140000_marketing_journeys_attribution`: `MarketingJourney`,
  `MarketingJourneyEnrollment`, `CampaignAttribution`.

## Screens

`apps/web/src/app/(dashboard)/campaigns/{segments,journeys,attribution}` with
hooks in `apps/web/src/hooks/use-marketing.ts`. Each screen reads the endpoints
above: the segment screen builds, previews, saves, evaluates and lists members; the
journey screen creates, launches, refreshes and lists enrollments; the attribution
screen ranks campaigns by revenue and shows the deals behind a campaign's number.

## What is verified, and how

`services/campaign-service` route tests run the real routes and services on a real
Fastify instance against an in-memory store, so each path is exercised as an API
call: create → run → read back.

- a segment selects exactly the records that match (five fixture contacts, three
  CTOs at the target domain, and the members read back are those three);
- a member who stops matching is removed on the next evaluation;
- a journey launch enrolls every member through the engine port, records the
  engine's enrollment id, and reading enrollments back shows them ACTIVE;
- a refused enrollment is recorded as FAILED with the reason while the rest
  enroll;
- refresh moves a local enrollment to the engine's current status;
- attribution sums two deals to the right total, counts a repeated deal once, and
  refuses a negative amount;
- tenant isolation and permission checks hold on every route.

What these tests cannot prove: there is no Postgres and no broker in the unit test
environment, so the migrations, the Prisma queries against a real database, and
the Kafka `deal.won` → attribution path are proven by their shape and their tests
but not end to end here. The record source and the journey engine are ports with
fakes in tests; their HTTP implementations are exercised only in a running stack.
