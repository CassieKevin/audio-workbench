// 真实波形：从 AudioBuffer 计算峰值，并用 Canvas 按片段源区间绘制

export const PEAK_BUCKETS = 2048;

/** 把 AudioBuffer 降采样为每桶最大振幅（0..1），用于波形绘制。 */
export function computePeaks(audioBuffer, buckets = PEAK_BUCKETS) {
  const channels = [];
  for (let ch = 0; ch < audioBuffer.numberOfChannels; ch++) {
    channels.push(audioBuffer.getChannelData(ch));
  }
  const len = audioBuffer.length;
  const peaks = new Array(buckets);
  const per = len / buckets;
  for (let b = 0; b < buckets; b++) {
    const i0 = Math.floor(b * per);
    const i1 = Math.max(i0 + 1, Math.floor((b + 1) * per));
    let max = 0;
    for (const data of channels) {
      for (let i = i0; i < i1 && i < len; i++) {
        const v = data[i] < 0 ? -data[i] : data[i];
        if (v > max) max = v;
      }
    }
    peaks[b] = max > 1 ? 1 : max;
  }
  return peaks;
}

export function hexToRgba(hex, alpha) {
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex || "#4f8cff");
  if (!m) return "rgba(79,140,255," + alpha + ")";
  const r = parseInt(m[1], 16), g = parseInt(m[2], 16), b = parseInt(m[3], 16);
  return "rgba(" + r + "," + g + "," + b + "," + alpha + ")";
}

/**
 * 在 canvas 上绘制片段对应的真实波形。
 * @param peaks   全素材峰值数组
 * @param srcStart 片段在源文件中的起点（秒）
 * @param srcDur   片段时长（秒）
 * @param srcTotal 源文件总时长（秒）
 * @param color    轨道主题色
 */
export function drawClipWave(canvas, peaks, srcStart, srcDur, srcTotal, color) {
  const cssW = canvas.clientWidth;
  const cssH = canvas.clientHeight;
  if (!cssW || !cssH) return;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(cssW * dpr);
  const h = Math.round(cssH * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  const mid = cssH / 2;
  if (!peaks || peaks.length === 0 || !(srcTotal > 0)) {
    ctx.strokeStyle = "rgba(255,255,255,.25)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(4, mid + 0.5);
    ctx.lineTo(cssW - 4, mid + 0.5);
    ctx.stroke();
    return;
  }

  const N = peaks.length;
  const i0 = (srcStart / srcTotal) * N;
  const i1 = ((srcStart + srcDur) / srcTotal) * N;
  ctx.fillStyle = hexToRgba(color, 0.92);
  const barW = 1;
  for (let x = 0; x < cssW; x += barW) {
    const a = i0 + ((i1 - i0) * x) / cssW;
    const bIdx = i0 + ((i1 - i0) * (x + barW)) / cssW;
    const lo = Math.max(0, Math.floor(a));
    const hi = Math.min(N, Math.ceil(bIdx));
    let max = 0;
    for (let i = lo; i < hi; i++) {
      if (peaks[i] > max) max = peaks[i];
    }
    const barH = Math.max(1.5, max * cssH * 0.94);
    ctx.fillRect(x, mid - barH / 2, barW, barH);
  }
}

/** 绘制时间标尺。 */
export function drawRuler(canvas, widthCss, pps, headerW) {
  const cssH = canvas.clientHeight || 28;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(widthCss * dpr);
  const h = Math.round(cssH * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, widthCss, cssH);

  // 刻度间隔：保证主刻度间距 >= 72px
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  let step = steps[steps.length - 1];
  for (const s of steps) {
    if (s * pps >= 72) { step = s; break; }
  }

  ctx.font = "10px ui-monospace, Menlo, monospace";
  ctx.textBaseline = "top";

  const first = Math.max(0, Math.floor((headerW) / pps / step) * step - step);
  const last = (widthCss - headerW) / pps + step;
  for (let t = first; t <= last; t += step) {
    if (t < 0) continue;
    const x = headerW + t * pps;
    if (x < headerW - 0.5 || x > widthCss + 0.5) continue;
    // 主刻度
    ctx.strokeStyle = "#3a4152";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x + 0.5, cssH - 10);
    ctx.lineTo(x + 0.5, cssH);
    ctx.stroke();
    ctx.fillStyle = "#8b93a7";
    const label = step < 1 ? t.toFixed(1) + "s" : fmtLabel(t);
    ctx.fillText(label, x + 4, 4);
    // 细分刻度（5 等分）
    if (step / 5 * pps >= 12) {
      for (let k = 1; k < 5; k++) {
        const tt = t + (step * k) / 5;
        const xx = headerW + tt * pps;
        ctx.strokeStyle = "#2a3040";
        ctx.beginPath();
        ctx.moveTo(xx + 0.5, cssH - 5);
        ctx.lineTo(xx + 0.5, cssH);
        ctx.stroke();
      }
    }
  }
}

function fmtLabel(t) {
  const m = Math.floor(t / 60);
  const s = Math.round(t % 60);
  if (m > 0) return m + ":" + String(s).padStart(2, "0");
  return s + "s";
}
