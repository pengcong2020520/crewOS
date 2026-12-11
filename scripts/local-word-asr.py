#!/usr/bin/env python3
"""Local FunASR JSON-word bridge. All model weights must already exist on disk.

The TypeScript caller supplies the executable, this script, model paths and
engine/model identity. No model is downloaded and no transcript is logged.
"""

import argparse
import contextlib
import io
import json
import os
from pathlib import Path
import re


PUNCTUATION = set("，。！？、；：,.!?;:（）()《》“”‘’—…")
TOKENS = re.compile(r"[A-Za-z0-9]+(?:['._-][A-Za-z0-9]+)*|[^\s]")


def require_local(path_text: str, directory: bool) -> str:
    value = Path(path_text)
    if not value.is_absolute() or value.is_symlink():
        raise ValueError("ASR_LOCAL_PATH_INVALID")
    if directory and not value.is_dir() or not directory and not value.is_file():
        raise ValueError("ASR_LOCAL_PATH_INVALID")
    return str(value.resolve(strict=True))


def words_in_sentence(sentence: dict) -> list[dict]:
    stamps = sentence.get("timestamp") or []
    if not isinstance(stamps, list):
        raise ValueError("ASR_TIMESTAMPS_INVALID")
    tokens: list[str] = []
    for token in TOKENS.findall(sentence.get("text", "")):
        if token in PUNCTUATION and tokens:
            tokens[-1] += token
        elif token not in PUNCTUATION:
            tokens.append(token)
    if len(tokens) != len(stamps):
        raise ValueError("ASR_WORD_ALIGNMENT_INVALID")
    words = []
    for text, pair in zip(tokens, stamps):
        if not isinstance(pair, list) or len(pair) != 2 or not all(isinstance(t, (int, float)) for t in pair):
            raise ValueError("ASR_TIMESTAMPS_INVALID")
        start, end = pair
        if start < 0 or end < start:
            raise ValueError("ASR_TIMESTAMPS_INVALID")
        words.append({"start": start / 1000, "end": end / 1000, "text": text})
    return words


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--model-path", required=True)
    parser.add_argument("--vad-model-path", required=True)
    parser.add_argument("--punc-model-path", required=True)
    args = parser.parse_args()
    source = require_local(args.input, directory=False)
    model_path = require_local(args.model_path, directory=True)
    vad_path = require_local(args.vad_model_path, directory=True)
    punc_path = require_local(args.punc_model_path, directory=True)
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["MODELSCOPE_OFFLINE"] = "1"
    os.environ["HF_DATASETS_OFFLINE"] = "1"
    # FunASR can print progress on stdout. Keep the protocol stream JSON only.
    with contextlib.redirect_stdout(io.StringIO()):
        from funasr import AutoModel

        model = AutoModel(
            model=model_path, vad_model=vad_path, punc_model=punc_path,
            device="cpu", disable_update=True, disable_pbar=True, log_level="ERROR",
        )
        result = model.generate(input=source, batch_size_s=300, sentence_timestamp=True)
    if not isinstance(result, list) or len(result) != 1 or not isinstance(result[0], dict):
        raise ValueError("ASR_RESULT_INVALID")
    raw_sentences = result[0].get("sentence_info") or []
    if not isinstance(raw_sentences, list):
        raise ValueError("ASR_RESULT_INVALID")
    segments = []
    words = []
    for sentence in raw_sentences:
        if not isinstance(sentence, dict) or not isinstance(sentence.get("text"), str):
            raise ValueError("ASR_RESULT_INVALID")
        start, end = sentence.get("start"), sentence.get("end")
        if not isinstance(start, (int, float)) or not isinstance(end, (int, float)) or start < 0 or end < start:
            raise ValueError("ASR_RESULT_INVALID")
        segments.append({"start": start / 1000, "end": end / 1000, "text": sentence["text"]})
        words.extend(words_in_sentence(sentence))
    print(json.dumps({"segments": segments, "words": words}, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
