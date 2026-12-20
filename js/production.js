// AKOLIS TECH STUDIO — Production Studio + Media Engine (V8)

import { api, escapeHtml, formatDate, formatBytes, showToast, openModal, getData, saveData, STORAGE_KEYS, API_BASE } from "./core.js";
import { cacheStory } from "./ui.js";

let activeProductionStory = null;

// ---------- Helpers ----------

function storyScenes(story)       { return story?.script?.scenes     || []; }
function productionAssets(story)  { return story?.production?.assets || []; }

function readiness(story) {
  const scenes = storyScenes(story);
  const assets = productionAssets(story);
  // A scene is render-ready once it has both footage and a voiceover clip attached.
  const ready = scenes.filter(scene =>
    assets.some(a => a.role === "footage"   && a.sceneId === scene.id) &&
    assets.some(a => a.role === "voiceover" && a.sceneId === scene.id)
  ).length;
  const percent = scenes.length ? Math.round((ready / scenes.length) * 100) : 0;
  return { total: scenes.length, ready, percent };
}

function downloadTextFile(filename, text, type = "application/json") {
  const blob   = new Blob([text], { type });
  const url    = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url; anchor.download = filename; anchor.click();
  URL.revokeObjectURL(url);
}

// Persists a change to one scene by rebuilding the full scenes array — the
// backend merges `script` shallowly, so the whole array must be resent.
async function patchScene(sceneId, patch) {
  if (!activeProductionStory) return;
  const scenes = storyScenes(activeProductionStory).map(scene =>
    scene.id === sceneId ? { ...scene, ...patch } : scene
  );
  const updated = await api(`/api/stories/${activeProductionStory.id}`, {
    method: "PATCH",
    body: JSON.stringify({ script: { ...activeProductionStory.script, scenes } })
  });
  activeProductionStory = updated;
  cacheStory(updated);
  return updated;
}

// ---------- Open ----------

export async function openProductionStudio(storyId) {
  try {
    const story = await api(`/api/stories/${encodeURIComponent(storyId)}`);
    activeProductionStory = story;
    populateProductionStudio(story);
    openModal("productionStudioModal");
  } catch {
    const story = getData(STORAGE_KEYS.stories).find(s => s.id === storyId);
    if (!story) return showToast("Story not found.");
    activeProductionStory = story;
    populateProductionStudio(story);
    openModal("productionStudioModal");
    showToast("Using cached story; backend is unavailable.");
  }
}

// ---------- Populate ----------

function populateProductionStudio(story) {
  document.querySelector("#productionTitle").textContent    = story.title;
  document.querySelector("#productionSubtitle").textContent =
    `${story.source} · ${story.script?.title || "No script title"} · ${story.script?.durationMinutes || "—"} min`;
  const ready = readiness(story);
  document.querySelector("#productionReadiness").textContent = `${ready.ready}/${ready.total} scenes ready`;

  _renderProductionScenes(story);
  _renderProductionAssets(story);
  _populateMixTab(story);
  _renderRenderManifest(story);
  const srtLink = document.querySelector("#downloadSrtLink");
  if (srtLink) {
    srtLink.href = `${API_BASE}/api/stories/${encodeURIComponent(story.id)}/captions.srt`;
    srtLink.download = `${story.id}-captions.srt`;
  }
  _populatePublishKit(story);
  switchProductionTab("timeline");
  refreshRenderJobs();
  refreshAutopilotStatus();
}

// ---------- Tab switching ----------

export function switchProductionTab(name) {
  document.querySelectorAll(".production-tab").forEach(tab =>
    tab.classList.toggle("active", tab.dataset.tab === name)
  );
  ["timeline", "assets", "mix", "render", "publish"].forEach(tab => {
    const panel = document.querySelector(`#productionPanel${tab[0].toUpperCase()}${tab.slice(1)}`);
    if (panel) panel.classList.toggle("hidden", tab !== name);
  });
}

// ---------- Internal renderers: scenes ----------

