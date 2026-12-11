# Runbook: a tenant has locked itself out of the CRM via IP Restrictions (PADR-017, M9-07/08/09)

A tenant admin can limit the CRM to a list of address ranges (Settings, IP Restrictions). The screen warns before a
change that leaves the admin's own address outside the list, but the admin may confirm it anyway (owner decision). If the
list then matches nobody's address, no staff member can sign in and fix it. This runbook clears that tenant's list, so
the tenant is unrestricted again (an empty list means "no restriction").

## 1. Confirm the symptom

- Staff of ONE tenant get "Request address is not on the tenant allow-list" (Problem code `ip_not_allowed`, status
  403) on every request after signing in. Other tenants work normally.
- If EVERY tenant is refused, or the IP Restrictions screen shows a private address (10.x, 172.16-31.x, 192.168.x,
  127.x) as "your address", the cause is the platform, not the tenant: `CRM_HTTP_TRUST_PROXY_HOPS` does not match the
  number of load balancers in front of the API. Fix that setting and restart the API; do not clear anyone's list. The
  API log line `security.caller_ip_internal` points to the same problem.

## 2. Identify the tenant, and verify who is asking

- Get the tenant id (a uuid) from the support ticket or the provisioning records. Never guess it from a name.
- The allow-list exists to keep out exactly the kind of caller who would ask you to clear it. A ticket, an email, or
  a phone call naming "a known channel" is not enough on its own, because all three can be faked by someone who has
  only stolen staff credentials, not real access to the clinic's network.
  - Call back a tenant admin using the contact on file in the provisioning records — never a number or address the
    ticket itself supplies.
  - Have a second operator confirm the tenant id and the request before anyone runs `--yes`.
  - This is the same reason a second operator on `recovery` or `restore` jobs matters elsewhere in this project.

## 3. Run the recovery command

Run it on an operations host with the API's database settings in the environment. First without `--yes`: it only
counts, and changes nothing.

```
npm run ops:clear-ip-allowlist -- --tenant <tenant uuid> --operator <your handle> --ticket <ticket ref>
```

If the count looks right, run the same command again with `--yes`:

```
npm run ops:clear-ip-allowlist -- --tenant <tenant uuid> --operator <your handle> --ticket <ticket ref> --yes
```

- `--operator` is your operator handle (for example `ops-01`), never your name or e-mail address. `--ticket` is the
  support ticket reference. Both are short codes (letters, digits, `. _ : -`) and are stored in the tenant's audit log.
- Both runs print the tenant's name and state (`Tenant <uuid> ("<name>", <state>) has N entries`). Check the name
  against the ticket before you add `--yes` — this is the check that catches a mistyped or wrong tenant id.
- The command touches exactly one tenant. It removes every entry of that tenant's list in the tenant's own transaction
  and writes one audit row (`security.ip_allowlist.cleared_by_operator`: operator, ticket, number removed) in the same
  transaction. It prints the correlation id of that row; put it in the ticket.
- "No tenant ..." means the id is wrong: nothing was changed.
- The removed ranges are not kept anywhere and cannot be restored by this command (only by a point-in-time restore).
  The tenant admin has to re-enter them from scratch in step 5.

## 4. Verify

- Ask a staff member of the tenant to sign in again: the request now succeeds.
- An admin of the tenant opens IP Restrictions: the list is empty.

## 5. Tell the tenant

Tell the tenant admin, in plain words: their IP Restrictions list was emptied on their request (give the ticket
reference and the time), so the CRM can be reached from any address now. If they still want restrictions, an admin
adds the ranges again from the office network, checking first that the screen shows the office's public address as
"your address", and adding that range before any other.
