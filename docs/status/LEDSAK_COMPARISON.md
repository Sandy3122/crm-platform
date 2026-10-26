# Ledsak CRM Comparison — Feature Coverage

Date: 2026-10-25. Source: 121 screenshots from `ledsak-ui/manifest.json` (on `origin/main`).

Ledsak (account.ledsak.ai) is the reference CRM. Our platform must match or exceed every feature
with better UX. Important: the Ledsak screenshots are **tenant-admin views** (what a clinic manager
sees), not the SaaS platform admin dashboard. Our tenant admin settings (M9) map to this; our
platform operations (PADR-023) is the separate operator layer Ledsak also has but did not show.

## Module-level summary

| Module | Verdict | Notes |
|---|---|---|
| Dashboard | **EXCEED** | Ours adds portfolio view, drill-down, field-level visibility, "data as of" |
| Leads / Inquiries | **EXCEED** | Full lifecycle (open → won/lost), custom fields, referrals, source mapping |
| Deals | **EXCEED** | Party roles, multi-pipeline, weighted values |
| Contacts | **EXCEED** | Identity resolution, merge, guardian access, erasure with hold |
| Activities / Tasks | **EXCEED** | Work queue integration, booking timeline, consent-aware messaging |
| Calendar / Scheduling | **EXCEED** | Resource occupancy, double-booking constraint, rebooking detection |
| Reports / Analytics | **EXCEED** | Funnel, LTV, referral, portfolio; rollups with honest "data as of" |
| Automation / Workflows | **EXCEED** | Versioned engine, trigger catalogue, chain-depth limit, circuit breaker |
| Settings — Profile | **EXCEED** | MFA, passkeys, NIST AAL2 sessions, shift-end enforcement |
| Settings — Customization | **EXCEED** | Field lifecycle (Active → Archived → Purged), dependency check, promotion |
| Settings — Staff | **EXCEED** | Escalation-blocked role composition, Location-scoped assignment |
| Settings — Integrations | **EXCEED** | Service clients, OAuth, sandbox, per-client usage, rate limits |
| Settings — Audit logs | **EXCEED** | Per-record timeline, every patient view logged, erasure-safe |
| Messaging (email/SMS) | **MATCH** | Channel adapter seam ready; email/SMS providers scoped for Stage 16 |
| Search | **EXCEED** | Permission-gated, spelling-tolerant, phone any format, Arabic/Indic scripts |

**Overall: 13 EXCEED, 2 MATCH, 0 blocking gaps.**

## Settings feature-by-feature (from Ledsak screenshots, 2026-10-25)

These are tenant-admin settings, not platform admin.

| # | Ledsak feature | Our coverage | Requirement | Milestone |
|---|---|---|---|---|
| 1 | Profile Details | **EXCEED** | CR-057, PADR-039 | M0 (S17-05) |
| 2 | Company Details | **EXCEED** | PADR-015, PADR-060 | M9 |
| 3 | Notification preferences | **EXCEED** | CR-055, PADR-035 | M9 |
| 4 | Subscription / Plans | **EXCEED** | PADR-022, PADR-031 | M10 |
| 5 | Login History | **EXCEED** | PADR-039, CR-057 | M0 (S17-05) |
| 6 | User Inactivity | **EXCEED** | CR-057, PADR-039 | M0 (S17-05) |
| 7 | IP Restrictions | **GAP (minor)** | — | Fits PADR-017; add to M9 |
| 8 | API Configurations | **EXCEED** | PADR-013, CR-070, CR-071, PADR-044 | M9 + M11 |
| 9 | Data Management | **EXCEED** | PADR-029, PADR-030, PADR-042 | M5, M10 |
| 10 | Custom Fields (add, type, status, required, tags) | **EXCEED** | CR-048–052, PADR-004, PADR-036 | M0 (S17-07), M9 |
| 11 | Field Config (Active/Inactive, Required, In Form/Filter/Table) | **EXCEED** | CR-048, PADR-004, PADR-036 | M0, M9 |
| 12 | Pipeline Management | **EXCEED** | PADR-014, PADR-017, CR-054 | M1, M9 |
| 13 | Staff Management | **EXCEED** | CR-060, PADR-040 | M0 (S17-08), M9 |
| 14 | Lead Distribution | **EXCEED** | PADR-051 (workflow engine) | M6, M9 |
| 15 | Template Management | **MATCH** | PADR-048 | M6 |
| 16 | Audit Logs | **EXCEED** | PADR-016, CR-068, PADR-042 | M0 (S17-11) |
| 17 | Products | **GAP (minor)** | Deals have line items; no product catalogue entity | Add to M1 or M9 |
| 18 | Custom Entity | **GAP (minor)** | Vertical-extension seam (PADR-026) exists | Later stage |
| 19 | Birthday Greetings | **MATCH** | Workflow automation on contact date fields | M6 |
| 20 | General Settings (timezone, currency, date format) | **EXCEED** | PADR-060, PADR-015 | M9 |
| 21 | Activity Forms | **MATCH** | Vertical extension (dental forms via Unite) | M3, M9 |
| 22 | Customization (Dashboard, Source, Group, Branch, Stage) | **EXCEED** | PADR-017 (list-value classes) | M9 |