function _renderProductionScenes(story) {
  const list   = document.querySelector("#productionSceneList");
  const scenes = storyScenes(story);

  if (!scenes.length) {
    list.innerHTML = `
      <div class="empty">
        <p>No script scenes yet. Scenes come from Script Studio — generate the script package there first.</p>
        <button class="primary-btn go-to-script-btn" data-story="${escapeHtml(story.id)}">Go to Script Studio →</button>
      </div>`;
    return;
  }

  const assets = productionAssets(story);
  list.innerHTML = scenes.map((scene, index) => {
    const footageAsset   = assets.find(a => a.role === "footage"   && a.sceneId === scene.id);
    const voiceoverAsset = assets.find(a => a.role === "voiceover" && a.sceneId === scene.id);
    const captions       = scene.captions || [];
    const overlays       = scene.overlays || [];
    const durationLabel  = voiceoverAsset?.duration
      ? `${voiceoverAsset.duration.toFixed(1)}s (from voiceover)`
      : (scene.duration || "Duration set once voiceover is attached");

    return `
      <article class="production-scene-card" data-scene-id="${escapeHtml(scene.id)}">
        <div class="production-scene-head">
          <div>
            <strong>Scene ${index + 1} · ${escapeHtml(scene.title || "Untitled")}</strong>
            <div class="meta">${escapeHtml(durationLabel)} · ${escapeHtml(scene.type || "visual")}</div>
          </div>
          <label class="checkbox-label">
            <input type="checkbox" class="include-in-short" data-scene="${escapeHtml(scene.id)}" ${scene.includeInShort ? "checked" : ""}>
            Include in Short
          </label>
        </div>

        <div class="production-scene-body">
          <div>
            <div class="meta">VOICEOVER SCRIPT</div>
            <div style="margin-top:5px;line-height:1.5">${escapeHtml(scene.voiceover || "No voiceover script yet.")}</div>
            <div class="meta" style="margin-top:13px">VISUAL DIRECTION</div>
            <div style="margin-top:5px;line-height:1.5">${escapeHtml(scene.visual || "No visual direction yet.")}</div>
          </div>

          <div>
            <div class="meta">MEDIA</div>
            <div class="scene-media-row">
              <div class="scene-media-item">
                <span class="asset-badge">Footage</span>
                <span>${footageAsset ? `<a class="job-link" href="${escapeHtml(footageAsset.url)}" target="_blank" rel="noopener">${escapeHtml(footageAsset.fileName)}</a>` : "Not attached"}</span>
                <button class="secondary-btn attach-footage-btn" data-scene="${escapeHtml(scene.id)}">
                  ${footageAsset ? "Replace" : "Attach"} Footage
                </button>
              </div>
              <div class="scene-query-row">
                <input class="scene-query-input" type="text" value="${escapeHtml(scene.visualQuery || "")}" placeholder="Stock search keywords (e.g. developer coding laptop)">
                <button class="secondary-btn auto-visual-btn" data-scene="${escapeHtml(scene.id)}">
                  ${footageAsset ? "Re-fetch Clip" : "Fetch Stock Clip"}
                </button>
              </div>
              <div class="scene-media-item">
                <span class="asset-badge">Voiceover</span>
                <span>${voiceoverAsset ? escapeHtml(voiceoverAsset.fileName) : "Not attached"}</span>
                <button class="secondary-btn auto-voiceover-btn" data-scene="${escapeHtml(scene.id)}" ${scene.voiceover ? "" : "disabled"}>
                  ${voiceoverAsset ? "Regen VO" : "Auto VO"}
                </button>
                <button class="secondary-btn attach-voiceover-btn" data-scene="${escapeHtml(scene.id)}">
                  ${voiceoverAsset ? "Replace" : "Attach"} Audio
                </button>
              </div>
              ${voiceoverAsset?.url
                ? `<audio class="mini-audio" controls preload="metadata" src="${escapeHtml(voiceoverAsset.url)}"></audio>`
                : ""}
            </div>

            <div class="meta" style="margin-top:14px">CAPTIONS</div>
            <label class="checkbox-label" style="margin-top:6px">
              <input type="checkbox" class="captions-enabled" data-scene="${escapeHtml(scene.id)}" ${scene.captionsEnabled !== false ? "checked" : ""}>
              Burn captions into this scene
            </label>
            <div class="caption-list">
              ${captions.length
                ? captions.map(c => `<div class="caption-row"><span class="meta">${c.start}s-${c.end}s</span> ${escapeHtml(c.text)}</div>`).join("")
                : `<div class="empty small">No captions yet - attach a voiceover to auto-generate them.</div>`}
            </div>
            <button class="secondary-btn regenerate-captions-btn" data-scene="${escapeHtml(scene.id)}" ${voiceoverAsset ? "" : "disabled"}>
              Regenerate Captions
            </button>

            <div class="meta" style="margin-top:14px">TITLE / LOWER-THIRD OVERLAYS</div>
            <div class="overlay-list">
              ${overlays.length
                ? overlays.map(o => `
                    <div class="overlay-row">
                      <span class="asset-badge">${escapeHtml(o.type)}</span>
                      <span>${escapeHtml(o.text)}</span>
                      <span class="meta">${o.start}s-${o.end}s</span>
                      <button class="danger-btn remove-overlay-btn" data-scene="${escapeHtml(scene.id)}" data-overlay="${escapeHtml(o.id)}">Remove</button>
                    </div>`).join("")
                : `<div class="empty small">No overlays on this scene.</div>`}
            </div>
            <div class="overlay-add-form" data-scene="${escapeHtml(scene.id)}">
              <select class="overlay-type-input">
                <option value="title">Title</option>
                <option value="lower-third">Lower-third</option>
              </select>
              <input class="overlay-text-input" type="text" placeholder="Overlay text" maxlength="60">
              <input class="overlay-start-input" type="number" min="0" step="0.5" placeholder="Start (s)" value="0">
              <input class="overlay-end-input" type="number" min="0" step="0.5" placeholder="End (s)" value="3">
              <button class="secondary-btn add-overlay-btn" data-scene="${escapeHtml(scene.id)}">Add Overlay</button>
            </div>
          </div>
        </div>
      </article>`;
  }).join("");
}

