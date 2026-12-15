# FOLK Class Attendance: one permanent QR per residency

Status: **All five phases built.** One item from the plan was deliberately not done (mirroring into the old `attendance` table, see below).

Phase 5 as built (tests in `test/checkin-hardening.test.js`):
- **Location check** per residency (`geoMode` off / flag / block, centre + radius). The page asks for the phone's position only when the mode is on. Flag: still marked, shown as "far from centre" in the attendance list and counted on the past-classes row. Block: refused (`too-far` / `needs-location`) before any member is created. The centre's coordinates are never sent to the public page, only the mode.
- **WhatsApp code** per residency (`requireOtp`): reuses the login OTP service (5-minute codes, resend and attempt limits). The number must be proven before lookup or check-in; a signed 15-minute proof is tied to that one number. A remembered phone (device token) skips it. Codes are only sent while a class is open.
- **Replace QR** (admin): new slug, old ones kept as aliases that answer "this QR was replaced". Also a confirm dialog in the UI.
- **CSV export** for managers: date, class, name, phone, visitor, home residency, source, flagged, distance, time; cells that start with `= + - @` are prefixed so spreadsheets keep them as text.
- **Attended elsewhere**: a residency sees its own members who went to another residency's class.
- **Not done:** mirroring class attendance into the old `attendance` table. That table keys on events and already has two incompatible row shapes (KNOWN_ISSUES #4); mirroring would add a third. Class attendance has its own report and CSV instead. Say if you still want the Check-in page to list it.

Phase 4 as built: server `residency.service.js` + `residency.routes.js` (endpoints listed in the README, tests in `test/residency.test.js`), client `features/residencies` (admin: list, create/edit, open one) and `features/my-residency` (a member's own). One shared `ResidencyView` shows stats, upcoming classes with Cancel / Move / Restore / Add a class, the weekly class day, past classes with an attendance list (manual add/remove), the QR with copy link and PNG download, and members (admin: add, remove, "can change schedule" switch). Nav: **Residencies** (admin, Team group) and **My residency** (shown only when the member has a residency). The class rule is a `weekly_programs` row with `kind: 'class'`, hidden from the public weekly timetable. Differences from the sketch: assignment lives inside each residency (not on the devotees page), and the per-residency report is the "Past classes" panel (counts, new, visitors) rather than a separate page; CSV export is left to phase 5.

Phase 3 as built (client, `folk-client/src/features/checkin`, route `src/app/a/[slug]`): the page behind the QR. A small state machine (`hooks/useCheckin.js`): loading, then either a message (not a class day / cancelled with the admin's note / not open yet / closed / paused / QR not found, each with the next class), or one tap when the phone is remembered, or phone number, then "Is this you, Ravi K.?", or the first-time form (name, gender, city, college, year of study, spiritual guide dropdown of FOLK guide names), then a confirmation (with a visitor welcome when it is another residency). The device id and token live in localStorage (`lib/storage.js`); times are shown in the residency's timezone. The page is `noindex`, disallowed in robots.txt, and standalone (no site chrome). Build and lint pass; it was **not exercised in a real browser** here (none available), so click through it once on a phone before printing posters.

Phase 2 as built: `getCheckinContext`, `lookupAttendee`, `submitCheckin` ([classAttendance.service.js](../src/services/classAttendance.service.js), routes in `checkin.routes.js`, tests in `test/checkin.test.js`).
- `submitCheckin` replies with a `status`: `marked`, `already-marked`, `needs-profile` (number unknown, the page now shows the form and sends it back), or `unavailable` (not a class right now; carries the same state data as the context call).
- First-time members are saved as `users` rows with the deterministic id `guest_<hash of phone>` (so two simultaneous submits cannot create two people), `stage: new`, `center` = the residency, no home residency until an admin assigns one, and the guide fields filled from the chosen FOLK guide.
- Device token = HMAC-signed `{userId, issued-at}`, 180 days, set `ATTENDANCE_TOKEN_SECRET` in production. It is returned on every successful check-in.
- Phone-guessing control: 8 different numbers per device per hour (device id is sent by the page; IP is the fallback), plus generous per-IP caps because a whole class shares one Wi-Fi address. The device id is client-chosen, so this slows guessing rather than stopping a determined attacker; OTP (phase 5) is the real fix.
- Geofence and OTP are not implemented yet (phase 5); the `geo`, `geoMode` and `requireOtp` residency fields exist but are ignored.

Phase 1 as built (differences from the sketch below are in bold):
- Migration `005_residency_attendance.sql`: tables `residencies`, `class_sessions`, `class_attendance`; `users` gains `residency_id`, `residency_manage`, `college`, `study_year`.
- `class_sessions` has a **`slot` column** (the weekly programme id for a rule class, `extra-HHMM` for a one-off). Its id is `<residencyId>_<date>_<slot>` and `(residency_id, date, slot)` is unique, so creating a session on first scan is idempotent under concurrent scans.
- The weekly class rule is a `weekly_programs` row with **`kind: 'class'` and `residencyId`** (a generic collection, so no migration).
- `src/services/classSchedule.js`: pure "which class is this scan?" logic (timezone-aware, midnight, DST, cancel/move/extra, windows). `src/services/classSession.service.js`: look up by slug, create the session row, cancel / restore / move / add extra class with the permission check.
- `policies.js`: residency data readable only by that residency (admin: all), no browser writes to the three new tables, and `residencyId` / `residencyManage` / `modules` writable by admins only. `canViewResidency` / `canManageResidency` are the checks every later endpoint uses.
- Tests: `class-schedule` (pure), `class-session` (Postgres), `residency-policy`.
- Also fixed while here: the legacy import (migration 002) failed for any table that later migrations had added columns to, and `rollback` left tables added after migration 001 behind. Both were already broken by migration 004; the migration tests expected only 001-003.

## 1. Goal

- Every FOLK residency gets **one permanent QR code**. It is printed once and never replaced.
- The QR only records attendance **on that residency's FOLK class day**. On any other day it says "No class today, next class is Sunday 17 Aug, 5:30 PM".
- The class day comes from the **admin portal** (weekly rule plus dated changes). The QR picks up every change on its own, because it carries no date or schedule.
- A scanner the system has not seen before fills a short form, then is marked present. A returning scanner is marked present in one tap, with no form.

## 1a. Who is who (terminology used in this doc)

| Term | Meaning here |
| --- | --- |
| **FOLK member** | A friend of Lord Krishna (FOLK): a student or youth who attends the class. They scan the QR, they are the people being counted. A new FOLK member is added through the scan form. |
| **Devotee / preacher** | The person who looks after a residency and its FOLK members. Admin assigns them to a residency. They see its attendance and, if admin switches it on, change its class date and cancellations. |
| **Admin** | Manages everything: creates residencies, assigns preachers and members, edits any schedule. |

Where the sections below say "devotee" in a permissions table or the Residency page, read **preacher**. Where they say a person who scans, read **FOLK member**. The database role value stays `devotee` for both (existing enum), and what separates them is the admin-set `residency_manage` switch plus the preacher view of their residency. Whether FOLK members themselves also get an app login to see the Residency page is open question D9.

## 2. Core idea: the QR holds an address, not a decision

```
QR  ──►  https://<app>/a/<residency-slug>        (static, never changes)
                       │
                       ▼   at scan time, the server decides:
        residency ──► today's class session? ──► person known? ──► mark present
        (by slug)     (admin schedule + overrides,   (device token, else phone)
                       evaluated in residency's
                       timezone, right now)
```

The QR encodes only an opaque, non-secret **residency slug** (e.g. `/a/vzg-resi-7k3q`). Everything that can change (class day, time, cancellation, who is allowed) is read from the database at scan time. That is why the admin never needs to regenerate or reprint a QR.

Why the slug is not a secret: a permanent QR can be photographed and forwarded, so secrecy would not hold. Protection comes from the rules in section 7 (class-day and time window, one mark per person per session, rate limits, optional extras).

## 3. Where this fits in the existing system

What I found in the repo:

| Existing | Relevance |
| --- | --- |
| `attendance` table, id `<eventId>_<userId>`, unique `(event_id, user_id)` | Per-event check-in. Rows are inconsistent (`On-time` vs `present`, see `KNOWN_ISSUES.md` #4). |
| `verifyAttendance` + `event_secrets` | A per-event token flow for signed-in users only. It does not fit: tokens are per event and the user must be logged in. |
| `weekly_programs` (day 0-6, time, endTime, location, active), admin-only writes, public reads, UI in `features/weekly-schedule` | This is the "FOLK class day" setting the admin already edits. We extend it rather than build a second schedule. |
| `users` (`manual_<uuid>` profiles, `phone_normalized`, `stage`, `guide_id`) | The person record. Unknown scanners become a user row, so attendance joins to the same devotee data. |
| `handleOnCall` public endpoints (`/sendOtp`) plus `rateLimit.js` | Pattern for unauthenticated endpoints. Reused for the scan endpoints. |
| No `residency` entity | `hostel_listings` are rooms/beds, not centres. A new `residencies` table is needed. |
| Client `features/attendance`, `components/qr/*`, Next `app/residency/page.jsx` | Staff attendance UI and QR rendering exist. The public scan page is new. |

Backend conventions to follow: typed schema file in `src/db/schema/`, numbered SQL migration, policy entry in `policies.js`, route file + controller + service, `node:test` suite.

## 4. Data model

New or changed tables (all Postgres, via the existing schema DSL and a migration `005_residency_attendance.sql`).

### 4.1 `residencies` (new)

| Column | Notes |
| --- | --- |
| `id` | auto id |
| `slug` | **unique, immutable**, the only thing in the QR. Random, unguessable-ish, e.g. `vzg-` + 6 base32 chars |
| `name`, `address`, `mapUrl` | display on the scan page |
| `timezone` | default `Asia/Kolkata`. All "today" logic uses this |
| `active` | inactive residency shows "attendance is paused" |
| `geo` (lat, lng, radiusM) | optional, for the geofence check (section 7) |
| `checkinOpensMin`, `checkinClosesMin` | default window around class start, e.g. opens 60 min before, closes 120 min after start |
| `requireOtp` | optional, off by default (section 7) |
| `headId` | optional: folks_head / admin who owns the report |

### 4.2 Class schedule: extend `weekly_programs`

Add nullable `residency_id` and `kind` (`class` or other). A weekly program row with `kind = 'class'` and a `residency_id` is the **standing rule** ("Sunday 17:30 to 20:00 at this residency"). Existing rows keep working (`residency_id` NULL means a general public timetable item, not attendance-enabled). This keeps one admin UI for the timetable.

### 4.3 `class_sessions` (new): the dated truth

One row per residency per class occurrence. This is what the QR actually resolves against.

| Column | Notes |
| --- | --- |
| `id`, `residencyId`, `programId` (nullable), `date` (local date), `startsAt`, `endsAt` (timestamptz) | |
| `status` | `scheduled`, `cancelled`, `rescheduled` (moved away from its rule date) |
| `origin` | `rule` (generated from weekly rule) or `admin` (one-off / moved / extra class) |
| `note` | shown to scanners ("Class moved to Monday due to Ekadashi") |
| unique | `(residency_id, date, program_id)` |

Sessions are **materialised lazily plus ahead of time**: a scheduled job (or the first scan/admin page view) creates sessions for the next N weeks from the weekly rules. Admin date edits write or modify a session row. Resolution order at scan time:

1. A session row for today's local date (override or generated): use it.
2. Else, if a rule matches today's weekday and no `cancelled`/`rescheduled` row exists for it: create the session on the fly (idempotent, via the unique index) and use it.
3. Else: not a class day.

So a rule change in the admin portal takes effect on the next scan, and a one-off change (cancel, move, add an extra class) is just a row. The QR is untouched in all cases.

### 4.4 `class_attendance` (new)

I recommend a **new table** rather than reusing `attendance`, which already has two incompatible row shapes and an event-centric key.

| Column | Notes |
| --- | --- |
| `id` | `<sessionId>_<userId>` (deterministic, like today) |
| `sessionId`, `residencyId`, `userId` | `unique(session_id, user_id)` makes the scan idempotent |
| `method` | `residency-qr`, `staff-manual`, `staff-qr` |
| `source` | `new-guest`, `device-token`, `phone`, `login` |
| `isVisitor` | true when the person's home `residency_id` differs from the session's residency (see 5a) |
| `markedAt`, `markedBy` | |
| `deviceId`, `ipHash`, `distanceM` | audit/anti-abuse, not shown to users |

Reports join this with `users`. A later phase can mirror rows into `attendance` if the existing Check-in page should show them (see decision D5).

### 4.5 People: reuse `users`

- **Home residency:** new `users.residency_id` (one home residency per devotee). Only an **admin** can write it, enforced in `policies.js`, so a devotee can never change their own or anyone else's residency. Admin assigns it from the devotees page (single or bulk).
- **Manage right:** new `users.residency_manage` (boolean, admin-set). See section 5b.

- Unknown scanner = a **new FOLK member**: create a `users` row, id `guest_<uuid>` (same idea as `manual_<uuid>`), `stage = new`, `phone`/`phone_normalized` set, `center` = residency name, `guide_id`/`guide_name`/`guide_phone` = the spiritual guide they picked. The `role` column keeps the value `devotee` internally (it is the existing enum), but in the product they are called FOLK members. If they later sign in with the same phone, the existing phone index links the login to this row (merge rules in phase 4).
- Identity key: `phone_normalized` (already indexed, already used for OTP login).
- **Registration form for a new FOLK member** (shown only when the phone number is not found): **name, phone, gender, city, college, year of study, spiritual guide**. Spiritual guide is a dropdown showing the **names of the FOLK guides**, who are the devotees with the existing `folks_head` role (this residency's guides first), plus "Not yet / not sure". The public form receives only each guide's id and display name, never phone, email or any other profile data (it comes with `getCheckinContext`). The choice fills the existing `guide_id`, `guide_name` and `guide_phone` columns, so the member immediately appears in that guide's "my members" list. Optional consent checkbox for WhatsApp updates. `users` has no columns for college or year yet, so migration 005 adds `college` (text) and `study_year` (text, e.g. 1st, 2nd, 3rd, 4th, PG, Working).

## 5. Scan flow (public page `/a/<slug>`)

New Next route `app/a/[slug]/page.jsx` (public, no login, mobile first, no app shell). It calls three public endpoints.

```
GET page ──► getCheckinContext {slug, deviceToken?}
   returns one of:
   ├ NOT_FOUND / PAUSED                → "This QR is not active"
   ├ NO_CLASS_TODAY  {nextClass}       → "Next class: Sun 17 Aug, 5:30 PM"
   ├ CANCELLED       {note, nextClass} → "Today's class is cancelled: <note>"
   ├ NOT_OPEN_YET    {opensAt}         → "Check-in opens at 4:30 PM"
   ├ CLOSED          {closedAt}        → "Check-in has closed"
   └ OPEN {session, knownPerson?}
          ├ knownPerson (device token valid) → "Hare Krishna, Ravi! [Mark me present]"
          └ unknown → phone field first (below)

phone entered ──► lookupAttendee {slug, phone}
          ├ found     → show masked name "Ravi K." → [Yes, mark me present]   (no form)
          └ not found → registration form (name, gender, city, guide...)

submit ──► submitCheckin {slug, phone, profile?, deviceToken?, geo?}
          → creates user if needed, inserts class_attendance (unique), returns
            {status: 'marked' | 'already-marked', deviceToken}
```

Key points:

- **Phone first, form only if needed.** A returning FOLK member types a number (or taps once on a trusted device) and is done. The form appears only when `lookupAttendee` finds nothing.
- **Device token.** After the first successful check-in the server returns a signed token (HMAC, like `utils/crypto.js`) stored in `localStorage`/cookie. Next scan on that phone shows one tap, no typing. If the token is missing or invalid, it falls back to the phone number.
- **Already marked** is a success state ("You're already marked present for today"), not an error.
- Signed-in app users skip all of this: the page sees their Firebase token and uses their uid.
- Today's class and its window are always computed on the **server** in the residency timezone. The client clock is never trusted.

### Server endpoints (public, `handleOnCall`, rate limited)

| Endpoint | Purpose | Limit (per IP, draft) |
| --- | --- | --- |
| `getCheckinContext` | resolve slug to a state (above) | 120 / 15 min |
| `lookupAttendee` | phone to masked name or not found | 30 / 15 min, plus 5 distinct phones / device / hour (prevents phone enumeration) |
| `submitCheckin` | create person if needed and mark present | 30 / 15 min |

Staff and admin endpoints (auth required):

| Endpoint | Role |
| --- | --- |
| `saveResidency`, `listResidencies` | admin (a devotee only reads their own residency) |
| `getResidencyQr {residencyId}` | admin: returns the permanent URL (and a print-ready poster in the UI) |
| `saveClassSession` (move, cancel, add extra, note) | admin, or a devotee with manage right for their own residency |
| `getClassAttendance {sessionId or range}` | admin, or any devotee of that residency (own only) |
| `markClassAttendanceManual`, `removeClassAttendance` | admin, or devotee with manage right (own residency) |
| `assignResidency {userId, residencyId}` | admin only |

Writes that go through the generic `/dbCommit` are blocked for these tables (policy: staff read, server-only write), so every mark goes through the service and its rules.

## 5a. Visiting another residency's class

A FOLK member can attend **another residency's class**. They scan that residency's QR like anyone else:

- They are recognised (device token or phone), so no form. The row is saved with `isVisitor = true`.
- Their **home residency never changes**. Scanning another QR does not move them.
- The host residency's count shows "42 present (6 visitors)". Visitors appear in the host list tagged with their home residency, and in their own home residency's data as "attended elsewhere".
- A person with no home residency yet (a new FOLK member) is attendance-only until an admin assigns them one.

## 5b. Who can see and change what

| Action | Admin | Devotee assigned to residency A with manage right | Devotee in A without manage right | Devotee of another residency B |
| --- | --- | --- | --- | --- |
| Create or pause a residency, print QR | yes | no | no | no |
| Assign a devotee to a residency | yes | **no** | no | no |
| See A's attendance, member count, trends | yes (all) | yes (A only) | yes (A only) | no (only B) |
| Change A's class day/time, cancel, move, add extra | yes (all) | yes (A only) | no | no |
| Manually add/remove an attendance row for A | yes | yes (A only) | no | no |
| Change a devotee's residency | yes | **no** | no | no |
| Scan A's QR to attend as a visitor | n/a | yes | yes | yes |

Rules are enforced on the server, not the UI: every staff-style endpoint takes a `residencyId`, then checks `user.role = admin` or `user.residency_id = residencyId` (and `residency_manage` for changes). A devotee's own residency comes from the database, never from the request. So a devotee of B who sends A's id gets `permission-denied`.

What a devotee sees in the app is a **Residency** page scoped to their home residency: next class (date, time, status), this week's present count and list, past classes and trend, and (with manage right) the schedule editor.

## 6. How the QR adapts to admin changes

| Admin does | What happens | QR |
| --- | --- | --- |
| Changes the weekly class day (Sunday to Saturday) | rule row updated, future sessions regenerated | same |
| Moves one class to another date | session for the old date set `rescheduled`, new date session added | same |
| Cancels a class (festival) | session `cancelled` with a note | same, scanner sees the note |
| Adds an extra class | session with `origin = admin` | same |
| Changes class time or window | session or residency settings updated | same |
| Pauses a residency | `active = false` | same, shows "paused" |
| Opens a new residency | new `residencies` row, new slug, poster printed once | new QR, only for the new residency |

Break-glass only: if a QR is abused, an admin can **rotate** the slug. The old slug is kept as an alias that shows "this QR was replaced, ask a volunteer" instead of failing silently. Normal operation never needs this.

## 7. Abuse and correctness controls

A permanent QR can be photographed and shared with someone who is not at the class. Layers, cheapest first:

1. **Class-day and time window** (always on): the main protection. It only works when class is on, and only within the window.
2. **One mark per person per session** (DB unique constraint): safe under double taps and retries.
3. **Rate limits and phone-enumeration limits** on the public endpoints. `lookupAttendee` only returns a masked name, never other profile data.
4. **Optional geofence** (`geo` on the residency): the page sends coordinates, the server checks the distance. The result is stored (`distanceM`). Policy per residency: `off`, `flag` (mark but flag for review), or `block`. Default `flag`, because GPS indoors is unreliable.
5. **Optional OTP** (`requireOtp`) for first registration only, using the existing WhatsApp OTP flow. This stops someone checking in a friend's phone number, at the cost of WhatsApp messages and friction. Default off, turn on if proxy attendance shows up.
6. **Audit trail**: device id, hashed IP, source, and who marked manually, so admins can review odd patterns.

Honest limitation: with a static QR and no OTP, a person who knows a FOLK member's phone number and is at the venue could mark that devotee present. Without making the QR dynamic (which you ruled out), the controls above reduce this but do not eliminate it.

## 8. Admin portal (devotee admin panel) changes

- **Residencies** page: list, add, edit, pause. Each shows its permanent QR with *Download poster* and *Copy link* (reuse `components/qr/QRView.jsx`).
- **Class schedule** (extend the existing Weekly Schedule page): pick the residency, set the weekly class day, time and check-in window. Below it, a month calendar to cancel, move, or add a one-off class, each with a note.
- **Attendance report**: per session and per residency: present list, new vs returning, trend over weeks, export CSV. Manual add/remove for volunteers.
- Folks_head sees only their residency (needs a `users.residency_id`, see D3).

## 9. Delivery phases

| Phase | Scope | Result |
| --- | --- | --- |
| 1. Data and rules | migration 005, schema files, policies, `residencies` / `class_sessions` / `class_attendance`, session resolver (pure function, heavily unit tested: weekdays, timezone midnight, cancellations, moved classes, windows) | tested core, no UI |
| 2. Public API | the three public endpoints, device token, rate limits, HTTP tests | scannable via API |
| 3. Public scan page | `/a/[slug]`, all states and the form | the QR works end to end |
| 4. Admin UI | residencies, QR poster, schedule and exceptions, reports; guest to login merge rules | admins self-serve |
| 5. Hardening | geofence, optional OTP, manual corrections, CSV export, optional mirror into `attendance` | production ready |

Phases 1 to 3 give a working system for one residency; the rest layer on.

## 10. Decisions to confirm before I start

| # | Question | My default if you say "go" |
| --- | --- | --- |
| D1 | ~~What is a residency?~~ Admin creates residencies and assigns devotees (confirmed). Still to confirm: is it a physical centre, separate from the hostel rooms? | Physical centre, new table independent of `hostel_listings` |
| D2 | One class per week per residency, or sometimes more than one? | Model allows many, UI starts with one |
| D3 | ~~Scoping~~ Confirmed: devotees see only their own residency and cannot change anyone's residency. **New:** may *every* devotee of a residency change the class date/cancel, or only ones the admin marks? | Only those with the admin-set manage switch (safer). One setting flips it to everyone |
| D4 | Verification strength for unknown scanners: phone only, or phone plus WhatsApp OTP? | Phone only plus time window, geofence as `flag`, OTP switchable per residency |
| D5 | Should class attendance appear in the existing Check-in page and member profiles? | Separate table now, mirror to `attendance` in phase 5 |
| D6 | Check-in window around class start | Opens 60 min before, closes 120 min after start, editable per residency |
| D7 | Is "Asia/Kolkata" the timezone for every residency? | Yes, stored per residency anyway |
| D8 | Can a devotee belong to more than one residency? | No, one home residency; visiting is handled by scanning (5a) |
| D9 | Do plain FOLK members get an app login and a Residency page, or only the preacher/devotee and admin? | Only preachers and admin see the residency data; FOLK members just scan |
| D10 | Which people appear in the spiritual guide dropdown: all `folks_head` users, or only guides assigned to that residency? | Guides assigned to the residency first, then all other guides; "Not yet / not sure" always available |
