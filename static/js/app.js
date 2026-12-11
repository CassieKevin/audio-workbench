// 应用编排：状态加载/保存、素材库、属性面板、播放循环、快捷键、导入与 Toast

import {
  state, pushHistory, undo, redo, canUndo, canRedo, uid, clamp, fmtTime,
  totalDuration, findTrack, findClip, findAsset, selectedClip,
  MIN_CLIP_DURATION, MIN_PPS, MAX_PPS, PALETTE,
} from "./state.js";
import { engine } from "./audio-engine.js";
import * as TL from "./timeline.js";

const $ = (id) => document.getElementById(id);
const toastRoot = $("toast-root");

// --------------------------------------------------------------------------
// Toast
// --------------------------------------------------------------------------
function toast(msg, type = "info") {
  const div = document.createElement("div");
  div.className = "toast " + type;
  div.textContent = msg;
  toastRoot.appendChild(div);
  setTimeout(() => {
    div.style.opacity = "0";
    div.style.transition = "opacity .3s";
    setTimeout(() => div.remove(), 320);
  }, 4200);
}

// --------------------------------------------------------------------------
// 保存状态
// --------------------------------------------------------------------------
const saveStatusEl = $("save-status");
let saveTimer = null;
let saving = false;
let pendingSave = false;

function setSaveStatus(mode, text) {
  saveStatusEl.className = "save-status " + mode;
  saveStatusEl.textContent = text;
}
function markDirty() {
  state.dirty = true;
  if (saveStatusEl.dataset.mode !== "saving") setSaveStatus("unsaved", "有未保存更改");
}
function scheduleSave(delay = 800) {
  markDirty();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveProject(false), delay);
}
async function saveProject(manual = false) {
  if (saving) { pendingSave = true; return; }
  clearTimeout(saveTimer);
  saving = true;
  setSaveStatus("saving", "保存中…");
  state.project.view = { pps: state.pps };
  try {
    const resp = await fetch("/api/project", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(state.project),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || ("服务器返回 " + resp.status));
    state.dirty = false;
    setSaveStatus("saved", "已保存 " + (data.savedAt || ""));
    if (manual) toast("项目已保存，重开网页可恢复", "success");
  } catch (e) {
    setSaveStatus("error", "保存失败");
    toast("项目保存失败：" + e.message, "error");
  } finally {
    saving = false;
    if (pendingSave) { pendingSave = false; scheduleSave(300); }
  }
}

// --------------------------------------------------------------------------
// 渲染：素材库 / 属性面板 / 传输栏
// --------------------------------------------------------------------------
function renderLibrary() {
  const ul = $("asset-list");
  ul.innerHTML = "";
  for (const asset of state.project.assets) {
    const li = document.createElement("li");
    li.className = "asset";
    li.draggable = true;
    li.dataset.assetId = asset.id;

    const icon = document.createElement("div");
    icon.className = "asset-icon";
    icon.textContent = "♪";

    const meta = document.createElement("div");
    meta.className = "asset-meta";
    const name = document.createElement("div");
    name.className = "asset-name";
    name.textContent = asset.name;
    const sub = document.createElement("div");
    sub.className = "asset-sub";
    sub.textContent = (asset.duration ? fmtTime(asset.duration) : "时长加载中") +
      " · " + (asset.kind === "demo" ? "演示音频" : "本地导入");
    meta.append(name, sub);

    const addBtn = document.createElement("button");
    addBtn.className = "asset-add";
    addBtn.title = "添加到当前音轨与播放指针处";
    addBtn.textContent = "＋";
    addBtn.addEventListener("click", () => addAssetAtPlayhead(asset.id));

    li.append(icon, meta, addBtn);
    li.addEventListener("dragstart", (e) => {
      e.dataTransfer.setData("text/x-asset-id", asset.id);
      e.dataTransfer.effectAllowed = "copy";
    });
    li.addEventListener("dblclick", () => addAssetAtPlayhead(asset.id));
    ul.appendChild(li);
  }
}