// ---------- Internal renderers: assets, mix, manifest, jobs ----------

function _renderProductionAssets(story) {
  const list   = document.querySelector("#productionAssetList");
  const assets = productionAssets(story).filter(a => a.role === "footage" && !a.sceneId);

  list.innerHTML = assets.length
    ? assets.map(asset => `
        <article class="production-asset">
          <div>
            <div>
              <span class="asset-badge">${escapeHtml(asset.mediaType || "file")}</span>
              <strong>${escapeHtml(asset.fileName)}</strong>
            </div>
            <div class="meta">
              ${escapeHtml(asset.status || "uploaded")} - ${formatBytes(asset.size || 0)}
              ${asset.duration ? ` - ${asset.duration.toFixed(1)}s` : ""}
            </div>
          </div>
          <div class="asset-actions">
            <button class="danger-btn delete-asset-btn" data-id="${asset.id}">Remove</button>
          </div>
        </article>`).join("")
    : `<div class="empty">No unassigned b-roll uploaded. Scene-specific footage is attached from the Timeline tab.</div>`;
}

function _populateMixTab(story) {
  const music = story.production?.music;
  const assets = productionAssets(story);
  const musicAsset = music?.assetId ? assets.find(a => a.id === music.assetId) : null;

  document.querySelector("#musicCurrentTrack").textContent = musicAsset
    ? `Current track: ${musicAsset.fileName}${musicAsset.duration ? ` (${musicAsset.duration.toFixed(1)}s, loops to fit)` : ""}`
    : "No music track uploaded yet.";
  document.querySelector("#musicVolume").value  = music?.volume ?? 0.15;
  document.querySelector("#musicEnabled").checked = music?.enabled !== false;

  document.querySelector("#transitionSelect").value   = story.production?.transition || "cut";
  document.querySelector("#transitionDuration").value = story.production?.transitionDuration ?? 0.5;
  document.querySelector("#cropModeSelect").value      = story.production?.cropMode || "pad";
}

