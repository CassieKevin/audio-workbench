// 时间轴：渲染（标尺/车道/片段/波形）与全部指针交互（移动、边缘裁剪、跨轨、缩放、滚动、吸附、拖拽入轨）

import {
  state, clamp, totalDuration, findTrack, findAsset, findClip, MIN_CLIP_DURATION,
} from "./state.js";
import { drawClipWave, drawRuler, hexToRgba } from "./waveform.js";

export const HEADER_W = 180;
const TAIL_SEC = 4;
const LANE_H = 88;
const RULER_H = 28;

let els = {};
let cb = {};
let clipEls = new Map(); // clipId -> element
let dropLaneEl = null;
let rafScheduled = false;

export function initTimeline(callbacks) {
  cb = callbacks;
  els = {
    scroll: document.getElementById("timeline-scroll"),
    inner: document.getElementById("timeline-inner"),
    lanes: document.getElementById("lanes"),
    ruler: document.getElementById("ruler"),
    rulerRow: document.getElementById("ruler-row"),
    playhead: document.getElementById("playhead"),
    snapLine: document.getElementById("snap-line"),
  };

  // 标尺：点击 / 拖动移动播放指针
  els.rulerRow.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    els.rulerRow.setPointerCapture(e.pointerId);
    const seekTo = (ev) => {
      const rect = els.rulerRow.getBoundingClientRect();
      const t = (ev.clientX - rect.left - HEADER_W) / state.pps;
      cb.onSeek(Math.max(0, t));
    };
    seekTo(e);
    const move = (ev) => seekTo(ev);
    const up = () => {
      els.rulerRow.removeEventListener("pointermove", move);
      els.rulerRow.removeEventListener("pointerup", up);
    };
    els.rulerRow.addEventListener("pointermove", move);
    els.rulerRow.addEventListener("pointerup", up);
  });

  // 滚轮：普通滚动横向移动，Ctrl/⌘+滚轮以指针为锚点缩放
  els.scroll.addEventListener("wheel", (e) => {
    if (e.target.closest && e.target.closest("input")) return;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const factor = Math.exp(-e.deltaY * 0.0015);
      cb.onZoom(state.pps * factor, e.clientX);
    } else {
      e.preventDefault();
      els.scroll.scrollLeft += e.deltaX + e.deltaY;
    }
  }, { passive: false });

  const ro = new ResizeObserver(() => scheduleRender());
  ro.observe(els.scroll);
}

function scheduleRender() {
  if (rafScheduled) return;
  rafScheduled = true;
  requestAnimationFrame(() => { rafScheduled = false; renderTimeline(); });
}

export function contentWidth() {
  const viewportW = els.scroll.clientWidth || 800;
  const byTime = (totalDuration() + TAIL_SEC) * state.pps;
  return Math.max(viewportW - HEADER_W, byTime);
}

/** 全量重绘：车道、片段、标尺。播放指针由 updatePlayhead 单独维护。 */
export function renderTimeline() {
  if (!state.project) return;
  const pps = state.pps;
  const contentW = contentWidth();
  els.inner.style.width = (HEADER_W + contentW) + "px";
  clipEls = new Map();

  // ---- 标尺 ----
  els.ruler.style.width = (HEADER_W + contentW) + "px";
  els.ruler.style.height = RULER_H + "px";
  drawRuler(els.ruler, HEADER_W + contentW, pps, HEADER_W);

  // ---- 车道 ----
  els.lanes.innerHTML = "";
  const waveJobs = [];
  for (const track of state.project.tracks) {
    const lane = document.createElement("div");
    lane.className = "lane";
    lane.dataset.trackId = track.id;
    lane.style.height = LANE_H + "px";
    lane.appendChild(buildLaneHeader(track));

    const clipsEl = document.createElement("div");
    clipsEl.className = "lane-clips";
    clipsEl.style.width = contentW + "px";
    clipsEl.addEventListener("pointerdown", (e) => {
      if (e.target === clipsEl) cb.onLaneClick(track.id);
    });
    bindDrop(clipsEl, lane, track);

    for (const clip of track.clips) {
      const { el, wave } = buildClipEl(track, clip);
      clipsEl.appendChild(el);
      clipEls.set(clip.id, el);
      waveJobs.push(wave);
    }
    lane.appendChild(clipsEl);
    els.lanes.appendChild(lane);
  }

  // 所有元素挂载后再画波形（依赖实际像素宽度）
  requestAnimationFrame(() => {
    for (const job of waveJobs) job();
  });

  updatePlayhead(cb.getPosition ? cb.getPosition() : state.transport.position);
  markActiveClips(cb.getPosition ? cb.getPosition() : state.transport.position);
}

