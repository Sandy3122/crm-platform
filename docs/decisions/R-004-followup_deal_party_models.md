# R-004 follow-up — Deal Party models in mainstream CRMs, verified against official docs (M1-14 step 1)

This is the verification that `docs/knowledge/07_CRM_RESEARCH.md` R-004's Stage 03 note calls for before building the Deal Party seam ("NOT YET VERIFIED against current official documentation"). It does not replace R-004 (whose own scope is lead/contact/deal conversion models) and the knowledge snapshot is never edited here; this file is the new artifact R-004 asked for, to fold into the Project Knowledge and into the PADR-014 amendment record when Deal Parties are built.

Date checked: 2026-11-09. Scope: how Salesforce, HubSpot and Dynamics 365 put several parties on one deal,
and what the Deal Party table (PADR-014 amendment A, 05a:423) should look like. Vendor claims cite official docs.

## 1. What the three mainstream CRMs do

**Salesforce — Opportunity Contact Roles, Teams, Splits**
- `OpportunityContactRole` = one row per (Opportunity, Contact, Role picklist, IsPrimary flag). The object
  reference says: "Each Opportunity has only one primary contact." Roles are an admin-edited picklist.
  The object carries no access-level field, so a contact role by itself grants the contact nothing — record
  access for people lives on `OpportunityTeamMember` instead (inference from the two object models).
  https://developer.salesforce.com/docs/atlas.en-us.object_reference.meta/object_reference/sforce_api_objects_opportunitycontactrole.htm
- Internal staff are a separate object: `OpportunityTeamMember` (a User, with `OpportunityAccessLevel`
  Read / Edit / All — per-record access for staff, never for customer-side contacts).
  https://developer.salesforce.com/docs/atlas.en-us.object_reference.meta/object_reference/sforce_api_objects_opportunityteammember.htm
- `OpportunitySplit` credits team members with a portion of the amount — a commission concern layered on the
  team list, not on contact roles.
  https://developer.salesforce.com/docs/atlas.en-us.object_reference.meta/object_reference/sforce_api_objects_opportunitysplit.htm

**HubSpot — association labels**
- Deals associate to many contacts and companies; each association can carry labels. Super Admins define up
  to 50 custom labels per object pair (e.g. Contact↔Deal); a HubSpot-defined "Primary" label marks the one
  main company on a record and drives lists, workflows and reports. Labels are flat text with no built-in
  semantics or access effect.
  https://knowledge.hubspot.com/object-settings/create-and-use-association-labels

**Microsoft Dynamics 365 Sales — connections with roles**
- The Stakeholders subgrid is a generic Connection table: opportunity↔contact rows, each with a connection
  role from the admin-extensible "Stakeholder" category (Champion, Decision Maker, End User, Economic Buyer,
  Influencer, Technical Buyer). The one contact in the opportunity's Contact field is auto-added as a
  stakeholder — a one-primary field plus a role list, like Salesforce.
  https://learn.microsoft.com/en-us/dynamics365/sales/stakeholders-sales-team-members
  https://learn.microsoft.com/en-us/dynamics365/sales/add-stakeholder
- Internal Sales Team members are also connections, and Dynamics grants THEM record access through the
  "Opportunity Sales Access Team" template (revoked on removal). Grants apply to internal users only;
  customer-side stakeholders get no access.

**Convergent pattern.** All three: one primary person/company field or flag on the deal itself; a separate
link table (party + role from an admin-managed list) for everyone else; roles are labels, not permissions;
external parties never gain record access; staff access and commission splits are separate mechanisms.

## 2. What maps well / badly onto this project

Maps well: one primary Contact on the Deal (all three vendors); a party table with a role from a managed
list (their admin-edited lists ≈ our tenant-managed list seeded from vertical templates, amendment A);
"a party role grants nothing" matches the accepted rule that parties never gain visibility of each other's
data (amendment A, 05a:423; Stage 05 note 05a:256, PADR-007/040 enforcement).
Maps badly: Salesforce contact roles are contacts-only — our insurer and referring clinic are Companies, so
the party must be Contact-or-Company (HubSpot and Dynamics allow companies); HubSpot's flat labels carry no
semantics, which is fine here because the accepted classification makes Deal Party role plain T — nothing
platform-side computes from it (PADR-017 Stage 04, 05a:536); Dynamics' access-team grant is for internal
users — our staff access is role assignments (PADR-007/040), never Deal Party rows; commission-split-style
computed roles are vertical-defined per amendment A and out of dental v1. Dental fit: patient = primary
Contact; guardian/payer = Contact party; insurer, referring clinic = Company party. The referrer already
lives as the Referrer link on the Inquiry (PADR-014 Stage 04) — a referring-clinic party must not double it.