function renderInspector() {
  const box = $("inspector");
  box.innerHTML = "";
  const title = document.createElement("div");
  title.className = "panel-title";
  title.style.marginBottom = "14px";
  title.textContent = "属性";
  box.appendChild(title);

  const sel = selectedClip();
  const track = (state.selection.trackId && findTrack(state.selection.trackId)) || state.project.tracks[0];

  if (sel) {
    const { track: clipTrack, clip } = sel;
    const asset = findAsset(clip.assetId);

    const h = document.createElement("h3");
    h.textContent = "片段";
    box.appendChild(h);

    appendField(box, "素材", () => {
      const v = document.createElement("div");
      v.className = "readonly-val";
      v.textContent = asset ? asset.name : "未知素材";
      return v;
    });

    // 所在轨道（可跨轨移动）
    const trackField = document.createElement("div");
    trackField.className = "field";
    trackField.appendChild(fieldLabel("所在轨道"));
    const trackSelect = document.createElement("select");
    for (const t of state.project.tracks) {
      const opt = document.createElement("option");
      opt.value = t.id;
      opt.textContent = t.name;
      if (t.id === clipTrack.id) opt.selected = true;
      trackSelect.appendChild(opt);
    }
    trackSelect.addEventListener("change", () => {
      const to = findTrack(trackSelect.value);
      if (!to || to === clipTrack) return;
      pushHistory();
      const i = clipTrack.clips.indexOf(clip);
      if (i >= 0) clipTrack.clips.splice(i, 1);
      to.clips.push(clip);
      state.selection = { type: "clip", trackId: to.id, clipId: clip.id };
      commitEdit();
    });
    trackField.appendChild(trackSelect);
    box.appendChild(trackField);

    const row1 = document.createElement("div");
    row1.className = "field-row";
    row1.appendChild(numberField("start", "开始时间 (秒)", clip.start, (v) => {
      clip.start = Math.max(0, v);
    }));
    row1.appendChild(numberField("duration", "时长 (秒)", clip.duration, (v) => {
      clip.duration = clamp(v, MIN_CLIP_DURATION, asset.duration - clip.sourceIn);
    }));
    box.appendChild(row1);

    box.appendChild(numberField("sourceIn", "源内偏移 (秒，裁剪起点)", clip.sourceIn, (v) => {
      clip.sourceIn = clamp(v, 0, asset.duration - clip.duration);
    }));

    const row2 = document.createElement("div");
    row2.className = "field-row";
    const endField = document.createElement("div");
    endField.className = "field";
    endField.appendChild(fieldLabel("片段结束"));
    const endVal = document.createElement("div");
    endVal.className = "readonly-val";
    endVal.dataset.endVal = "1";
    endVal.textContent = fmtTime(clip.start + clip.duration);
    endField.appendChild(endVal);
    const srcRangeField = document.createElement("div");
    srcRangeField.className = "field";
    srcRangeField.appendChild(fieldLabel("源文件范围"));
    const srcRangeVal = document.createElement("div");
    srcRangeVal.className = "readonly-val";
    srcRangeVal.textContent = "0 – " + fmtTime(asset.duration);
    srcRangeField.appendChild(srcRangeVal);
    row2.append(endField, srcRangeField);
    box.appendChild(row2);

    const actions = document.createElement("div");
    actions.className = "inspector-actions";
    const dupBtn = document.createElement("button");
    dupBtn.className = "btn";
    dupBtn.textContent = "复制片段";
    dupBtn.addEventListener("click", duplicateSelected);
    const delBtn = document.createElement("button");
    delBtn.className = "btn";
    delBtn.style.color = "var(--danger)";
    delBtn.textContent = "删除片段";
    delBtn.addEventListener("click", deleteSelected);
    actions.append(dupBtn, delBtn);
    box.appendChild(actions);
  } else if (!state.selection.trackId) {
    const empty = document.createElement("div");
    empty.className = "inspector-empty";
    empty.textContent = "在时间轴上点击片段可编辑裁剪与位置；点击音轨空白处可调整该轨的音量、静音与独奏。";
    box.appendChild(empty);
  }

  // ---- 轨道属性（始终展示当前选中音轨） ----
  if (track) {
    const h = document.createElement("h3");
    h.textContent = "音轨 · " + track.name;
    box.appendChild(h);

    const nameField = document.createElement("div");
    nameField.className = "field";
    nameField.appendChild(fieldLabel("轨道名称"));
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.value = track.name;
    nameInput.maxLength = 60;
    nameInput.addEventListener("change", () => {
      const name = nameInput.value.trim();
      if (name && name !== track.name) {
        pushHistory();
        track.name = name;
        commitEdit();
      } else {
        nameInput.value = track.name;
      }
    });
    nameField.appendChild(nameInput);
    box.appendChild(nameField);

    const volField = document.createElement("div");
    volField.className = "field";
    volField.appendChild(fieldLabel("音量"));
    const volLine = document.createElement("div");
    volLine.className = "vol-line";
    const volRange = document.createElement("input");
    volRange.type = "range";
    volRange.min = 0; volRange.max = 100;
    volRange.value = Math.round(track.volume * 100);
    const volNum = document.createElement("span");
    volNum.className = "vol-num";
    volNum.textContent = Math.round(track.volume * 100) + "%";
    volRange.addEventListener("input", () => setTrackVolume(track.id, Number(volRange.value) / 100));
    volLine.append(volRange, volNum);
    volField.appendChild(volLine);
    box.appendChild(volField);

    const toggleRow = document.createElement("div");
    toggleRow.className = "toggle-row";
    const muteBtn = document.createElement("button");
    muteBtn.className = "toggle" + (track.muted ? " on-mute" : "");
    muteBtn.textContent = track.muted ? "静音中" : "静音 M";
    muteBtn.addEventListener("click", () => toggleMute(track.id));
    const soloBtn = document.createElement("button");
    soloBtn.className = "toggle" + (track.solo ? " on-solo" : "");
    soloBtn.textContent = track.solo ? "独奏中" : "独奏 S";
    soloBtn.addEventListener("click", () => toggleSolo(track.id));
    toggleRow.append(muteBtn, soloBtn);
    box.appendChild(toggleRow);

    if (state.project.tracks.length > 1) {
      const delTrackBtn = document.createElement("button");
      delTrackBtn.className = "btn";
      delTrackBtn.style.width = "100%";
      delTrackBtn.style.marginTop = "10px";
      delTrackBtn.style.color = "var(--danger)";
      delTrackBtn.textContent = "删除该音轨（含其片段）";
      delTrackBtn.addEventListener("click", () => deleteTrack(track.id));
      box.appendChild(delTrackBtn);
    }
  }

  // ---- 工程信息 ----
  const h2 = document.createElement("h3");
  h2.textContent = "工程";
  box.appendChild(h2);
  const meta = document.createElement("div");
  meta.className = "meta-line";
  const clipCount = state.project.tracks.reduce((n, t) => n + t.clips.length, 0);
  meta.innerHTML = "";
  meta.append(
    metaLine("总时长", fmtTime(totalDuration())),
    metaLine("音轨数", String(state.project.tracks.length)),
    metaLine("片段数", String(clipCount)),
    metaLine("素材数", String(state.project.assets.length)),
  );
  box.appendChild(meta);
}

