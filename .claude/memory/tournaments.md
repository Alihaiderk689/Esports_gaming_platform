---
feature: tournaments
status: stable
last_updated: 2026-11-28
backend_paths:
  - backend/tourny_regist/
frontend_paths:
  - frontend/src/pages/tournaments.jsx
  - frontend/src/pages/tournamentdetail.jsx
  - frontend/src/lib/registrationStatus.js
  - frontend/src/pages/createtournament.jsx
  - frontend/src/pages/edittournament.jsx
  - frontend/src/pages/mytournaments.jsx
  - frontend/src/pages/createhub.jsx
  - frontend/src/pages/admintournaments.jsx
  - frontend/src/components/tournaments/
related_docs:
  - docs/ARCHITECTURE.md#authorization-architecture (admin-review escalation)
  - docs/EDGE_CASES.md (Tournament lifecycle, Registration & team concurrency sections)
  - docs/SECURITY.md#business-logic--state-machine-invariants
---

# Tournaments (Tournament, Team, Registration, Announcement)

## What it does

The core domain app: `Tournament` creation/approval/publishing, team formation, player registration and check-in, and announcements. Owned by an approved `Organizer` (organizer.md).

## How it works

**Service layer** (unusual for this codebase — most apps don't have one): `lifecycle.py` (submit/resubmit/cancel/reschedule/duplicate, check-in), `validation.py`, `emails.py`. Exists specifically so the organizer's self-service endpoint and the admin-approval path can call the *exact same* functions — see admin-review-disputes.md for why.

**Check-in has two endpoints over one service function** (`lifecycle.set_check_in`):
- `PATCH /api/registrations/<pk>/check-in/` — `RegistrationCheckInView`, staff/organizer (`IsTournamentStaffOrAdmin`). The desk-side action; can wave in a `PENDING` registration on a free tournament.
- `PATCH /api/registrations/<pk>/self-check-in/` — `RegistrationSelfCheckInView`, the registration's **own player only** (ownership check → `404`, not `403`, so registration ids can't be probed). Additionally enforced by `lifecycle.self_check_in_availability`: tournament `APPROVED`, no bracket yet, registration `APPROVED` outright, and `check_in_start`/`check_in_end` window open. For a team tournament the captain is `Registration.player`, so the captain checks the whole team in as one act; members have no separate check-in (a half-checked-in roster would be meaningless).

Both directions (check in / undo) are governed by the same window, so a mis-click is correctable until the window shuts and not after.

**Key models** (`models.py`):
- `Tournament` — owned by an `Organizer`; two independent axes: `status` (draft/pending/approved/rejected/cancelled) and `is_published` (visibility) — a tournament can be admin-approved but still hidden until the organizer publishes it. `game`/`team_size`/`bracket_format` are frozen once any registration, team, or bracket exists (`TournamentUpdateSerializer`) — resending the same value is fine, only an actual change is blocked.
- `Registration` — one per player per tournament (`UniqueConstraint`); `checked_in` gates bracket eligibility; `seed` (nullable) is a manual override consumed by `brackets.services.seed_players` ahead of registration-order fallback.
- `Team`/`TeamMembership` — team-based tournaments, joined via `invite_code`; `is_locked` freezes self-service join/leave once competitive activity starts (staff-only unlock/substitute after that).
- `Announcement` — organizer-posted, visible per `IsPublicOrOwner`.

**Lifecycle actions and the admin-review escalation pattern**: cancelling a tournament/registration or resetting a bracket checks "is this safe?" (no registrations yet / no bracket yet); if unsafe, raises `NeedsAdminReview` instead of executing — the view catches it, creates an `AdminReviewRequest`, returns `202`. See admin-review-disputes.md for the full pattern (also used by `brackets`). The safety check lives *inside* `lifecycle.py`'s functions, not the view, so a future third caller gets the same protection automatically (`tourny_regist/tests.py:ServiceLayerInvariantTests` proves this by calling the function directly with no view in between).

**Rescheduling** updates `starts_at`/`ends_at`/`registration_deadline` in place and logs old values to `AuditLog.metadata` — no separate `POSTPONED` status. **Duplicating** copies only configuration (game, format, venue, contacts), never participants/brackets/documents — new tournament starts `DRAFT`.

## Invariants & gotchas

