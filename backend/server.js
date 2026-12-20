import http from "node:http";
import fs from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import Parser from "rss-parser";
import Busboy from "busboy";

const require = createRequire(import.meta.url);
const { EdgeTTS } = require("node-edge-tts");

const execFileAsync = promisify(execFile);
const activeAutopilotJobs    = new Set();
const cancelledAutopilotJobs = new Set();
let storeChain = Promise.resolve();

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const ROOT        = path.resolve(__dirname, "..");
const DATA_DIR    = path.join(__dirname, "data");
const DATA_FILE   = path.join(DATA_DIR, "store.json");
const UPLOADS_DIR = path.join(__dirname, "uploads");
const RENDERS_DIR = path.join(__dirname, "renders");
const TMP_DIR      = path.join(__dirname, "tmp");
const PORT = Number(process.env.PORT || 3000);

const parser = new Parser({
  timeout: 15000,
  headers: { "User-Agent": "AkolisTechStudio/0.4" }
});

const DEFAULT_SOURCES = [
  { id: "techcrunch", name: "TechCrunch", url: "https://techcrunch.com/feed/", type: "rss", topic: "AI", active: true },
  { id: "hacker-news", name: "Hacker News", url: "https://news.ycombinator.com/rss", type: "rss", topic: "Developer", active: true },
  { id: "the-verge", name: "The Verge", url: "https://www.theverge.com/rss/index.xml", type: "rss", topic: "Hardware", active: true },
  { id: "ars-technica", name: "Ars Technica", url: "https://feeds.arstechnica.com/arstechnica/index", type: "rss", topic: "Developer", active: true },
  { id: "github-blog", name: "GitHub Blog", url: "https://github.blog/feed/", type: "rss", topic: "Developer", active: true }
];

async function ensureStore() {
  await fs.mkdir(DATA_DIR,    { recursive: true });
  await fs.mkdir(UPLOADS_DIR, { recursive: true });
  await fs.mkdir(RENDERS_DIR, { recursive: true });
  await fs.mkdir(TMP_DIR,     { recursive: true });
  try { await fs.access(DATA_FILE); }
  catch {
    await writeStore({
      sources:       DEFAULT_SOURCES.map(s => ({ ...s, addedAt: new Date().toISOString() })),
      stories:       [],
      projects:      [],
      renderJobs:    [],
      autopilotJobs: []
    });
  }
  // Migrate existing stores and recover jobs orphaned by a previous server stop/crash.
  const store = await readStore();
  let dirty = false;
  if (!store.projects)      { store.projects      = []; dirty = true; }
  if (!store.renderJobs)    { store.renderJobs    = []; dirty = true; }
  if (!store.autopilotJobs) { store.autopilotJobs = []; dirty = true; }

  const restartMsg = "Interrupted by server restart — run again.";
  for (const j of store.renderJobs) {
    if (j.status === "queued" || j.status === "processing") {
      j.status = "error";
      j.error = restartMsg;
      j.completedAt = new Date().toISOString();
      dirty = true;
    }
  }
  for (const j of store.autopilotJobs) {
    if (j.status === "queued" || j.status === "running") {
      j.status = "error";
      j.error = restartMsg;
      j.stage = "interrupted";
      j.completedAt = new Date().toISOString();
      dirty = true;
    }
  }
  for (const s of store.stories || []) {
    const cleanTitle = decodeHtmlEntities(s.title || "");
    if (cleanTitle !== s.title) { s.title = cleanTitle; dirty = true; }
    const cleanSummary = decodeHtmlEntities(s.summary || "");
    if (cleanSummary !== s.summary) { s.summary = cleanSummary; dirty = true; }
  }
  if (dirty) await writeStore(store);
}

