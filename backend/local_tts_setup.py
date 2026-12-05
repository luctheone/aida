"""Explicit offline installation of the already-auditioned public voice runtime."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from typing import Any

from .local_tts import SpeechError, SpeechRuntime, runtime_directory

TRIAL = Path('/private/tmp/aida-tts-trial-20261105')
MODEL = 'mlx-community/Qwen3-TTS-12Hz-1.7B-VoiceDesign-4bit'
REVISION = '5c390979e4b93af5f2932f90742ca99c7dd04687'
WEIGHT_HASHES = {
    'model.safetensors': 'd8627de7ef411f6775182925059e140a9e1edb1fde8feeb540b4fba0edee1e58',
    'speech_tokenizer/model.safetensors': '836b7b357f5ea43e889936a3709af68dfe3751881acefe4ecf0dbd30ba571258',
}


def digest(path: Path) -> str:
    sha = hashlib.sha256()
    with path.open('rb') as file:
        for block in iter(lambda: file.read(1024 * 1024), b''):
            sha.update(block)
    return sha.hexdigest()


def install_voice(trial: Path = TRIAL, *, python_source: Path | None = None,
                  destination: Path | None = None) -> dict[str, Any]:
    """Move one public model/package set; keep a self-contained CPython base.

    This is a CLI operation, never an HTTP/status/startup side effect. It reads
    no key, private vault, cookie, transcript or provider credential.
    """
    destination = destination or runtime_directory()
    if SpeechRuntime(destination).engine_available('qwen3'):
        return {'installed': True, 'already_installed': True, 'local_only': True,
                'directory': str(destination)}
    if destination.exists():
        raise SpeechError('An incomplete voice directory already exists; inspect it before installing again')
    trial = trial.resolve(strict=True)
    model = trial / 'models/voice-design-4bit'
    packages = trial / 'venv/lib/python3.12/site-packages'
    if model.is_symlink() or packages.is_symlink() or not model.is_dir() or not packages.is_dir():
        raise SpeechError('The audition model/package directories are unavailable')
    for relative, expected in WEIGHT_HASHES.items():
        if digest(model / relative) != expected:
            raise SpeechError('The audition model failed its pinned weight checksum')
    bundled = Path(__file__).resolve().parents[1] / 'python'
    installed = Path.home() / 'Applications/AIDA.app/Contents/Resources/aida-runtime/python'
    python_source = python_source or (bundled if (bundled / 'bin/python3.12').is_file() else installed)
    if not (python_source / 'bin/python3.12').is_file() or not (python_source / 'lib/python3.12/os.py').is_file():
        raise SpeechError('A self-contained AIDA CPython3.12 runtime is needed for voice installation')
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    staging = Path(tempfile.mkdtemp(prefix='.voice-output-setup-', dir=destination.parent))
    os.chmod(staging, 0o700)
    moved_model = moved_packages = False
    try:
        python = staging / 'python'
        (python / 'bin').mkdir(parents=True)
        shutil.copy2(python_source / 'bin/python3.12', python / 'bin/python3.12', follow_symlinks=True)
        shutil.copytree(python_source / 'lib/python3.12', python / 'lib/python3.12',
                        ignore=shutil.ignore_patterns('site-packages', '__pycache__', '*.pyc'))
        shutil.move(str(model), str(staging / 'model'))
        moved_model = True
        shutil.move(str(packages), str(python / 'lib/python3.12/site-packages'))
        moved_packages = True
        environment = {'HOME': str(Path.home()), 'LANG': 'en_US.UTF-8',
                       'HF_HUB_OFFLINE': '1', 'TRANSFORMERS_OFFLINE': '1',
                       'HF_HUB_DISABLE_TELEMETRY': '1', 'HF_HUB_DISABLE_IMPLICIT_TOKEN': '1',
                       'DO_NOT_TRACK': '1'}
        result = subprocess.run([str(python / 'bin/python3.12'), '-I', '-B', '-c',
                                 'import sys,json,importlib.metadata; import mlx.core,numpy,mlx_audio; '
                                 'print(json.dumps({"prefix":sys.prefix,"versions":{n:importlib.metadata.version(n) '
                                 'for n in ("mlx-audio","mlx","mlx-metal","numpy","transformers")}}))'],
                                env=environment, capture_output=True, text=True, timeout=30)
        if result.returncode:
            raise SpeechError('The relocated voice Python/packages did not pass their offline import check')
        metadata = json.loads(result.stdout)
        if Path(metadata['prefix']).resolve() != python.resolve():
            raise SpeechError('The voice interpreter still depends on another Python installation')
        receipt = {'installed': True, 'local_only': True, 'directory': str(destination),
                   'model': MODEL, 'revision': REVISION, 'weight_sha256': WEIGHT_HASHES,
                   'versions': metadata['versions'], 'self_contained_python': True,
                   'provisioned_from_existing_audition': True, 'model_copies': 1,
                   'downloaded': False, 'autostart': False, 'microphone_used': False,
                   'private_vault_accessed': False, 'worker_policy': 'one utterance then exit'}
        (staging / 'installation.json').write_text(json.dumps(receipt, indent=2) + '\n')
        os.chmod(staging / 'installation.json', 0o600)
        staging.rename(destination)
        # Preserve old audition commands without retaining duplicate packages or
        # weights. These aliases can disappear safely when /private/tmp is purged.
        model.symlink_to(destination / 'model', target_is_directory=True)
        packages.symlink_to(destination / 'python/lib/python3.12/site-packages', target_is_directory=True)
        return receipt
    except BaseException:
        if moved_packages and (staging / 'python/lib/python3.12/site-packages').exists():
            shutil.move(str(staging / 'python/lib/python3.12/site-packages'), str(packages))
        if moved_model and (staging / 'model').exists():
            shutil.move(str(staging / 'model'), str(model))
        shutil.rmtree(staging, ignore_errors=True)
        raise


FAST_TRIAL = Path('/private/tmp/aida-fast-voice-20261106/supertonic3')
FAST_MODEL = 'supertone-oss-archive/supertonic-3'
FAST_REVISION = 'aafc6e32416a594460b32413efc49d7fe4ce6d46'
FAST_HASHES = {
    'onnx/duration_predictor.onnx': 'c3eb91414d5ff8a7a239b7fe9e34e7e2bf8a8140d8375ffb14718b1c639325db',
    'onnx/text_encoder.onnx': 'c7befd5ea8c3119769e8a6c1486c4edc6a3bc8365c67621c881bbb774b9902ff',
    'onnx/vector_estimator.onnx': '883ac868ea0275ef0e991524dc64f16b3c0376efd7c320af6b53f5b780d7c61c',
    'onnx/vocoder.onnx': '085de76dd8e8d5836d6ca66826601f615939218f90e519f70ee8a36ed2a4c4ba',
}


def install_fast_voice(model_source: Path = FAST_TRIAL, *, destination: Path | None = None) -> dict[str, Any]:
    """Explicitly move one reviewed public ONNX model into durable shared storage."""
    root = destination or runtime_directory()
    runtime = SpeechRuntime(root)
    if runtime.engine_available('supertonic3'):
        return {'installed': True, 'already_installed': True, 'local_only': True, 'directory': str(root / 'fast')}
    target = root / 'fast'
    if target.exists():
        raise SpeechError('An incomplete fast voice directory exists; inspect it before installing again')
    source = model_source.resolve(strict=True)
    if not source.is_dir():
        raise SpeechError('The downloaded fast voice directory is unavailable')
    for relative, expected in FAST_HASHES.items():
        if digest(source / relative) != expected:
            raise SpeechError('The downloaded fast voice model failed its pinned checksum')
    for relative in ('onnx/tts.json', 'onnx/unicode_indexer.json', 'voice_styles/F1.json', 'LICENSE'):
        if not (source / relative).is_file():
            raise SpeechError('A required fast voice resource is missing')
    environment = {'HOME': str(Path.home()), 'LANG': 'en_US.UTF-8', 'ORT_DISABLE_TELEMETRY': '1', 'DO_NOT_TRACK': '1'}
    check = subprocess.run([str(runtime.fast_python()), '-I', '-B', '-c',
                            'import json,numpy,onnxruntime as ort; ort.disable_telemetry_events(); '
                            'print(json.dumps({"numpy":numpy.__version__,"onnxruntime":ort.__version__}))'],
                           env=environment, capture_output=True, text=True, timeout=15)
    if check.returncode:
        raise SpeechError('The installed AIDA CPU runtime is not ready for fast voice')
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    receipt = {'installed': True, 'local_only': True, 'directory': str(target),
               'model': FAST_MODEL, 'revision': FAST_REVISION, 'weight_sha256': FAST_HASHES,
               'versions': json.loads(check.stdout), 'default_voice': 'F1', 'sample_rate': 44100,
               'provider': 'CPUExecutionProvider', 'threads': 2, 'inference_steps': 5,
               'speed': 1.03, 'model_copies': 1, 'new_python_dependencies': False,
               'downloaded_by_installer': False, 'autostart': False, 'microphone_used': False,
               'private_vault_accessed': False, 'model_license': 'BigScience Open RAIL-M',
               'source_archived': True, 'worker_policy': 'one utterance then exit'}
    shutil.move(str(source), str(target))
    os.chmod(target, 0o700)
    (target / 'installation.json').write_text(json.dumps(receipt, indent=2) + '\n')
    os.chmod(target / 'installation.json', 0o600)
    # An alias preserves the public audition command without another weight copy.
    try: model_source.symlink_to(target, target_is_directory=True)
    except OSError: pass
    return receipt