function buildLaneHeader(track) {
  const header = document.createElement("div");
  header.className = "lane-header";
  header.addEventListener("pointerdown", () => cb.onLaneClick(track.id));

  const headRow = document.createElement("div");
  headRow.className = "lane-head-row";

  const dot = document.createElement("span");
  dot.className = "lane-color";
  dot.style.background = track.color;

  const name = document.createElement("span");
  name.className = "lane-name";
  name.title = "双击重命名";
  name.textContent = track.name;
  name.addEventListener("dblclick", (e) => {
    e.stopPropagation();
    const input = document.createElement("input");
    input.value = track.name;
    name.textContent = "";
    name.appendChild(input);
    input.focus();
    input.select();
    const finish = () => cb.onRename(track.id, input.value.trim() || track.name);
    input.addEventListener("blur", finish);
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") input.blur();
      if (ev.key === "Escape") { input.value = track.name; input.blur(); }
    });
  });

  const muteBtn = document.createElement("button");
  muteBtn.className = "lane-btn" + (track.muted ? " muted" : "");
  muteBtn.textContent = "M";
  muteBtn.title = "静音";
  muteBtn.addEventListener("click", (e) => { e.stopPropagation(); cb.onToggleMute(track.id); });

  const soloBtn = document.createElement("button");
  soloBtn.className = "lane-btn" + (track.solo ? " soloed" : "");
  soloBtn.textContent = "S";
  soloBtn.title = "独奏";
  soloBtn.addEventListener("click", (e) => { e.stopPropagation(); cb.onToggleSolo(track.id); });

  headRow.append(dot, name, muteBtn, soloBtn);

  const volRow = document.createElement("div");
  volRow.className = "lane-vol-row";
  const vol = document.createElement("input");
  vol.type = "range"; vol.min = 0; vol.max = 100;
  vol.className = "lane-vol";
  vol.dataset.trackId = track.id;
  vol.value = Math.round(track.volume * 100);
  vol.addEventListener("pointerdown", (e) => e.stopPropagation());
  vol.addEventListener("input", () => cb.onVolume(track.id, Number(vol.value) / 100));
  const volVal = document.createElement("span");
  volVal.className = "lane-vol-val";
  volVal.textContent = Math.round(track.volume * 100) + "%";
  volRow.append(vol, volVal);

  header.append(headRow, volRow);
  return header;
}

function buildClipEl(track, clip) {
  const asset = findAsset(clip.assetId);
  const el = document.createElement("div");
  el.className = "clip";
  el.dataset.clipId = clip.id;
  el.style.left = clip.start * state.pps + "px";
  el.style.width = Math.max(MIN_CLIP_DURATION * state.pps, clip.duration * state.pps) + "px";
  el.style.borderColor = track.color;
  el.style.background = hexToRgba(track.color, 0.28);
  if (state.selection.type === "clip" && state.selection.clipId === clip.id) {
    el.classList.add("selected");
  }

  const wave = document.createElement("canvas");
  wave.className = "clip-wave";
  el.appendChild(wave);

  const label = document.createElement("div");
  label.className = "clip-label";
  label.textContent = asset ? asset.name : "未知素材";
  el.appendChild(label);

  const tip = document.createElement("div");
  tip.className = "clip-empty-tip";
  tip.textContent = "波形加载中…";
  if (asset && asset.peaks && asset.peaks.length) tip.hidden = true;
  el.appendChild(tip);

  for (const side of ["left", "right"]) {
    const handle = document.createElement("div");
    handle.className = "clip-handle " + side;
    handle.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      startClipDrag(e, track, clip, el, side === "left" ? "trim-l" : "trim-r");
    });
    el.appendChild(handle);
  }

  el.addEventListener("pointerdown", (e) => {
    if (e.target.classList.contains("clip-handle")) return;
    startClipDrag(e, track, clip, el, "move");
  });

  const drawJob = () => {
    if (asset) {
      drawClipWave(wave, asset.peaks || [], clip.sourceIn, clip.duration, asset.duration, track.color);
      tip.hidden = !!(asset.peaks && asset.peaks.length);
    }
  };
  return { el, wave: drawJob };
}