async function readStore() {
  return JSON.parse(await fs.readFile(DATA_FILE, "utf8"));
}
async function writeStore(store) {
  const tmp = `${DATA_FILE}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(store, null, 2), "utf8");
  await fs.rename(tmp, DATA_FILE);
}
// Serializes read-modify-write cycles so background jobs never overwrite concurrent API edits.
function mutateStore(mutator) {
  const run = async () => {
    const store = await readStore();
    const result = await mutator(store);
    await writeStore(store);
    return result;
  };
  const next = storeChain.then(run, run);
  storeChain = next.catch(() => {});
  return next;
}
function json(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS"
  });
  res.end(JSON.stringify(payload));
}
async function body(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function fingerprint(title, source) {
  return `${source}|${title}`.toLowerCase().normalize("NFKD")
    .replace(/[^\w\s|.-]/g, "").replace(/\s+/g, " ").trim();
}
function inferTopic(text = "") {
  const t = text.toLowerCase();
  if (/\b(ai|artificial intelligence|llm|model|agent)\b/.test(t)) return "AI";
  if (/\b(github|developer|coding|software|programming|javascript|python)\b/.test(t)) return "Developer";
  if (/\b(startup|funding|venture|founder)\b/.test(t)) return "Startups";
  if (/\b(cloud|aws|azure|infrastructure)\b/.test(t)) return "Cloud";
  if (/\b(security|cyber|hack|malware)\b/.test(t)) return "Cybersecurity";
  if (/\b(phone|chip|gpu|device|hardware|apple)\b/.test(t)) return "Hardware";
  return "Developer";
}
function scoreStory({ title = "", summary = "" }) {
  const t = `${title} ${summary}`.toLowerCase();
  let score = 55;
  for (const [pattern, boost] of [
    [/openai|anthropic|google|microsoft|apple|meta|github/, 9],
    [/launch|release|announc|new|breakthrough|acquire/, 8],
    [/developer|coding|software|api|agent/, 8],
    [/ai|llm|model|artificial intelligence/, 8],
    [/open source|github/, 6]
  ]) if (pattern.test(t)) score += boost;
  return Math.min(99, score);
}
function decodeHtmlEntities(text = "") {
  const named = {
    "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'",
    "&nbsp;": " ", "&rsquo;": "\u2019", "&lsquo;": "\u2018",
    "&rdquo;": "\u201D", "&ldquo;": "\u201C", "&ndash;": "\u2013",
    "&mdash;": "\u2014", "&hellip;": "\u2026"
  };
  return String(text)
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const code = parseInt(h, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&(amp|lt|gt|quot|apos|nbsp|rsquo|lsquo|rdquo|ldquo|ndash|mdash|hellip);/gi,
      m => named[m.toLowerCase()] ?? m);
}

function normalizeItem(item, source) {
  const title = decodeHtmlEntities(String(item.title || "Untitled story")).trim();
  const rawSummary = String(item.contentSnippet || item.content || item.summary || "")
    .replace(/<[^>]*>/g, " ");
  const summary = decodeHtmlEntities(rawSummary)
    .replace(/\s+/g, " ").trim().slice(0, 1800);
  return {
    id: crypto.randomUUID(),
    title,
    source: source.name,
    sourceId: source.id,
    url: String(item.link || item.guid || "").trim(),
    publishedAt: item.isoDate || item.pubDate || null,
    topic: source.topic || inferTopic(`${title} ${summary}`),
    summary,
    angle: "",
    score: scoreStory({ title, summary }),
    status: "New",
    fingerprint: fingerprint(title, source.name),
    importedAt: new Date().toISOString(),
    research: {
      status: "not-started",
      sourceCount: 0,
      claimCount: 0,
      angles: [],
      approvedAngle: "",
      brief: {}
    },
    researchSources: [],
    claims: []
  };
}

async function refreshFeeds() {
  const store = await readStore();
  const existing = new Map(store.stories.map(s => [s.fingerprint, s]));
  const results = [], errors = [];

  for (const source of store.sources.filter(s => s.active)) {
    if (source.type && source.type !== "rss") continue;
    try {
      const feed = await parser.parseURL(source.url);
      const items = (feed.items || []).slice(0, 30);
      let added = 0;
      for (const item of items) {
        const story = normalizeItem(item, source);
        if (!existing.has(story.fingerprint)) {
          existing.set(story.fingerprint, story);
          added++;
        }
      }
      results.push({ sourceId: source.id, source: source.name, fetched: items.length, added, ok: true });
    } catch (error) {
      errors.push({ sourceId: source.id, source: source.name, ok: false,
        error: error instanceof Error ? error.message : String(error) });
    }
  }

  const stories = [...existing.values()].sort(
    (a, b) => new Date(b.publishedAt || b.importedAt) - new Date(a.publishedAt || a.importedAt)
  );
  await writeStore({ ...store, stories });
  return { added: results.reduce((n, r) => n + r.added, 0), results, errors, stories, sources: store.sources };
}

function getStoryOrThrow(store, id) {
  const story = store.stories.find(s => s.id === id);
  if (!story) throw new Error("Story not found");
  story.research ||= { status: "not-started", sourceCount: 0, claimCount: 0, angles: [], approvedAngle: "", brief: {} };
  story.researchSources ||= [];
  story.claims ||= [];
  return story;
}

// ── V8 Media Engine: render presets & content-aware helpers ──────────────────

const RENDER_PRESETS = {
  "long-form": { width: 1920, height: 1080, cropMode: "pad",  useShortHighlights: false, label: "YouTube Long-form (16:9)" },
  "short":     { width: 1080, height: 1920, cropMode: "crop", useShortHighlights: true,  label: "YouTube Shorts (9:16)" },
  "square":    { width: 1080, height: 1080, cropMode: "crop", useShortHighlights: false, label: "Square (1:1)" }
};

// Detects video/audio/image/file from the MIME type, falling back to file
// extension when the browser or client sends a generic type (e.g. some
// voice-recorder exports and curl's default MIME guessing use
// application/octet-stream for common formats like .m4a).
const EXT_MEDIA_TYPES = {
  mp4: "video", mov: "video", webm: "video", mkv: "video", avi: "video",
  mp3: "audio", wav: "audio", m4a: "audio", aac: "audio", ogg: "audio", flac: "audio",
  jpg: "image", jpeg: "image", png: "image", webp: "image", gif: "image"
};
function detectMediaType(mimeType, filename) {
  if (mimeType.startsWith("video")) return "video";
  if (mimeType.startsWith("audio")) return "audio";
  if (mimeType.startsWith("image")) return "image";
  const ext = path.extname(filename).slice(1).toLowerCase();
  return EXT_MEDIA_TYPES[ext] || "file";
}

// Probes a media file's duration in seconds via ffprobe. Returns null on failure.
async function ffprobeDuration(filePath) {
  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "quiet", "-show_entries", "format=duration", "-of", "csv=p=0", filePath
    ]);
    const seconds = parseFloat(stdout.trim());
    return Number.isFinite(seconds) ? seconds : null;
  } catch {
    return null;
  }
}

// Escapes text for safe use inside an ffmpeg drawtext filter argument.
function escapeDrawtext(text = "") {
  return String(text)
    .replace(/\\/g, "\\\\\\\\")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\u2019")   // drawtext can't escape single quotes reliably; use a typographic apostrophe
    .replace(/%/g, "\\%")
    .replace(/\n/g, " ");
}

// Registers a production asset (footage / voiceover / music) on a story,
// probing duration for audio/video and wiring up the same scene-timing +
// caption + music-mix side effects regardless of whether the file came from
// a manual upload, Edge TTS, or a stock-footage fetch. `source` records
// provenance ("creator" | "tts-edge" | "stock-pexels").
async function registerProductionAsset(story, storyId, {
  filePath, fileName, mimeType, role, sceneId = null, requirementId = null,
  source = "creator", wordTimings = null
}) {
  const stat = await fs.stat(filePath);
  const mediaType = detectMediaType(mimeType, fileName);
  const duration = (mediaType === "audio" || mediaType === "video")
    ? await ffprobeDuration(filePath)
    : null;

  const asset = {
    id:            crypto.randomUUID(),
    fileName,
    path:          filePath,
    url:           `/media/uploads/${storyId}/${path.basename(filePath)}`,
    mediaType,
    role,
    duration,
    size:          stat.size,
    status:        "ready",
    source,
    sceneId,
    requirementId,
    uploadedAt:    new Date().toISOString()
  };

  story.production        ||= { assets: [] };
  story.production.assets ||= [];
  story.production.assets.push(asset);

  if (role === "voiceover" && asset.sceneId) {
    const scenes = story.script?.scenes || [];
    const scene  = scenes.find(s => s.id === asset.sceneId);
    if (scene) {
      scene.voiceoverAssetId = asset.id;
      scene.durationSeconds  = asset.duration || scene.durationSeconds || 0;
      scene.captions         = (Array.isArray(wordTimings) && wordTimings.length)
        ? buildCaptionChunksFromWords(wordTimings)
        : buildCaptionChunks(scene.voiceover || "", scene.durationSeconds);
      if (scene.captionsEnabled === undefined) scene.captionsEnabled = true;
    }
  }

  if (role === "music") {
    story.production.music = {
      assetId: asset.id,
      volume:  story.production.music?.volume ?? 0.15,
      enabled: true
    };
  }

  return asset;
}

// Synthesizes narration audio for a single scene using Microsoft Edge's online
// neural TTS service via `node-edge-tts` (includes Sec-MS-GEC handling and a
// handshake timeout so rejected requests fail fast instead of hanging).
// Returns `{ wordTimings }` from the subtitle sidecar when available.
async function synthesizeVoiceover(text, destPath) {
  const voice = process.env.EDGE_TTS_VOICE || "en-US-EmmaMultilingualNeural";
  const lang  = voice.split("-").slice(0, 2).join("-") || "en-US";
  const tts   = new EdgeTTS({
    voice,
    lang,
    outputFormat: "audio-24khz-48kbitrate-mono-mp3",
    saveSubtitles: true,
    timeout: 30000
  });

  const subPath = `${destPath}.json`;
  try {
    await tts.ttsPromise(text, destPath);
  } catch (error) {
    await fs.rm(subPath, { force: true }).catch(() => {});
    await fs.rm(destPath, { force: true }).catch(() => {});
    throw new Error(`Edge TTS request failed: ${error?.message || String(error)}`);
  }

  const stat = await fs.stat(destPath).catch(() => null);
  if (!stat || !stat.size) {
    await fs.rm(subPath, { force: true }).catch(() => {});
    throw new Error("Edge TTS returned no audio content.");
  }

  let wordTimings = null;
  try {
    const raw = await fs.readFile(subPath, "utf8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length) wordTimings = parsed;
  } catch {
    wordTimings = null;
  } finally {
    await fs.rm(subPath, { force: true }).catch(() => {});
  }

  return { wordTimings };
}

const GENERIC_ONSCREEN_RE = /^(what just changed\??|what happened|why it matters|for developers|the catch|what should you do\??|scene\s*\d+|the hook|conclusion|limits and caveats)$/i;
const QUERY_STOP_WORDS = new Set([
  "the","a","an","and","or","but","in","on","at","to","for","of","with","by","from",
  "is","are","was","were","be","been","being","it","its","this","that","these","those",
  "just","now","new","how","why","what","who","when","where","will","can","could","should",
  "going","getting","about","into","over","after","before","more","most","than","your","you",
  "our","their","his","her","has","have","had","does","did","do","not","say","says","said"
]);

function extractTopicKeywords(text = "", maxWords = 4) {
  const words = decodeHtmlEntities(text)
    .replace(/[^\w\s-]/g, " ")
    .toLowerCase()
    .split(/\s+/)
    .filter(w => w.length > 2 && !QUERY_STOP_WORDS.has(w));
  return [...new Set(words)].slice(0, maxWords).join(" ");
}

function buildStockQuery(scene, story) {
  const explicit = String(scene?.visualQuery || "").trim();
  if (explicit) return explicit;

  const onscreen = String(scene?.onscreen || "").trim();
  if (onscreen && !GENERIC_ONSCREEN_RE.test(onscreen)) {
    const kw = extractTopicKeywords(onscreen, 4);
    if (kw) return kw;
  }

  const baseTopic = extractTopicKeywords(story?.title || "", 3);
  const typeHints = {
    cinematic:  "technology abstract",
    explainer:  "software computer screen",
    analysis:   "data analytics technology",
    demo:       "software developer coding",
    conclusion: "developer workspace modern"
  };
  const fallbackHint = typeHints[scene?.type] || `${(story?.topic || "technology").toLowerCase()} modern`;
  return [baseTopic, fallbackHint].filter(Boolean).join(" ").trim() || "modern technology";
}

function orientationForPreset(presetKey) {
  if (presetKey === "short")  return "portrait";
  if (presetKey === "square") return "square";
  return "landscape";
}

// Fetches a stock b-roll clip matching a text query via the Pexels Videos
// API. Requires PEXELS_API_KEY. Picks the largest MP4 matching the target
// orientation up to 1920px wide/tall.
async function fetchStockFootage(query, destPath, { orientation = "landscape" } = {}) {
  const apiKey = process.env.PEXELS_API_KEY;
  if (!apiKey) throw new Error("PEXELS_API_KEY is not configured on the server.");

  const safeOrientation = ["landscape", "portrait", "square"].includes(orientation) ? orientation : "landscape";
  const searchUrl = `https://api.pexels.com/videos/search?query=${encodeURIComponent(query)}&per_page=8&orientation=${safeOrientation}`;
  const searchRes = await fetch(searchUrl, {
    headers: { Authorization: apiKey },
    signal: AbortSignal.timeout(25000)
  });
  if (!searchRes.ok) throw new Error(`Pexels search failed (${searchRes.status}).`);
  const data = await searchRes.json();
  let videos = data.videos || [];

  // Fallback to a broader query if the specific phrase returned no clips.
  if (!videos.length && query.includes(" ")) {
    const broad = query.split(/\s+/).slice(-2).join(" ");
    const fallbackUrl = `https://api.pexels.com/videos/search?query=${encodeURIComponent(broad)}&per_page=5&orientation=${safeOrientation}`;
    const fbRes = await fetch(fallbackUrl, {
      headers: { Authorization: apiKey },
      signal: AbortSignal.timeout(25000)
    });
    if (fbRes.ok) videos = (await fbRes.json()).videos || [];
  }

  const video = videos[0];
  if (!video) throw new Error(`No stock footage found for "${query}".`);

  const files = (video.video_files || []).filter(f => f.file_type === "video/mp4");
  const maxDim = 1920;
  const pick = files.find(f => f.quality === "hd" && Math.max(f.width || 0, f.height || 0) <= maxDim)
    || [...files].sort((a, b) => (b.width || 0) - (a.width || 0))[0];
  if (!pick) throw new Error(`No downloadable file found for "${query}".`);

  const fileRes = await fetch(pick.link, { signal: AbortSignal.timeout(60000) });
  if (!fileRes.ok) throw new Error(`Failed to download stock footage (${fileRes.status}).`);
  await fs.writeFile(destPath, Buffer.from(await fileRes.arrayBuffer()));
  return { query, videoId: video.id };
}