function _renderRenderManifest(story) {
  const ready  = readiness(story);
  const scenes = storyScenes(story);
  const assets = productionAssets(story);
  const production = story.production || {};

  const manifest = {
    schema:      "akolis-tech-studio-render-v2",
    generatedAt: new Date().toISOString(),
    story:       { id: story.id, title: story.title },
    readiness:   ready,
    mix: {
      music:              production.music || null,
      transition:         production.transition || "cut",
      transitionDuration: production.transitionDuration ?? 0.5,
      cropMode:           production.cropMode || "pad"
    },
    scenes: scenes.map((scene, index) => ({
      index:           index + 1,
      id:              scene.id,
      title:           scene.title,
      durationSeconds: scene.durationSeconds || null,
      footage:         assets.find(a => a.role === "footage"   && a.sceneId === scene.id)?.fileName || null,
      voiceover:       assets.find(a => a.role === "voiceover" && a.sceneId === scene.id)?.fileName || null,
      captionsEnabled: scene.captionsEnabled !== false,
      captionCount:    (scene.captions || []).length,
      overlays:        scene.overlays || [],
      includeInShort:  Boolean(scene.includeInShort)
    }))
  };

  document.querySelector("#renderSummary").innerHTML = `
    <span class="summary-pill">${ready.ready}/${ready.total} scenes render-ready</span>
    <span class="summary-pill">${production.music?.enabled ? "Music on" : "No music"}</span>
    <span class="summary-pill">${production.transition === "crossfade" ? "Crossfade" : "Hard cut"} transitions</span>
    <span class="summary-pill">${production.cropMode === "crop" ? "Crop" : "Pad"} framing</span>`;
  const json = JSON.stringify(manifest, null, 2);
  document.querySelector("#renderManifest").textContent      = json;
  document.querySelector("#renderManifest").dataset.manifest = json;
}

function _renderRenderJobsList(jobs) {
  const container = document.querySelector("#renderJobs");
  if (!jobs.length) {
    container.innerHTML = `<div class="empty">No render jobs yet.</div>`;
    return;
  }
  container.innerHTML = jobs.map(job => `
    <article class="render-job">
      <div>
        <div>
          <strong>${escapeHtml(job.presetLabel || job.format)}</strong> -
          <span class="job-status ${escapeHtml(job.status)}">${escapeHtml(job.status)}</span>
        </div>
        <div class="meta">${escapeHtml(job.id)} - ${escapeHtml(formatDate(job.createdAt))}</div>
        ${(job.warnings || []).length
          ? `<div class="meta" style="color:var(--warning,#b58900);margin-top:5px">${job.warnings.map(escapeHtml).join(" - ")}</div>`
          : ""}
        ${job.error
          ? `<div class="meta" style="color:var(--danger);margin-top:5px">${escapeHtml(job.error)}</div>`
          : ""}
        ${job.outputUrl
          ? `<div class="job-actions">
               <a class="job-link" href="${escapeHtml(job.outputUrl)}" target="_blank" rel="noopener">Open video</a>
               <a class="job-link" href="${escapeHtml(job.outputUrl)}" download>Download MP4</a>
               <a class="job-link" href="${API_BASE}/api/stories/${encodeURIComponent(job.storyId)}/captions.srt?format=${encodeURIComponent(job.format || "long-form")}" download>Download .srt</a>
             </div>`
          : ""}
      </div>
      <div class="meta">${job.progress ?? 0}%</div>
    </article>`).join("");

  // Show a preview player for the most recently completed render — only rebuild
  // the <video> element when the output URL actually changes so 3s polling never interrupts playback.
  const preview  = document.querySelector("#renderPreview");
  const finished = jobs.find(j => j.status === "done" && j.outputUrl);
  if (finished) {
    preview.classList.remove("hidden");
    if (preview.dataset.outputUrl !== finished.outputUrl) {
      preview.dataset.outputUrl = finished.outputUrl;
      preview.innerHTML = `
        <div class="meta" style="margin-bottom:8px">Preview — ${escapeHtml(finished.presetLabel || finished.format)}</div>
        <video controls preload="metadata" src="${escapeHtml(finished.outputUrl)}"></video>`;
    }
  } else {
    delete preview.dataset.outputUrl;
    preview.classList.add("hidden");
    preview.innerHTML = "";
  }
}

