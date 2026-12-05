"""Package AIDA's pinned static CPU Whisper build; no dynamic GGML discovery."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import shutil
import subprocess

ROOT = Path(__file__).resolve().parents[2]
DESTINATION = ROOT / "desktop/build/voice/whisper"
BINARY = ROOT / "desktop/build/whisper-static/bin/whisper-cli"
SOURCE = ROOT / "desktop/build/voice-source/whisper.cpp-1.9.5"
SOURCE_SHA256 = "ff1a9053feb509ff9d7729703355541ae9690073a6b1c40eb692c962e0dc1720"


def main() -> None:
    if not BINARY.is_file() or not (SOURCE / "LICENSE").is_file():
        raise SystemExit("Build the pinned static Whisper CLI first; see docs/LOCAL_VOICE.md")
    dependencies = [line.strip().split(" (", 1)[0] for line in subprocess.check_output(["/usr/bin/otool", "-L", str(BINARY)], text=True).splitlines()[1:]]
    if any(not name.startswith(("/usr/lib/", "/System/Library/")) for name in dependencies):
        raise SystemExit("Static Whisper has a non-system dynamic dependency")
    if DESTINATION.exists():
        shutil.rmtree(DESTINATION)
    target = DESTINATION / "bin/whisper-cli"
    target.parent.mkdir(parents=True)
    shutil.copyfile(BINARY, target)
    target.chmod(0o755)
    subprocess.run(["/usr/bin/codesign", "--force", "--sign", "-", str(target)], check=True, stderr=subprocess.DEVNULL)
    licenses = DESTINATION / "licenses"
    licenses.mkdir()
    shutil.copyfile(SOURCE / "LICENSE", licenses / "whisper.cpp.txt")
    # The pinned source distribution's MIT license covers Whisper and its
    # vendored GGML; this release does not ship a second ggml/LICENSE file.
    metadata = {"source": "official whisper.cpp v1.9.5 source release", "source_archive_sha256": SOURCE_SHA256, "binary_sha256": hashlib.sha256(target.read_bytes()).hexdigest(), "static_ggml_backends": True, "cpu_threads": 4, "accelerate": True, "metal": False, "openmp": False, "dynamic_dependencies": dependencies, "model": "ggml base.en", "model_sha256": "a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002", "network_required_for_transcription": False}
    (DESTINATION / "provenance.json").write_text(json.dumps(metadata, indent=2) + "\n")
    print(f"Bundled static local Whisper runtime: {DESTINATION}")


if __name__ == "__main__":
    main()
