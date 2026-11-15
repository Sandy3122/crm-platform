# How our CRM talks to Unite — explained in plain words

Written for: the owner and anyone who is not a programmer. No code knowledge is needed.
Date: 2026-11-15 (written while closing milestone M3; the work is on the branch `m3-unite-adapter`, not yet merged). Where the facts live in the code is listed at the end, for the people who want to check.

---

## 1. The idea in one minute

A dental clinic keeps its **appointment diary** in a system called **Unite** (an EMR: the clinic's medical record system). Our **CRM** is the place where the clinic manages its conversations, leads and patients' contact details.

The two must agree about who is coming and when. So the CRM needs a copy of the diary that is fresh enough for the clinic. (How often it is refreshed is the clinic group's own choice: see section 5.) Unite has no "tell me when something changes" feature (no push). So the CRM has to **ask, again and again, "what does the diary look like now?"** and notice what is different from last time.

Think of a receptionist who phones the clinic every few minutes: "Read me tomorrow's list." She compares it with her own sheet, writes down new bookings, crosses out cancelled ones and updates changed start times. That is our **poller**. How often it phones is the clinic group's choice (section 5.1). Everything else in this document is about doing that safely: not asking too fast, not believing half an answer, never deleting a patient's visit by mistake, and never sending a wrong change back.

**Important: Unite is the boss of the diary.** At a clinic that uses Unite, the CRM only *reads* the diary. Staff change appointments in Unite. The CRM's own "book" and "move" buttons are switched off for that clinic (they answer "this clinic's diary is kept in Unite").

---

## 2. The cast of characters

| Name | What it is | Everyday picture |
|---|---|---|
| **Unite** | The clinic's EMR. Holds the real diary and the patients' medical records. | The clinic's paper diary |
| **The CRM** | Our system. Holds contacts, conversations, our own copy of the diary. | The marketing/front-desk notebook |
| **Connection** | One saved link to one Unite account: a name, the login keys and a health state. One connection can cover several clinics. | The phone line |
| **Binding** | The link between one CRM *Location* and one Unite *clinic* on a connection. | "Our Marina branch = clinic C-1" |
| **The client** (`http.ts`) | The one piece of code that actually speaks to Unite over the internet. | The phone handset |
| **The simulator** | A pretend Unite that lives inside our tests. Same behaviour, invented data. | A practice dummy |
| **The poller** | A background job that reads the diary on a schedule. | The receptionist phoning |
| **The applier** | The code that turns "what changed" into changes in the CRM. | The person writing on the sheet |
| **The pacer** | A rule that limits how fast we may call Unite. | A "one call at a time" sign |
| **The attention queue** | A to-do list for staff when the machine is not sure. | The "please check this" tray |

---

## 3. The one door to Unite

Everything we do to Unite goes through **one interface** (a fixed list of allowed actions called `UniteApi`). Two things can stand behind that door:

- **The real client** (`http.ts`) — used when we connect to a real Unite.
- **The simulator** — used in tests and development, so we never touch a real clinic by accident.

The rest of the system cannot tell which one is behind the door. That is why we can test almost everything without Unite. Only one place in the code (the composition of the work kinds) decides which of the two is used, and the real client refuses a token that is not meant for the connection's environment.

The allowed actions are only these:

| Action | What we ask Unite | Reads or changes? |
|---|---|---|
| Authorise / refresh | "Here are my keys, give me a pass." | login |
| Get clinics | "Which clinics are on this account?" | read |
| Get doctors | "Which doctors work here?" | read |
| Get appointments (live list) | "List appointments between these dates, not cancelled." | read |
| Get appointments (cancelled list) | "List the **cancelled** ones between these dates." | read |
| Available slots | "When is this doctor free in the next 7 days?" | read |
| Patient search | "Find this patient by their number (PIN) at this clinic." | read |
| Create appointment | "Book this person with this doctor at this time." | **change** |
| Update appointment | "Move this appointment." | **change** |
| Update status | "Mark it attended / confirmed / cancelled…" | **change** |

**What is deliberately NOT there:** the *money* (finance) calls. Unite deletes those records after one read ("consume once"), so reading them by accident would destroy data. No code in the CRM can call them. A test checks that.

---

## 4. How a call actually happens (step by step)

1. **We keep the login keys in a safe place** (the *secret store*). The database only stores a *reference* to the keys, never the keys. Only the one phone-handset code is allowed to open the safe. A test scans the code to be sure no one else does.
2. **We ask Unite for a pass (a token).** We send the App ID and App Key. Unite answers with a pass that lasts **240 minutes**. We refresh it when 80% of its life is used, before it runs out.
3. **We check what the pass says about itself.** Unite's passes say whether they are for the **TEST** world or the real one. A connection marked "sandbox" accepts only a TEST pass; a "production" connection refuses a TEST pass. This matters because Unite's practice server has the word "prod" in its web address, which is confusing. The check protects us from mixing them up.
4. **We make the call** with the pass attached. If Unite says "pass expired" (401), we get a new one and try once more; if that fails too, the connection is marked *unhealthy* and everything waits for a person to reconnect.
5. **We read the answer carefully.** Unite sometimes answers "OK" (HTTP 200) while the body says *Failed* or *Exception*. We treat that as a refused request. We check the shape of every answer; if it looks different from what we expect, we stop and do not use it. Answers over 2,000 rows or 5 MB are refused; the poller then asks for the window in smaller pieces (the daily check and the write read-back do not split: for them an oversized answer is a failed check).
6. **We never write down secrets or addresses in logs.** The web address of the login call contains the keys, so no URL, key, token or Unite sentence is ever put in an error message or log. No patient name, number or phone goes into logs either.

Dates: Unite writes times like `04-07-2026 15:30` with no time zone. We read them as the **clinic's own local time** (using the Location's time zone) and keep Unite's original text next to our converted value.

---

## 5. Keeping the CRM's copy of the diary fresh (the poller) — and WHEN: you choose

### 5.1 You choose when the CRM syncs

Calling Unite all day is not always what a clinic wants. So each **connection has a sync setting**, chosen by an administrator on **Settings → Integrations → Unite → When to sync**. There are three choices:

| Choice | What it means | Good for |
|---|---|---|
| **Keep in step all day** (the default) | The CRM checks Unite every few minutes (the windows below). | Clinics where the front desk books and moves visits all day |
| **At set times** | The CRM syncs only at the times you pick (for example 08:00 and 18:30), on the days you pick (for example Monday to Friday). Times are in **each clinic's own time zone**, and a change of daylight saving is handled. | Clinics that only need the CRM brought up to date a few times a day |
| **Only when I press Sync now** | Nothing is asked of Unite until someone presses the button. | Pilot or quiet clinics; full control |

A **Sync now** button works in every choice (once in five minutes at most, and only while the connection is healthy and a clinic is connected). The page shows the **last sync** and the **next planned sync**. Changing the setting takes effect at once: the waiting times are moved right away, not after the old wait ends. When a clinic is first connected, the first full load always runs once, whatever the choice, so the CRM is not empty.

What changes when you choose less often:
- The CRM's copy can be **older** by up to the gap between two syncs. That is the trade-off you are choosing.
- The "no news from Unite for 30 minutes" alert **waits as long as the longest planned gap** plus an hour and a half (30 minutes, and an hour for the night the clocks go back) (for example a weekday-only schedule allows a weekend), and is **off** for "only when I press Sync now".
- The once-a-day check that Unite still answers in the shape we expect is **not done** for "only when I press Sync now"; it still runs daily for the other two.
- Everything else (the two reads, pacing, the first-load rule, never cancelling on a guess) is the same.

### 5.2 The windows (what is read when it is time)

We read the diary in **windows** (time ranges). Under "Keep in step all day" each window has its own rhythm; under "At set times" every window is read at each planned time:

| Window | Covers | How often |
|---|---|---|
| near | today → next 14 days | every 5 minutes |
| recent | last 7 days | every 30 minutes |
| far | day 15 → 6 months ahead | every hour |
| nightly | last 30 days → next year | once a day (a big full check) |
| sweep | same wide range | once a day, half a day after the nightly (the "double-check") |

**Each read is two calls.** We learned this from the live sandbox: Unite's normal list **leaves cancelled appointments out**, and the cancelled ones come only from a second call. So a "complete picture of a window" is *live list + cancelled list*, merged. If **either** call fails, we say "this window is unknown", we change **nothing**, and we try again later with a growing wait. We never act on half a picture.

**The pacer.** For one connection we make **one call at a time and at most two a second**. A tiny record in the database ("the pacer row") hands out turns, so even if several worker machines run, they take turns. Writes always go before reads: if a change is waiting to be sent, the poller steps aside for a moment.

**Comparing.** For every appointment we keep a fingerprint (start time, doctor, status, patient number). New picture vs stored fingerprints gives four piles. (Known gap: the **end time** is not in the fingerprint, so a change of an appointment's length alone is not noticed until something else about it changes.)

- **new** → create a booking in the CRM,
- **changed** → update the CRM booking,
- **unchanged** → just note "seen now",
- **missing** → see section 7.

---

## 6. What happens to each kind of change

**A new appointment**
- The patient is found by their **PIN** (Unite's patient number at that clinic), stored as an *external reference* on the CRM Contact. If we have never seen the PIN, we create a new Contact. A phone number alone never merges two people.
- The doctor becomes a "resource" (created automatically; a missing doctor becomes one resource called *Doctor not assigned*).
- The booking is written **without blocking a time slot** in the CRM (Unite owns the diary, so the CRM does not enforce its own overlap rule).
- The visit type is **not available** in Unite's list, so every synced booking uses one fallback service. (An open question for Unite; the owner said visit types are not needed at launch.)

**A cancelled appointment that we never knew** is **not tracked at all** (no Contact, no booking). In the sandbox, 103 of 143 appointments were already cancelled; creating people and bookings for them would only add clutter. If we *did* know the appointment, its cancellation is followed.

**Status codes** map to our simple states: AAC/YTC/CNR → booked, ACF → confirmed, APH → attended, NSW → no-show, CVI → cancelled. An unknown code is **not guessed**: we keep the last known state and put it in the attention queue.

**The very first load of a clinic.** The first complete picture of each window is a **first load**. It is saved as "imported history": **no events fire**, so no confirmation or reminder messages go out for appointments that already existed. After that, new changes fire events normally.

**Cancel and re-book.** Unite has no "move"; the front desk cancels one and creates another. If the same person gets a new appointment within 30 minutes of a cancellation we saw, at the same Location, and exactly one open enquiry is tied to the cancelled booking, we link them as a *move*. If it is less certain, it goes to the attention queue as "possible re-booking".

**A cancellation waits 10 minutes before automations react**, so a quick cancel-and-recreate does not send a "we're sorry you cancelled" message by mistake.

---

## 7. When something disappears: we never cancel on a guess

If an appointment we know is **missing from both lists**:

- We do **not** cancel it.
- The first time: we mark it "missing in Unite" and open a to-do for staff, due an hour before the visit; its reminders are held.
- If it is still missing in a wide window (nightly/sweep): "needs attention".
- If it comes back, everything clears by itself.
- **Mass-absence guard:** if more than 20% of known live appointments (and at least 5) vanish at once, the picture is considered suspect (maybe Unite had a glitch). We do not apply it, we raise an alert, and we retry.

---

## 8. Sending changes back to Unite (writes) — built, but switched OFF

The CRM can **prepare** changes to Unite (create, move, change status). This is a careful, slower path:

1. The wish is recorded in the CRM together with the CRM change, in one transaction ("saved, waiting for Unite").
2. A worker marks it *submitting* **before** calling Unite.
3. **If the answer is lost** (timeout), we do **not** just send it again — that could book the patient twice. First we **look** in Unite (by clinic, doctor, start time and the patient's PIN or mobile). If it is there, done. If not found after two looks, we retry **once**. After that, a person decides. Nothing is ever sent three times.
4. Before moving an appointment we **read it fresh**; if someone changed it meanwhile, the change goes to a person. An attended or vanished appointment is never cancelled by us.
5. The patient is told "done" only after we re-read Unite and see the change.
6. Unite's own rule: a **create has no PIN** (it finds the patient by name + mobile, or makes a new patient). That can make a duplicate patient. The CRM only prepares a create for a Contact that **already has a Unite patient number at that clinic** (otherwise the operation goes to a person), and the client refuses to send one whose name has one word only or whose mobile is unreadable. An **update** must send the patient's details too; we send back Unite's own record of the patient **unchanged**, so we never rewrite a patient's master data.

**The big safety lock:** there is a **live-write switch that is OFF**. While it is off, a requested write is **never sent**; it goes straight to a person ("writes not enabled") and does not block reading. Also, no screen or automation in the product asks for a write today: a test scans the code (`src` and the web app) and fails if any file outside the Unite folder names the write request or the write work kind, or the switch. **No write has ever been sent to Unite, not even the sandbox.** Turning it on needs the owner's agreement with Unite and a live test.

---

## 9. Health, alerts and checks

- **Connection health:** *healthy*, *unhealthy* (a login failed; reading and writing wait until an admin reconnects) or *paused* (by an admin).
- **No-success alert:** if a Location has had no complete picture for **30 minutes**, one alert is raised (not one per try), and it clears when reading recovers.
- **Daily contract check:** once a day we ask for clinics, doctors and a one-day window (both lists) to check Unite still answers in the shape we expect. A changed shape raises an alert.
- Alerts are logged as codes and counters with IDs only (no patient data). Nothing pages a person yet; that is a later task.

---

## 10. Who sets it up (staff screens)

Under **Settings → Integrations → Unite** an administrator can:

- create a connection (name, environment *sandbox* or *production*, App ID, App Key, and an optional "first token"),
- replace the credentials (the keys are *write-only*: never shown again after saving),
- choose **when to sync** (all day, at set times, or only on "Sync now") and press **Sync now**,
- pause/resume, bind a Location to a Unite clinic (refused while live bookings exist in the system being left),
- see doctors, and (later) map visit types.

**Settings → Needs attention** is the to-do list: unknown statuses, missing appointments, possible re-bookings, conflicts, and writes that need a person. Every booking shows a small badge: *Waiting for Unite*, *Needs attention* or *Missing in Unite*.

---

## 11. Safety rules that hold everywhere

- **Tenants never mix.** Every table is locked by tenant (row-level security). Another clinic group's connection or booking answers "not found", exactly like one that does not exist.
- **No real patient data outside production.** Tests use invented data only, including fixtures with the same field names and types as the sandbox's answers. (Two details are guesses, not observations: what Unite answers for a window with no appointments, and the wording of a refusal; the client treats "Success with no data" as an empty list and any other answer without rows as an error. A question for Unite.)
- **No personal data in logs, URLs, work items or alerts.**
- **One way in:** all Unite effects go through the one interface; only the one client touches the internet; only the poller/applier writes Unite data into bookings.

---

## 12. What is finished and what is not

**Finished and tested (against the simulator and a local imitation of Unite's web API):** everything above, including the configurable sync schedule, including the two-list read, the first load, absence handling, rebooking, the write machinery (switched off), alerts, the settings screens and the attention queue. A full simulated clinic day runs end to end.

**Checked read-only against Unite's real sandbox:** field names, token life, the two lists, slots and patient search. Reads only; no write; no money call.

**Not done yet (needs the owner or other people):**

1. **Live proofs with Unite** (agreement with the clinic and Unite): they decide the remaining unknowns and any live write test.
2. **Questions for Unite:** where a visit type can be read; patient search by name; how a create can name an existing patient; whether the "modified" time changes on every edit; the full list of status codes; rate limits; the production address and first token.
3. **AWS secret storage** (keys are stored only in memory/local file in development; production storage is a go-live task).
4. **Money (Finance) data:** a separate decision (Q-055) because Unite deletes after one read.
5. **An erased patient could come back** if a new appointment for the same PIN appears (to be fixed before the first real tenant).
6. **Real alert paging** and a staff screen to *send* writes (deliberately not built).
7. **Rotate the App Key and portal password** (they were shared in plain text earlier).

---

## 13. Where it lives in the code (for the people who check)

| Topic | Place |
|---|---|
| The one interface, both-lists helper | `src/platform/unite/api.ts` |
| The real client (calls, token, shapes) | `src/platform/unite/http.ts` |
| The simulator and its faults | `src/platform/unite/simulator.ts`, `simulated-api.ts` |
| The poller, pacer, windows | `src/platform/unite/poll.ts`, `windows.ts` |
| Write machinery and the live-write switch | `src/platform/unite/write.ts`, `src/modules/integration/unite-kinds.ts` |
| Alerts and daily check | `src/platform/unite/watch.ts` |
| Status codes | `src/platform/unite/status.ts` |
| Turning changes into bookings | `src/modules/integration/unite-sync.ts` |
| Admin routes, attention queue | `src/modules/integration/routes.ts`, `attention.ts` |
| Secret store | `src/platform/secrets/` |
| Staff screens | `apps/web/src/screens/settings/unite*.tsx`, `attention.tsx` |
| What the vendor documents and sandbox showed | `docs/status/UNITE-CONTRACT-GAPS.md` |
| Decisions | PADR-046, 047, 027, 061, 079 (proposed) |
| Close note and owner list | `docs/status/M3-CLOSE.md` |