function _renderAutopilotStatus(job) {
  const box       = document.querySelector("#autopilotStatus");
  const btn       = document.querySelector("#runAutopilotBtn");
  const cancelBtn = document.querySelector("#cancelAutopilotBtn");
  if (!job) {
    box.classList.add("hidden");
    box.innerHTML = "";
    btn.disabled = false;
    btn.textContent = "✨ Run Autopilot";
    if (cancelBtn) cancelBtn.classList.add("hidden");
    return;
  }

  box.classList.remove("hidden");
  const running = job.status === "running" || job.status === "queued";
  btn.disabled = running;
  btn.textContent = running ? "Autopilot running…" : "✨ Run Autopilot";
  if (cancelBtn) cancelBtn.classList.toggle("hidden", !running);

  const stageLabel = {
    queued: "Queued…", "checking angle": "Checking editorial angle…",
    "writing script": "Writing script…", rendering: "Rendering final video…",
    complete: "Done.", cancelled: "Cancelled.", interrupted: "Interrupted.", failed: "Failed."
  }[job.stage] || `Working — ${job.stage || "starting"}…`;

  box.innerHTML = `
    <div><strong>${job.status === "error" ? "Autopilot stopped" : job.status === "done" ? "Autopilot complete" : "Autopilot"}</strong> — ${escapeHtml(stageLabel)}</div>
    ${job.error ? `<div style="color:var(--danger);margin-top:6px">${escapeHtml(job.error)}</div>` : ""}
    ${(job.warnings || []).length
      ? `<div style="color:var(--warning,#b58900);margin-top:6px">${job.warnings.map(escapeHtml).join(" · ")}</div>`
      : ""}
    ${job.status === "done" ? `<div class="meta" style="margin-top:6px">Check the Render tab to preview, download the MP4/.srt, and publish.</div>` : ""}`;
}

// ---------- Render jobs ----------

export async function refreshRenderJobs() {
  if (!activeProductionStory) return;
  try {
    const jobs = await api(`/api/stories/${encodeURIComponent(activeProductionStory.id)}/render`);
    _renderRenderJobsList(jobs);
  } catch (error) {
    console.warn("Render job poll failed:", error.message);
  }
}

export async function createRenderJob() {
  if (!activeProductionStory) return;
  const format = document.querySelector("#renderPresetSelect").value;
  const btn  = document.querySelector("#prepareRenderBtn");
  const orig = btn.textContent;
  btn.disabled = true; btn.textContent = "Queueing...";
  try {
    const response = await api(
      `/api/stories/${encodeURIComponent(activeProductionStory.id)}/render`,
      { method: "POST", body: JSON.stringify({ format }) }
    );
    showToast(`Render job queued: ${response.job.presetLabel}.`);
    await refreshRenderJobs();
  } catch (error) {
    showToast(`Render queue failed: ${error.message}`);
  } finally {
    btn.disabled = false; btn.textContent = orig;
  }
}

export function startRenderPoller() {
  setInterval(async () => {
    const modal = document.querySelector("#productionStudioModal");
    if (!modal || modal.classList.contains("hidden")) return;
    await refreshRenderJobs();
    await refreshAutopilotStatus();
  }, 3000);
}

// ---------- Autopilot ----------

let lastAutopilotStatus = null;

export async function refreshAutopilotStatus() {
  if (!activeProductionStory) return;
  try {
    const jobs = await api(`/api/stories/${encodeURIComponent(activeProductionStory.id)}/autopilot`);
    const latest = jobs[0] || null;
    const prev = lastAutopilotStatus;
    lastAutopilotStatus = latest?.status || null;
    _renderAutopilotStatus(latest);
    // Refresh story assets and render list once when an active autopilot run transitions to finished.
    if (prev && (prev === "running" || prev === "queued") && (latest?.status === "done" || latest?.status === "error")) {
      const fresh = await api(`/api/stories/${encodeURIComponent(activeProductionStory.id)}`);
      activeProductionStory = fresh;
      cacheStory(fresh);
      populateProductionStudio(fresh);
    }
  } catch (error) {
    console.warn("Autopilot poll failed:", error.message);
  }
}