// ---- 移动 / 裁剪 ----

function startClipDrag(e, track, clip, el, mode) {
  if (e.button !== 0) return;
  e.preventDefault();
  const pps = state.pps;
  const startX = e.clientX;
  const orig = { start: clip.start, sourceIn: clip.sourceIn, duration: clip.duration };
  const asset = findAsset(clip.assetId);
  const originLane = el.closest(".lane");
  const originLaneTop = originLane ? originLane.getBoundingClientRect().top : 0;
  cb.onGestureStart();
  cb.onSelect({ type: "clip", trackId: track.id, clipId: clip.id });
  el.classList.add("dragging");
  el.setPointerCapture(e.pointerId);
  let targetLane = null;
  let dy = 0;

  const move = (ev) => {
    const dt = (ev.clientX - startX) / pps;
    let snapLineTime = null;

    if (mode === "move") {
      const snap = snapTime(orig.start + dt, orig.duration, clip.id);
      clip.start = Math.max(0, snap.time);
      snapLineTime = snap.line;
      const laneEl = document.elementFromPoint(ev.clientX, ev.clientY);
      const overLane = laneEl ? laneEl.closest(".lane") : null;
      if (overLane && overLane.dataset.trackId !== track.id) {
        targetLane = overLane;
        markDropLane(overLane);
      } else {
        targetLane = null;
        markDropLane(null);
      }
      // 跨轨拖动时让片段块跟随指针纵向移动，提供清晰反馈
      dy = targetLane ? targetLane.getBoundingClientRect().top - originLaneTop : 0;
      el.style.transform = dy ? "translateY(" + dy + "px)" : "";
    } else if (mode === "trim-l") {
      // 左边缘：起点与源内偏移同向变化，右边缘（源出点）保持不动
      const dtl = clamp(dt, -Math.min(orig.sourceIn, orig.start), orig.duration - MIN_CLIP_DURATION);
      clip.start = orig.start + dtl;
      clip.sourceIn = orig.sourceIn + dtl;
      clip.duration = orig.duration - dtl;
    } else {
      // 右边缘：仅改时长，不得超出源文件
      const maxGrow = asset.duration - orig.sourceIn - orig.duration;
      const dtr = clamp(dt, MIN_CLIP_DURATION - orig.duration, maxGrow);
      clip.duration = orig.duration + dtr;
    }

    el.style.left = clip.start * pps + "px";
    el.style.width = Math.max(MIN_CLIP_DURATION * pps, clip.duration * pps) + "px";
    if (asset) {
      const wave = el.querySelector(".clip-wave");
      drawClipWave(wave, asset.peaks || [], clip.sourceIn, clip.duration, asset.duration, track.color);
    }
    showSnap(snapLineTime);
    cb.onGestureLive(clip);
  };

  const up = () => {
    el.removeEventListener("pointermove", move);
    el.removeEventListener("pointerup", up);
    el.removeEventListener("pointercancel", up);
    el.classList.remove("dragging");
    el.style.transform = "";
    hideSnap();
    if (mode === "move" && targetLane) {
      const newTrack = findTrack(targetLane.dataset.trackId);
      if (newTrack && newTrack !== track) {
        const i = track.clips.indexOf(clip);
        if (i >= 0) track.clips.splice(i, 1);
        newTrack.clips.push(clip);
        state.selection = { type: "clip", trackId: newTrack.id, clipId: clip.id };
      }
    }
    markDropLane(null);
    cb.onGestureEnd();
  };

  el.addEventListener("pointermove", move);
  el.addEventListener("pointerup", up);
  el.addEventListener("pointercancel", up);
}

// ---- 吸附 ----

function snapCandidates(excludeClipId) {
  const cands = [0, state.transport.position];
  for (const tr of state.project.tracks) {
    for (const c of tr.clips) {
      if (c.id === excludeClipId) continue;
      cands.push(c.start, c.start + c.duration);
    }
  }
  return cands;
}