// Runs the full hands-off pipeline for one story: verifies an approved
// angle exists, generates the script/scenes if missing, fills in any scene
// missing a voiceover via Edge TTS and any scene missing footage via Pexels
// stock search, then queues a render (defaulting to full YouTube 16:9).
// Uses mutateStore() on every write so concurrent API calls are never clobbered.
async function runAutopilot(jobId, presetKey = "long-form") {
  activeAutopilotJobs.add(jobId);
  const safePreset = RENDER_PRESETS[presetKey] ? presetKey : "long-form";
  const orientation = orientationForPreset(safePreset);

  const checkCancelled = () => cancelledAutopilotJobs.has(jobId);
  const updateJob = (patch) => mutateStore(s => {
    const j = (s.autopilotJobs || []).find(x => x.id === jobId);
    if (j) Object.assign(j, patch);
    return j;
  });
  const addWarning = (msg) => mutateStore(s => {
    const j = (s.autopilotJobs || []).find(x => x.id === jobId);
    if (j) { j.warnings ||= []; j.warnings.push(msg); }
  });

  try {
    const initial = await updateJob({ status: "running", stage: "checking angle", format: safePreset });
    if (!initial) return;
    const storyId = initial.storyId;

    const prepared = await mutateStore(s => {
      const st = s.stories.find(x => x.id === storyId);
      if (!st) throw new Error("Story not found.");
      if (!(st.research?.approvedAngle || st.angle)) {
        throw new Error("No approved editorial angle yet — approve one in Research Studio first.");
      }
      if (!st.script || !(st.script.scenes || []).length) {
        st.script = draftScriptPackage(st);
        st.status = "Script";
      }
      return {
        scenes: (st.script.scenes || []).map(sc => ({ ...sc })),
        title:  st.title,
        topic:  st.topic,
        assets: (st.production?.assets || []).map(a => ({ role: a.role, sceneId: a.sceneId }))
      };
    });

    const scenes = prepared.scenes;
    const dir = path.join(UPLOADS_DIR, storyId);
    await fs.mkdir(dir, { recursive: true });

    for (let i = 0; i < scenes.length; i++) {
      if (checkCancelled()) throw new Error("Cancelled by user.");
      const scene = scenes[i];
      await updateJob({ stage: `voiceover ${i + 1}/${scenes.length}` });
      const hasVoiceover = prepared.assets.some(a => a.role === "voiceover" && a.sceneId === scene.id);
      if (!hasVoiceover && scene.voiceover) {
        try {
          const dest = path.join(dir, `${Date.now()}-tts-${scene.id}.mp3`);
          const { wordTimings } = await synthesizeVoiceover(scene.voiceover, dest);
          await mutateStore(async s => {
            const st = s.stories.find(x => x.id === storyId);
            if (!st) return;
            await registerProductionAsset(st, storyId, {
              filePath: dest, fileName: path.basename(dest), mimeType: "audio/mpeg",
              role: "voiceover", sceneId: scene.id, source: "tts-edge", wordTimings
            });
          });
        } catch (err) {
          await addWarning(`Scene ${i + 1} voiceover: ${err.message}`);
        }
      }
    }

    for (let i = 0; i < scenes.length; i++) {
      if (checkCancelled()) throw new Error("Cancelled by user.");
      const scene = scenes[i];
      await updateJob({ stage: `visuals ${i + 1}/${scenes.length}` });
      const hasFootage = prepared.assets.some(a => a.role === "footage" && a.sceneId === scene.id);
      if (!hasFootage) {
        try {
          const query = buildStockQuery(scene, { title: prepared.title, topic: prepared.topic });
          const dest  = path.join(dir, `${Date.now()}-stock-${scene.id}.mp4`);
          await fetchStockFootage(query, dest, { orientation });
          await mutateStore(async s => {
            const st = s.stories.find(x => x.id === storyId);
            if (!st) return;
            await registerProductionAsset(st, storyId, {
              filePath: dest, fileName: path.basename(dest), mimeType: "video/mp4",
              role: "footage", sceneId: scene.id, source: "stock-pexels"
            });
          });
        } catch (err) {
          await addWarning(`Scene ${i + 1} visual: ${err.message}`);
        }
      }
    }

    if (checkCancelled()) throw new Error("Cancelled by user.");

    await updateJob({ stage: "rendering" });
    const renderJob = await mutateStore(s => {
      const st = s.stories.find(x => x.id === storyId);
      if (!st) throw new Error("Story not found.");
      const rj = {
        id: crypto.randomUUID(), storyId, format: safePreset,
        presetLabel: RENDER_PRESETS[safePreset].label, status: "queued", progress: 0,
        warnings: [], createdAt: new Date().toISOString(), startedAt: null,
        completedAt: null, outputUrl: null, error: null
      };
      s.renderJobs ||= [];
      s.renderJobs.unshift(rj);
      const j = (s.autopilotJobs || []).find(x => x.id === jobId);
      if (j) j.renderJobId = rj.id;
      return rj;
    });

    await _runRender(renderJob.id, storyId, safePreset);

    await mutateStore(s => {
      const finalRenderJob = (s.renderJobs || []).find(j => j.id === renderJob.id);
      const finalJob = (s.autopilotJobs || []).find(j => j.id === jobId);
      if (finalJob) {
        finalJob.status      = finalRenderJob?.status === "error" ? "error" : "done";
        finalJob.error       = finalRenderJob?.status === "error" ? finalRenderJob.error : null;
        finalJob.outputUrl   = finalRenderJob?.outputUrl || null;
        finalJob.completedAt = new Date().toISOString();
        finalJob.stage       = finalJob.status === "done" ? "complete" : "failed";
      }
    });
  } catch (error) {
    await updateJob({
      status: "error",
      stage: cancelledAutopilotJobs.has(jobId) ? "cancelled" : "failed",
      error: error.message,
      completedAt: new Date().toISOString()
    });
  } finally {
    activeAutopilotJobs.delete(jobId);
    cancelledAutopilotJobs.delete(jobId);
  }
}

// Splits narration text into caption chunks (~7 words each) and distributes
// them proportionally across the scene duration by word count. This is a
// simple, deterministic timing model — not real forced alignment — but it
// keeps captions roughly in sync with the voiceover without requiring ASR.
function buildCaptionChunks(text = "", durationSeconds = 0) {
  const words = String(text).trim().split(/\s+/).filter(Boolean);
  if (!words.length || !durationSeconds) return [];

  const CHUNK_SIZE = 7;
  const chunks = [];
  for (let i = 0; i < words.length; i += CHUNK_SIZE) {
    chunks.push(words.slice(i, i + CHUNK_SIZE).join(" "));
  }

  const totalWords = words.length;
  let cursorWords = 0;
  let cursorTime = 0;
  return chunks.map(chunk => {
    const chunkWords = chunk.split(/\s+/).length;
    const start = cursorTime;
    cursorWords += chunkWords;
    const end = (cursorWords / totalWords) * durationSeconds;
    cursorTime = end;
    return { text: chunk, start: Number(start.toFixed(2)), end: Number(end.toFixed(2)) };
  });
}

// Groups word-level timestamps from Edge TTS (`{ part, start, end }` in ms)
// into readable ~7-word caption chunks with exact speech-synced start/end.
function buildCaptionChunksFromWords(words = [], chunkSize = 7) {
  const cleaned = words
    .map(w => ({ text: String(w.part || "").trim(), start: Number(w.start), end: Number(w.end) }))
    .filter(w => w.text && Number.isFinite(w.start) && Number.isFinite(w.end));
  if (!cleaned.length) return [];

  const chunks = [];
  for (let i = 0; i < cleaned.length; i += chunkSize) {
    const group = cleaned.slice(i, i + chunkSize);
    chunks.push({
      text:  group.map(g => g.text).join(" "),
      start: Number((group[0].start / 1000).toFixed(2)),
      end:   Number((group[group.length - 1].end / 1000).toFixed(2))
    });
  }
  return chunks;
}