export async function runAutopilot() {
  if (!activeProductionStory) return;
  const format = document.querySelector("#autopilotFormatSelect")?.value || "long-form";
  try {
    await api(`/api/stories/${encodeURIComponent(activeProductionStory.id)}/autopilot`, {
      method: "POST", body: JSON.stringify({ format })
    });
    lastAutopilotStatus = "running";
    showToast("Autopilot started.");
    await refreshAutopilotStatus();
  } catch (error) {
    showToast(`Autopilot failed to start: ${error.message}`);
  }
}

export async function cancelAutopilot() {
  if (!activeProductionStory) return;
  try {
    await api(`/api/stories/${encodeURIComponent(activeProductionStory.id)}/autopilot/cancel`, {
      method: "POST", body: JSON.stringify({})
    });
    showToast("Cancelling Autopilot…");
    await refreshAutopilotStatus();
  } catch (error) {
    showToast(`Cancel failed: ${error.message}`);
  }
}

// ---------- Per-scene auto voiceover / stock footage ----------

export async function autoSceneVoiceover(sceneId, btn) {
  if (!activeProductionStory) return;
  const orig = btn?.textContent;
  if (btn) { btn.disabled = true; btn.textContent = "Generating…"; }
  try {
    const updated = await api(
      `/api/stories/${encodeURIComponent(activeProductionStory.id)}/script/scenes/${encodeURIComponent(sceneId)}/voiceover/auto`,
      { method: "POST", body: JSON.stringify({}) }
    );
    activeProductionStory = updated;
    cacheStory(updated);
    populateProductionStudio(updated);
    showToast("Voiceover generated with synced captions.");
  } catch (error) {
    showToast(`Voiceover failed: ${error.message}`);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = orig; }
  }
}

export async function autoSceneVisual(sceneId, query, btn) {
  if (!activeProductionStory) return;
  const format = document.querySelector("#autopilotFormatSelect")?.value || "long-form";
  const orientation = format === "short" ? "portrait" : format === "square" ? "square" : "landscape";
  const orig = btn?.textContent;
  if (btn) { btn.disabled = true; btn.textContent = "Fetching…"; }
  try {
    const updated = await api(
      `/api/stories/${encodeURIComponent(activeProductionStory.id)}/script/scenes/${encodeURIComponent(sceneId)}/visual/auto`,
      { method: "POST", body: JSON.stringify({ query, orientation }) }
    );
    activeProductionStory = updated;
    cacheStory(updated);
    populateProductionStudio(updated);
    showToast("Stock clip attached.");
  } catch (error) {
    showToast(`Stock fetch failed: ${error.message}`);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = orig; }
  }
}

// ---------- Asset upload (general b-roll, unassigned) ----------

export async function handleAssetFiles(files) {
  if (!activeProductionStory || !files?.length) return;
  let uploaded = 0;
  for (const file of files) {
    try {
      await _uploadOne(file, "footage", null);
      uploaded++;
    } catch (error) {
      console.error(error);
      showToast(`Upload failed for ${file.name}: ${error.message}`);
    }
  }
  if (uploaded) {
    populateProductionStudio(activeProductionStory);
    showToast(`${uploaded} file(s) uploaded.`);
  }
}

// ---------- Scene-level footage / voiceover upload ----------

export async function handleSceneFootageFile(file, sceneId) {
  if (!activeProductionStory || !file) return;
  try {
    await _uploadOne(file, "footage", sceneId);
    populateProductionStudio(activeProductionStory);
    showToast("Footage attached.");
  } catch (error) { showToast(`Upload failed: ${error.message}`); }
}

export async function handleSceneVoiceoverFile(file, sceneId) {
  if (!activeProductionStory || !file) return;
  try {
    await _uploadOne(file, "voiceover", sceneId);
    populateProductionStudio(activeProductionStory);
    showToast("Voiceover attached - scene duration and captions updated.");
  } catch (error) { showToast(`Upload failed: ${error.message}`); }
}

export async function handleMusicFile(file) {
  if (!activeProductionStory || !file) return;
  try {
    await _uploadOne(file, "music", null);
    populateProductionStudio(activeProductionStory);
    showToast("Music track uploaded.");
  } catch (error) { showToast(`Upload failed: ${error.message}`); }
}

