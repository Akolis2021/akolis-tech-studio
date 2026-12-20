# 2026-12-20 — Phase 1 pipeline fixes (unblock real YouTube renders)

## Objective
Fix the concrete bugs blocking Akolis Tech Studio from reliably completing a real end-to-end video render (focusing on full YouTube `16:9` as primary format, keeping `9:16` and `1:1` presets working for later repurposing).

## Root cause of stuck Autopilot run
The single Autopilot job in `backend/data/store.json` (`2026-08-25T22:22:10.905Z`) was permanently stuck at `status: "running"`, `stage: "voiceover 1/6"`.
Live testing confirmed `@travisvn/edge-tts@1.0.2` hit `403 Forbidden` against Microsoft's Edge Read Aloud WebSocket endpoint (outdated `Sec-MS-GEC-Version`), and its internal `_stream()` only awaited `websocket.on("open", resolve)` with no error/close/timeout handler — causing `synthesize()` to hang indefinitely inside `runAutopilot()`.

## Files changed
- `backend/package.json`
- `backend/server.js`
- `index.html`
- `js/production.js`
- `js/app.js`
- `js/ui.js`
- `styles.css`
- `CHANGELOG.md`

## What was implemented
1. Swapped `@travisvn/edge-tts` for `node-edge-tts@1.2.12` (fixes `403`, adds handshake timeout, returns word-boundary subtitle JSON used for exact speech-synced captions).
2. Updated `npm start` / `npm run dev` to pass `--env-file-if-exists=.env`.
3. Added `mutateStore()` serialization, startup recovery of orphaned `queued`/`running`/`processing` jobs, in-memory `activeAutopilotJobs` tracking, and `POST /api/stories/:id/autopilot/cancel`.
4. Moved `/media/uploads/` and `/media/renders/` routes into `serveFile()` with HTTP `Range` (`206`) streaming and accurate MIME types.
5. Added `decodeHtmlEntities()`, skipped non-RSS sources in `refreshFeeds()`, added `buildStockQuery()` + orientation-matched Pexels fetching with timeouts, and added editable `scene.visualQuery`.
6. Fixed `_runRender()`: honored `story.production.cropMode`, set `amix` `normalize=0`, clamped crossfade duration, switched captions/overlays to wrapped `textfile=` drawtext scaled by frame dimensions, and cleaned up temp folders in `finally`.
7. Added `GET /api/stories/:id/captions.srt` and wired UI buttons for Autopilot format/cancel, per-scene Auto VO / Fetch Stock Clip, `<audio>` preview, Download MP4, Download `.srt`, and non-flickering `<video>` preview polling.

## Verified
- `node --check` passed on `backend/server.js` and all `js/*.js` modules.
- Live test on port `3123`:
  - Startup auto-healed the stuck August Autopilot job.
  - Remaining HTML entities in story titles: `0`.
  - Real Edge TTS voiceover: `source=tts-edge`, `12.6s`, `6` word-synced caption chunks.
  - Real Pexels stock clip: `query='chatgpt dedicated mode technology abstract'`, `28s` HD landscape MP4.
  - `.srt` export: `200 OK`, `433` bytes.
  - Rendered MP4: `1920x1080` H.264 / AAC `44100Hz`, `12.63s`, `4,973,397` bytes.
  - Range streaming check: `206 Partial Content`, `video/mp4`, `Accept-Ranges: bytes`.

## What was intentionally not implemented yet (Phase 2 / 3)
- Real LLM integration for scripts, angles, and scene visual queries (waiting to know which API provider the user has a key for — user should add it directly to `backend/.env`, never paste it in chat).
- Direct "New Topic" creation modal (without going through RSS feeds).
- Publish Kit (YouTube title, description, tags, hashtags, thumbnail export, optional YouTube Data API upload).

## Next step
Confirm which LLM provider the user's API key belongs to, wire optional LLM script + visual query generation into `backend/server.js`, and add a direct "+ New Topic" entry point.