// Wraps text into lines up to `maxChars` so captions/overlays never clip off-screen.
function wrapText(text = "", maxChars = 42) {
  const words = String(text).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "";
  const lines = [];
  let line = "";
  for (const word of words) {
    if (!line) {
      line = word;
    } else if ((line.length + 1 + word.length) <= maxChars) {
      line += ` ${word}`;
    } else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines.join("\n");
}

function escapeFfmpegPath(filePath) {
  return filePath.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

function formatSrtTime(seconds = 0) {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const rem = ms % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(rem).padStart(3, "0")}`;
}

function buildSrtForStory(story) {
  const scenes = story.script?.scenes || [];
  let offset = 0;
  let index = 1;
  const blocks = [];
  for (const scene of scenes) {
    const dur = Number(scene.durationSeconds || 0);
    if (scene.captionsEnabled !== false) {
      for (const cap of scene.captions || []) {
        if (!cap.text) continue;
        const start = offset + Number(cap.start || 0);
        const end = offset + Number(cap.end || start + 1);
        blocks.push(`${index++}\n${formatSrtTime(start)} --> ${formatSrtTime(end)}\n${wrapText(cap.text, 42)}\n`);
      }
    }
    offset += dur > 0 ? dur : 4;
  }
  return blocks.join("\n");
}

// Builds chained drawtext filters using `textfile=` + wrapped lines scaled to
// the target video resolution so captions and overlays stay readable and inside
// the frame on 16:9, 9:16, and 1:1 exports.
async function buildDrawtextFilters(scene, { width, height, tmpDir, sceneIndex }) {
  const filters = [];
  const isPortrait = height > width;
  const capFontSize   = isPortrait ? 44 : Math.round(height * 0.042);
  const titleFontSize = isPortrait ? 58 : Math.round(height * 0.062);
  const lowerFontSize = isPortrait ? 38 : Math.round(height * 0.036);
  const maxCapChars   = isPortrait ? 26 : 44;
  const maxTitleChars = isPortrait ? 22 : 34;
  const capBottomPad  = isPortrait ? Math.round(height * 0.14) : Math.round(height * 0.08);
  const lowerY        = isPortrait ? Math.round(height * 0.72) : Math.round(height * 0.74);

  let fileCounter = 0;
  const writeFilterText = async (content) => {
    const textPath = path.join(tmpDir, `txt-s${sceneIndex}-${fileCounter++}.txt`);
    await fs.writeFile(textPath, content, "utf8");
    return escapeFfmpegPath(textPath);
  };

  if (scene.captionsEnabled !== false) {
    for (const cap of scene.captions || []) {
      if (!cap.text) continue;
      const wrapped = wrapText(cap.text, maxCapChars);
      const tf = await writeFilterText(wrapped);
      filters.push(
        `drawtext=textfile='${tf}':reload=0:fontsize=${capFontSize}:fontcolor=white:` +
        `line_spacing=8:box=1:boxcolor=black@0.62:boxborderw=14:` +
        `x=(w-text_w)/2:y=h-text_h-${capBottomPad}:` +
        `enable='between(t,${cap.start},${cap.end})'`
      );
    }
  }

  for (const overlay of scene.overlays || []) {
    if (!overlay.text) continue;
    const isTitle = overlay.type === "title";
    const wrapped = wrapText(overlay.text, isTitle ? maxTitleChars : maxCapChars);
    const tf = await writeFilterText(wrapped);
    const style = isTitle
      ? `fontsize=${titleFontSize}:fontcolor=white:line_spacing=10:box=1:boxcolor=black@0.45:boxborderw=18:x=(w-text_w)/2:y=h*0.12`
      : `fontsize=${lowerFontSize}:fontcolor=white:line_spacing=8:box=1:boxcolor=black@0.68:boxborderw=12:x=60:y=${lowerY}`;
    filters.push(
      `drawtext=textfile='${tf}':reload=0:${style}:` +
      `enable='between(t,${overlay.start ?? 0},${overlay.end ?? 999})'`
    );
  }

  return filters;
}

// Returns the FFmpeg version string (first line) or null if not found.
async function detectFfmpeg() {
  try {
    const { stdout } = await execFileAsync("ffmpeg", ["-version"]);
    return stdout.split("\n")[0].trim() || "detected";
  } catch {
    return null;
  }
}

async function fetchSourceMetadata(url) {
  // Best-effort metadata only. It is deliberately not used as a full article scraper.
  try {
    const feed = await parser.parseURL(url);
    return {
      title: feed.title || "",
      description: feed.description || ""
    };
  } catch {
    return { title: "", description: "" };
  }
}

async function generateResearchDraft(story) {
  const sources = story.researchSources || [];
  const primary = sources.filter(s => s.role === "primary").map(s => s.url);
  const secondary = sources.filter(s => s.role === "secondary").map(s => s.url);

  /*
    Provider-agnostic V4:
    - If AI_PROVIDER_URL and AI_MODEL are configured, a later adapter can call it.
    - For now, this endpoint produces a useful structured draft without requiring
      an API key. This keeps the app fully usable while the research UI is built.
  */
  const fallbackBrief = {
    whatHappened: story.summary || `${story.title} was detected from ${story.source}. Verify the original announcement before publication.`,
    whyMatters: `Explain the practical significance of ${story.title}, then connect it to the needs of the target audience rather than repeating the headline.`,
    developerImpact: "Identify changes to tools, APIs, workflows, cost, performance, security or developer experience. Confirm each claim against a primary source.",
    caveats: "Distinguish verified facts from interpretation. Check dates, availability, pricing, regional limitations, benchmarks and marketing claims."
  };

  const angleTemplates = [
    {
      title: "What this actually changes",
      description: `Move beyond the announcement and explain what ${story.title} changes for developers or tech users in practice.`
    },
    {
      title: "The developer impact",
      description: `Focus on workflow, tooling, APIs, productivity and limitations. Show a concrete use case and who benefits.`
    },
    {
      title: "Hype vs reality",
      description: `Separate the strongest verified facts from marketing language and explain what remains uncertain or limited.`
    }
  ];

  story.research = {
    ...(story.research || {}),
    status: "draft",
    aiGenerated: false,
    generatedAt: new Date().toISOString(),
    sourceCount: sources.length,
    claimCount: (story.claims || []).length,
    brief: story.research?.brief && Object.keys(story.research.brief).length
      ? story.research.brief
      : fallbackBrief,
    angles: story.research?.angles?.length ? story.research.angles : angleTemplates,
    sourceSummary: { primary: primary.length, secondary: secondary.length }
  };

  return story;
}

async function generateAngles(story) {
  story.research ||= { status: "draft", angles: [], brief: {} };
  story.research.angles = [
    {
      title: "Explain the real change",
      description: `Translate ${story.title} into a simple before-and-after story and demonstrate what is different.`
    },
    {
      title: "What developers should do now",
      description: `Turn the news into practical decisions: who should test it, who should wait, and what to watch.`
    },
    {
      title: "The overlooked limitation",
      description: `Focus on an important limitation, dependency or unanswered question that a headline summary would miss.`
    },
    {
      title: "How it compares",
      description: `Compare the new development with the most relevant existing approach and explain the trade-offs.`
    }
  ];
  story.research.status = "draft";
  return story;
}


function draftScriptPackage(story) {
  const research=story.research||{};
  const brief=research.brief||{};
  const angle=research.approvedAngle||story.angle||`Explain what ${story.title} means in practice.`;
  const target=Number(story.script?.settings?.targetMinutes||7);
  const tone=story.script?.settings?.tone||"clear-analytical";
  const audience=story.script?.settings?.audience||"Developers and tech enthusiasts";
  const hook=`Something important just happened in tech, but the headline is only half the story. Today we're breaking down ${story.title.toLowerCase()}, what actually changed, and why it matters for ${audience.toLowerCase()}.`;
  const narration=[
    `Let's start with what happened. ${brief.whatHappened||story.summary||`The story centers on ${story.title}.`}`,
    `The reason this matters is simple: ${brief.whyMatters||`the development could change how people build, use, or think about technology.`}`,
    `For developers, the practical question is what changes in the workflow. ${brief.developerImpact||`That means looking at the tools involved, the available APIs or products, the cost and performance trade-offs, and what can actually be tested today.`}`,
    `There is also a second question: what are we not being told by the headline? ${brief.caveats||`That means separating verified facts from marketing language and being clear about limitations, availability and unanswered questions.`}`,
    `Our angle for this video is: ${angle}`,
    `So rather than treating this as just another technology launch, the useful takeaway is to understand what changes now, what does not, and what developers should watch next.`
  ].join("\n\n");
  const outro=`If this breakdown helped you understand what changed and why it matters, subscribe for more practical AI and developer technology explainers.`;
  return {status:"draft",aiGenerated:false,generatedAt:new Date().toISOString(),settings:{...(story.script?.settings||{}),targetMinutes:target,tone,audience,approvedAngle:angle},title:story.title,hook,narration,outro,durationMinutes:target,scenes:buildScenes(story,{hook,narration,outro,target})};
}
function buildScenes(story,script) {
  const baseKeywords = extractTopicKeywords(story.title || "", 3);
  const chunks=[
    {title:"The hook",type:"cinematic",voiceover:script.hook,visual:`Fast, cinematic introduction to ${story.title}; modern technology newsroom mood; no text baked into the image.`,onscreen:"WHAT JUST CHANGED?",visualQuery:`${baseKeywords} technology`.trim(),assetSource:"Flow"},
    {title:"What happened",type:"explainer",voiceover:(story.research?.brief?.whatHappened||story.summary||script.narration.split("\n\n")[0]),visual:`Clean technology explainer visuals for ${story.title}; use abstract product and developer imagery, avoid invented UI details.`,onscreen:"WHAT HAPPENED",visualQuery:`${baseKeywords} software screen`.trim(),assetSource:"Flow"},
    {title:"Why it matters",type:"analysis",voiceover:story.research?.brief?.whyMatters||"Explain the practical significance.",visual:`Developer-focused visual showing the practical consequence of the technology; realistic workstation and software workflow.`,onscreen:"WHY IT MATTERS",visualQuery:"developer coding workstation",assetSource:"Flow"},
    {title:"Developer impact",type:"demo",voiceover:story.research?.brief?.developerImpact||"Show the concrete developer impact.",visual:`Actual screen recording or official product demonstration should be used here where available.`,onscreen:"FOR DEVELOPERS",visualQuery:"software engineer computer",assetSource:"Creator footage / official source"},
    {title:"Limits and caveats",type:"analysis",voiceover:story.research?.brief?.caveats||"Explain limitations and uncertainty.",visual:`Minimal, serious visual metaphor for limitations, trade-offs and uncertainty.`,onscreen:"THE CATCH",visualQuery:"data center servers technology",assetSource:"Flow"},
    {title:"What to do next",type:"conclusion",voiceover:script.outro,visual:`Confident closing shot of a developer finishing a technology project; subtle cinematic motion.`,onscreen:"WHAT SHOULD YOU DO?",visualQuery:"modern tech office workspace",assetSource:"Flow"}
  ];
  return chunks.map((scene,i)=>({
    id:crypto.randomUUID(),title:scene.title,type:scene.type,duration:i===0?"0:00–0:15":`Scene ${i+1}`,
    voiceover:scene.voiceover,visual:scene.visual,onscreen:scene.onscreen,visualQuery:scene.visualQuery,assetSource:scene.assetSource,
    assetRequirements:[{id:"visual",type:scene.assetSource.includes("Creator")?"screen-recording":"b-roll",description:scene.visual,source:scene.assetSource,required:true,completed:false}],
    flowPrompts:scene.assetSource.includes("Flow")?[`Cinematic technology video shot for a faceless YouTube explainer: ${scene.visual}. Realistic, polished, professional, no logos unless provided, no fabricated readable UI text, 16:9, natural motion, clean composition.`]:[]
  }));
}

// Async FFmpeg worker — reads fresh story state and updates only its job record via mutateStore.
async function _runRender(jobId, storyId, presetKey) {
  const updateJob = (patch) => mutateStore(s => {
    const j = (s.renderJobs || []).find(x => x.id === jobId);
    if (j) Object.assign(j, patch);
  });

  const storeSnap = await readStore();
  const story = storeSnap.stories.find(s => s.id === storyId);
  if (!story) {
    return await updateJob({ status: "error", error: "Story not found.", progress: 0 });
  }

  const preset = RENDER_PRESETS[presetKey] || RENDER_PRESETS["long-form"];
  const { width, height, useShortHighlights } = preset;
  // Honor user's Mix tab framing choice when explicitly set; otherwise use preset default.
  const cropMode = ["pad", "crop"].includes(story.production?.cropMode)
    ? story.production.cropMode
    : preset.cropMode;
  const warnings = [];

  await updateJob({ status: "processing", startedAt: new Date().toISOString(), progress: 5, warnings });

  const jobTmpDir = path.join(TMP_DIR, jobId);
  await fs.mkdir(jobTmpDir, { recursive: true });

  try {
    const allScenes = story.script?.scenes || [];
    const scenes = (useShortHighlights && allScenes.some(s => s.includeInShort))
      ? allScenes.filter(s => s.includeInShort)
      : allScenes;

    if (!scenes.length) {
      return await updateJob({ status: "error", error: "No scenes available to render.", progress: 0, warnings });
    }

    const assets = story.production?.assets || [];
    const cropFilter = cropMode === "crop"
      ? `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`
      : `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`;

    // ── Step 1: render each scene to its own normalized clip ──
    const sceneClips = [];
    for (let i = 0; i < scenes.length; i++) {
      const scene = scenes[i];
      const footageAsset =
        assets.find(a => a.role === "footage" && a.sceneId === scene.id && a.mediaType === "video") ||
        assets.find(a => a.role === "footage" && a.sceneId === scene.id && a.mediaType === "image");
      const voiceoverAsset = assets.find(a => a.role === "voiceover" && a.sceneId === scene.id);

      if (!footageAsset) {
        warnings.push(`Scene ${i + 1} ("${scene.title || "Untitled"}") has no footage asset — skipped.`);
        continue;
      }
      const duration = voiceoverAsset?.duration || scene.durationSeconds || 4;
      if (!voiceoverAsset) {
        warnings.push(`Scene ${i + 1} has no voiceover — using a ${duration}s fallback duration with silent audio.`);
      }

      const textFilters = await buildDrawtextFilters(scene, { width, height, tmpDir: jobTmpDir, sceneIndex: i });
      const vf = [cropFilter, ...textFilters].join(",");
      const clipPath = path.join(jobTmpDir, `scene-${i}.mp4`);
      const args = ["-y"];

      if (footageAsset.mediaType === "image") args.push("-loop", "1", "-i", footageAsset.path);
      else                                     args.push("-stream_loop", "-1", "-i", footageAsset.path);

      if (voiceoverAsset) args.push("-i", voiceoverAsset.path);
      else                args.push("-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo");

      args.push(
        "-t", String(duration),
        "-vf", vf,
        "-map", "0:v", "-map", "1:a",
        "-c:v", "libx264", "-preset", "fast", "-crf", "23", "-pix_fmt", "yuv420p", "-r", "30",
        "-c:a", "aac", "-ar", "44100", "-ac", "2", "-shortest",
        clipPath
      );

      await execFileAsync("ffmpeg", args);
      const actualDuration = (await ffprobeDuration(clipPath)) || duration;
      sceneClips.push({ path: clipPath, duration: actualDuration });
      await updateJob({ progress: 5 + Math.round(((i + 1) / scenes.length) * 45), warnings });
    }

    if (!sceneClips.length) {
      return await updateJob({ status: "error", error: "No scenes could be rendered — every scene is missing footage.", progress: 0, warnings });
    }

    // ── Step 2: concatenate scene clips (plain cut, or crossfade transition) ──
    const transition = story.production?.transition || "cut";
    const minClipDuration = Math.min(...sceneClips.map(c => c.duration));
    const transitionDuration = Math.max(0.1, Math.min(Number(story.production?.transitionDuration || 0.5), minClipDuration * 0.4));
    const concatPath = path.join(jobTmpDir, "concat.mp4");
    let totalDuration;

    if (transition === "crossfade" && sceneClips.length > 1) {
      const inputArgs = [];
      sceneClips.forEach(c => inputArgs.push("-i", c.path));

      const filterParts = [];
      let cumulative   = sceneClips[0].duration;
      let lastVideoTag = "0:v";
      let lastAudioTag = "0:a";
      for (let i = 1; i < sceneClips.length; i++) {
        const offset = Math.max(0, cumulative - transitionDuration);
        const vTag = `v${i}`, aTag = `a${i}`;
        filterParts.push(`[${lastVideoTag}][${i}:v]xfade=transition=fade:duration=${transitionDuration.toFixed(2)}:offset=${offset.toFixed(2)}[${vTag}]`);
        filterParts.push(`[${lastAudioTag}][${i}:a]acrossfade=d=${transitionDuration.toFixed(2)}[${aTag}]`);
        lastVideoTag = vTag; lastAudioTag = aTag;
        cumulative = cumulative + sceneClips[i].duration - transitionDuration;
      }
      totalDuration = cumulative;

      await execFileAsync("ffmpeg", [
        "-y", ...inputArgs,
        "-filter_complex", filterParts.join(";"),
        "-map", `[${lastVideoTag}]`, "-map", `[${lastAudioTag}]`,
        "-c:v", "libx264", "-preset", "fast", "-crf", "23", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-ar", "44100", "-ac", "2",
        concatPath
      ]);
    } else {
      const listFile = path.join(jobTmpDir, "concat.txt");
      const lines = sceneClips.map(c => `file '${c.path.replaceAll("'", "'\\''")}'`).join("\n");
      await fs.writeFile(listFile, lines, "utf8");
      totalDuration = sceneClips.reduce((sum, c) => sum + c.duration, 0);

      await execFileAsync("ffmpeg", [
        "-y", "-f", "concat", "-safe", "0", "-i", listFile,
        "-c:v", "libx264", "-preset", "fast", "-crf", "23", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-ar", "44100", "-ac", "2",
        concatPath
      ]);
    }
    await updateJob({ progress: 70 });

    // ── Step 3: mix in background music without halving voiceover volume ──
    const music      = story.production?.music;
    const musicAsset = music?.enabled && music?.assetId ? assets.find(a => a.id === music.assetId) : null;
    let finalPath = concatPath;

    if (musicAsset) {
      const mixedPath = path.join(jobTmpDir, "mixed.mp4");
      const volume = Math.max(0, Math.min(1, Number(music.volume ?? 0.15)));
      await execFileAsync("ffmpeg", [
        "-y",
        "-i", concatPath,
        "-stream_loop", "-1", "-i", musicAsset.path,
        "-filter_complex",
        `[1:a]volume=${volume},atrim=0:${totalDuration.toFixed(2)}[music];` +
        `[0:a][music]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[a]`,
        "-map", "0:v", "-map", "[a]",
        "-c:v", "copy", "-c:a", "aac", "-ar", "44100", "-ac", "2",
        mixedPath
      ]);
      finalPath = mixedPath;
    }
    await updateJob({ progress: 90 });

    // ── Step 4: finalize output ──
    const outDir  = path.join(RENDERS_DIR, story.id);
    await fs.mkdir(outDir, { recursive: true });
    const outFile = path.join(outDir, `${jobId}-${presetKey}.mp4`);
    await fs.copyFile(finalPath, outFile);

    await updateJob({
      status:      "done",
      progress:    100,
      completedAt: new Date().toISOString(),
      outputUrl:   `/media/renders/${story.id}/${path.basename(outFile)}`,
      warnings
    });
  } catch (error) {
    await updateJob({ status: "error", error: error.message, progress: 0, warnings });
  } finally {
    await fs.rm(jobTmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function handleApi(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = url.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS"
    });
    return res.end();
  }

  if (req.method === "GET" && pathname === "/api/health") {
    const ffmpeg = await detectFfmpeg();
    return json(res, 200, {
      ok: true,
      service: "akolis-tech-studio-api",
      version: "0.7.0",
      time: new Date().toISOString(),
      ffmpeg: ffmpeg ? { detected: true, version: ffmpeg } : { detected: false, version: null }
    });
  }

  const store = await readStore();

  if (req.method === "GET" && pathname === "/api/sources") return json(res, 200, store.sources);

  if (req.method === "POST" && pathname === "/api/sources") {
    const data = await body(req);
    if (!data.name || !data.url) return json(res, 400, { error: "name and url are required" });
    if (store.sources.some(s => s.url === data.url)) return json(res, 409, { error: "Source URL already exists." });
    const source = {
      id: crypto.randomUUID(),
      name: String(data.name).trim(),
      url: String(data.url).trim(),
      type: data.type || "rss",
      topic: data.topic || inferTopic(data.name),
      active: true,
      addedAt: new Date().toISOString()
    };
    store.sources.unshift(source);
    await writeStore(store);
    return json(res, 201, source);
  }

  const sourceMatch = pathname.match(/^\/api\/sources\/([^/]+)$/);
  if (sourceMatch) {
    const id = decodeURIComponent(sourceMatch[1]);
    const index = store.sources.findIndex(s => s.id === id);
    if (index < 0) return json(res, 404, { error: "Source not found" });

    if (req.method === "PATCH") {
      const data = await body(req);
      store.sources[index] = { ...store.sources[index], ...data };
      await writeStore(store);
      return json(res, 200, store.sources[index]);
    }
    if (req.method === "DELETE") {
      const deleted = store.sources.splice(index, 1)[0];
      await writeStore(store);
      return json(res, 200, deleted);
    }
  }

  if (req.method === "GET" && pathname === "/api/stories") {
    const limit = Math.min(Number(url.searchParams.get("limit") || 100), 500);
    return json(res, 200, store.stories.slice(0, limit));
  }

  const storyMatch = pathname.match(/^\/api\/stories\/([^/]+)$/);
  if (storyMatch && req.method === "GET") {
    const story = getStoryOrThrow(store, decodeURIComponent(storyMatch[1]));
    return json(res, 200, story);
  }
  if (storyMatch && req.method === "PATCH") {
    const story = getStoryOrThrow(store, decodeURIComponent(storyMatch[1]));
    const data = await body(req);
    if (typeof data.angle === "string") story.angle = data.angle;
    if (typeof data.status === "string") story.status = data.status;
    if (data.research)   story.research   = { ...story.research,              ...data.research };
    if (data.script)     story.script     = { ...(story.script     || {}),    ...data.script };
    if (data.production) story.production = { ...(story.production || {}),    ...data.production };
    await writeStore(store);
    return json(res, 200, story);
  }

  const sourceAttachMatch = pathname.match(/^\/api\/stories\/([^/]+)\/sources$/);
  if (sourceAttachMatch && req.method === "POST") {
    const story = getStoryOrThrow(store, decodeURIComponent(sourceAttachMatch[1]));
    const data = await body(req);
    if (!data.url) return json(res, 400, { error: "url is required" });

    let meta = {};
    try { meta = await fetchSourceMetadata(data.url); } catch {}
    const exists = story.researchSources.some(s => s.url === data.url);
    if (exists) return json(res, 409, { error: "This research source is already attached." });

    story.researchSources.push({
      id: crypto.randomUUID(),
      url: String(data.url).trim(),
      role: data.role || "secondary",
      title: meta.title || "",
      addedAt: new Date().toISOString()
    });
    story.research ||= {};
    story.research.sourceCount = story.researchSources.length;
    story.research.status = "in-progress";
    await writeStore(store);
    return json(res, 201, story);
  }

  const sourceDeleteMatch = pathname.match(/^\/api\/stories\/([^/]+)\/sources\/([^/]+)$/);
  if (sourceDeleteMatch && req.method === "DELETE") {
    const story = getStoryOrThrow(store, decodeURIComponent(sourceDeleteMatch[1]));
    const sourceId = decodeURIComponent(sourceDeleteMatch[2]);
    story.researchSources = story.researchSources.filter(s => s.id !== sourceId);
    story.research.sourceCount = story.researchSources.length;
    await writeStore(store);
    return json(res, 200, story);
  }

  const claimMatch = pathname.match(/^\/api\/stories\/([^/]+)\/claims$/);
  if (claimMatch && req.method === "POST") {
    const story = getStoryOrThrow(store, decodeURIComponent(claimMatch[1]));
    const data = await body(req);
    if (!data.text) return json(res, 400, { error: "Claim text is required." });
    story.claims.push({
      id: crypto.randomUUID(),
      text: String(data.text).trim(),
      confidence: data.confidence || "medium",
      sourceIds: Array.isArray(data.sourceIds) ? data.sourceIds : [],
      createdAt: new Date().toISOString()
    });
    story.research.claimCount = story.claims.length;
    story.research.status = "in-progress";
    await writeStore(store);
    return json(res, 201, story);
  }

  const claimDeleteMatch = pathname.match(/^\/api\/stories\/([^/]+)\/claims\/([^/]+)$/);
  if (claimDeleteMatch && req.method === "DELETE") {
    const story = getStoryOrThrow(store, decodeURIComponent(claimDeleteMatch[1]));
    const claimId = decodeURIComponent(claimDeleteMatch[2]);
    story.claims = story.claims.filter(c => c.id !== claimId);
    story.research.claimCount = story.claims.length;
    await writeStore(store);
    return json(res, 200, story);
  }

  const researchGenerateMatch = pathname.match(/^\/api\/stories\/([^/]+)\/research\/generate$/);
  if (researchGenerateMatch && req.method === "POST") {
    const story = getStoryOrThrow(store, decodeURIComponent(researchGenerateMatch[1]));
    const updated = await generateResearchDraft(story);
    await writeStore(store);
    return json(res, 200, updated);
  }

  const angleGenerateMatch = pathname.match(/^\/api\/stories\/([^/]+)\/angles\/generate$/);
  if (angleGenerateMatch && req.method === "POST") {
    const story = getStoryOrThrow(store, decodeURIComponent(angleGenerateMatch[1]));
    const updated = await generateAngles(story);
    await writeStore(store);
    return json(res, 200, updated);
  }


  const scriptGenerateMatch = pathname.match(/^\/api\/stories\/([^/]+)\/script\/generate$/);
  if (scriptGenerateMatch && req.method === "POST") {
    const story = getStoryOrThrow(store, decodeURIComponent(scriptGenerateMatch[1]));
    story.script = draftScriptPackage(story);
    story.status = "Script";
    await writeStore(store);
    return json(res, 200, story);
  }

  const sceneGenerateMatch = pathname.match(/^\/api\/stories\/([^/]+)\/script\/scenes\/generate$/);
  if (sceneGenerateMatch && req.method === "POST") {
    const story = getStoryOrThrow(store, decodeURIComponent(sceneGenerateMatch[1]));
    story.script ||= draftScriptPackage(story);
    story.script.scenes = buildScenes(story, story.script);
    await writeStore(store);
    return json(res, 200, story);
  }

  if (req.method === "POST" && pathname === "/api/feeds/refresh")
    return json(res, 200, await refreshFeeds());

  // ── Projects ────────────────────────────────────────────────────────────────

  if (req.method === "GET" && pathname === "/api/projects")
    return json(res, 200, store.projects || []);

  if (req.method === "POST" && pathname === "/api/projects") {
    const data = await body(req);
    if (!data.title) return json(res, 400, { error: "title is required" });
    const project = {
      id:            data.id || crypto.randomUUID(),
      title:         String(data.title).trim(),
      angle:         String(data.angle || "").trim(),
      length:        data.length  || "6–8 minutes",
      status:        data.status  || "Planning",
      progress:      data.progress ?? 5,
      sourceStoryId: data.sourceStoryId || null,
      createdAt:     data.createdAt || new Date().toISOString()
    };
    store.projects.unshift(project);
    await writeStore(store);
    return json(res, 201, project);
  }

  const projectMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
  if (projectMatch) {
    const id    = decodeURIComponent(projectMatch[1]);
    const index = (store.projects || []).findIndex(p => p.id === id);
    if (index < 0) return json(res, 404, { error: "Project not found" });

    if (req.method === "PATCH") {
      const data = await body(req);
      store.projects[index] = { ...store.projects[index], ...data };
      await writeStore(store);
      return json(res, 200, store.projects[index]);
    }
    if (req.method === "DELETE") {
      const deleted = store.projects.splice(index, 1)[0];
      await writeStore(store);
      return json(res, 200, deleted);
    }
  }

  // ── Production asset upload ──────────────────────────────────────────────────

  const uploadMatch = pathname.match(/^\/api\/stories\/([^/]+)\/production\/upload$/);
  if (uploadMatch && req.method === "POST") {
    const storyId = decodeURIComponent(uploadMatch[1]);
    const story   = getStoryOrThrow(store, storyId);
    const dir     = path.join(UPLOADS_DIR, storyId);
    await fs.mkdir(dir, { recursive: true });

    const uploaded = await new Promise((resolve, reject) => {
      const bb = Busboy({ headers: req.headers });
      let meta = {};
      let saved = null;
      let writeDone = Promise.resolve();

      bb.on("field", (name, val) => { meta[name] = val; });
      bb.on("file",  (fieldname, fileStream, info) => {
        const { filename, mimeType } = info;
        const safe = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, "_");
        const dest = path.join(dir, `${Date.now()}-${safe}`);
        const writeStream = createWriteStream(dest);
        writeDone = new Promise((res, rej) => {
          writeStream.on("finish", res);
          writeStream.on("error", rej);
        });
        saved = { dest, filename: safe, mimeType };
        fileStream.pipe(writeStream);
      });
      bb.on("finish", async () => {
        try { await writeDone; resolve({ meta, saved }); }
        catch (err) { reject(err); }
      });
      bb.on("error",  reject);
      req.pipe(bb);
    });

    if (!uploaded.saved) return json(res, 400, { error: "No file received." });

    const { dest, filename, mimeType } = uploaded.saved;
    // role: 'footage' (default, video/image b-roll) | 'voiceover' (per-scene narration audio) | 'music' (global background track)
    const role = ["footage", "voiceover", "music"].includes(uploaded.meta.role) ? uploaded.meta.role : "footage";

    await registerProductionAsset(story, storyId, {
      filePath: dest, fileName: filename, mimeType, role,
      sceneId:       uploaded.meta.sceneId       || null,
      requirementId: uploaded.meta.requirementId || null,
      source: "creator"
    });

    await writeStore(store);
    return json(res, 200, story);
  }

  // Update global music mix settings (volume / enabled) without re-uploading.
  const musicSettingsMatch = pathname.match(/^\/api\/stories\/([^/]+)\/production\/music$/);
  if (musicSettingsMatch && req.method === "PATCH") {
    const story = getStoryOrThrow(store, decodeURIComponent(musicSettingsMatch[1]));
    const data  = await body(req);
    story.production ||= { assets: [] };
    story.production.music = { ...(story.production.music || {}), ...data };
    await writeStore(store);
    return json(res, 200, story);
  }

  // Regenerate captions for a scene from its current narration + stored duration.
  const captionsGenerateMatch = pathname.match(/^\/api\/stories\/([^/]+)\/script\/scenes\/([^/]+)\/captions\/generate$/);
  if (captionsGenerateMatch && req.method === "POST") {
    const story  = getStoryOrThrow(store, decodeURIComponent(captionsGenerateMatch[1]));
    const sceneId = decodeURIComponent(captionsGenerateMatch[2]);
    const scene  = (story.script?.scenes || []).find(s => s.id === sceneId);
    if (!scene) return json(res, 404, { error: "Scene not found" });
    scene.captions = buildCaptionChunks(scene.voiceover || "", scene.durationSeconds || 0);
    scene.captionsEnabled = true;
    await writeStore(store);
    return json(res, 200, story);
  }

  // Auto-generate a single scene's voiceover via Edge TTS (replaces any prior scene voiceover on the scene pointer).
  const autoVoiceoverMatch = pathname.match(/^\/api\/stories\/([^/]+)\/script\/scenes\/([^/]+)\/voiceover\/auto$/);
  if (autoVoiceoverMatch && req.method === "POST") {
    const storyId = decodeURIComponent(autoVoiceoverMatch[1]);
    const sceneId = decodeURIComponent(autoVoiceoverMatch[2]);
    const story   = getStoryOrThrow(store, storyId);
    const scene   = (story.script?.scenes || []).find(s => s.id === sceneId);
    if (!scene) return json(res, 404, { error: "Scene not found" });
    if (!scene.voiceover) return json(res, 400, { error: "This scene has no narration text to synthesize." });

    try {
      const dir  = path.join(UPLOADS_DIR, story.id);
      await fs.mkdir(dir, { recursive: true });
      const dest = path.join(dir, `${Date.now()}-tts-${scene.id}.mp3`);
      const { wordTimings } = await synthesizeVoiceover(scene.voiceover, dest);
      const updated = await mutateStore(async s => {
        const st = getStoryOrThrow(s, storyId);
        // Remove previous auto/attached voiceover reference for this scene so the new clip wins.
        if (st.production?.assets) {
          st.production.assets = st.production.assets.filter(a => !(a.role === "voiceover" && a.sceneId === sceneId));
        }
        await registerProductionAsset(st, st.id, {
          filePath: dest, fileName: path.basename(dest), mimeType: "audio/mpeg",
          role: "voiceover", sceneId, source: "tts-edge", wordTimings
        });
        return st;
      });
      return json(res, 200, updated);
    } catch (error) {
      return json(res, 502, { error: error.message });
    }
  }

  // Auto-attach stock footage to a single scene via Pexels (accepts optional { query, orientation }).
  const autoVisualMatch = pathname.match(/^\/api\/stories\/([^/]+)\/script\/scenes\/([^/]+)\/visual\/auto$/);
  if (autoVisualMatch && req.method === "POST") {
    const storyId = decodeURIComponent(autoVisualMatch[1]);
    const sceneId = decodeURIComponent(autoVisualMatch[2]);
    const data    = await body(req);
    const story   = getStoryOrThrow(store, storyId);
    const scene   = (story.script?.scenes || []).find(s => s.id === sceneId);
    if (!scene) return json(res, 404, { error: "Scene not found" });

    try {
      const dir         = path.join(UPLOADS_DIR, story.id);
      await fs.mkdir(dir, { recursive: true });
      const dest        = path.join(dir, `${Date.now()}-stock-${scene.id}.mp4`);
      const query       = String(data.query || "").trim() || buildStockQuery(scene, story);
      const orientation = data.orientation || "landscape";
      await fetchStockFootage(query, dest, { orientation });
      const updated = await mutateStore(async s => {
        const st = getStoryOrThrow(s, storyId);
        const sc = (st.script?.scenes || []).find(x => x.id === sceneId);
        if (sc) sc.visualQuery = query;
        if (st.production?.assets) {
          st.production.assets = st.production.assets.filter(a => !(a.role === "footage" && a.sceneId === sceneId));
        }
        await registerProductionAsset(st, st.id, {
          filePath: dest, fileName: path.basename(dest), mimeType: "video/mp4",
          role: "footage", sceneId, source: "stock-pexels"
        });
        return st;
      });
      return json(res, 200, updated);
    } catch (error) {
      return json(res, 502, { error: error.message });
    }
  }

  // Export story captions as an SRT subtitle file for YouTube/TikTok upload.
  const srtMatch = pathname.match(/^\/api\/stories\/([^/]+)\/captions\.srt$/);
  if (srtMatch && req.method === "GET") {
    const story = getStoryOrThrow(store, decodeURIComponent(srtMatch[1]));
    const srt   = buildSrtForStory(story);
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Disposition": `attachment; filename="${story.id}-captions.srt"`,
      "Access-Control-Allow-Origin": "*"
    });
    return res.end(srt);
  }

  // ── Autopilot: script → voiceover → visuals → render, hands-off ─────────────

  const autopilotCancelMatch = pathname.match(/^\/api\/stories\/([^/]+)\/autopilot\/cancel$/);
  if (autopilotCancelMatch && req.method === "POST") {
    const storyId = decodeURIComponent(autopilotCancelMatch[1]);
    const updated = await mutateStore(s => {
      const jobs = (s.autopilotJobs || []).filter(j => j.storyId === storyId);
      for (const j of jobs) {
        if (j.status === "running" || j.status === "queued") {
          if (activeAutopilotJobs.has(j.id)) {
            cancelledAutopilotJobs.add(j.id);
          } else {
            j.status = "error";
            j.stage  = "cancelled";
            j.error  = "Cancelled / reset by user.";
            j.completedAt = new Date().toISOString();
          }
        }
      }
      return jobs;
    });
    return json(res, 200, updated);
  }

  const autopilotMatch = pathname.match(/^\/api\/stories\/([^/]+)\/autopilot$/);
  if (autopilotMatch && req.method === "GET") {
    const storyId = decodeURIComponent(autopilotMatch[1]);
    let jobs = (store.autopilotJobs || []).filter(j => j.storyId === storyId);
    // Auto-heal any orphaned jobs no longer tracked in memory.
    const orphaned = jobs.some(j => (j.status === "running" || j.status === "queued") && !activeAutopilotJobs.has(j.id));
    if (orphaned) {
      jobs = await mutateStore(s => {
        const list = (s.autopilotJobs || []).filter(j => j.storyId === storyId);
        for (const j of list) {
          if ((j.status === "running" || j.status === "queued") && !activeAutopilotJobs.has(j.id)) {
            j.status = "error";
            j.stage  = "interrupted";
            j.error  = "Job stopped unexpectedly — run Autopilot again.";
            j.completedAt = new Date().toISOString();
          }
        }
        return list;
      });
    }
    return json(res, 200, jobs);
  }
  if (autopilotMatch && req.method === "POST") {
    const storyId   = decodeURIComponent(autopilotMatch[1]);
    const data      = await body(req);
    const story     = getStoryOrThrow(store, storyId);
    const presetKey = RENDER_PRESETS[data.format] ? data.format : "long-form";

    if (!(story.research?.approvedAngle || story.angle)) {
      return json(res, 400, { error: "Approve an editorial angle in Research Studio before running Autopilot." });
    }

    const alreadyActive = (store.autopilotJobs || []).some(
      j => j.storyId === storyId && activeAutopilotJobs.has(j.id)
    );
    if (alreadyActive) {
      return json(res, 409, { error: "Autopilot is already running for this story." });
    }

    const job = await mutateStore(s => {
      const j = {
        id: crypto.randomUUID(), storyId, format: presetKey,
        status: "queued", stage: "queued",
        warnings: [], renderJobId: null, outputUrl: null, error: null,
        createdAt: new Date().toISOString(), completedAt: null
      };
      s.autopilotJobs ||= [];
      s.autopilotJobs.unshift(j);
      return j;
    });

    runAutopilot(job.id, presetKey).catch(err => console.error("Autopilot error for job", job.id, err.message));

    return json(res, 202, { job });
  }

  if (req.method === "GET" && pathname === "/api/render-presets") {
    const presets = Object.entries(RENDER_PRESETS).map(([key, p]) => ({ key, ...p }));
    return json(res, 200, presets);
  }

  const renderMatch = pathname.match(/^\/api\/stories\/([^/]+)\/render$/);
  if (renderMatch) {
    const storyId = decodeURIComponent(renderMatch[1]);

    if (req.method === "GET") {
      const jobs = (store.renderJobs || []).filter(j => j.storyId === storyId);
      return json(res, 200, jobs);
    }

    if (req.method === "POST") {
      getStoryOrThrow(store, storyId);
      const data      = await body(req);
      const presetKey = RENDER_PRESETS[data.format] ? data.format : "long-form";

      const job = await mutateStore(s => {
        const j = {
          id:          crypto.randomUUID(),
          storyId,
          format:      presetKey,
          presetLabel: RENDER_PRESETS[presetKey].label,
          status:      "queued",
          progress:    0,
          warnings:    [],
          createdAt:   new Date().toISOString(),
          startedAt:   null,
          completedAt: null,
          outputUrl:   null,
          error:       null
        };
        s.renderJobs ||= [];
        s.renderJobs.unshift(j);
        return j;
      });

      _runRender(job.id, storyId, presetKey).catch(err =>
        console.error("Render error for job", job.id, err.message)
      );

      return json(res, 202, { job });
    }
  }

  // ── Media serving with HTTP Range support for smooth <video>/<audio> seeking ──

  if (req.method === "GET" && pathname.startsWith("/media/uploads/")) {
    const rel  = decodeURIComponent(pathname.replace("/media/uploads/", ""));
    const safe = path.normalize(path.join(UPLOADS_DIR, rel));
    if (!safe.startsWith(UPLOADS_DIR)) return json(res, 403, { error: "Forbidden" });
    return streamMediaFile(req, res, safe);
  }

  if (req.method === "GET" && pathname.startsWith("/media/renders/")) {
    const rel  = decodeURIComponent(pathname.replace("/media/renders/", ""));
    const safe = path.normalize(path.join(RENDERS_DIR, rel));
    if (!safe.startsWith(RENDERS_DIR)) return json(res, 403, { error: "Forbidden" });
    return streamMediaFile(req, res, safe);
  }

  return json(res, 404, { error: "API route not found" });
}

