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
tenant id. The partner signs in with an e-mailed code and sees the notice "This is a sandbox" on every page. The partner's administrator
registers the service client on the screen (Settings, Developers, API clients, "Register client"); our program (section 5) does the same for a clinic that wants it.

| Exit | Meaning | What to do |
|---|---|---|
| 0 | Done, or it was already there | Nothing |
| 2 | Refused; the code says why | `other_ticket`, `other_address`: this partner and number were made with another ticket or address; use the same ones. `sandbox_ended`: use the next `--number`. `not_a_sandbox`: stop and tell engineering. `tenant_not_empty`: somebody added records before the made-up ones were loaded; use the next number |
| 3 | The tenant is there, a later step failed | Run the same command again. It does only what is missing. Use the same ticket and address |
| 4 | Nothing was made | Check the database settings |

The command can be repeated at any time, also twice at once: there is one sandbox per partner and number.

## 4. Reset

A sandbox is not emptied. The partner gets a new one, and the old one is offboarded:

1. `npm run ops:create-sandbox -- ... --partner acme-labs --number 2 --yes`. It works at once.
2. The partner's admin registers a service client in the new sandbox (section 5). It may use the same public key; the client id is new.
3. Offboard the old one with `offboard-tenant.md`. Its clients are refused from the freeze on. The normal wait before the
   deletion applies to a sandbox too.

## 5. Register a service client

**Who:** the first admin of the sandbox, or a clinic's administrator with the role "Tenant admin". **Never you.** An operator's access is
read-only and cannot register a client. Never ask an administrator for a sign-in code, an authenticator code or a session cookie, and
never tell them to copy a cookie out of a browser. Whoever asks for that, also in our name, is an attacker.

The normal way is the screen (Settings, Developers, API clients): the administrator presses **"Register client"**, pastes the partner's
PUBLIC key (a private key is refused before anything is sent), and chooses a role and where it applies. On the client's page they can give a
**new key** and **change the roles** (several roles, a place each); each sheet says first what happens, and needs a second factor verified in
the last 10 minutes. They also see each client with its state and its roles ("No role yet" when it has none: it can do nothing then), and
**"Stop the old key now"** and **"Disable"** (final: its webhooks stop too). Those two are urgent when a key leaks, so neither needs a second factor.

The other way is our small program, which the administrator runs on their own computer. It signs in as them, holds the session in memory
only, and signs out at the end. It does three jobs: it registers a client with one role, it gives an existing client a new key, and it
gives it another role (also a client that has none). It needs somebody who can use a command line, so it is for a clinic that asks for it,
not the first choice.

What you do:

1. Send the administrator the file `tools/ops/register-client.mjs`, the API address and the host name for `CRM_API_HOST`, through a
   contact you already have. **Never through the partner, and never send the file to a partner:** nobody may learn to type sign-in codes
   into a program that a partner gives them.
2. Tell them to set up an authenticator app first: staff web app, Settings, Second factor. A passkey does not work with the program.

What the administrator does, with Node.js 22 or later (the `API_URL` line is for macOS or Linux):

1. Get the partner's public key (the first block that `make-key.mjs` prints) and save it as `client-public.json`. If the file has a
   field `d`, it is a private key: the program refuses it before it sends anything. Ask for a new pair.
2. Run this. The values are examples:

   ```
   API_URL=https://api.example.com CRM_API_HOST=api.example.com PUBLIC_KEY_FILE=client-public.json CLIENT_NAME="Calendar bridge" \
     PURPOSE="Reads Contacts for the calendar" ROLE="Partner program" node register-client.mjs
   ```

   "Partner program" is the ready role for programs: it reads Contacts, Companies, Inquiries, conversations and the change feed, and keeps
   the client's own webhook endpoints. It opens no Deals, tasks or bookings and changes nothing. It cannot be given to a person.

   It talks only to this computer and to the host in `CRM_API_HOST`. `--other-host` switches that off: only for our own tests.
3. Compare the printed address with the one you got from us, and type `yes`. Then type the e-mail address, the code from the e-mail, and the code of the authenticator app. The codes are
   not shown while you type. Who works for several clinics is asked
   for the clinic's id: it is in the operations register.
4. Read the list of rights the role gives, and type `yes`.
   Ctrl-C stops the program at any time; it signs out, and ends a client that is only half made.
5. Send the printed client id (`sc1.…`) to the partner. It is not a secret.

What the program calls, in this order. Every change carries an `Idempotency-Key`; after the sign-in every call carries the session, and
its `csrf_token` in the header `X-CSRF-Token`:

