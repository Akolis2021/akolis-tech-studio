# 2026-12-20 - Review of Phase 1 + Phase 2 (AI, New Topic, Publish Kit)

## Objective
Check the Phase 1 pipeline fixes against the code, fix what was still broken, and build the pieces Phase 1 left for later.

## What the review found (all fixed unless noted)
1. Security: the static handler served the whole repo root, so `/backend/.env`, `/backend/data/store.json` and `/backend/server.js` were downloadable. Verified by running the server. Now an allowlist, plus localhost-only binding.
2. Phase 1 claimed `mutateStore()` stops concurrent overwrites. It only protected the background side; API handlers and `refreshFeeds()` still wrote whole stale snapshots. Fixed for feed refresh, story PATCH and upload. Short handlers (sources, claims, projects) still read then write; accepted for now.
3. `.srt` timing ignored skipped scenes and crossfade overlap. Fixed via `planTimeline()`. Verified: 3 scenes of 10.53s with a 1s crossfade gave caption starts at 0, 9.53 and 19.06, and the MP4 is 29.56s.
4. Unknown story returned HTTP 500; now 404. Bad JSON now 400.
5. "Re-fetch Clip" always picked the first Pexels result. Now skips clips already used.
6. Cancel was not checked during rendering. Now it is.
7. Stale docs: `.env.example` and the backend README still named `@travisvn/edge-tts` and told people to use `node --env-file`. Stray empty `.gitignoregit` removed. `tracked.txt` lists a root `app.js` that does not exist; left alone (purpose unclear).
8. Not fixed: the frontend `patchScene()` and `removeProductionAsset()` resend whole arrays from the browser's copy, so toggling a caption checkbox while Autopilot is running can overwrite scene data the server just wrote. Needs per-scene PATCH endpoints.
9. Not fixed: replacing a script regenerates scene ids, which orphans existing footage and voiceover assets.

## What was implemented (Phase 2)
- Gemini client (`callGemini`, `tryLLM`) with fallbacks to the templates. Research brief and angles, script and scenes, publish kit.
- `POST /api/stories` (manual topic) and the + New Topic modal.
- `POST /api/stories/:id/publish-kit`, Publish tab with copy buttons, title choices and saved edits. Chapters come from the real render timeline.
- `GET /api/health` reports `ai` and `stock` configuration.

## Verified
- `node --check` on every JS file.
- Server run against a mock Gemini and locally generated media: manual topic, AI research, AI script (6 scenes), uploads, crossfade render (1920x1080 H.264/AAC), `.srt`, chapters, publish kit, AI failure falls back to the template with a warning, 404 and 400 paths.
- Real Chrome (headless) driving the UI: New Topic modal creates a story and opens Script Studio, Publish tab renders, no page errors.
- Not verified: calls to the real Gemini API (no key available here) and real Pexels or Edge TTS (no network from the test machine). The Gemini model name comes from Google's docs page and a forum thread disagrees about when `gemini-2.5-flash` retires, so `GEMINI_MODEL` is configurable and a 404 produces a clear message.

## Next step
Per-scene PATCH endpoints so the browser stops sending whole arrays (item 8), then keep scene ids stable when a script is regenerated (item 9).
