# Note to businesses: "new lead" automations now also start for leads from ads and forms (M16-01a)

Send it before the release to every business that has an active automation on "new lead" (owner's decision 9, 2026-12-23).
A business without one needs no note. Sending it is the owner's step; nothing sends it by itself.

## The text

> **Your "new lead" automations will also start for leads from Meta lead forms and from your website forms.**
>
> Until now they started only for leads added in the CRM or by a connected system. From <date> they start for every new lead from
> a Meta lead form, a website form or the form API as well.
>
> - Expect more tasks, staff notices, tags and assignments from these automations. They send no message to customers.
> - Leads that were already in the CRM on that day start nothing.
> - If you also have an automation on "new contact", a new person starts both. If you built that one as a stand-in for "new
>   lead", switch one of them off, or you get two tasks for the same person.
> - A person who fills in a form again is a new lead, and starts the "new lead" automation again.
> - Someone who only writes on WhatsApp, also after a click on an ad, is still not a new lead by itself, and starts no "new lead" automation.
>
> Please look at Settings > Automations before that day, at those that start "When a new inquiry arrives" (or your own word for
> a lead). To stop one, open it and choose Pause.

## Which businesses

Businesses with an active workflow whose trigger is `inquiry.created`. The two starter automations on "new lead" are drafts
until the business publishes them, so they count only then.

## Good to know for support

- "New contact" and "new lead" run on their own, in no fixed order: a "new lead" condition must not wait for a tag that the "new contact" automation sets.
- The 30 days after which a late automation is dropped count from the moment the CRM made the lead, not from the day the person
  filled in the form. A lead held for a long time still starts its automation.
- While a business is suspended its leads are still made and their runs start, but the steps are skipped and are not repeated afterwards.
- Restore from an older export: a lead that came after the export is a new lead again and starts the automation again.
