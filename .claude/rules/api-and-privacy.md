---
paths:
  - "api/**"
  - "src/platform/http/**"
  - "src/platform/log/**"
  - "src/modules/**"
---

# API contract and privacy (PADR-013, 043, 044, 053, 059)

- Contract first: change `api/openapi.yaml`, then regenerate types (`npm run api:types`). v1 is additive only;
  breaking changes are caught by oasdiff in CI.
- Errors are RFC 9457 problem details with stable codes. Another tenant's ID returns a 404 byte-identical to an
  unknown ID. Merged IDs: 301 on GET, 409 on writes. Erased IDs: 410 while in the ledger.
- Every create and action takes `Idempotency-Key`, stored in the write's own transaction (24 h); same key and body
  replays, different body 422, concurrent duplicate 409 `request_in_progress`.
- PATCH is JSON Merge Patch with required `If-Match` (428 without, 412 when stale). Unreadable fields are omitted,
  not null; filtering on them is 403 `filter_not_permitted`.
- Credentials only in the `Authorization` header (query-string credentials → 400). No tenant selector in API paths
  or headers; the token decides the tenant.
- No names, phones, e-mails, message text or search text in URLs, logs, metrics, traces or error reports. Search is
  `POST /v1/search` with the text in the body. The logger takes event codes and allow-listed fields only.
- Webhooks and the change feed carry IDs, versions and codes only.