const MEDIA_MIME_TYPES = {
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm",
  ".mkv": "video/x-matroska", ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4",
  ".aac": "audio/aac", ".ogg": "audio/ogg", ".flac": "audio/flac",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
  ".webp": "image/webp", ".gif": "image/gif"
};

async function streamMediaFile(req, res, filePath) {
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return json(res, 404, { error: "Not found" });
  }
  const contentType = MEDIA_MIME_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream";
  const total = stat.size;
  const range = req.headers.range;

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      return res.end();
    }
    const start = match[1] ? Number(match[1]) : 0;
    const end   = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
    if (start >= total || start > end) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      return res.end();
    }
    res.writeHead(206, {
      "Content-Type": contentType,
      "Content-Range": `bytes ${start}-${end}/${total}`,
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1
    });
    return createReadStream(filePath, { start, end }).pipe(res);
  }

  res.writeHead(200, {
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
    "Content-Length": total
  });
  return createReadStream(filePath).pipe(res);
}

async function serveFile(req, res) {
  let pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  if (pathname.startsWith("/media/uploads/")) {
    const rel = pathname.replace("/media/uploads/", "");
    const safe = path.normalize(path.join(UPLOADS_DIR, rel));
    if (!safe.startsWith(UPLOADS_DIR)) return json(res, 403, { error: "Forbidden" });
    return streamMediaFile(req, res, safe);
  }
  if (pathname.startsWith("/media/renders/")) {
    const rel = pathname.replace("/media/renders/", "");
    const safe = path.normalize(path.join(RENDERS_DIR, rel));
    if (!safe.startsWith(RENDERS_DIR)) return json(res, 403, { error: "Forbidden" });
    return streamMediaFile(req, res, safe);
  }
  if (pathname === "/") pathname = "/index.html";
  const safe = path.normalize(path.join(ROOT, pathname));
  if (!safe.startsWith(ROOT)) return json(res, 403, { error: "Forbidden" });
  try {
    const file = await fs.readFile(safe);
    const type = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".json": "application/json; charset=utf-8"
    }[path.extname(safe).toLowerCase()] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": type });
    res.end(file);
  } catch {
    return json(res, 404, { error: "Not found" });
  }
}

await ensureStore();

http.createServer(async (req, res) => {
  try {
    if (req.url.startsWith("/api/")) await handleApi(req, res);
    else await serveFile(req, res);
  } catch (error) {
    console.error(error);
    json(res, 500, { error: "Internal server error", detail: error.message });
  }
}).listen(PORT, () => console.log(`Akolis Tech Studio API running at http://localhost:${PORT}`));