/** 以片段起点/终点吸附到 0、播放指针、其它片段边缘（阈值 8px）。 */
function snapTime(start, duration, excludeClipId) {
  const end = start + duration;
  const threshold = 8 / state.pps;
  let best = null;
  for (const v of snapCandidates(excludeClipId)) {
    const dStart = start - v;
    const dEnd = end - v;
    if (Math.abs(dStart) <= threshold && (!best || Math.abs(dStart) < Math.abs(best.delta))) {
      best = { delta: dStart, line: v };
    }
    if (Math.abs(dEnd) <= threshold && (!best || Math.abs(dEnd) < Math.abs(best.delta))) {
      best = { delta: dEnd, line: v };
    }
  }
  if (!best) return { time: start, line: null };
  return { time: start - best.delta, line: best.line };
}

function showSnap(timeSec) {
  if (timeSec === null || timeSec === undefined) { hideSnap(); return; }
  els.snapLine.hidden = false;
  els.snapLine.style.left = (HEADER_W + timeSec * state.pps) + "px";
}
function hideSnap() { els.snapLine.hidden = true; }

function markDropLane(laneEl) {
  if (dropLaneEl === laneEl) return;
  if (dropLaneEl) dropLaneEl.classList.remove("drop-target");
  dropLaneEl = laneEl;
  if (dropLaneEl) dropLaneEl.classList.add("drop-target");
}

// ---- 素材库拖入 ----

function bindDrop(clipsEl, lane, track) {
  clipsEl.addEventListener("dragover", (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    markDropLane(lane);
    const rect = clipsEl.getBoundingClientRect();
    const t = Math.max(0, (e.clientX - rect.left) / state.pps);
    showSnap(t);
  });
  clipsEl.addEventListener("dragleave", (e) => {
    if (e.target !== clipsEl) return;
    markDropLane(null);
    hideSnap();
  });
  clipsEl.addEventListener("drop", (e) => {
    e.preventDefault();
    markDropLane(null);
    hideSnap();
    const assetId = e.dataTransfer.getData("text/x-asset-id");
    if (!assetId) return;
    const rect = clipsEl.getBoundingClientRect();
    const t = Math.max(0, (e.clientX - rect.left) / state.pps);
    const snap = snapTime(t, 0, null);
    cb.onDropAsset(assetId, track.id, Math.max(0, snap.time));
  });
}

// ---- 播放指针与活动片段高亮 ----

export function updatePlayhead(position) {
  els.playhead.style.left = (HEADER_W + position * state.pps) + "px";
}

export function markActiveClips(position) {
  for (const [clipId, el] of clipEls) {
    const found = findClip(clipId);
    if (!found) continue;
    const { clip } = found;
    el.classList.toggle("active", clip.start <= position && position < clip.start + clip.duration);
  }
}

export function refreshSelectionStyles() {
  for (const [clipId, el] of clipEls) {
    el.classList.toggle("selected", state.selection.type === "clip" && state.selection.clipId === clipId);
  }
}

/** 以 clientX 为锚点缩放后需要的 scrollLeft（保持锚点处时间不动）。 */
export function anchoredScrollLeft(newPps, clientX) {
  const rect = els.scroll.getBoundingClientRect();
  const anchorPx = clientX - rect.left;
  const anchorTime = (els.scroll.scrollLeft + anchorPx - HEADER_W) / state.pps;
  return anchorTime * newPps + HEADER_W - anchorPx;
}

export function getScrollElement() { return els.scroll; }

export function followPlayhead(position) {
  const x = HEADER_W + position * state.pps;
  const rect = els.scroll.getBoundingClientRect();
  const left = els.scroll.scrollLeft;
  if (x - left > rect.width - 60) els.scroll.scrollLeft = x - rect.width * 0.35;
  else if (x < left + HEADER_W) els.scroll.scrollLeft = x - HEADER_W - 20;
}

export function redrawClipWaves() {
  for (const [clipId, el] of clipEls) {
    const found = findClip(clipId);
    if (!found) continue;
    const { track, clip } = found;
    const asset = findAsset(clip.assetId);
    const wave = el.querySelector(".clip-wave");
    if (asset) {
      drawClipWave(wave, asset.peaks || [], clip.sourceIn, clip.duration, asset.duration, track.color);
      const tip = el.querySelector(".clip-empty-tip");
      if (tip) tip.hidden = !!(asset.peaks && asset.peaks.length);
    }
  }
}