function fieldLabel(text) {
  const l = document.createElement("label");
  l.textContent = text;
  return l;
}
function appendField(parent, labelText, buildControl) {
  const f = document.createElement("div");
  f.className = "field";
  f.appendChild(fieldLabel(labelText));
  f.appendChild(buildControl());
  parent.appendChild(f);
}
function numberField(fieldKey, labelText, value, onCommit) {
  const f = document.createElement("div");
  f.className = "field";
  f.appendChild(fieldLabel(labelText));
  const input = document.createElement("input");
  input.type = "number";
  input.step = "0.05";
  input.min = "0";
  input.dataset.field = fieldKey;
  input.value = Math.round(value * 1000) / 1000;
  input.addEventListener("change", () => {
    const v = parseFloat(input.value);
    if (!isFinite(v)) { renderInspector(); return; }
    pushHistory();
    onCommit(v);
    commitEdit();
  });
  f.appendChild(input);
  return f;
}

/** 拖拽过程中实时同步属性面板数值（不重建 DOM，避免打断输入焦点）。 */
function syncInspectorLive(clip) {
  const setVal = (key, v) => {
    const input = $("inspector").querySelector('input[data-field="' + key + '"]');
    if (input && document.activeElement !== input) input.value = Math.round(v * 1000) / 1000;
  };
  setVal("start", clip.start);
  setVal("duration", clip.duration);
  setVal("sourceIn", clip.sourceIn);
  const end = $("inspector").querySelector("[data-end-val]");
  if (end) end.textContent = fmtTime(clip.start + clip.duration);
}
function metaLine(label, value) {
  const div = document.createElement("div");
  const b = document.createElement("b");
  b.textContent = value;
  div.append(document.createTextNode(label + "："), b);
  return div;
}

