# Changelog

## 2026-12-20 (later) - Review fixes + Phase 2 (AI, New Topic, Publish Kit)

### Security
- **Private files were downloadable.** The static file handler served anything under the repo root, so `http://localhost:3000/backend/.env`, `/backend/data/store.json` and `/backend/server.js` all returned 200 (confirmed by running it). Only `index.html`, `styles.css` and `js/*.js` are served now, path checks use `path.relative`, and the server binds to `127.0.0.1` by default (set `HOST=0.0.0.0` to expose it).

### Fixed
- **Lost updates.** Phase 1 added `mutateStore()` but most API handlers still did read, wait, `writeStore(whole snapshot)`. `refreshFeeds()` (up to about 75 seconds of network) and file upload could overwrite Autopilot/render job progress and edits made in the meantime. Feed refresh now fetches outside the lock and merges inside it; story PATCH and upload also go through `mutateStore()`. Short read-write handlers (sources, claims, projects) still use the old pattern; the window is milliseconds.
- **Captions did not match the video.** `.srt` offsets counted scenes the render skips (no footage) and ignored crossfade overlap. A new `planTimeline()` mirrors the renderer and drives both the `.srt` and the chapters. Each render job now has its own `.srt` link for its format.
- **Missing story returned 500.** Now 404; invalid JSON returns 400 (`HttpError`).
- **"Re-fetch Clip" returned the same clip.** Pexels results skip clips already used in the video and the one being replaced.
- **Cancel only worked between voiceover/visual steps.** It is now also checked between render scenes.
- Removed dead `/media/` routes inside `handleApi()` and the unused `escapeDrawtext()`.

### Added
- **Gemini (optional, `GEMINI_API_KEY`).** AI research brief and angles, AI script and scenes (with `visualQuery` per scene for stock search), and the publish kit. Every AI step falls back to the old templates and reports why (`llmWarning`), so the app never blocks on the provider. Prompts forbid facts that are not in the story text, sources or claims. Default model is `gemini-3.8-flash`; override with `GEMINI_MODEL`.
- **+ New Topic.** `POST /api/stories` creates a story without RSS, with an angle pre-approved so Autopilot can run immediately. Notes you paste are the only facts the AI script may use.
- **Publish tab.** `POST /api/stories/:id/publish-kit` builds titles, description with YouTube chapters (computed from the real render timeline), tags, hashtags, Shorts title, TikTok caption and pinned comment. Editable and saved on the story.
- `/api/health` now reports AI and Pexels configuration (never the keys).

## 2026-12-20 — Phase 1 pipeline fixes (unblock real YouTube renders)

### Fixed

- **Edge TTS 403 hang:** Replaced `@travisvn/edge-tts@1.0.2` (which hit `403 Forbidden` with an outdated `Sec-MS-GEC-Version` and deadlocked forever awaiting `websocket.on("open")`) with `node-edge-tts@1.2.12` (patched token handling + handshake timeout).
- **Orphaned/stuck job recovery:** `ensureStore()` now marks any leftover `queued`/`running`/`processing` jobs from a prior crash/restart as `"error"`, and `GET /api/stories/:id/autopilot` auto-heals jobs not tracked in memory so **Run Autopilot** never stays permanently disabled.
- **`.env` loading in `npm start`:** Updated `backend/package.json` `start`/`dev` scripts to pass `--env-file-if-exists=.env`.
- **Media serving route bug:** Moved `/media/uploads/` and `/media/renders/` handling into `serveFile()` (previously trapped inside `handleApi()`, which only matched `/api/` URLs) and added HTTP `Range` (`206 Partial Content` / `Accept-Ranges: bytes`) streaming plus accurate MIME types so `<video>`/`<audio>` playback and seeking work properly.
- **Pexels stock search queries & orientation:** Added `buildStockQuery()` so Autopilot stops searching for generic template headers like `"WHAT JUST CHANGED?"` / `"THE CATCH"`, stores an editable `scene.visualQuery`, adds request timeouts, and matches orientation (`landscape`/`portrait`/`square`) to the render preset.
- **Render engine fixes (`_runRender`):** Honored `story.production.cropMode` from the Mix tab, stopped `amix` from halving narration volume (`normalize=0`), clamped crossfade duration to avoid short-clip failures, and wrapped `drawtext` captions/overlays via `textfile=` scaled to frame dimensions so text wraps cleanly and avoids Windows filter escaping issues. Temp job folders now clean up in `finally`.
- **Serialized store writes (`mutateStore`):** Prevented concurrent API edits and background Autopilot/render steps from overwriting each other's store snapshots.
- **HTML entity cleanup:** Added `decodeHtmlEntities()` in `normalizeItem()` and ran a one-time cleanup on existing story titles/summaries in `ensureStore()`.
- **Non-RSS source refresh:** `refreshFeeds()` now skips non-RSS (`manual`, etc.) sources instead of throwing errors.
- **Project card click lookup:** Matches `project.sourceStoryId` before falling back to title matching.
- **Stale UI labels & provenance:** Removed leftover V2 subtitle from Source Manager and renamed `"tts-google"` voiceover provenance to `"tts-edge"`.
- **Video preview flicker:** `production.js` now only replaces the `<video>` preview element when `outputUrl` changes, preventing 3-second polling from interrupting playback.