async function _uploadOne(file, role, sceneId) {
  const form = new FormData();
  form.append("file", file);
  form.append("role", role);
  if (sceneId) form.append("sceneId", sceneId);

  const response = await fetch(
    `${API_BASE}/api/stories/${encodeURIComponent(activeProductionStory.id)}/production/upload`,
    { method: "POST", body: form }
  );
  if (!response.ok) throw new Error(await response.text());
  const updated = await response.json();
  activeProductionStory = updated;
  cacheStory(updated);
  return updated;
}

// ---------- Asset removal ----------

export async function removeProductionAsset(id) {
  if (!activeProductionStory) return;
  const production = activeProductionStory.production || {};
  const assets      = (production.assets || []).filter(a => a.id !== id);
  try {
    const updated = await api(`/api/stories/${activeProductionStory.id}`, {
      method: "PATCH",
      body: JSON.stringify({ production: { ...production, assets } })
    });
    activeProductionStory = updated;
    cacheStory(updated);
    populateProductionStudio(updated);
    showToast("Asset removed.");
  } catch (error) { showToast(error.message); }
}

// ---------- Scene-level: captions, overlays, Short toggle ----------

export async function toggleCaptionsEnabled(sceneId, enabled) {
  try {
    await patchScene(sceneId, { captionsEnabled: enabled });
  } catch (error) { showToast(error.message); }
}

export async function regenerateCaptions(sceneId) {
  if (!activeProductionStory) return;
  try {
    const updated = await api(
      `/api/stories/${activeProductionStory.id}/script/scenes/${encodeURIComponent(sceneId)}/captions/generate`,
      { method: "POST", body: JSON.stringify({}) }
    );
    activeProductionStory = updated;
    cacheStory(updated);
    _renderProductionScenes(updated);
    showToast("Captions regenerated.");
  } catch (error) { showToast(error.message); }
}

export async function toggleIncludeInShort(sceneId, value) {
  try {
    await patchScene(sceneId, { includeInShort: value });
  } catch (error) { showToast(error.message); }
}

export async function addOverlay(sceneId, overlay) {
  if (!activeProductionStory) return;
  const scene = storyScenes(activeProductionStory).find(s => s.id === sceneId);
  if (!scene) return;
  const overlays = [...(scene.overlays || []), { id: crypto.randomUUID(), ...overlay }];
  try {
    await patchScene(sceneId, { overlays });
    _renderProductionScenes(activeProductionStory);
    showToast("Overlay added.");
  } catch (error) { showToast(error.message); }
}

export async function removeOverlay(sceneId, overlayId) {
  if (!activeProductionStory) return;
  const scene = storyScenes(activeProductionStory).find(s => s.id === sceneId);
  if (!scene) return;
  const overlays = (scene.overlays || []).filter(o => o.id !== overlayId);
  try {
    await patchScene(sceneId, { overlays });
    _renderProductionScenes(activeProductionStory);
  } catch (error) { showToast(error.message); }
}

// ---------- Mix settings: music + transitions + crop ----------

export async function saveMusicSettings() {
  if (!activeProductionStory) return;
  const volume  = Number(document.querySelector("#musicVolume").value);
  const enabled = document.querySelector("#musicEnabled").checked;
  try {
    const updated = await api(`/api/stories/${activeProductionStory.id}/production/music`, {
      method: "PATCH", body: JSON.stringify({ volume, enabled })
    });
    activeProductionStory = updated;
    cacheStory(updated);
    _renderRenderManifest(updated);
    showToast("Music settings saved.");
  } catch (error) { showToast(error.message); }
}