- **Concurrency**: `RegistrationCreateView`/`TeamRegisterView`/`TeamJoinView`/`TeamCreateView` all lock the `Tournament` row (`select_for_update()`) for their whole check-then-create sequence — this was a real, found-and-fixed race (overselling the last slot; a player joining two teams at once). Any new check-then-act flow on `Tournament`/`Team`/`Registration` state must follow this same pattern.
- **Bracket-frozen state**: once `hasattr(tournament, 'bracket')`, check-in status is frozen both directions and hard-deleting a registration is blocked entirely — withdrawal past that point must go through `disqualify_registration`/`cancel_registration`, which know how to unwind a live match (auto-forfeit). Don't add a new registration-mutating endpoint without checking this.
- **Terminal statuses**: `RegistrationReviewSerializer` treats `DISQUALIFIED`/`CANCELLED` as terminal (can't be reinstated via a plain `PATCH {"status": "approved"}`) — reviewing `APPROVED` ↔ `REJECTED` is still allowed (e.g. fraudulent payment proof discovered after approval).
- **Duplicate review requests**: `AdminReviewRequest.Meta` has a partial `UniqueConstraint` (one `pending` request per target+type) — a retried cancel click is a clean no-op (caught `IntegrityError`), not a queue of duplicates.
- Substituting a team member only swaps the roster (`TeamMembership`), never `Match.player1`/`player2` — can't retroactively rewrite who played a completed match.
- `brackets` is decoupled via a plain `tournament` FK, not a tight coupling — see brackets.md for where the boundary is and the lock-ordering rule that governs anything touching both apps.
- **"No check-in window configured" means self-service is OFF, not open forever.** A tournament with both `check_in_start` and `check_in_end` null hasn't opted into self check-in: `self_check_in_availability` refuses with a reason naming the organizer fallback, and the organizer's endpoint keeps working unchanged. Setting only one bound is valid and means open-ended in the unset direction. Don't "fix" the null case into an always-open window — a player could then check in months early.
- **`set_check_in` locks the Tournament row and deliberately not the Registration row.** The Tournament lock is the one that matters (bracket generation takes it before reading `registrations.filter(checked_in=True)`, so a check-in can no longer land between generation's read and its commit), and it also serializes two concurrent check-ins of the same registration, making the "already checked in" check race-free without a second lock. Adding a Registration row lock *as well* would create a Tournament→Registration order that inverts `cancel_registration`/`disqualify_registration` (which lock Registration first) — don't.
- **The self check-in affordance is computed server-side, not in JS**: `RegistrationSerializer` exposes `can_self_check_in`, `can_self_check_out` and `self_check_in_blocked_reason`, and the frontend only renders them. All three are computed **only for the registration's own player** — partly because nobody else can self check in, partly because the organizer's roster list renders this serializer once per row and evaluating the window + a bracket lookup per row would add a query per participant to the most-loaded management page.
- **Frontend check-in affordance is derived from one shared source of truth**: `frontend/src/lib/registrationStatus.js:canCheckIn(registration, hasFee)` — both `RegistrationRow` and `RegistrationDetailDialog` in `tournamentdetail.jsx` call it (or share its `TERMINAL_NEGATIVE_STATUSES` list). They previously implemented this independently and drifted: the dialog only excluded `rejected`, so a `cancelled`/`disqualified` registration still showed an active "Check in" button there (though not in the table row). The backend (`RegistrationCheckInView`) was always correctly authoritative regardless — this was purely a frontend affordance bug. Don't reintroduce a second inline copy of this logic.
- `TournamentSeedingView`/`TeamSubstituteView` now validate that `registration_id`/`seed`/`outgoing_player_id`/`incoming_player_id` are actually numeric before using them (→ `ValidationError`/400) — previously a malformed value reached a bare `int()`/ORM pk coercion and 500'd.
- `AdminTournamentListView`/`AdminOrganizerListView` (organizer.md) now paginate (`core.pagination.StandardResultsPagination`, 20/page) — response shape is `{count, next, previous, results}`, not a bare array. `AdminUserListView` (auth.md/core) too, same pagination class. Public-facing list endpoints (`/api/tournaments/`, `/api/players/`, `/api/partners/`) were deliberately left unpaginated — staff-only admin lists are the more plausible "grows unbounded over time" case, and changing a public endpoint's response shape has more consumers to keep in sync for less benefit.

## Known edge cases

`docs/EDGE_CASES.md`'s "Tournament lifecycle" and "Registration & team concurrency" sections document several real, found-and-fixed gaps here (raising `team_size` after registration, hard-deleting a registration post-bracket, checking in after a bracket exists, reinstating a disqualified registration) — read before touching any registration/team/tournament state-mutating endpoint.

## Change log

- 2026-11-28 — `pages/tournaments.jsx`: dropped the unconditional `GET /api/organizer/status/` probe (it ran even for logged-out visitors, returning 401) in favour of `user.organizer_status` from the session — see auth.md/organizer.md. The "create tournament" affordance now derives from that field. Also `components/tournaments/TournamentCard.jsx` gained `loading="lazy"`/`decoding="async"` and a bundled local fallback image in place of the external `placehold.co` URL; **its memoization was deliberately left alone** (still not `React.memo`'d, and `visibleTournaments` in `tournaments.jsx` is still filtered unmemoized on every render — a known open item from the performance audit, not an oversight).
- 2026-11-28 — **Added player self check-in** (new feature, previously organizer-only — a gap for any event big enough that checking in every entrant by hand is the bottleneck). New `lifecycle.set_check_in`/`self_check_in_availability`/`check_in_window_state`; `RegistrationCheckInView` refactored to call the service (its behavior is unchanged — the existing `TournamentRegistrationApiTests` check-in tests all still pass untouched, which is the regression guard for that refactor); new `RegistrationSelfCheckInView` + `registrations/<pk>/self-check-in/` route; three new `RegistrationSerializer` affordance fields; new `SelfCheckInPanel` in `tournamentdetail.jsx`, rendered **outside** the `registration_currently_open` gate on purpose (registration closes at `starts_at`, which is exactly when check-in happens — gating it there would hide the panel precisely when it's needed). The `check_in_start`/`check_in_end` fields already existed on the model and in the create/edit forms but **nothing read them anywhere** before this; they are now the self-service window. Tests: `tourny_regist/tests.py:SelfCheckInTests` (22) + `CheckInServiceInvariantTests` (service called directly, no view).
- 2026-08-30 — Production-hardening pass: fixed the check-in-affordance drift between `RegistrationRow`/`RegistrationDetailDialog` (extracted `frontend/src/lib/registrationStatus.js`); added input validation to `TournamentSeedingView`/`TeamSubstituteView` (malformed ids/seeds now 400, not 500); added pagination to `AdminTournamentListView`.
- 2026-08-28 — Initial memory file seeded from `CLAUDE.md` + `docs/ARCHITECTURE.md`/`EDGE_CASES.md`/`SECURITY.md`. No code changes made.