function renderAll() {
  $("project-name").value = state.project.name || "未命名项目";
  renderLibrary();
  TL.renderTimeline();
  renderInspector();
  updateHistoryButtons();
  updateTimeUI();
  syncZoomSlider();
}

function updateHistoryButtons() {
  $("btn-undo").disabled = !canUndo();
  $("btn-redo").disabled = !canRedo();
}

function updateTimeUI() {
  $("time-cur").textContent = fmtTime(state.transport.position);
  $("time-total").textContent = fmtTime(totalDuration());
}

// --------------------------------------------------------------------------
// 编辑操作
// --------------------------------------------------------------------------
function commitEdit() {
  TL.renderTimeline();
  renderInspector();
  updateHistoryButtons();
  markDirty();
  scheduleSave();
}

function addClipFromAsset(assetId, trackId, atTime) {
  const asset = findAsset(assetId);
  const track = findTrack(trackId);
  if (!asset || !track) return;
  if (!asset.duration) { toast("该音频仍在加载，请稍后再拖入", "info"); return; }
  pushHistory();
  const clip = {
    id: uid("clip"), assetId,
    start: Math.max(0, atTime), sourceIn: 0, duration: asset.duration,
  };
  track.clips.push(clip);
  state.selection = { type: "clip", trackId: track.id, clipId: clip.id };
  commitEdit();
  toast("已添加片段到音轨「" + track.name + "」", "success");
}

function addAssetAtPlayhead(assetId) {
  const track = (state.selection.trackId && findTrack(state.selection.trackId)) || state.project.tracks[0];
  if (!track) return;
  addClipFromAsset(assetId, track.id, state.transport.position);
}

function deleteSelected() {
  const sel = selectedClip();
  if (!sel) return;
  pushHistory();
  const i = sel.track.clips.indexOf(sel.clip);
  if (i >= 0) sel.track.clips.splice(i, 1);
  state.selection = { type: "track", trackId: sel.track.id, clipId: null };
  commitEdit();
}

function duplicateSelected() {
  const sel = selectedClip();
  if (!sel) return;
  pushHistory();
  const copy = {
    ...sel.clip,
    id: uid("clip"),
    start: sel.clip.start + sel.clip.duration, // 紧接原片段之后
  };
  sel.track.clips.push(copy);
  state.selection = { type: "clip", trackId: sel.track.id, clipId: copy.id };
  commitEdit();
  toast("已复制片段", "success");
}

function nudgeSelected(dir, step) {
  const sel = selectedClip();
  if (sel) {
    pushHistory();
    sel.clip.start = Math.max(0, sel.clip.start + dir * step);
    commitEdit();
  } else {
    seekTo(state.transport.position + dir * step);
  }
}

function addTrack() {
  pushHistory();
  const index = state.project.tracks.length;
  const track = {
    id: uid("track"),
    name: "音轨 " + (index + 1),
    color: PALETTE[index % PALETTE.length],
    muted: false, solo: false, volume: 0.9, clips: [],
  };
  state.project.tracks.push(track);
  state.selection = { type: "track", trackId: track.id, clipId: null };
  commitEdit();
  toast("已添加音轨「" + track.name + "」，可从素材库拖入片段", "success");
}