export async function saveMixSettings() {
  if (!activeProductionStory) return;
  const transition         = document.querySelector("#transitionSelect").value;
  const transitionDuration = Number(document.querySelector("#transitionDuration").value);
  const cropMode            = document.querySelector("#cropModeSelect").value;
  try {
    const updated = await api(`/api/stories/${activeProductionStory.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        production: { ...(activeProductionStory.production || {}), transition, transitionDuration, cropMode }
      })
    });
    activeProductionStory = updated;
    cacheStory(updated);
    _renderRenderManifest(updated);
    showToast("Framing settings saved.");
  } catch (error) { showToast(error.message); }
}

// ---------- Manifest download ----------

export function downloadManifest() {
  const manifest = document.querySelector("#renderManifest").dataset.manifest || "{}";
  const id       = activeProductionStory?.id || "project";
  downloadTextFile(`${id}-render-manifest.json`, manifest);
}

// ---------- Publish kit ----------

function _populatePublishKit(story) {
  const kit = story.publishKit;
  document.querySelector("#publishKitEmpty").classList.toggle("hidden", Boolean(kit));
  document.querySelector("#publishKitBody").classList.toggle("hidden", !kit);
  if (!kit) return;

  const note = document.querySelector("#publishKitAiNote");
  note.classList.remove("hidden");
  note.textContent = kit.aiGenerated
    ? "Written by AI from your script. Read it before you publish."
    : "Built from templates (no AI). Edit the wording before you publish.";

  const titles = kit.titles?.length ? kit.titles : [story.title];
  const current = kit.selectedTitle || titles[0];
  document.querySelector("#publishTitleChoices").innerHTML = titles.map(t =>
    `<button type="button" class="title-choice ${t === current ? "active" : ""}" data-title="${escapeHtml(t)}">${escapeHtml(t)}</button>`
  ).join("");
  document.querySelector("#publishTitle").value        = current;
  document.querySelector("#publishDescription").value  = kit.description || "";
  document.querySelector("#publishTags").value         = (kit.tags || []).join(", ");
  document.querySelector("#publishHashtags").value     = (kit.hashtags || []).join(" ");
  document.querySelector("#publishShortsTitle").value  = kit.shortsTitle || "";
  document.querySelector("#publishTiktok").value       = kit.tiktokCaption || "";
  document.querySelector("#publishPinned").value       = kit.pinnedComment || "";
}

export async function generatePublishKit() {
  if (!activeProductionStory) return;
  const btn = document.querySelector("#generatePublishKitBtn");
  const orig = btn.textContent;
  btn.disabled = true; btn.textContent = "Building…";
  try {
    const updated = await api(`/api/stories/${encodeURIComponent(activeProductionStory.id)}/publish-kit`, {
      method: "POST", body: JSON.stringify({})
    });
    activeProductionStory = updated;
    cacheStory(updated);
    _populatePublishKit(updated);
    showToast(updated.llmWarning
      ? `AI unavailable, used the built-in template. ${updated.llmWarning}`
      : "Publish kit ready.");
  } catch (error) {
    showToast(`Publish kit failed: ${error.message}`);
  } finally { btn.disabled = false; btn.textContent = orig; }
}

export async function savePublishKit() {
  if (!activeProductionStory) return;
  const value = id => document.querySelector(`#${id}`).value.trim();
  const publishKit = {
    selectedTitle: value("publishTitle"),
    description:   document.querySelector("#publishDescription").value.trim(),
    tags:          value("publishTags").split(",").map(t => t.trim()).filter(Boolean),
    hashtags:      value("publishHashtags").split(/\s+/).filter(Boolean),
    shortsTitle:   value("publishShortsTitle"),
    tiktokCaption: value("publishTiktok"),
    pinnedComment: value("publishPinned")
  };
  try {
    const updated = await api(`/api/stories/${encodeURIComponent(activeProductionStory.id)}`, {
      method: "PATCH", body: JSON.stringify({ publishKit })
    });
    activeProductionStory = updated;
    cacheStory(updated);
    showToast("Publish kit saved.");
  } catch (error) { showToast(error.message); }
}

export function pickPublishTitle(title) {
  document.querySelector("#publishTitle").value = title;
  document.querySelectorAll(".title-choice").forEach(b => b.classList.toggle("active", b.dataset.title === title));
}

export async function copyFieldValue(id) {
  const el = document.querySelector(`#${id}`);
  if (!el) return;
  try {
    await navigator.clipboard.writeText(el.value);
    showToast("Copied.");
  } catch { showToast("Could not copy automatically. Select the text and copy it."); }
}
