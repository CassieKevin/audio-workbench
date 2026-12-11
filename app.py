#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""多轨音频剪辑工作台 —— Flask 后端（兼容 Python 3.9.6）。

职责：
1. 提供静态前端页面；
2. 项目的读取 / 原子保存（data/project.json），重开网页后可恢复；
3. WAV/MP3 素材导入（落盘 data/media/，含扩展名校验与文件头魔数校验）；
4. 演示音频与上传音频的本地媒体服务（不依赖任何外部在线服务）。

启动：python3 app.py  →  http://127.0.0.1:8000
"""

import importlib.util
import json
import math
import os
import shutil
import time
import uuid
import wave

from flask import Flask, jsonify, render_template, request, send_from_directory
from werkzeug.utils import safe_join

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
DEMO_DIR = os.path.join(DATA_DIR, "demo")
MEDIA_DIR = os.path.join(DATA_DIR, "media")
PROJECT_FILE = os.path.join(DATA_DIR, "project.json")

ALLOWED_EXT = (".wav", ".mp3")
MAX_UPLOAD_BYTES = 100 * 1024 * 1024  # 100 MB
MIN_CLIP_DURATION = 0.05
MAX_TRACKS = 32
MAX_CLIPS = 500
EPS = 1e-6

app = Flask(__name__, template_folder="templates", static_folder="static")
app.config["MAX_CONTENT_LENGTH"] = MAX_UPLOAD_BYTES


# --------------------------------------------------------------------------
# 演示音频与默认工程
# --------------------------------------------------------------------------

def ensure_demo_audio():
    """首次启动时调用生成脚本，保证三段演示音频存在。"""
    marker = os.path.join(DEMO_DIR, "demo_drums.wav")
    if os.path.exists(marker):
        return
    script = os.path.join(BASE_DIR, "scripts", "generate_demos.py")
    spec = importlib.util.spec_from_file_location("generate_demos", script)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod.generate_all(DEMO_DIR)


def wav_duration(path):
    try:
        with wave.open(path, "rb") as w:
            return w.getnframes() / float(w.getframerate())
    except (wave.Error, EOFError, OSError):
        return None


def _demo_asset(fname, label):
    duration = wav_duration(os.path.join(DEMO_DIR, fname)) or 16.0
    return {
        "id": os.path.splitext(fname)[0],
        "name": label,
        "kind": "demo",
        "url": "/api/media/%s" % fname,
        "duration": round(duration, 3),
        "sampleRate": 44100,
        "channels": 1,
        "peaks": [],
    }


def build_default_project():
    """首次运行时的演示工程：三轨，旋律轨用两个片段展示偏移与复制。"""
    drums = _demo_asset("demo_drums.wav", "演示 - 鼓组.wav")
    bass = _demo_asset("demo_bass.wav", "演示 - 贝斯.wav")
    melody = _demo_asset("demo_melody.wav", "演示 - 旋律.wav")
    assets = [drums, bass, melody]

    tracks = [
        {
            "id": "track_drums",
            "name": "鼓组",
            "color": "#f97316",
            "muted": False,
            "solo": False,
            "volume": 0.85,
            "clips": [{
                "id": "clip_drums_1",
                "assetId": drums["id"],
                "start": 0.0,
                "sourceIn": 0.0,
                "duration": drums["duration"],
            }],
        },
        {
            "id": "track_bass",
            "name": "贝斯",
            "color": "#38bdf8",
            "muted": False,
            "solo": False,
            "volume": 0.85,
            "clips": [{
                "id": "clip_bass_1",
                "assetId": bass["id"],
                "start": 0.0,
                "sourceIn": 0.0,
                "duration": bass["duration"],
            }],
        },
        {
            "id": "track_melody",
            "name": "旋律",
            "color": "#a78bfa",
            "muted": False,
            "solo": False,
            "volume": 0.9,
            "clips": [
                {
                    "id": "clip_melody_1",
                    "assetId": melody["id"],
                    "start": 0.0,
                    "sourceIn": 0.0,
                    "duration": melody["duration"] / 2.0,
                },
                {
                    "id": "clip_melody_2",
                    "assetId": melody["id"],
                    "start": melody["duration"] / 2.0,
                    "sourceIn": melody["duration"] / 2.0,
                    "duration": melody["duration"] / 2.0,
                },
            ],
        },
    ]
    return {
        "version": 1,
        "name": "演示工程",
        "assets": assets,
        "tracks": tracks,
        "view": {"pps": 64},
        "savedAt": None,
    }


# --------------------------------------------------------------------------
# 项目读写
# --------------------------------------------------------------------------

def load_project():
    if not os.path.exists(PROJECT_FILE):
        project = build_default_project()
        save_project(project)
        return project
    try:
        with open(PROJECT_FILE, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        # 工程文件损坏：备份隔离后回退到演示工程，避免页面无法打开
        backup = PROJECT_FILE + ".broken-%d" % int(time.time())
        try:
            shutil.move(PROJECT_FILE, backup)
        except OSError:
            pass
        project = build_default_project()
        save_project(project)
        return project


def save_project(project):
    """原子写入：先写临时文件再 os.replace，避免写到一半损坏工程。"""
    os.makedirs(DATA_DIR, exist_ok=True)
    tmp = os.path.join(DATA_DIR, ".project.json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(project, f, ensure_ascii=False, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, PROJECT_FILE)


def _is_number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def validate_project(project):
    """返回错误信息字符串；合法时返回 None。"""
    if not isinstance(project, dict):
        return "工程数据必须是 JSON 对象"
    if not isinstance(project.get("assets"), list):
        return "缺少 assets 列表"
    if not isinstance(project.get("tracks"), list):
        return "缺少 tracks 列表"
    if len(project["tracks"]) > MAX_TRACKS:
        return "音轨数量超过上限 %d" % MAX_TRACKS

    asset_map = {}
    for a in project["assets"]:
        if not isinstance(a, dict) or not all(isinstance(a.get(k), str) for k in ("id", "name", "url")):
            return "素材结构非法"
        if ".." in a["url"] or not a["url"].startswith("/api/media/"):
            return "素材地址非法：%r" % a.get("url")
        if not _is_number(a.get("duration")) or a["duration"] <= 0:
            return "素材时长非法：%r" % a.get("name")
        asset_map[a["id"]] = a

    clip_total = 0
    for t in project["tracks"]:
        if not isinstance(t, dict) or not isinstance(t.get("id"), str):
            return "音轨结构非法"
        if not isinstance(t.get("name"), str) or len(t["name"]) > 60:
            return "音轨名称非法"
        if not isinstance(t.get("muted"), bool) or not isinstance(t.get("solo"), bool):
            return "静音/独奏标记必须是布尔值"
        if not _is_number(t.get("volume")) or not 0.0 <= t["volume"] <= 1.0:
            return "音轨音量必须在 0~1 之间"
        clips = t.get("clips")
        if not isinstance(clips, list):
            return "音轨片段列表非法"
        clip_total += len(clips)
        if clip_total > MAX_CLIPS:
            return "片段总数超过上限 %d" % MAX_CLIPS
        for c in clips:
            if not isinstance(c, dict) or not isinstance(c.get("id"), str):
                return "片段结构非法"
            asset = asset_map.get(c.get("assetId"))
            if asset is None:
                return "片段引用了不存在的素材：%r" % c.get("assetId")
            for key in ("start", "sourceIn", "duration"):
                if not _is_number(c.get(key)) or c[key] < 0:
                    return "片段字段 %s 非法" % key
            if c["duration"] < MIN_CLIP_DURATION:
                return "片段时长不能小于 %.2fs" % MIN_CLIP_DURATION
            if c["sourceIn"] + c["duration"] > asset["duration"] + EPS:
                return "片段越界：超出素材源时长（%s）" % asset["name"]
    return None


# --------------------------------------------------------------------------
# 导入
# --------------------------------------------------------------------------

def _check_audio_magic(ext, head):
    if ext == ".wav":
        return head[:4] == b"RIFF" and head[8:12] == b"WAVE"
    # MP3：ID3v2 标签头，或 MPEG 音频帧同步字
    if head[:3] == b"ID3":
        return True
    if len(head) >= 2 and head[0] == 0xFF and (head[1] & 0xE0) == 0xE0:
        return True
    return False


def _safe_original_name(filename):
    name = os.path.basename(filename or "").replace("\x00", "")
    return name.strip() or "未命名素材"


# --------------------------------------------------------------------------
# 路由
# --------------------------------------------------------------------------

@app.route("/")
def index():
    return render_template("index.html")


@app.get("/api/health")
def api_health():
    return jsonify({"ok": True, "service": "audio-workbench"})


@app.get("/api/project")
def api_get_project():
    ensure_demo_audio()
    return jsonify(load_project())


@app.put("/api/project")
def api_put_project():
    project = request.get_json(silent=True)
    if project is None:
        return jsonify({"error": "请求体不是合法 JSON"}), 400
    err = validate_project(project)
    if err:
        return jsonify({"error": "工程校验失败：%s" % err}), 400
    project["savedAt"] = time.strftime("%Y-%m-%d %H:%M:%S")
    try:
        save_project(project)
    except OSError as e:
        return jsonify({"error": "项目保存失败：%s" % e}), 500
    return jsonify({"ok": True, "savedAt": project["savedAt"], "project": project})


@app.post("/api/import")
def api_import():
    if "file" not in request.files:
        return jsonify({"error": "未收到上传文件"}), 400
    f = request.files["file"]
    original = _safe_original_name(f.filename)
    ext = os.path.splitext(original)[1].lower()
    if ext not in ALLOWED_EXT:
        return jsonify({"error": "不支持的格式 %r，仅支持 WAV / MP3" % ext}), 400

    data = f.stream.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        return jsonify({"error": "文件超过 100MB 上限"}), 400
    if len(data) < 12:
        return jsonify({"error": "文件内容为空或已损坏"}), 400
    if not _check_audio_magic(ext, data[:12]):
        return jsonify({"error": "文件头与 %s 格式不匹配，请确认文件未损坏" % ext[1:].upper()}), 400

    os.makedirs(MEDIA_DIR, exist_ok=True)
    stored_name = "%s%s" % (uuid.uuid4().hex, ext)
    dest = safe_join(MEDIA_DIR, stored_name)
    try:
        with open(dest, "wb") as out:
            out.write(data)
    except OSError as e:
        return jsonify({"error": "音频保存失败：%s" % e}), 500

    duration = wav_duration(dest) if ext == ".wav" else None
    asset = {
        "id": "asset_%s" % uuid.uuid4().hex[:12],
        "name": original,
        "kind": "upload",
        "url": "/api/media/%s" % stored_name,
        "duration": round(duration, 3) if duration else None,
        "sampleRate": None,
        "channels": None,
        "peaks": [],
        "size": len(data),
    }
    return jsonify({"ok": True, "asset": asset})


@app.get("/api/media/<path:filename>")
def api_media(filename):
    # 只允许从两个受控目录读取，杜绝路径穿越
    for directory in (MEDIA_DIR, DEMO_DIR):
        path = safe_join(directory, filename)
        if path and os.path.isfile(path):
            real_dir = os.path.realpath(directory)
            real_path = os.path.realpath(path)
            if os.path.commonpath([real_dir, real_path]) == real_dir:
                return send_from_directory(real_dir, os.path.basename(real_path))
    return jsonify({"error": "媒体文件不存在：%s" % filename}), 404


@app.errorhandler(413)
def too_large(_e):
    return jsonify({"error": "上传文件超过 100MB 上限"}), 413


@app.errorhandler(404)
def not_found(_e):
    if request.path.startswith("/api/"):
        return jsonify({"error": "接口不存在"}), 404
    return jsonify({"error": "页面不存在"}), 404


@app.errorhandler(500)
def internal_error(e):
    return jsonify({"error": "服务器内部错误：%s" % e}), 500


if __name__ == "__main__":
    ensure_demo_audio()
    os.makedirs(MEDIA_DIR, exist_ok=True)
    app.run(host="127.0.0.1", port=8000, threaded=True, debug=False)
