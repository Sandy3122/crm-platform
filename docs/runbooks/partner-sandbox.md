# Runbook: a sandbox for a partner (M12-19, PADR-044, PADR-060)

A sandbox is a tenant of kind `sandbox` in the one deployment. It holds made-up records, so a partner can try the API. It can
never connect Unite, WhatsApp or Facebook: the code refuses, and so does the database. It gets no renewal reminders and can
never be moved. A sandbox never becomes a clinic, and a clinic never becomes a sandbox.

## 1. Before the first sandbox: every old copy of the application must be gone

The kind of a tenant came with schema 78. During a rolling deployment, copies older than that still run on schema 78, and they
do not know the kind. For such a copy a sandbox is a clinic: it would store a credential before the database refuses the
connection or the request for one (an error instead of a clear answer), send renewal reminders, and let an operator move a clinic into the sandbox. The
database still refuses every connection, so nothing goes out to a patient. **Make no sandbox until the deployment has finished
and the last old copy has stopped.** After a roll back to an older build the same holds: make no new sandbox, move no clinic.

## 2. Checks before you run anything

- A support ticket (`OPS-1234`) with the partner's name and the address of the person who will be its admin. Confirm the address
  on a contact you already have.
- **Ask the partner to confirm in writing, on the ticket: "made-up data only".** No real patient, no real phone number and no copy
  of a clinic's data goes into a sandbox. (Recommended rule; the owner has not decided yet whether it stays.)
- **Tell the partner not to publish a hosted form of the sandbox anywhere public** (a website, an advert, a QR code). A hosted form works in
  a sandbox, so it would collect the details of real people who take it for a clinic's form. The product does not block this.
- Choose the partner's code: 3 to 32 characters, `a-z`, `0-9` and `-`, for example `acme-labs`. Never a person's name.
  Write the code and the number in the operations register.
- Run on an operations host with the API's `CRM_DB_*` settings and its two identity keys (as for `create-tenant.md`).

## 3. Make it

```
npm run ops:create-sandbox -- --operator <your handle> --ticket <OPS-1234> --partner acme-labs --country AE
```

Type the partner's address on standard input. This is a dry run. Run it again with `--yes` to make the sandbox. It prints the
tenant id. The partner signs in with an e-mailed code, sees the notice "This is a sandbox" on every page, and makes its own
service client in the settings.

| Exit | Meaning | What to do |
|---|---|---|
| 0 | Done, or it was already there | Nothing |
| 2 | Refused; the code says why | `other_ticket`, `other_address`: this partner and number were made with another ticket or address; use the same ones (the address itself is not kept, only a keyed digest). `sandbox_ended`: use the next `--number`. `not_a_sandbox`: stop and tell engineering. `tenant_not_empty`: somebody added records before the made-up ones were loaded; use the next number |
| 3 | The tenant is there, a later step failed | Run the same command again. It does only what is missing. Use the same ticket and address |
| 4 | Nothing was made | Check the database settings |

The command can be repeated at any time, also twice at once: there is one sandbox per partner and number.

## 4. Reset

A sandbox is not emptied. The partner gets a new one, and the old one is offboarded:

1. `npm run ops:create-sandbox -- ... --partner acme-labs --number 2 --yes`. It works at once.
2. The partner makes a service client in the new sandbox. It may use the same public key; the client id is new.
3. Offboard the old one with `offboard-tenant.md`. Its clients are refused from the freeze on. The normal wait before the
   deletion applies to a sandbox too.