## 3. Recommendation — Deal Party table shape

`deal_party`: `tenant_id` (standard RLS policy), `id`, `deal_id` FK, `contact_id` NULL FK, `company_id`
NULL FK with `CHECK (num_nonnulls(contact_id, company_id) = 1)`; `role` = tenant-managed code (plain T per
accepted PADR-017 Stage 04, 05a:536 — NOT T→P; vertical-defined only where a vertical computes from it),
seeded for dental with `guardian`, `payer`, `insurer`, `referring_clinic`, `other`; `visibility` = a
SEPARATE platform-defined code (disclosure values are always P and never reachable by tenant mapping,
05a:535); `created_at` via the platform clock.
- **Uniqueness:** `UNIQUE NULLS NOT DISTINCT (tenant_id, deal_id, contact_id, company_id, role)`
  (PostgreSQL 18 supports it; plain UNIQUE never fires here because one id column is always NULL).
  Alternative: two partial unique indexes, one per target column — same effect, two objects to audit.
- **Exactly one primary Contact:** `deal.primary_contact_id NOT NULL` on the Deal row (it IS the Contact of
  the Deal's Inquiry), enforced structurally by a composite FK: `(tenant_id, inquiry_id,
  primary_contact_id)` referencing a `UNIQUE (tenant_id, id, contact_id)` on the inquiry table — the
  database then rejects any Deal whose primary differs from its Inquiry's Contact. Trade-off vs enforcing
  only in the one write path: the FK forces the contact-merge mover to re-point inquiry and deal in one
  transaction in FK order (survivor on inquiry first), a known pattern from M1-10; application-only
  enforcement is laxer to write but can drift silently. Composite FK recommended, plus an invariant test.
  The primary Contact is NOT duplicated as a party row; no `is_primary` flag (Salesforce-style flag +
  partial unique index would let the primary drift from the Inquiry).
- **Visibility codes** (parties are not CRM users; the code governs what automation may ever disclose to
  that party, enforced at the single field-visibility point): (a) `none` — staff-facing metadata only
  (default); (b) `own_data_only` — automated messages to this party carry only the recipient's own data
  (the accepted Stage 05 rule, 05a:256). A third `financial_summary` code (payer/insurer sees deal totals)
  would CHANGE the accepted own-data-only rule and therefore needs an owner decision (a PADR-014/-007
  amendment), not a default — raised as Q2 below. Ship (a) and (b).
- **Merge and erasure** (shared memory: M1-10 built the seams; TASKS-M1.md:146, :191): the Deal module
  registers a MergeMover at the composition root (`src/app/main.ts`): loser's party rows re-point to the
  survivor, a row that would now duplicate one of the survivor's (same deal, party, role, per the unique
  constraint) is dropped; `deal.primary_contact_id` re-points with the inquiry in the same transaction (FK
  order above). And an ErasureHook: an erased Contact's party rows are deleted (counts only in the audit
  row); the Deal itself and Company parties are never touched — erasure never cascades into shared records
  (PADR-014 amendment E).
- Subject links (amendment B) stay a separate generic table as decided; nothing above changes it.

## 4. Open business questions for the owner (with recommendations)

1. Does the insurer belong on the Deal, or on the Booking/Invoice (payment side)? Dubai group's flow
   decides. Recommendation: Deal Party for v1 (it influences the proposal), move only if Unite owns it.
2. May a payer/insurer ever receive deal totals in an automated message? Saying yes means amending the
   accepted own-data-only rule (05a:256) with a `financial_summary` visibility code plus consent rules
   (touches Q-034; legal sits with the owner's team). Recommendation: not in v1; staff mediate.
3. Which staff permission edits the party list? Recommendation: the Deal's own `deals.manage` (the party
   row belongs to the Deal, as Company links belong to the Company, M1-10); the tenant's role list itself
   is settings-level, edited like other tenant lists.
4. Confirm the dental seed role names, and that a referring clinic as a Deal Party is NOT wanted when the
   Inquiry's Referrer link already captures it. Recommendation: keep referral credit on the Inquiry only.
5. The `guardian` party role vs the access-changing `guardian_of` relationship (PADR-028, always P):
   recommendation — the party role is a label on this Deal and never grants access or message rights; only
   the platform-defined relationship does. Confirm this split is acceptable to staff.
6. Any computed role (e.g. doctor commission split) at launch? Vendors model splits separately; amendment A
   makes such roles vertical-defined. Recommendation: none in v1.
REVIEW: PASS (independent re-review 2026-11-09; the one cited-line nit fixed by the lead)