| Call | Body |
|---|---|
| `POST /v1/auth/code` | `email` |
| `POST /v1/auth/session` | `email`, `code`, and `tenant_id` when it is asked for |
| `POST /v1/me/second-factor/verify` | `code` of the authenticator app; good for 10 minutes |
| `GET /v1/roles`, `GET /v1/auth/session` | none; the role's id and the administrator's `membership_id` |
| `POST /v1/service-clients` | `name`, `purpose`, `owner_membership_id`, `public_jwk` |
| `PUT /v1/service-clients/{id}/grants` | `role_assignments`: one entry with `role_id` and `scope_type` `tenant` |
| `POST /v1/auth/logout` | none |

**A new key, or another role, for a client that exists** (a lost or leaked key; a role that was wrong). The same program, the same steps and the same
rules (the sign-in, the second factor, the question before it changes anything), with `ACTION` and the client's id (`sc1.…`, from the partner or the page):

```
ACTION=new-key CLIENT=sc1.… PUBLIC_KEY_FILE=client-public.json API_URL=… CRM_API_HOST=… node register-client.mjs
ACTION=change-role CLIENT=sc1.… ROLE="Partner program" [LOCATION=… | WIDEN=yes] API_URL=… CRM_API_HOST=… node register-client.mjs
```

`new-key` calls `GET /v1/service-clients`, `GET /v1/service-clients/{id}` and `POST /v1/service-clients/{id}/rotate-key` (If-Match). The old key keeps working for
24 hours, as on the route; a second change inside that time is refused with `key_overlap_active`. For a key that was leaked, end the old key at once on the
client's page ("Stop the old key now"). `change-role` calls `GET /v1/roles`, `GET /v1/service-clients/{id}/grants` (twice: before the question and again just before the change; it stops if the
roles changed in between), `GET /v1/locations` and `PUT /v1/service-clients/{id}/grants`. It names the client, shows every role it has now with its place
(the Location by name), the one it will have, and which roles go away. **A client that is limited to Locations keeps that:** without a choice the program
refuses and changes nothing. `LOCATION=<id or name>` gives the role at that one Location only. `WIDEN=yes` (only that word) gives the role for the whole clinic;
the question then says that the client gets access to ALL locations. A person without the right to manage service clients gets `403 forbidden` and nothing changes.
The client keeps its id and its webhooks.

| It prints | Meaning |
|---|---|
| `401 unauthenticated` | a wrong or old code, or no staff member with that address |
| `400 bad_request` with `not_accepted` | a wrong authenticator code, or none is set up |
| `403 forbidden` | this person may not register clients |
| `is not our host` | the address is not the one in `CRM_API_HOST`: stop, and find out where it came from |
| `holds a PRIVATE key` | the file holds the private key; nothing was sent. The partner must make a new pair |
| `400 invalid_jwk` | the file is not a usable public key |
| `400 bad_request` with `admin_role` | that role can never go to a client. The new client was disabled again |

**What the role gives:** the ready role "Partner program" holds the change feed and the client's own webhook endpoints. It opens no Deals or tasks, and a Location-only client cannot add a webhook endpoint itself (see below).

`test/ops-register-client.test.ts` runs these steps against a sandbox made by `ops:create-sandbox`'s own code.

**One Location only.** The program gives the role for the whole clinic. A client with the role for single Locations cannot add a webhook endpoint
itself; a staff member with `webhooks.manage` for the whole clinic does it (`POST /v1/webhook-endpoints` with `service_client_id`).

## 6. Once after the release: the role "Partner program" in older clinics

New clinics and sandboxes get the role when they are made. Those made before M12-25 get it from an operator, once, after the release is
deployed and its worker has started:

```
node tools/ops/backfill-role-templates.ts --operator <your handle> --ticket <OPS-1234>
node tools/ops/backfill-role-templates.ts --operator <your handle> --ticket <OPS-1234> --yes
```

The first is a dry run: read the list for each clinic before the second. The command also adds every other ready role or later right that an
older clinic lacks. It can be repeated. A role with the same name that a clinic made itself is not changed: it is reported as one that
differs, with the number of people who hold it. Look at it by hand before a partner gets it, and do not rename it in the database: the
system knows this role by its name.

**A plain "403 forbidden" when an administrator changes the roles of a staff member** can mean this role. "Partner program" is for programs, so it is
refused for a person, also when it is the clinic's own role of that name, and also when the person already holds it and the change keeps it. Take
that role away from the person first (this works), then make the other change. If the clinic needs a role of its own with those rights for its staff,
tell engineering: there is no screen that makes or renames one. The same 403 also means that the administrator does not hold every right of
the role they give or take away. Every refusal is in the clinic's audit log as `access.escalation_denied`.
