# M16 Ads: close note (M16 is NOT closed yet)

Written 2026-12-26. **M16 is built and in `main`. It is not closed and not released: the final independent review is still to come.**
Task file with every box: `docs/build/TASKS-M16.md`.

## 1. What is in `main`

| Group | Pull request |
|---|---|
| Seven finished tasks together | #348 |
| "Try it", conditions on URL values, Meta connected, the Google adapter | #350 |
| Results screens, WhatsApp and website results, messages to new leads, Google sign-in, automation history | #351 |
| Group 4: Google sending with its screens, ad cost, chat link, customer messages | #356 |

Earlier single tasks had their own pull requests (see the task table in `PROJECT_STATUS.md`). The newest committed migration is 000099; the code needs schema 99.
M15 pull requests #354 and #357 were merged beside M16; they are not part of it.

## 2. What was run

| Run | What it showed |
|---|---|
| GitHub 51924137151, head of #356 (`9a107eeb`) | Green: lint and static checks, the four proof shards (proofs A1, A3, A4, A10 and A11 run inside them), the privacy test, web build and size limit, release gates. The browser jobs were skipped. |
| GitHub 51925985360, `main` `734ac6fe` (full browser run) | All four browser shards and the browser report passed. **The run as a whole is red**: its secret scan stopped at three made-up values in `test/google-oauth-client.test.ts`, so its "release gates" job failed too. The ignore lines are in #358, open, waiting for the owner. |
| On the developer's machine, 2026-12-26, PostgreSQL 18 | `test/ad-meta-paths-end-to-end.test.ts` 11 of 11, `test/ad-google-end-to-end.test.ts` 6 of 6, `test/m16-part-a-end-to-end.test.ts` 7 of 7. The Meta file (commit `1dd5bf96`) is **not yet on GitHub**. |

## 3. What is not proven against the real platforms

Nothing has ever been sent to Google or Meta. Everything below was tested on made-up versions of them.

**Meta**
- That Meta takes and counts our events as expected, for lead-form, WhatsApp and website leads.
- Website leads are sent with `fbc` only, as an event that is not a web event. How well Meta matches it is unknown.
- A lead matched only by a hashed phone or e-mail is sent the same way. That Meta accepts it is inferred from its pages; there is no example.
- A WhatsApp result cannot be tested: in test mode nothing is sent for WhatsApp. Meta removes no repeats there, so after a restore a lead won again can count twice.
- Live lead forms still need Meta's approvals (`docs/status/M5-CLOSE.md`). What Meta limits for the first business's health websites is not known.

**Google**
- The sign-in, the account and conversion lists, sending and the status questions against the real Google.
- One click id is sent (`gclid`, else `wbraid`, else `gbraid`). Google's Ads page advises all of them; to be tried with validate-only.
- The list quota counts Google's day from midnight UTC; that this is Google's day is not proven.
- What Google answers when its daily limit is reached, and whether our limits per business are right with real traffic.

**Tracking (Part A), live**
- The script, the public webhook and the WhatsApp button need a public address (AWS).
- A real iPhone, a real Android phone, Firefox, Safari and a real WhatsApp ad click through Gallabox (does it pass the click id?).

## 4. What the owner must supply

| Item | For |
|---|---|
| Google Cloud project, public home page, privacy policy, demo video, brand and sign-in verification (can take weeks) | Google results |
| The Google sign-in client id and secret as settings (`CRM_GOOGLE_OAUTH_CLIENT_ID`, `CRM_GOOGLE_OAUTH_CLIENT_SECRET`) | Google results |
| Wider Google access (`adwords`), then `CRM_GOOGLE_ADS_LISTS=on` | Picking accounts from lists; typing the numbers works without it |
| Meta business verification, a Meta app, App Review | Live lead forms |
| Meta Events Manager: the dataset and its token; "View details" of each data source; a second dataset for tests | Meta results |
| A real WhatsApp ad click, and Gallabox's answer on the click id and on sending events for a number it runs | WhatsApp results |
| AWS with a public address and the production secret store | Anything live |
| Legal team (nothing in the product waits): sending for people who were never asked; tracking without cookie consent; health businesses | Going live |

## 5. Not built

| What | Recommendation |
|---|---|
| **Google value-0 correction.** The adapter can send it, but nothing triggers it: no trigger was ever defined. A wrong result already sent to Google stays. | A follow-up: a "this result was wrong" action on the lead. |
| **A WhatsApp lead is linked to its ad click after "new lead" has fired.** "New lead" conditions on UTM or mapped fields do not match it. The builder shows a hint when a "new lead" automation looks at ad values or the click, but nobody is told when a lead is missed. | Start from "lead stage changed". A change in behaviour would be a follow-up. |
| **The release-gate privacy scan** (`tools/checks/privacy-scan.ts`) does not look for click ids or visitor ids. Tests with planted ids cover this instead. | Changing the scan is the owner's decision. |
| **Google's shared quota is counted in memory per process** (the sending share per worker, the lists per API copy), so more copies mean more calls. | Enough for one copy; revisit before running several. |

## 6. Boxes still open

The six screen boxes that were open (M16-08d three, M16-12b, M16-13a, M16-13b) were proven on branch `m16-close-tests` on 2026-12-26 and ticked in `docs/build/TASKS-M16.md`; they passed locally, and GitHub's browser run at the close is their last proof. M16-13b also needed a small screen change: the rule sheet now says why a booked visit, an attended visit and a win are not offered for WhatsApp ads. Only menus and the model prove contact and task automations (no saved contact automation in a browser).

| Task | Box | Why open |
|---|---|---|
| M16-10 | No high or medium finding is open | The final independent review has not run |
| M16-14b | Behaviour for a daily limit of one account | No adapter gives that answer today |

## 7. Smaller follow-ups

- The automation actions "create task" and "tag" still wait for the Contact while they hold the run row, so an erasure can deadlock with them (the erasure then answers 503). Older than M16, medium.
- The 90-day deletion of click ids waits while a business is leaving.
- Meta lead forms have no field-map screen in the web app, so the "sharing with ad platforms" choice is set only through the API there.
- "Try it" is refused in maintenance and suspension, like a write.
- The other low points are written at their task in the task file.
- Low, open (last audit): when an erased person's lead is sent to the incoming webhook again more than 24 hours later, the raw data is kept as a "repeat" entry with no link to the person, so erasure does not find it; the 30-day clean-up removes it. "Make a lead" is still refused.
- Low, open (last audit): an exact resend after 24 hours shows as a repeat too; if staff press "Make a lead", one real lead exists twice.
- Low, open (final review): in a process with no sender for a platform, its `sending` and `checking` result rows never end.
- Low, narrowed (final review): a "Send again" of a Meta result more than 47 hours after its first try is sent once; if that request gets no answer it ends unknown and is not repeated (the first try's time cannot be changed without a migration).
- A closed branch (`m16-14a1-google-sign-in-client`, pull request #314) held made-up key-like values; a secret scan of every branch at the release may stop there. The owner chooses: remove the branch or name the lines.

## 8. Before M16 can close

1. Done 2026-12-26: the final review found two medium faults and four low ones; the two medium and two low ones are repaired with tests (#359), an audit of the repairs found nothing high or medium.
2. Done 2026-12-26: the three Meta paths end to end are in `main` and green on GitHub.
3. Open: a green full run on the final `main`. The three made-up values that stopped its secret scan are listed as reviewed (#358, the owner's yes on 2026-12-26).
4. Then the release rule of `AGENTS.md`. Nothing is deployed; that stays the owner's action.