function deleteTrack(trackId) {
  const track = findTrack(trackId);
  if (!track || state.project.tracks.length <= 1) return;
  if (!window.confirm("确定删除音轨「" + track.name + "」及其 " + track.clips.length + " 个片段？此操作可撤销。")) return;
  pushHistory();
  state.project.tracks = state.project.tracks.filter((t) => t.id !== trackId);
  state.selection = { type: "track", trackId: state.project.tracks[0].id, clipId: null };
  engine.rebuildTrackNodes(state.project.tracks);
  commitEdit();
}

// ---- 混音参数（不进撤销历史，实时生效 + 自动保存） ----
function setTrackVolume(trackId, v) {
  const track = findTrack(trackId);
  if (!track) return;
  track.volume = clamp(v, 0, 1);
  engine.applyMix(state.project.tracks);
  // 同步车道内滑块与右侧面板
  const laneRange = document.querySelector('.lane-vol[data-track-id="' + trackId + '"]');
  if (laneRange) {
    laneRange.value = Math.round(track.volume * 100);
    const val = laneRange.nextElementSibling;
    if (val) val.textContent = Math.round(track.volume * 100) + "%";
  }
  const inspectorRange = $("inspector").querySelector(".vol-line input[type=range]");
  const inspectorNum = $("inspector").querySelector(".vol-num");
  if (inspectorRange && inspectorNum && state.selection.trackId === trackId) {
    inspectorRange.value = Math.round(track.volume * 100);
    inspectorNum.textContent = Math.round(track.volume * 100) + "%";
  }
  markDirty();
  scheduleSave(600);
}

function toggleMute(trackId) {
  const track = findTrack(trackId);
  if (!track) return;
  track.muted = !track.muted;
  engine.applyMix(state.project.tracks);
  commitEdit();
}
function toggleSolo(trackId) {
  const track = findTrack(trackId);
  if (!track) return;
  track.solo = !track.solo;
  engine.applyMix(state.project.tracks);
  commitEdit();
}

// --------------------------------------------------------------------------
// 播放 / 定位
// --------------------------------------------------------------------------
const playBtn = $("btn-play");

async function togglePlay() {
  if (state.transport.playing) { pausePlayback(); return; }
  const total = totalDuration();
  if (total <= 0) { toast("工程中没有片段，请先从素材库拖入音频", "info"); return; }
  let pos = state.transport.position;
  if (pos >= total - 0.05) pos = 0;
  playBtn.disabled = true;
  playBtn.textContent = "…";
  try {
    for (const asset of state.project.assets) {
      try { await engine.ensureBuffer(asset); } catch (_) { /* 播放调度时跳过缺失缓冲 */ }
    }
    engine.play(state.project, pos);
    state.transport.playing = true;
    state.transport.position = pos;
    playBtn.textContent = "❚❚";
  } catch (e) {
    toast("播放失败：" + e.message, "error");
    playBtn.textContent = "▶";
  } finally {
    playBtn.disabled = false;
  }
}

function pausePlayback(atEnd = false) {
  const pos = engine.pause();
  state.transport.playing = false;
  state.transport.position = atEnd ? totalDuration() : pos;
  playBtn.textContent = "▶";
  updateTimeUI();
  TL.updatePlayhead(state.transport.position);
}

function stopPlayback() {
  if (state.transport.playing) engine.pause();
  state.transport.playing = false;
  state.transport.position = 0;
  playBtn.textContent = "▶";
  updateTimeUI();
  TL.updatePlayhead(0);
  TL.markActiveClips(0);
}

function seekTo(t) {
  t = clamp(t, 0, Math.max(totalDuration(), 0));
  state.transport.position = t;
  engine.seek(state.project, t);
  TL.updatePlayhead(t);
  updateTimeUI();
}

function frameLoop() {
  if (state.transport.playing) {
    const pos = engine.getPosition();
    const total = totalDuration();
    if (pos >= total - 0.03) {
      pausePlayback(true);
    } else {
      state.transport.position = pos;
      TL.followPlayhead(pos);
    }
  }
  TL.updatePlayhead(state.transport.position);
  TL.markActiveClips(state.transport.position);
  updateTimeUI();
  requestAnimationFrame(frameLoop);
}