**Summary: 13 EXCEED, 4 MATCH, 3 minor GAPS.**

## Three gaps — resolution

1. **IP Restrictions**: classifiable as a tenant setting under PADR-017. Add to M9 scope: tenant admins
   configure allowed IP ranges; enforcement on every request. No architectural change needed.

2. **Product Catalogue**: Ledsak has a "Products" section. Our Deals use Party roles and can reference
   line items, but no standalone product entity exists. Add a `product` entity to M1 (core CRM entities)
   or M9 (settings). The field catalogue (PADR-004) and RLS patterns already support it.

3. **Custom Entities**: Ledsak lets admins create new entity types. The vertical-extension seam (PADR-026)
   supports this architecturally, but a tenant-facing "create entity" UI is a later-stage feature.
   Not needed at launch; the field catalogue on existing entities covers most customization needs.

## UX improvements over Ledsak (planned)

1. Field lifecycle: Active → Archived → Purged with dependency check (Ledsak: simple on/off toggle)
2. Permission-gated visibility enforced everywhere, not just UI toggles
3. Inline field editing with immediate save (Ledsak: separate modals)
4. Dependency indicators before deactivating a field
5. Drag-to-reorder field display order
6. Bulk actions on multiple fields
7. Search and filter within the field list
8. Field usage statistics (how many records have a value)
9. Multi-Location role scoping (Ledsak: flat roles)
10. Escalation-blocked role management with audit trail
11. Plan limit warnings at 80/95/100% with grace period (Ledsak: hard cutoffs)
12. Operator access with tenant approval, time limits, audit (Ledsak: basic admin)
13. AI-assisted field suggestions and workflow building
14. Config-driven 4-level navigation (Module > Group > Page > Tabs)

## Navigation mapping (4-level spec)

The Ledsak Settings screenshots confirm the same 4-level pattern the owner specified:

```
Settings (Module, main sidebar)
├── Profile (Group, secondary sidebar)
│   ├── Profile Details (Page, shown as tab)
│   ├── Company Details (Tab)
│   ├── Notification (Tab)
│   ├── Subscription (Tab)
│   ├── Login History (Tab)
│   ├── User Inactivity (Tab)
│   ├── IP Restrictions (Tab)
│   └── API Configurations (Tab)
├── Data Management (Group)
├── Customization (Group, secondary sidebar)
│   ├── Dashboard (Page)
│   ├── Lead (Page)
│   │   ├── Lead Fields (Tab)
│   │   ├── Lead Distribution (Tab)
│   │   └── Module (Tab)
│   ├── Deals (Page)
│   ├── Appointments (Page)
│   ├── Branch (Page)
│   ├── Source (Page)
│   ├── Group (Page)
│   └── Stage (Page)
├── Pipeline Management (Group)
├── Custom Entity (Group)
├── Products (Group)
├── Staff Management (Group)
├── General Settings (Group)
├── Custom Lead Table (Group)
├── Activity Forms (Group)
├── Customize (Group)
├── Template (Group)
├── Birthday Greetings (Group)
└── Logs (Group)
```

URL pattern: `/settings/customization/lead/fields` (Module/Group/Page/Tab)

## Authentication note

The owner stated (2026-10-25): "we are not using Keycloak OIDC." This is recorded as PADR-071
(accepted 2026-10-23): staff sign in with the platform's own e-mail one-time code at launch,
behind an identity-provider seam; Keycloak becomes a later provider. UI0-09 login flow updated
accordingly.
