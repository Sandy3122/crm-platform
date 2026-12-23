# Syncing with the change feed

If you keep a copy of the clinic's records, do not read all lists again and again. Read everything once, then ask
`GET /v1/changes` what has changed since. The feed says **that** a record changed, not **how**: an entry holds the record's type and
id, the kind of change and a version, and no names or values. You then read the record itself.

This program does all of it. Give it a client from [Getting started](getting-started.md) and your own database:

[samples/sync.mjs](samples/sync.mjs)

Your client needs `changes.view`, and the right to view each type of record you keep: `contacts.view`, `companies.view`,
`inquiries.view`, `deals.view`, `tasks.view` and `conversations.view`. The ready role "Partner program" holds all of them **except the
two for Deals and tasks** (see [Getting started](getting-started.md)). With that role, leave `deal` and `task` out of the list
`RESOURCES` that you give to the program: their lists answer 403, and the program would stop there. Ask for the role for the whole
clinic, not for single Locations (the reason is below).

## The first load

The order matters. If you read the lists first, a change made meanwhile is lost.

1. Read `GET /v1/changes` without a cursor, page by page, until `next_cursor` is null. Do nothing with the entries.
2. Keep `resume_cursor` of that **last** page. The first page's cursor is about 30 days old and stops working soon.
3. Read every list you need, page by page, and save the records.
4. Go on with the feed from the cursor you kept.

## Staying up to date

Ask for the changes after your cursor, page by page, until `next_cursor` is null. Save `resume_cursor` and use it next time. How
often is up to you: every few minutes is enough for most programs, and [webhooks](webhooks.md) can tell you when to look.

For each entry, read the record. You then always save what is true now, so it does no harm when an entry comes twice or a record
changed several times. An empty page does not mean the end: entries you may not see are left out.

| `change_type` | What to do |
|---|---|
| `created`, `updated` | read the record and save it. 404, 410 or 301: delete your copy. After a 301, read the Contact in `merged_into` too |
| `merged` | only for Contacts. The record lives on as `merged_into`. Delete your copy of the old one, read the new one, and read again the records you hold of the old one: they have moved. `merged_into` can be null when you may not see the new one |
| `erased` | delete your copy and everything about the person that you made from it. Read again the records you hold of this Contact |
| `removed_from_scope` | you may no longer read it. Delete your copy. For a Contact, delete also its Inquiries, Deals, tasks and conversations. An `updated` entry follows if it comes back: then read those again too, because they get no entries of their own |
| anything else | read the record, and act on the answer |

404, 410 and 301 on such a read are answers, not failures: delete your copy, go on with the next entry and save the cursor. A program
that stops there reads the same page for ever. If you passed the record on to another program, delete it there too.

You can get `merged`, `erased` and `removed_from_scope` for a record you never had. Ignore it.

`version` in an entry is a text with a whole number in it. If you compare versions, compare them as numbers: as texts, "10" is
smaller than "9".

## When the cursor is too old: 410

Entries are kept for 30 days. If your program was off for longer, or the clinic's data was restored from a backup, the feed cannot
go on from your cursor and answers 410 `cursor_expired`. Do the first load again. Records you hold that are in no list any more must
be deleted; the sample does that too.

## What the feed does not tell you

- **A role that gets smaller, or a record that moves to a Location you may not see**: there is no entry. This is why a program that
  keeps copies should have its view rights for the whole clinic.
- **A role that gets bigger**: older entries are not sent again. Do the first load again.
- **Values that are worked out from other records.** Example: `shared` on a phone number says that another Contact you may see has the same
  number. When that other Contact changes, this one gets no entry. If you need such values, read the record when you need them.
- **The name in a conversation.** `contact_display_name` is only in lists of conversations, and when a Contact gets another name, its
  conversations get no entry. Do not save it, or you keep an old name: take the name from the Contact, through `contact_id`.
  `referral_headline` is only on the read of one conversation. The sample saves neither, so the copy is the same however a record came.
- **Values that change with time.** `window_open` of a conversation and `is_minor` of a Contact can change although nobody changed the
  record. `needs_reply` of a conversation can also change without an entry, when a reply that was sent fails later. So can `opted_out`: a
  STOP that the person sent to a WhatsApp number the clinic has removed counts for their other conversations too. Read the record when
  you need them.
- **A custom field that is hidden from your role later.** The API leaves it out from then on, but there is no entry, so your copy keeps
  the old value until you read the record again. When the clinic takes a field away, do the first load again.

A full read once in a while, for example every month at night, repairs whatever went wrong on your side.

## How fast

Every read counts towards your [limits](limits.md). With 30 calls a minute, 1,000 changed records take a little over half an hour, and
a first load of 100,000 Contacts takes 500 calls. Read lists with `limit=200`, and let the sample client wait when it gets a 429.
