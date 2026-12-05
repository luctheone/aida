"""One isolated, local utterance. Stdout is PCM WAV; no logs or text files."""
from __future__ import annotations

import argparse
from io import BytesIO
import json
import os
from pathlib import Path
import sys
import wave


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", type=Path, required=True)
    args = parser.parse_args()
    payload = json.loads(sys.stdin.buffer.read(16000))
    text = payload["text"]
    if not isinstance(text, str) or not 1 <= len(text) <= 1800:
        raise ValueError("Bounded text required")
    for key in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_HUB_DISABLE_TELEMETRY",
                "HF_HUB_DISABLE_IMPLICIT_TOKEN", "DO_NOT_TRACK"):
        os.environ[key] = "1"
    # Capture the binary transport before redirecting package progress/output.
    transport = sys.stdout.buffer
    sys.stdout = sys.stderr
    import mlx.core as mx
    import numpy as np
    from mlx_audio.tts.utils import load_model

    model = load_model(str(args.model.resolve(strict=True)), lazy=False)
    mx.random.seed(42)
    chunks = []
    count = 0
    tokens = 0
    for result in model.generate_voice_design(text=text, instruct=payload["instruction"],
                                               language="English", max_tokens=1125,
                                               temperature=.7, verbose=False,
                                               stream=True, streaming_interval=1.0):
        chunk = np.asarray(result.audio.astype(mx.float32), dtype=np.float32).reshape(-1)
        if not np.isfinite(chunk).all():
            raise ValueError("Nonfinite audio")
        count += chunk.size
        tokens += int(getattr(result, "token_count", 0) or 0)
        if count > 24000 * 90:
            raise ValueError("Audio limit reached")
        if chunk.size:
            chunks.append(chunk)
    if count < 2400 or count / 24000 > payload["max_seconds"]:
        raise ValueError("Unusable audio length")
    if tokens >= 1125:
        raise ValueError("Utterance reached its token limit")
    audio = np.concatenate(chunks)
    if float(np.max(np.abs(audio))) < .001:
        raise ValueError("Silent output")
    data = (np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes()
    output = BytesIO()
    with wave.open(output, "wb") as wav:
        wav.setnchannels(1); wav.setsampwidth(2); wav.setframerate(24000)
        wav.writeframes(data)
    transport.write(output.getvalue())
    transport.flush()


if __name__ == "__main__":
    main()
