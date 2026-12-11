// 真实多轨播放引擎：Web Audio 调度，声音严格对齐 片段位置 / 源裁剪 / 播放指针
// 时间映射：timelinePos = startPosition + (ctx.currentTime - startCtxTime)

import { clamp } from "./state.js";

class AudioEngine {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.buffers = new Map();      // assetId -> AudioBuffer
    this.trackGains = new Map();   // trackId -> GainNode
    this.sources = [];
    this.playing = false;
    this.startCtxTime = 0;
    this.startPosition = 0;
    this.lastPosition = 0;
  }

  ensureContext() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = 1;
      this.master.connect(this.ctx.destination);
    }
    if (this.ctx.state === "suspended") this.ctx.resume();
    return this.ctx;
  }

  /** 拉取并解码素材；解码成功后回填 duration / peaks（由调用方持久化）。 */
  async ensureBuffer(asset) {
    if (this.buffers.has(asset.id)) return this.buffers.get(asset.id);
    const resp = await fetch(asset.url);
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    const arrayBuf = await resp.arrayBuffer();
    const ctx = this.ensureContext();
    const audioBuf = await ctx.decodeAudioData(arrayBuf);
    this.buffers.set(asset.id, audioBuf);
    if (!asset.duration || asset.duration === null) asset.duration = Math.round(audioBuf.duration * 1000) / 1000;
    if (!asset.sampleRate) asset.sampleRate = audioBuf.sampleRate;
    if (!asset.channels) asset.channels = audioBuf.numberOfChannels;
    if (!asset.peaks || asset.peaks.length === 0) {
      // 动态引入避免循环依赖
      const { computePeaks } = await import("./waveform.js");
      asset.peaks = computePeaks(audioBuf);
    }
    return audioBuf;
  }

  async preload(project, onProgress) {
    const failed = [];
    for (const asset of project.assets) {
      try {
        await this.ensureBuffer(asset);
        if (onProgress) onProgress(asset);
      } catch (err) {
        failed.push(asset.name + "（" + (err.message || err) + "）");
      }
    }
    if (failed.length) throw new Error("以下音频无法解码：" + failed.join("；"));
  }

  /** 根据当前音轨列表重建每轨增益节点。 */
  rebuildTrackNodes(tracks) {
    if (!this.ctx) return;
    for (const node of this.trackGains.values()) {
      try { node.disconnect(); } catch (_) { /* 已断开 */ }
    }
    this.trackGains.clear();
    for (const track of tracks) {
      const g = this.ctx.createGain();
      g.connect(this.master);
      this.trackGains.set(track.id, g);
    }
    this.applyMix(tracks);
  }

  /** 每轨静音 / 独奏 / 音量实时生效。 */
  applyMix(tracks) {
    if (!this.ctx) return;
    const anySolo = tracks.some((t) => t.solo);
    const now = this.ctx.currentTime;
    for (const track of tracks) {
      const node = this.trackGains.get(track.id);
      if (!node) continue;
      let g = track.volume;
      if (track.muted || (anySolo && !track.solo)) g = 0;
      node.gain.setTargetAtTime(clamp(g, 0, 1), now, 0.012);
    }
  }

  stopSources() {
    for (const src of this.sources) {
      try { src.onended = null; src.stop(); } catch (_) { /* 未启动或已停止 */ }
    }
    this.sources = [];
  }

  /**
   * 从 timelinePos 开始（重新）调度全部片段。
   * 每个片段按 [start, start+duration] 与播放位置求交，
   * 源偏移 = sourceIn + (播放位置 - start)，保证声音与裁剪范围一致。
   */
  play(project, timelinePos) {
    const ctx = this.ensureContext();
    this.rebuildTrackNodes(project.tracks);
    this.stopSources();

    const pos = Math.max(0, timelinePos);
    const baseWhen = ctx.currentTime + 0.08; // 微小预调度，避免首帧爆音
    this.startCtxTime = baseWhen;
    this.startPosition = pos;

    for (const track of project.tracks) {
      const gainNode = this.trackGains.get(track.id);
      if (!gainNode) continue;
      for (const clip of track.clips) {
        const clipEnd = clip.start + clip.duration;
        if (clipEnd <= pos + 1e-6) continue; // 片段已在指针之前
        const skip = Math.max(0, pos - clip.start);          // 从片段开头跳过的时间
        const offset = clip.sourceIn + skip;                  // 源文件内偏移
        const when = baseWhen + Math.max(0, clip.start - pos);
        const dur = clip.duration - skip;                     // 本次播放时长
        const buffer = this.buffers.get(clip.assetId);
        if (!buffer) continue; // 尚未解码的素材（正常流程会先 preload）
        if (offset >= buffer.duration - 1e-4 || dur <= 0.001) continue;

        const src = ctx.createBufferSource();
        src.buffer = buffer;
        src.connect(gainNode);
        const safeDur = Math.min(dur, buffer.duration - offset);
        src.start(when, offset, safeDur);
        this.sources.push(src);
      }
    }
    this.playing = true;
    this.lastPosition = pos;
  }

  /** 暂停并返回当前时间轴位置。 */
  pause() {
    const pos = this.getPosition();
    this.stopSources();
    this.playing = false;
    this.lastPosition = pos;
    return pos;
  }

  /** 播放中跳转：以新位置重新调度；暂停中仅记录位置。 */
  seek(project, pos) {
    this.lastPosition = Math.max(0, pos);
    if (this.playing) this.play(project, this.lastPosition);
  }

  getPosition() {
    if (this.playing && this.ctx) {
      const elapsed = this.ctx.currentTime - this.startCtxTime;
      // 预调度窗口内保持在起始位置，确保视觉指针与首个发声音符严格同步
      return Math.max(0, this.startPosition + Math.max(0, elapsed));
    }
    return this.lastPosition;
  }
}

export const engine = new AudioEngine();
