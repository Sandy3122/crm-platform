# CRM API for partners

With this API your program can read and change the records of a clinic that uses the CRM: its Contacts (the people), Companies,
Inquiries, Deals, tasks, conversations and bookings. The clinic decides which of them your program may use.

| You want to | Read |
|---|---|
| make your first call | [Getting started](getting-started.md) |
| know the rules that hold for every route | [Style guide](style-guide.md) |
| keep a copy of the clinic's records up to date | [Syncing with the change feed](syncing.md) |
| be told when something changes | [Receiving webhooks](webhooks.md) |
| connect without writing a server | [Using an integration platform](integration-platforms.md) |
| know how much you may send | [Limits](limits.md) |
| know what can change, and how you hear of it | [Versions and deprecation](versions.md) |
| see what has changed | [Changelog](CHANGELOG.md) |

Every route, field and error code is in the reference, on the same page as these guides.

## Addresses

| | |
|---|---|
| API address | `https://api.example.com` |
| Token address | the API address followed by `/v1/oauth/token` |

**`https://api.example.com` is a placeholder.** The public address is not decided yet. You get the real API address and the
real token address together with your client id. All guides use the words "API address" and "token address" for them.

## Words

- **Clinic**: one customer of the CRM. The reference also calls it the tenant. All records belong to one clinic.
- **Location**: a branch of the clinic.
- **Client** (service client): your program's identity at one clinic. It is not a person and cannot sign in to the screens.
- **Right** (permission): what a client may do, for example `contacts.view`. The clinic gives rights through roles.
- **Sandbox**: a clinic with made-up records, for trying things out.
