"""One CPU Supertonic3 utterance. Only bounded WAV bytes leave stdout."""
from __future__ import annotations

import argparse
import importlib.util
from io import BytesIO
import json
import math
import os
from pathlib import Path
import sys
import wave


def checked_duration(seconds: float, used: float = 0.0) -> float:
    """Reject a bad prediction before upstream allocates audio/latent arrays."""
    if not math.isfinite(seconds) or seconds <= 0 or not math.isfinite(used) or used < 0:
        raise ValueError('Invalid speech duration prediction')
    total = used + seconds + (.3 if used else 0)
    if total > 90:
        raise ValueError('Predicted speech exceeded the local90-second limit')
    return total


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--model', type=Path, required=True)
    args = parser.parse_args()
    payload = json.loads(sys.stdin.buffer.read(16000))
    text = payload['text']
    if not isinstance(text, str) or not 1 <= len(text) <= 1800:
        raise ValueError('Bounded text required')
    transport = sys.stdout.buffer
    sys.stdout = sys.stderr
    os.environ['ORT_DISABLE_TELEMETRY'] = '1'
    os.environ['DO_NOT_TRACK'] = '1'
    import numpy as np
    import onnxruntime as ort
    ort.disable_telemetry_events()
    helper = Path(__file__).with_name('vendor') / 'supertonic_core.py'
    spec = importlib.util.spec_from_file_location('aida_supertonic', helper)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    root = args.model.resolve(strict=True)
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    options.inter_op_num_threads = 1
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    options.add_session_config_entry('session.intra_op.allow_spinning', '0')
    options.add_session_config_entry('session.inter_op.allow_spinning', '0')
    directory = str(root / 'onnx')
    sessions = module.load_onnx_all(directory, options, ['CPUExecutionProvider'])
    class BoundedSpeech(module.TextToSpeech):
        predicted_seconds = 0.0

        def sample_noisy_latent(self, duration):
            if np.asarray(duration).size != 1:
                raise ValueError('Only one bounded utterance is supported')
            self.predicted_seconds = checked_duration(float(duration[0]), self.predicted_seconds)
            return super().sample_noisy_latent(duration)

    model = BoundedSpeech(module.load_cfgs(directory), module.load_text_processor(directory), *sessions)
    style = module.load_voice_style([str(root / 'voice_styles/F1.json')])
    np.random.seed(42)
    audio, duration = model(text, 'en', style, total_step=5, speed=1.03)
    count = int(float(duration[0]) * model.sample_rate)
    if not model.sample_rate == 44100 or not 4410 <= count <= 44100 * 90:
        raise ValueError('Audio length exceeded the local limit')
    audio = np.asarray(audio, dtype=np.float32).reshape(-1)[:count]
    if audio.size != count or not np.isfinite(audio).all() or float(np.max(np.abs(audio))) < .001:
        raise ValueError('Invalid or silent audio')
    if float(np.max(np.abs(audio))) > 1.02:
        raise ValueError('Speech amplitude exceeded its limit')
    pcm = (np.clip(audio, -1, 1) * 32767).astype('<i2').tobytes()
    output = BytesIO()
    with wave.open(output, 'wb') as wav:
        wav.setnchannels(1); wav.setsampwidth(2); wav.setframerate(44100)
        wav.writeframes(pcm)
    transport.write(output.getvalue())
    transport.flush()


if __name__ == '__main__':
    main()
