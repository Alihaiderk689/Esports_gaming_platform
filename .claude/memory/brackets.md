---
feature: brackets
status: stable
last_updated: 2026-11-28
backend_paths:
  - backend/brackets/
frontend_paths:
  - frontend/src/pages/bracketpage.jsx
  - frontend/src/components/brackets/
related_docs:
  - docs/ARCHITECTURE.md#concurrency-rules (lock ordering, quoted in full)
  - docs/ARCHITECTURE.md#bracket-generation-backendbracketsservicespy
  - docs/EDGE_CASES.md (Bracket engine section)
---

# Brackets (generation, progression, lock ordering)

## What it does

Bracket generation and progression for all supported formats, decoupled from `tourny_regist` via a plain `tournament` FK. `Match` nodes link forward via `next_match`/`next_match_slot` (winner path) and `loser_next_match`/`loser_next_match_slot` (loser path, double-elim).

## How it works

**`services.py` (~1500 lines) is the important file** — this is one of only two apps with a real service layer (the other is `tourny_regist`), because bracket generation is a graph-construction problem with real invariants (no fabricated players, no one-loss elimination in double-elim bugs, deterministic seeding).

All formats pull players from `tournament.registrations.filter(checked_in=True)`, ordered by registration time — that order *is* the seeding rank. Each `generate_*_bracket(tournament)` is a pure builder creating `Bracket`+`Match` rows:

- **Single elimination** — pads to next power of two (`_seed_order`/`_seed_slots`, byes land on top seeds), auto-completes round-1 byes immediately via `complete_match`.
- **Double elimination / 3-game guarantee** — share `_build_double_elim_core`: winners bracket, then `_pair_losers`/`_drop_in` thread losers into the losers bracket. 3-game guarantee adds one bonus match (`Match.Side.GUARANTEE`) for round-1 double-losers. Both require an exact power of two (double-elim ≥4, guarantee3 ≥8) — enforced via `ValidationError`, not silently rounded. `_build_losers_bracket` builds the losers bracket from the *actual* winners-bracket topology round by round, not the classic fixed seed-round/drop-in formula — this is why non-power-of-two fields still work correctly for these formats too, not just single elim.
- **Round robin** — standard circle-method (`_round_robin_rounds`).
- **Swiss** — round 1 by registration order; later rounds by `standings()`, avoiding rematches where possible (`_have_played`), falling back to one if pairing gets stuck. Generated one round at a time; `generate_next_swiss_round` refuses to advance until every match in the current round is `COMPLETED`.
- **Group stage + playoff** — two explicit phases: `generate_group_playoff_bracket` (split into round-robin groups) then `generate_group_playoff_bracket_phase2` (called separately once group play finishes; top standing per group feeds `_build_single_elim`).

`complete_match(match, winner, score)` is the single place that advances winners/losers into whatever `next_match`/`loser_next_match` pointers reference. **Any new bracket format must still terminate in matches wired through these same pointers.** `standings(tournament, players=None)` ranks by completed-match win count, ties broken by registration order.

## Player-reported results (`MatchResultReport` + `report_match_result`)

Two players can settle an ordinary match between themselves instead of every result waiting on the organizer. `MatchResultReport` (one row per reporter per match, unique-constrained) holds each side's claim; `services.report_match_result(match, reporter, reported_winner, score)` returns `(outcome, report, opponent_report, dispute)` with exactly three outcomes (`ReportOutcome`):