// --------------------------------------------------------------------------
// 缩放
// --------------------------------------------------------------------------
const zoomSlider = $("zoom-slider");
function ppsToSlider(p) {
  return Math.log(p / MIN_PPS) / Math.log(MAX_PPS / MIN_PPS);
}
function sliderToPps(v) {
  return MIN_PPS * Math.pow(MAX_PPS / MIN_PPS, v);
}
function syncZoomSlider() {
  zoomSlider.value = String(clamp(ppsToSlider(state.pps), 0, 1));
}
function setPps(p, clientX) {
  p = clamp(p, MIN_PPS, MAX_PPS);
  const scroll = TL.getScrollElement();
  let newLeft;
  if (clientX != null) {
    newLeft = TL.anchoredScrollLeft(p, clientX);
  } else {
    const rect = scroll.getBoundingClientRect();
    const anchorTime = (scroll.scrollLeft + rect.width / 2 - TL.HEADER_W) / state.pps;
    newLeft = anchorTime * p + TL.HEADER_W - rect.width / 2;
  }
  state.pps = p;
  TL.renderTimeline();
  scroll.scrollLeft = newLeft;
  syncZoomSlider();
  markDirty();
  scheduleSave(1000);
}
function fitZoom() {
  const scroll = TL.getScrollElement();
  const avail = scroll.clientWidth - TL.HEADER_W - 24;
  const p = clamp(avail / Math.max(totalDuration() + 1, 1), MIN_PPS, MAX_PPS);
  setPps(p, null);
  scroll.scrollLeft = 0;
}

// --------------------------------------------------------------------------
// 导入
// --------------------------------------------------------------------------
const fileInput = $("file-input");
$("btn-import").addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", async () => {
  const files = Array.from(fileInput.files || []);
  fileInput.value = "";
  for (const file of files) await importFile(file);
});

async function importFile(file) {
  if (!/\.(wav|mp3)$/i.test(file.name)) {
    toast("「" + file.name + "」格式不支持，仅支持 WAV / MP3", "error");
    return;
  }
  const fd = new FormData();
  fd.append("file", file);
  let data;
  try {
    const resp = await fetch("/api/import", { method: "POST", body: fd });
    data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || ("服务器返回 " + resp.status));
  } catch (e) {
    toast("导入失败：" + e.message, "error");
    return;
  }
  const asset = data.asset;
  try {
    await engine.ensureBuffer(asset); // 浏览器真实解码，得到时长与波形峰值
  } catch (e) {
    toast("「" + file.name + "」已上传但浏览器无法解码：" + e.message, "error");
    return;
  }
  state.project.assets.push(asset);
  renderLibrary();
  toast("已导入「" + asset.name + "」（" + fmtTime(asset.duration) + "），可拖入时间轴", "success");
  markDirty();
  scheduleSave(500);
}

// --------------------------------------------------------------------------
// 快捷键
// --------------------------------------------------------------------------
window.addEventListener("keydown", (e) => {
  const target = e.target;
  const tag = (target.tagName || "").toLowerCase();
  const typing = tag === "input" || tag === "textarea" || tag === "select" || target.isContentEditable;
  const mod = e.metaKey || e.ctrlKey;

  if (mod && e.key.toLowerCase() === "s") { e.preventDefault(); saveProject(true); return; }
  // 数字输入框内容为空时按退格，不应被全局 Delete 快捷键当作删除片段
  if (typing) {
    if ((e.key === "Backspace" || e.key === "Delete") && tag === "input" &&
        (target.type === "number" || target.type === "text")) {
      return; // 交给输入框自身处理
    }
    return;
  }

  if (e.code === "Space") { e.preventDefault(); togglePlay(); }
  else if (mod && e.key.toLowerCase() === "z") {
    e.preventDefault();
    if (e.shiftKey) doRedo(); else doUndo();
  } else if (mod && e.key.toLowerCase() === "y") { e.preventDefault(); doRedo(); }
  else if (mod && e.key.toLowerCase() === "d") { e.preventDefault(); duplicateSelected(); }
  else if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); deleteSelected(); }
  else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
    e.preventDefault();
    nudgeSelected(e.key === "ArrowLeft" ? -1 : 1, e.shiftKey ? 1 : 0.1);
  } else if (e.key === "Home") { e.preventDefault(); stopPlayback(); }
});

