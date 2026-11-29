#!/usr/bin/env python3
"""安装隔离的 CPU 字幕运行环境和公开发布的模型。要求 Python 3.10 至 3.13。"""
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
import venv

root = Path(os.environ.get("VOICE_STUDIO_CAPTION_HOME", "~/.local/share/voice-studio/captions")).expanduser()
models = root / "models"
whisper = models / "whisper-base"
whisper_url = "https://huggingface.co/Systran/faster-whisper-base/resolve/ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66/"
release = "https://github.com/k2-fsa/sherpa-onnx/releases/download/"
segment_url = release + "speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2"
embedding_url = release + "speaker-recongition-models/3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx"


def fetch(url, destination, sha256=None):
    if destination.is_file() and (not sha256 or digest(destination) == sha256):
        return
    print("下载", destination.name, flush=True)
    with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as temporary:
        temp = Path(temporary.name)
    try:
        with urllib.request.urlopen(url, timeout=120) as response, temp.open("wb") as out:
            shutil.copyfileobj(response, out)
        if sha256 and digest(temp) != sha256:
            raise ValueError("模型校验失败：" + destination.name)
        temp.replace(destination)
    finally:
        temp.unlink(missing_ok=True)


def digest(path):
    checksum = hashlib.sha256()
    with path.open("rb") as data:
        for block in iter(lambda: data.read(1024 * 1024), b""):
            checksum.update(block)
    return checksum.hexdigest()


if __name__ == "__main__":
    if not (3, 10) <= sys.version_info[:2] <= (3, 13):
        sys.exit("请选择 Python 3.10 至 3.13。")
    whisper.mkdir(parents=True, exist_ok=True)
    python = root / "venv/bin/python"
    if not python.exists():
        venv.create(root / "venv", with_pip=True)
    subprocess.run([str(python), "-m", "pip", "install", "--only-binary=:all:", "faster-whisper==1.2.1", "sherpa-onnx==2.0.2"], check=True)
    for name in ["config.json", "tokenizer.json", "vocabulary.txt", "model.bin"]:
        fetch(whisper_url + name, whisper / name, "d01c3014881c9c6f3133c182f3d2887eb6ca1c789a7538c5c007196857a0a6a9" if name == "model.bin" else None)
    archive = models / "segmentation.tar.bz2"
    fetch(segment_url, archive, "24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488")
    with tarfile.open(archive) as tar, tempfile.NamedTemporaryFile(dir=models, delete=False) as out:
        with tar.extractfile("sherpa-onnx-pyannote-segmentation-3-0/model.onnx") as data:
            shutil.copyfileobj(data, out)
    Path(out.name).replace(models / "segmentation.onnx")
    fetch(embedding_url, models / "speaker.onnx", "f1ee61be04000b50392a63442e5dd9feaea7e81dddd494d3647cf1c3d88a1498")
    subprocess.run([str(python), "-c", "import faster_whisper, sherpa_onnx"], check=True)
    print("字幕和说话人模型已安装到", root)
