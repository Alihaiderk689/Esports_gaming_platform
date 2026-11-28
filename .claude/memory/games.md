---
feature: games
status: stable
last_updated: 2026-11-28
backend_paths:
  - backend/games/
frontend_paths:
  - frontend/src/pages/games.jsx
  - frontend/src/pages/gamedetail.jsx
  - frontend/src/pages/admingames.jsx
related_docs:
  - docs/ARCHITECTURE.md (Database design)
---

# Games (catalog)

## What it does

The platform's game catalog — Valorant, Tekken 8, Counter-Strike 2, PUBG Mobile, EA Sports FC, and others — that `tourny_regist.Tournament` and `rag_chat` rulebooks both key off of by name/slug.

## How it works

No `services.py` — mostly read-only/CRUD, gated by `games/permissions.py` for the object-level checks (staff always passes, same pattern as `tourny_regist.permissions.IsTournamentStaffOrAdmin`).

Note: `rag_chat`'s `game_detector.py` matches against both this catalog *and* a hardcoded list of common esports titles (`_COMMON_ESPORTS_GAMES`) — the RAG assistant's scope is "esports rules in general," not strictly limited to games this platform currently hosts tournaments for. See rag-chat.md.

## Invariants & gotchas

- Deleting or renaming a game here has downstream effects on `tourny_regist.Tournament` (keyed by game) and on `rag_chat` rulebook chunk tagging (keyed by detected/matched game name) — check both before a destructive catalog change.

## Change log

- 2026-11-28 — Frontend asset pass across `pages/games.jsx`, `pages/gamedetail.jsx` and `pages/admingames.jsx`: card/list images got `loading="lazy"` + `decoding="async"`, and the external `placehold.co` fallback URLs were replaced with a bundled `src/assets/image-fallback.svg` (inlined as a data URI, so it costs no request and cannot fail) plus an `onError` handler, which also covers a *broken* remote `logo_url` and not just a missing one. **`gamedetail.jsx`'s hero image is deliberately NOT lazy** — it is that page's likely LCP element. The three `public/games/*.jpg` files became `.webp` (593 kB → 339 kB) with references updated in `pages/landing.jsx`; they are still 1024x1024 for a card that renders ~300x400, so resizing is the larger remaining win. Note the first version of the fallback SVG shipped broken: `--background`/`--primary` in its XML comment made it malformed (a double hyphen is illegal inside an XML comment), so it silently failed to decode on every card until a QA crawl caught it.


- 2026-08-28 — Initial memory file seeded from `CLAUDE.md`. No code changes made.
