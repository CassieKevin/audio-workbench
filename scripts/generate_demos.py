#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成三段可播放的演示音频（纯标准库，无第三方依赖）。

输出（默认写到 <项目根>/data/demo/）：
  demo_drums.wav  —— 鼓组（底鼓/军鼓/踩镲），16s，120 BPM
  demo_bass.wav   —— 贝斯（A 小调低音线条），16s
  demo_melody.wav —— 旋律（A 小调五声音阶主音），16s

三段音频同为 120 BPM、A 小调，可在多轨工程中对齐混音。
用法：python3 scripts/generate_demos.py [输出目录]
"""

import math
import os
import random
import struct
import sys
import wave

SAMPLE_RATE = 44100
DURATION = 16.0          # 秒
BPM = 120.0
BEAT = 60.0 / BPM        # 0.5s
EIGHTH = BEAT / 2.0      # 0.25s
N_SAMPLES = int(SAMPLE_RATE * DURATION)

random.seed(20261210)


def _new_buffer():
    return [0.0] * N_SAMPLES


def _clip_index(t):
    i = int(t * SAMPLE_RATE)
    return i if 0 <= i < N_SAMPLES else None


def add_sine(buf, t0, freq, dur, amp, freq_end=None, decay=None):
    """叠加正弦音，可选频率滑移与指数衰减。"""
    start = int(t0 * SAMPLE_RATE)
    n = int(dur * SAMPLE_RATE)
    phase = 0.0
    for k in range(n):
        i = start + k
        if i >= N_SAMPLES:
            break
        t = k / SAMPLE_RATE
        f = freq if freq_end is None else freq + (freq_end - freq) * (k / n)
        phase += 2.0 * math.pi * f / SAMPLE_RATE
        env = math.exp(-t / decay) if decay else 1.0
        buf[i] += amp * env * math.sin(phase)


def add_tone(buf, t0, freq, dur, amp, harmonics, decay, attack=0.005):
    """叠加加法合成音：harmonics 为 (泛音序号, 相对幅度) 列表。"""
    start = int(t0 * SAMPLE_RATE)
    n = int(dur * SAMPLE_RATE)
    for k in range(n):
        i = start + k
        if i >= N_SAMPLES:
            break
        t = k / SAMPLE_RATE
        env = math.exp(-t / decay)
        if t < attack:
            env *= t / attack
        s = 0.0
        for h, a in harmonics:
            s += a * math.sin(2.0 * math.pi * freq * h * t)
        buf[i] += amp * env * s


def add_noise(buf, t0, dur, amp, decay, hp=False):
    """叠加噪声（hp=True 时做一阶差分，近似高通，用于踩镲）。"""
    start = int(t0 * SAMPLE_RATE)
    n = int(dur * SAMPLE_RATE)
    prev = 0.0
    for k in range(n):
        i = start + k
        if i >= N_SAMPLES:
            break
        t = k / SAMPLE_RATE
        x = random.uniform(-1.0, 1.0)
        if hp:
            x, prev = x - prev, x
        buf[i] += amp * math.exp(-t / decay) * x


def normalize(buf, peak=0.8):
    m = max(abs(x) for x in buf) or 1.0
    g = peak / m
    return [x * g for x in buf]


def write_wav(path, buf):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        frames = b"".join(
            struct.pack("<h", max(-32768, min(32767, int(x * 32767)))) for x in buf
        )
        w.writeframes(frames)


def gen_drums():
    buf = _new_buffer()
    n_beats = int(DURATION / BEAT)
    for b in range(n_beats):
        t = b * BEAT
        # 底鼓：每拍，音高 110Hz -> 45Hz 下滑
        add_sine(buf, t, 110.0, 0.22, 0.9, freq_end=45.0, decay=0.06)
        # 军鼓：第 2、4 拍
        if b % 4 in (1, 3):
            add_noise(buf, t, 0.16, 0.5, 0.045)
            add_sine(buf, t, 190.0, 0.1, 0.3, decay=0.05)
        # 踩镲：八分音符，强弱交替
        for e in range(2):
            tt = t + e * EIGHTH
            add_noise(buf, tt, 0.05, 0.22 if e == 0 else 0.12, 0.012, hp=True)
    return normalize(buf)


def gen_bass():
    # A 小调低音进行，每小节 4 拍：| Am | Am | F | G |
    a1, c2, d2, e2, f1, g1 = 55.00, 65.41, 73.42, 82.41, 43.65, 49.00
    bar = [a1, a1, c2, a1, f1, f1, a1, g1]
    harmonics = [(1, 1.0), (2, 0.5), (3, 0.33), (4, 0.25), (5, 0.2), (6, 0.16)]
    buf = _new_buffer()
    n_bars = int(DURATION / (BEAT * 4))
    for bar_i in range(n_bars):
        for step in range(8):  # 每小节 8 个八分音符
            t = bar_i * 4 * BEAT + step * EIGHTH
            freq = bar[step]
            add_tone(buf, t, freq, EIGHTH * 0.95, 0.55, harmonics, decay=0.16)
    return normalize(buf)


def gen_melody():
    # A 小调五声音阶旋律，(相对小节的拍位置, 音高 Hz, 时值=拍数)
    a3, c4, d4, e4, g4, a4, c5, d5, e5 = (
        220.00, 261.63, 293.66, 329.63, 392.00, 440.00, 523.25, 587.33, 659.26)
    phrase = [
        (0.0, a4, 1.0), (1.0, c5, 0.5), (1.5, d5, 0.5), (2.0, e5, 1.5), (3.5, d5, 0.5),
        (4.0, c5, 1.0), (5.0, d5, 1.0), (6.0, a4, 2.0),
        (8.0, g4, 1.0), (9.0, a4, 0.5), (10.0 - 0.5, c5, 0.5), (10.0, d5, 1.0),
        (11.0, e5, 1.0), (12.0, d5, 0.5), (12.5, c5, 0.5), (13.0, a4, 1.0),
        (14.0, e4, 1.0), (15.0, a3, 1.0),
    ]
    harmonics = [(1, 1.0), (3, 0.28), (5, 0.1)]  # 类三角波，柔和主音
    buf = _new_buffer()
    for beat_pos, freq, beats in phrase:
        t = beat_pos * BEAT
        dur = beats * BEAT * 0.92
        add_tone(buf, t, freq, dur, 0.5, harmonics, decay=max(0.25, dur * 0.6))
        add_tone(buf, t, freq * 2.0, dur, 0.08, [(1, 1.0)], decay=0.2)  # 高八度点缀
    return normalize(buf)


def generate_all(out_dir):
    jobs = {
        "demo_drums.wav": gen_drums,
        "demo_bass.wav": gen_bass,
        "demo_melody.wav": gen_melody,
    }
    written = []
    for name, fn in jobs.items():
        path = os.path.join(out_dir, name)
        write_wav(path, fn())
        written.append(path)
    return written


def main():
    base = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out_dir = sys.argv[1] if len(sys.argv) > 1 else os.path.join(base, "data", "demo")
    written = generate_all(out_dir)
    for p in written:
        size = os.path.getsize(p)
        print("已生成 %s（%.1f KB，%.1fs，%d Hz 单声道 16bit）"
              % (p, size / 1024.0, DURATION, SAMPLE_RATE))


if __name__ == "__main__":
    main()
