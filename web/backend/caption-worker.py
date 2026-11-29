"""在服务主机生成有声学时间码的字幕；输入为单声道 16 kHz s16le。"""
import json
from pathlib import Path
import sys


def emit(event, **fields):
    print(json.dumps({"type": event, **fields}, ensure_ascii=False), flush=True)


def speaker_turns(audio, models, count):
    import sherpa_onnx as so
    settings = so.OfflineSpeakerDiarizationConfig(
        segmentation=so.OfflineSpeakerSegmentationModelConfig(
            pyannote=so.OfflineSpeakerSegmentationPyannoteModelConfig(model=str(models / "segmentation.onnx")),
            num_threads=2),
        embedding=so.SpeakerEmbeddingExtractorConfig(model=str(models / "speaker.onnx"), num_threads=2),
        clustering=so.FastClusteringConfig(num_clusters=count, threshold=0.9),
        min_duration_on=0.25, min_duration_off=0.3)
    if not settings.validate():
        raise ValueError("请重新安装说话人模型。")
    diarizer = so.OfflineSpeakerDiarization(settings)
    return diarizer.process(audio).sort_by_start_time()


def run(raw_path, models, speakers, lang, count):
    import numpy as np
    from faster_whisper import WhisperModel
    audio = np.memmap(raw_path, dtype="<i2", mode="r").astype(np.float32)
    audio /= 32768
    emit("status", message="正在按整段录音辨别说话人…" if speakers else "正在对齐语音和文字…")
    turns = speaker_turns(audio, models, count) if speakers else []
    labels = {}
    cursor = 0

    def who(start, end):
        nonlocal cursor
        if not speakers:
            return ""
        while cursor < len(turns) and turns[cursor].end <= start:
            cursor += 1
        hits = []
        for index in range(cursor, len(turns)):
            turn = turns[index]
            if turn.start >= end:
                break
            left, right = max(start, turn.start), min(end, turn.end)
            if right > left:
                if turn.speaker not in labels:
                    labels[turn.speaker] = f"说话人 {len(labels) + 1}"
                hits.append((right - left, left, right, labels[turn.speaker]))
        if not hits:
            return "未分配"
        hits.sort(reverse=True)
        first = hits[0]
        for other in hits[1:]:
            overlap = min(first[2], other[2]) - max(first[1], other[1])
            if other[3] != first[3] and overlap >= 0.3 * max(0.01, end - start):
                return "同时发言"
        return first[3]

    emit("status", message="正在逐词对齐并生成字幕…")
    model = WhisperModel(str(models / "whisper-base"), device="cpu", compute_type="int8", cpu_threads=4,
                         local_files_only=True)
    segments, info = model.transcribe(audio, word_timestamps=True, vad_filter=True, language=lang or None)
    for segment in segments:
        cue = None
        for word in (segment.words or []):
            if not word.word.strip():
                continue
            label = who(word.start, word.end)
            if cue and (label != cue["speaker"] or word.start - cue["end"] > 0.7
                        or word.end - cue["start"] > 6 or len(cue["text"]) + len(word.word) > 68):
                emit("cue", **cue)
                cue = None
            if cue is None:
                cue = {"start": word.start, "end": word.end, "speaker": label, "text": word.word.strip()}
            else:
                cue["end"] = max(cue["end"], word.end)
                cue["text"] += word.word
        if cue:
            emit("cue", **cue)
    emit("done", languages=[info.language])


if __name__ == "__main__":
    try:
        run(sys.argv[1], Path(sys.argv[2]), sys.argv[3] == "1", sys.argv[4], int(sys.argv[5]))
    except Exception as error:
        print(type(error).__name__, str(error), file=sys.stderr)
        sys.exit(1)