### Added

- **Speech-synced captions from Edge TTS word boundaries** (`buildCaptionChunksFromWords`) and **`.srt` caption export** (`GET /api/stories/:id/captions.srt`) with a download button on the Render tab.
- **Autopilot format selector** (defaults to `YouTube 16:9`, with `Shorts / TikTok 9:16` and `Square 1:1`) and **Cancel / Reset** button (`POST /api/stories/:id/autopilot/cancel`).
- **Per-scene auto controls in Production Studio:** wired the existing `/voiceover/auto` and `/visual/auto` routes to **Auto VO / Regen VO** and **Fetch Stock Clip / Re-fetch Clip** buttons, added editable `visualQuery` inputs, inline `<audio>` preview for scene voiceovers, and a **Download MP4** link on finished renders.

### Verified

Live end-to-end test against a running server: confirmed startup recovery of the stuck August autopilot job, verified `0` remaining HTML entities in titles, generated real Edge TTS voiceover (`12.6s`, 6 synced captions) and real Pexels HD landscape stock clip (`28s`), exported `.srt` (`200 OK`), rendered a real `1920x1080` H.264/AAC MP4 (`4.97 MB`, `12.63s`), and confirmed `206 Partial Content` range streaming on `/media/renders/`.

## 2026-08-21 — Swap voiceover provider to Edge TTS

### Changed

- `synthesizeVoiceover()` (used by Autopilot and the per-scene voiceover-auto endpoint) now runs on Microsoft Edge's TTS service via `@travisvn/edge-tts` instead of Google Cloud Text-to-Speech. No API key or billing account required — unblocks Autopilot immediately for anyone who hasn't set up Google Cloud billing.
- New env var `EDGE_TTS_VOICE` (optional, defaults to `en-US-EmmaMultilingualNeural`) replaces `GOOGLE_TTS_API_KEY` / `GOOGLE_TTS_VOICE`.
- `backend/.env.example` and `backend/README.md` updated accordingly.

## 2026-08-20 — Autopilot

### Added

- One-click hands-off pipeline: `POST /api/stories/:id/autopilot` writes the script if missing, generates per-scene voiceover via Google Cloud TTS for any scene without one, fetches stock b-roll via Pexels for any scene without footage, then queues a render — never overwriting footage/voiceover the user already attached themselves.
- Standalone per-scene auto-fill endpoints: `POST /api/stories/:id/script/scenes/:sceneId/voiceover/auto` and `.../visual/auto`.
- "✨ Run Autopilot" button and live status panel in Production Studio's Timeline tab; inline `<video>` preview player on the Render tab for the most recent completed render.
- Requires an approved editorial angle before it will run — this is a deliberate, non-optional gate (see `logs/2026-08-20-autopilot.md`).
- `backend/.env.example` documenting `GOOGLE_TTS_API_KEY`, `GOOGLE_TTS_VOICE`, `PEXELS_API_KEY`.

### Fixed

- `.job-status` CSS referenced `.completed`/`.failed` classes that the backend never actually emits (it emits `"done"`/`"error"`) — render job status text was rendering unstyled. Fixed to match.

## 2026-08-20 — Workflow clarity pass

### Changed

- Research Studio, Script Studio, and Production Studio are no longer navigational dead ends: approving an angle now surfaces a "Continue to Script Studio" action, and generating a script surfaces a "Continue to Production Studio" action, each jumping directly into the next stage for the same story.
- Production Studio's Timeline tab shows a "Go to Script Studio" action when a story has no scenes yet, instead of a plain notice.
- Script Studio's Overview tab surfaces a notice when a story has no approved angle yet.
- Story cards on the dashboard now show a one-line status hint under each of the Research/Script/Production buttons (e.g. "✓ angle approved", "6 scenes", "2/6 scenes ready") so progress is visible without opening a modal.
- Removed internal version numbers (`V4`, `V5`, `V8 · MEDIA ENGINE`) from user-facing modal headers and the page title; fixed a matching stale `V4` string in the backend startup log.

