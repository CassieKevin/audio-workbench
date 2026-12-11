// 全局状态、数据查询与撤销/重做（历史只记录音轨结构，混音参数不进历史）

export const MIN_CLIP_DURATION = 0.05;
export const MAX_PPS = 480;
export const MIN_PPS = 8;

export const PALETTE = [
  "#f97316", "#38bdf8", "#a78bfa", "#34d399",
  "#f472b6", "#facc15", "#fb7185", "#4ade80",
];

export const state = {
  project: null,
  pps: 64,
  selection: { type: null, trackId: null, clipId: null }, // type: 'clip' | 'track'
  transport: { playing: false, position: 0 },
  dirty: false,
};

let undoStack = [];
let redoStack = [];
const HISTORY_LIMIT = 100;

export function uid(prefix) {
  return prefix + "_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
}

export function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

export function fmtTime(t) {
  if (!isFinite(t) || t < 0) t = 0;
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  const tenth = Math.floor((t * 10) % 10);
  return String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0") + "." + tenth;
}

export function totalDuration(project = state.project) {
  let end = 0;
  for (const track of project.tracks) {
    for (const c of track.clips) end = Math.max(end, c.start + c.duration);
  }
  return end;
}

export function findTrack(trackId) {
  return state.project.tracks.find((t) => t.id === trackId) || null;
}

export function findClip(clipId) {
  for (const track of state.project.tracks) {
    const clip = track.clips.find((c) => c.id === clipId);
    if (clip) return { track, clip };
  }
  return null;
}

export function findAsset(assetId) {
  return state.project.assets.find((a) => a.id === assetId) || null;
}

export function selectedClip() {
  if (state.selection.type !== "clip") return null;
  return findClip(state.selection.clipId);
}

// ---- 撤销 / 重做 ----
// 快照只包含音轨结构（id/名称/颜色/片段），恢复时保留当前混音参数。
function snapshotStructure() {
  return JSON.stringify({
    tracks: state.project.tracks.map((t) => ({
      id: t.id, name: t.name, color: t.color,
      clips: t.clips.map((c) => ({ ...c })),
    })),
  });
}

function restoreStructure(json) {
  const snap = JSON.parse(json);
  const mixById = new Map(state.project.tracks.map((t) => [t.id, t]));
  state.project.tracks = snap.tracks.map((st) => {
    const cur = mixById.get(st.id);
    return {
      ...st,
      muted: cur ? cur.muted : false,
      solo: cur ? cur.solo : false,
      volume: cur ? cur.volume : 0.9,
    };
  });
  if (state.selection.clipId && !findClip(state.selection.clipId)) {
    state.selection = { type: "track", trackId: state.project.tracks[0]?.id || null, clipId: null };
  }
}

/** 在一次离散编辑（或一次拖拽手势开始）前调用，压入当前结构快照。 */
export function pushHistory() {
  undoStack.push(snapshotStructure());
  if (undoStack.length > HISTORY_LIMIT) undoStack.shift();
  redoStack.length = 0;
}

export function undo() {
  if (!undoStack.length) return false;
  redoStack.push(snapshotStructure());
  restoreStructure(undoStack.pop());
  return true;
}

export function redo() {
  if (!redoStack.length) return false;
  undoStack.push(snapshotStructure());
  restoreStructure(redoStack.pop());
  return true;
}

export function canUndo() { return undoStack.length > 0; }
export function canRedo() { return redoStack.length > 0; }
