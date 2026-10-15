# CRM Research — Part 2 (R-025 onward)

> Structure note (2026-10-14, Stage 16, explicit change, not silent). `07_CRM_RESEARCH.md` (R-001 to R-024, about 100 KB) is append-only and is left unchanged; new research entries start here. Rewriting 07 only to append would mean re-typing about 100 KB of sources and links by hand, with a real risk of corrupting them. Read 07 and this file together; entries here are the later record.

Rule reminder: for current or changing matters, sources are checked when used and dated; nothing here is legal advice. Standing owner rule (2026-10-14): legal and regulatory matters belong to the owner's team; research on laws is recorded as background for the owner, not as a design gate.

---

## R-025 — AWS backup and recovery behaviour checked by the independent reviewer (2026-10-14)

Context: the Stage 15 independent review of PADR-057, 058, 059 (05e section 2.7).
Sources:
- Amazon RDS — Replicating automated backups to another AWS Region: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_ReplicateBackups.html
- AWS Backup — Point-in-time recovery (continuous backups): https://docs.aws.amazon.com/aws-backup/latest/devguide/point-in-time-recovery.html
- AWS Backup — Feature availability by resource: https://docs.aws.amazon.com/aws-backup/latest/devguide/backup-feature-availability.html
Findings (as reported by the reviewer, checked 2026-10-14):
- An AWS Backup continuous-backup rule for an RDS instance takes over that instance's automated backup window, and continuous backups cannot be copied to another account or Region; copies are snapshots. Consequence (accepted fix 3): AWS Backup uses snapshot-only rules for the daily cross-account copy; native RDS point-in-time recovery and its cross-Region automated backup replication stay under RDS control.
- How an AWS Backup rule interacts with RDS cross-Region automated backup replication and the 35-day retention setting is not documented. Verify in the first drill.
- Cross-Region automated backup replication is supported for Multi-AZ DB instances, not Multi-AZ DB clusters (consistent with PADR-055 D and PADR-058 A).
Open issues: the API field that gives the latest restorable time of the replicated backup (for the region-lag alert, fix 2) must be confirmed against the live API.

---

## R-026 — Country-neutral product facts: India's DPDP Act and Rules, WhatsApp local-storage countries, RDS extensions (2026-10-14)

Context: Stage 16 product direction (PADR-060, PADR-061). Background for the owner's team; not a design gate (standing owner rule).

1. India — Digital Personal Data Protection Act 2023 and DPDP Rules 2025
- Sources: Hogan Lovells, "India's Digital Personal Data Protection Act 2023 brought into force": https://www.hlc.com/en/publications/indias-digital-personal-data-protection-act-2023-brought-into-force- ; Wikipedia, "Digital Personal Data Protection Rules, 2025": https://en.wikipedia.org/wiki/Digital_Personal_Data_Protection_Rules,_2025
- Rules notified in November 2025 (Hogan Lovells gives 13 November; Wikipedia gives 14 November — sources differ by a day).
- Phased commencement (Hogan Lovells): Board and enforcement provisions immediately; consent-manager rules from 13 November 2026; core obligations (notices, consent, security, breach reporting, data-principal rights and others) from 13 May 2027.
- Cross-border transfer: no general localisation rule; transfers permitted subject to conditions the government may set by order; the government may require Significant Data Fiduciaries to keep specified data in India; no blacklist in force at the time of reading.
- Breach reporting: notify the Board without delay; a detailed report within 72 hours; affected individuals informed promptly.
- No special category for health data; clinical establishments have listed exemptions for children's data in specific purposes.
- Product relevance: the recorded mechanisms (consent records, opt-out, erasure, access, audit, breach runbook in PADR-059 D) cover the main product capabilities; how they are configured for Indian tenants is the owner's team's decision.

2. WhatsApp Cloud API local storage (Meta)
- Source: Meta for Developers, Cloud API Local Storage: https://developers.secure.facebook.com/docs/whatsapp/cloud-api/overview/local-storage/ (read 2026-10-14).
- Supported regions listed: APAC — India, Singapore, Indonesia, South Korea, Japan, Australia; LATAM — Brazil; MEA — South Africa, Bahrain, UAE; Europe — EU (Germany), UK, Switzerland; NORAM — Canada. The page gives the code IN for India in its example; other codes are not listed on the page.
- Stored at rest in-country: text and media payloads of incoming and outgoing messages (including template components) and a limited set of tokenized, encrypted metadata. Message content in data-in-use stores (caches, queues) is held outside the country during processing and deleted automatically after 60 minutes.
- Enabled with `POST /register` and `data_localization_region` (new or existing numbers); disabled with `/deregister`. Changing country is documented only as deregister and register again.
- Product relevance: PADR-048 amendment — the storage region is set per number at onboarding from the tenant's country when Meta offers it.

3. Amazon RDS for PostgreSQL 18 extensions
- Source: Extension versions for Amazon RDS for PostgreSQL: https://docs.aws.amazon.com/AmazonRDS/latest/PostgreSQLReleaseNotes/postgresql-extensions.html (read 2026-10-14).
- For 18.x (18.0 Preview to 18.6): btree_gist 1.8, pg_trgm 1.6, unaccent 1.1, btree_gin 1.3.
- Product relevance: btree_gist enables the exclusion constraint that makes double booking impossible (PADR-061; PADR-055 C amended).

Open issues: Indic-script word characters for pg_trgm and full-text search under the database locale (PADR-053 amendment) — to prove on RDS, not researched.

---

## R-027 — Unite Finance API returns each record once (owner-reported, 2026-10-15)

Source: the owner (2026-10-15), from working with the API: once data for a date range has been fetched, the same range does not return it again. Ledsak pulls the clinic's Finance data today. Consistent with R-002's `DataBalancetoSync` / `OverallDataBalancetoSync` fields, which suggested server-side tracking of consumed records.
Status: owner-reported vendor behaviour; exact semantics asked of Unite (per App ID or global; when marked; reset; balance read; reversals).
Consequences: Q-007 answered; the PADR-046 Finance re-read design does not hold; design deferred to the Finance milestone (Q-055; claude/05e section 13).

## Backlog (carried)
- Verify Meta's API for deleting message content at the Cloud API (R-014 open issue).
- Verify the latest-restorable-time API field for the replicated backup (R-025).
- Unite's answers on Finance consumption (R-027, Q-055).
- Prove Indic and Arabic script behaviour for pg_trgm under the chosen collation on RDS PostgreSQL 18.