## 2026-08-17 — V8 Content-Aware Media Engine

### Added

- Role-based uploads (`footage` / `voiceover` / `music`) with automatic media-type detection (MIME + file-extension fallback) and `ffprobe` duration detection.
- Voiceover-driven scene timing via new `scene.durationSeconds` field (kept separate from the pre-existing `scene.duration` display string to avoid breaking earlier UI).
- Auto-generated, editable, regeneratable captions (`buildCaptionChunks`, `POST /api/stories/:id/script/scenes/:sceneId/captions/generate`).
- Title and lower-third text overlays per scene, burned in with `drawtext`, each independently timed.
- Scene transitions: hard cut or crossfade (`xfade`/`acrossfade`), configurable duration.
- Background music: uploaded, looped/trimmed to final length, mixed at configurable volume (`PATCH /api/stories/:id/production/music`).
- Crop mode setting (`pad` vs `crop`) applied per project across all scenes.
- Render presets (`long-form` / `short` / `square`) via `RENDER_PRESETS`, exposed through `GET /api/render-presets`.
- Short-format highlight selection: scenes flagged `includeInShort` are used preferentially for Short renders.
- Full `_runRender` rewrite: per-scene render (captions + overlays + crop burned in) → concat (cut or crossfade) → music mix → finalize, with per-scene warnings surfaced on the job instead of silent failure.
- Full Production Studio UI rewrite: per-scene footage/voiceover attach, caption preview/toggle/regenerate, overlay add/remove, Include-in-Short checkbox, new Mix tab (music + transitions + crop), preset selector on Render tab.

### Fixed (found via live end-to-end testing, not just code review)

- Upload race condition: `fs.stat()` could run before the write stream finished flushing, producing `size: 0` on uploaded assets. Fixed by awaiting the write stream's `finish` event before resolving the upload.
- Media-type misdetection when a client sends a generic/missing MIME type (e.g. some audio exports) — added an extension-based fallback.
- Caption timing broke when `scene.duration` (a display string like `"0:00–0:10"`) was reused as a numeric duration — resolved by introducing the separate `scene.durationSeconds` field everywhere the render engine needs a number.

### Verified

Full pipeline tested end-to-end against a live server: uploaded synthetic footage/voiceover/music via the real HTTP multipart endpoint, triggered both `long-form` and `short` render jobs, confirmed output files at correct resolutions (1920×1080 and 1080×1920), and visually confirmed burned-in title overlay and captions on an extracted frame.

### Known simplifications

- Captions are timed by proportional word-count split, not real speech-to-text alignment.
- Music "ducking" is constant attenuation, not sidechain compression.
- One footage + one voiceover clip per scene; no in-scene multi-asset compositing.
- V5's Flow-prompt asset requirements are not yet wired into the V8 render path.

### Next

V9 candidates (not yet scoped): real forced-alignment captions, true sidechain ducking, multi-asset scene compositing, inline render preview player.

## 2026-08-16 — Pre-V8 refactor

### Changed

- Split the monolithic 1,059-line `app.js` into six ES modules (`js/core.js`, `js/ui.js`, `js/research.js`, `js/script.js`, `js/production.js`, `js/app.js`) with a single entry point owning all event binding.
- Removed the V6/V7 `renderStories` monkey-patch; Production Studio's entry point is now part of the normal story-card template.
- Added try/catch error boundaries to async event handlers that previously had none.
- `GET /api/health` now reports the detected FFmpeg version string.
- Projects moved from browser-only `localStorage` to full backend persistence (`GET/POST/PATCH/DELETE /api/projects`).
- Added the V7 upload and render routes that the frontend was already calling but the backend didn't yet implement (`POST /api/stories/:id/production/upload`, `POST`/`GET /api/stories/:id/render`, `/media/uploads/`, `/media/renders/`).
- Fixed the stale `V2` title tag.

## 2026-08-16 — V7 Media Engine Foundation

### Added

- Multipart file upload.
- Per-story media folders.
- Server-side asset metadata.
- Media serving.
- Render jobs.
- Render-job persistence.
- FFmpeg availability check.
- Long-form MP4 render path.
- 9:16 Short render path.
- Render output serving.
- Render job status display.

### Rendering approach

V7 uses a deliberately conservative renderer:

video assets assigned to scenes are concatenated in scene order and normalized to the target canvas.

This proves the end-to-end media path before introducing complex timing and audio processing.

### Next

V8 — Content-aware editor:
- voiceover
- captions
- music
- overlays
- transitions
- intelligent timing
- Short extraction