function doUndo() {
  if (undo()) { renderAll(); scheduleSave(400); toast("已撤销", "info"); }
}
function doRedo() {
  if (redo()) { renderAll(); scheduleSave(400); toast("已重做", "info"); }
}

// --------------------------------------------------------------------------
// 绑定控件与初始化
// --------------------------------------------------------------------------
$("btn-play").addEventListener("click", togglePlay);
$("btn-stop").addEventListener("click", stopPlayback);
$("btn-to-start").addEventListener("click", () => { seekTo(0); });
$("btn-undo").addEventListener("click", doUndo);
$("btn-redo").addEventListener("click", doRedo);
$("btn-save").addEventListener("click", () => saveProject(true));
$("btn-add-track").addEventListener("click", addTrack);
$("zoom-in").addEventListener("click", () => setPps(state.pps * 1.5, null));
$("zoom-out").addEventListener("click", () => setPps(state.pps / 1.5, null));
$("zoom-fit").addEventListener("click", fitZoom);
zoomSlider.addEventListener("input", () => setPps(sliderToPps(Number(zoomSlider.value)), null));
$("project-name").addEventListener("change", () => {
  const name = $("project-name").value.trim();
  if (name && name !== state.project.name) {
    state.project.name = name;
    markDirty();
    scheduleSave();
  } else {
    $("project-name").value = state.project.name;
  }
});

TL.initTimeline({
  onSeek: (t) => seekTo(t),
  onZoom: (pps, clientX) => setPps(pps, clientX),
  onSelect: (sel) => { state.selection = sel; TL.refreshSelectionStyles(); renderInspector(); },
  onLaneClick: (trackId) => {
    state.selection = { type: "track", trackId, clipId: null };
    TL.refreshSelectionStyles();
    renderInspector();
  },
  onGestureStart: () => pushHistory(),
  onGestureLive: (clip) => syncInspectorLive(clip),
  onGestureEnd: () => commitEdit(),
  onDropAsset: (assetId, trackId, t) => addClipFromAsset(assetId, trackId, t),
  onRename: (trackId, name) => {
    const track = findTrack(trackId);
    if (track && track.name !== name) {
      pushHistory();
      track.name = name;
      commitEdit();
    }
  },
  onToggleMute: toggleMute,
  onToggleSolo: toggleSolo,
  onVolume: setTrackVolume,
  getPosition: () => state.transport.position,
});

async function init() {
  try {
    const resp = await fetch("/api/project");
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    const project = await resp.json();
    if (!project || !Array.isArray(project.tracks) || !project.tracks.length) {
      throw new Error("工程数据不完整");
    }
    state.project = project;
    // 首次打开（工程从未保存）时按视口宽度适配全工程；
    // 之后重开网页沿用上次保存的缩放与滚动位置（不再强制改变视图）。
    const firstOpen = !project.savedAt;
    state.pps = clamp((project.view && project.view.pps) || 64, MIN_PPS, MAX_PPS);
    state.selection = { type: "track", trackId: project.tracks[0].id, clipId: null };
    renderAll();
    if (firstOpen) {
      requestAnimationFrame(() => fitZoom());
    } else {
      TL.getScrollElement().scrollLeft = 0;
    }
    requestAnimationFrame(frameLoop);

    // 后台解码全部素材并计算真实波形；完成后重绘并把峰值持久化
    let needPersist = project.assets.some((a) => !a.peaks || !a.peaks.length || a.duration == null);
    for (const asset of project.assets) {
      try { await engine.ensureBuffer(asset); }
      catch (e) { toast("素材「" + asset.name + "」加载失败：" + e.message, "error"); }
    }
    TL.redrawClipWaves();
    renderLibrary();
    if (needPersist) scheduleSave(800);
    setSaveStatus("saved", "已加载本地工程");
  } catch (e) {
    $("load-error-msg").textContent = "工程加载失败：" + e.message;
    $("load-error").hidden = false;
  }
}

init();

// 调试 / 自动化验证句柄（不影响正常使用）
window.__aw = { state, engine, TL };