- **`AWAITING_OPPONENT`** — stored, match stays `READY`.
- **`CONFIRMED`** — both claims name the same winner → the match is completed **through `complete_match`**, so advancement, locking and champion finalisation are the same code path an organizer-entered result takes. Only the *winner* has to match; scores are free text ("2-1" vs "2 - 1" isn't a disagreement), and the confirming reporter's score falls back to the opponent's when blank so a confirmation can't blank out a score already on record.
- **`CONFLICT`** — the claims disagree → a `core.models.Dispute` is filed against the `Match` and **nothing about the result changes**. `filed_by` is the second reporter (whose submission raised the objection), not null: it keeps the dispute visible through the existing self-service paths, and `DisputeSerializer` would simply omit a null filer's field. The description states both claims so it doesn't read as one-sided.

Endpoints: `POST/GET /api/matches/<pk>/report/` (`MatchResultReportView`) and `GET /api/tournaments/<pk>/result-reports/` (`TournamentResultReportsView`, one request for the whole bracket page rather than one per match; staff/organizer see all, a participant sees their own matches', a spectator gets an empty list).

**Invariants worth knowing before touching this:**
- **Participants only, never staff/the organizer** — they have `MatchResultView`, which writes the result authoritatively. A staff POST here gets a `403` pointing at that endpoint, deliberately rather than creating a second, weaker way to do the same thing.
- **Once two claims disagree the match is frozen to further self-reporting**, including the reporter capitulating to the opponent's claim. Otherwise the loser of a dispute could quietly "resolve" it after the organizer had started ruling, changing the dispute's subject underneath it. A player *may* freely correct their own claim until the opponent files one (`update_or_create`, not a second row).
- Contested state is **derived from the two reports**, not from looking up an open Dispute — so an unrelated conduct dispute on the same match doesn't block reporting a score.
- Reports are **not** in `MatchSerializer`: that serializer is public to any authenticated user once the tournament is published and carries no request context to branch on. Report payloads also never fall back to an email address (same PII rule as `display_name`), since the opposing player reads them.
- A reporter (or reported winner) whose registration turned `DISQUALIFIED`/`CANCELLED` is refused — reachable, not defensive: disqualification only auto-forfeits the one match the player was live in, so a *later* match of theirs can still be sitting `READY`.
- Only `CANCELLED`/`REJECTED` tournaments are refused, **not** "anything but `APPROVED`" — nothing in generation requires `APPROVED` and the existing tests generate brackets on `PENDING` tournaments, so demanding it would strand those players.
- `reset_bracket` deletes matches, so reports CASCADE away with them — there's no stale-report problem after a reset.

## The lock-ordering rule (load-bearing — read before touching `select_for_update()` here)

**Total lock order: Tournament, then Bracket, then Match.** Enforced by more than convention: `LockOrderAuditTests` (`brackets/tests.py`) statically parses `services.py`'s AST and fails the suite if a new `select_for_update()` appears that isn't accounted for in this ordering.

Why it exists: match completion naturally wants to lock the match then the tournament (M→T); bracket generation naturally locks the tournament then completes newly-created bye matches (T→M) — an inversion. `complete_match` takes the tournament lock *first* to resolve it, and every entry point follows suit. `_lock_tournament` is the only way this module takes a tournament lock — **adding a new multi-lock path starts from it, never a second parallel locking scheme.**

`report_match_result` is the newest entry point and follows the same shape: Tournament (via `_lock_tournament`) then Match, *before any read*, so its status checks can't be overtaken by a concurrent organizer submission and `complete_match` re-locking the same rows inside it is a no-op. It has its own `APPROVED_SITES` entry in `LockOrderAuditTests`.

If you only need to lock a single `Tournament` row alone (not coordinating with a `Bracket`/`Match` lock), a local `select_for_update()` in `tourny_regist/views.py` is fine and doesn't need to interact with this ordering — three such isolated single-row locks already exist there (team join by invite code, registration-capacity check, admin-review double-decide guard).

## Invariants & gotchas

- `_is_bye_match` checks whether a slot is fed by an upstream match (`_fed_slots`), not just whether it's currently empty — a naive `bool(player1_id) != bool(player2_id)` would misclassify a round-2 match waiting on an unplayed feeder as a bye. Matters for 3-game-guarantee accounting.
- `_advance_into` refuses to displace a different player already standing in a slot — fails loudly (`ValidationError`) rather than silently corrupting the bracket graph. Re-writing the *same* player into a slot is allowed (safe retry).
- `override_match_result` rejects overriding a bye's result; `forfeit_match` rejects forfeiting against a bye — both are real reachable inputs (admin fat-fingering), not defensive dead code.
- Result submissions for one tournament serialize on its row (a documented, accepted cost of the lock order) — low-frequency, short transactions, so this is fine.
- Concurrent bracket generation is already handled correctly: `_require_no_existing_bracket` (services.py) takes the tournament lock *before* checking `Bracket.objects.filter(...).exists()`, inside every generator's `@transaction.atomic` — two simultaneous `POST /brackets/` requests serialize, and the loser gets a clean `ValidationError` (400), never an `IntegrityError`/500. Verified directly by `brackets/tests.py:ConcurrentGenerationTests.test_simultaneous_bracket_generation_creates_exactly_one` (real threads). Don't rebuild this — it's already correct.
- `TournamentBracketView.get`/`TournamentMatchesView`/`MatchDetailView` are gated by `brackets/permissions.py:IsPublicOrTournamentStakeholder` (staff, the organizer, or a registered player/team member pass unconditionally; anyone else only once the tournament is `APPROVED` + published) — not a bare `IsAuthenticated`. `TournamentBracketView.post` (generation) still uses `IsTournamentStaffOrAdmin` via `get_permissions()`'s method-based split; don't collapse the two back into one `permission_classes` list without preserving that split. See docs/SECURITY.md's IDOR-audit section for why this changed.
- `generate_group_playoff_bracket`'s `num_groups` param is validated (`try/except (TypeError, ValueError)` → `ValidationError`) before use — a malformed value from the request no longer reaches a bare `int()` call that would 500.

## Known edge cases

`docs/EDGE_CASES.md`'s "Bracket engine" section covers non-power-of-two fields, round-1 byes, bye-vs-unfilled-slot disambiguation, simultaneous result submissions, and Swiss lone-survivor pairing — read before modifying any generation/progression function.

## Change log

- 2026-11-28 — `bracketpage.jsx`: un-chained the `result-reports/` fetch from inside `loadBracket()`'s `.then()`. All three initial requests (tournament, bracket, reports) now start in the same tick — measured at 1ms spread, with the reports request overlapping the bracket response. The reports endpoint is keyed by match id and scopes itself server-side, so it never needed the bracket's response; chaining it just bought a serialised round trip. Side effect worth knowing: pre-fix, a tournament whose bracket 404s fetched reports **not at all** (the call sat in the success path only) — harmless, since a tournament with no bracket has no reports, but it meant the parallel case was the only one ever exercised. `reportMatchResult` now refreshes both in parallel too.
- 2026-11-28 — **Added player-reported match results** (new feature; previously every result waited on the organizer, who was the only one who could submit one). New `MatchResultReport` model + migration `0006_matchresultreport_and_more`, `services.report_match_result`/`ReportOutcome`/`_report_label`/`_active_participant_block_reason`, `MatchResultReportSerializer`/`MatchResultReportCreateSerializer`, `MatchResultReportView`/`TournamentResultReportsView` and their two routes, plus a `report_match_result` entry in `LockOrderAuditTests.APPROVED_SITES`. `MatchResultView`, `complete_match`, `override_match_result` and `forfeit_match` are all **unchanged** — reporting routes into `complete_match` rather than reimplementing completion, and the organizer's authoritative path is untouched. Frontend: `ParticipantReportPanel` in `bracketpage.jsx`, fed by a new `MatchReportsContext` (context, not props — `MatchCard` is rendered from five places in that file, so threading two more props through each would be noise) and the one-request-per-page `result-reports/` fetch. See the section above for the invariants; the non-obvious one is the deliberate freeze on further reports once two claims disagree. Tests: `brackets/tests.py:MatchResultReportTests` (18).
- 2026-08-30 — Production-hardening pass: added `brackets/permissions.py:IsPublicOrTournamentStakeholder` and wired it into `TournamentBracketView.get`/`TournamentMatchesView`/`MatchDetailView` (previously no object-level check ran at all on these — any authenticated user could view any tournament's bracket regardless of publish status). Also fixed `generate_group_playoff_bracket`'s unvalidated `num_groups` (malformed input → 500 before, → 400 now). The concurrent-bracket-generation race was investigated and found already correctly handled (see Invariants above) — no code change there, just confirmed via the existing `ConcurrentGenerationTests`.
- 2026-08-28 — Initial memory file seeded from `CLAUDE.md` + `docs/ARCHITECTURE.md`/`EDGE_CASES.md`. No code changes made.
