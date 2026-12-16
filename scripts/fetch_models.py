#!/usr/bin/env python3
"""One-time, manual download of the optional ONNX models used by Face Hunger.

Face Hunger never downloads anything at runtime. Run this script yourself once;
it writes into LFS_MODEL_DIR (default ./models) and records SHA-256 checksums in
MANIFEST.json next to each model so the app can verify files on load.

    python scripts/fetch_models.py                 # SigLIP 2 + DINOv2-small
    python scripts/fetch_models.py --only dinov2-small
    python scripts/fetch_models.py --precision fp16  # GPU/CoreML-friendly weights
    python scripts/fetch_models.py --list

Models (all Apache-2.0):
  siglip2-base-patch16-224  text<->image embeddings (768-D)   google/siglip2-base-patch16-224
  dinov2-small              visual similarity (384-D)          facebook/dinov2-small
  dinov2-base               visual similarity (768-D)          facebook/dinov2-base
  smolvlm2-500m             optional local VLM (~375 MB)       HuggingFaceTB/SmolVLM2-500M-Video-Instruct
                            (only with --only smolvlm2-500m; enable it in Settings afterwards)

Face models are NOT fetched here: put retinaface_r50.onnx (detection) and your face recognition ONNX
in LFS_MODEL_DIR/buffalo_l. InsightFace buffalo_l recognition weights are
licensed for non-commercial research only; install them yourself into
LFS_MODEL_DIR/buffalo_l if that licence fits your use.

Standard library only (urllib); no Hugging Face client is required.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sys
import tempfile
import urllib.request
from pathlib import Path

HF = "https://huggingface.co/{repo}/resolve/{revision}/{path}"

# Per precision: which exported file becomes the local canonical name.
MODELS = {
    "siglip2-base-patch16-224": {
        "repo": "onnx-community/siglip2-base-patch16-224-ONNX",
        "license": "Apache-2.0",
        "files": {
            "vision.onnx": {"int8": "onnx/vision_model_quantized.onnx", "fp16": "onnx/vision_model_fp16.onnx",
                            "fp32": "onnx/vision_model.onnx"},
            "text.onnx": {"int8": "onnx/text_model_quantized.onnx", "fp16": "onnx/text_model_fp16.onnx",
                          "fp32": "onnx/text_model.onnx"},
            "tokenizer.json": "tokenizer.json",
            "preprocessor_config.json": "preprocessor_config.json",
            "config.json": "config.json",
        },
    },
    "dinov2-small": {
        "repo": "onnx-community/dinov2-small-ONNX",
        "license": "Apache-2.0",
        "files": {
            # DINOv2-small is ~88 MB in fp32; quantizing it costs duplicate-detection accuracy.
            "model.onnx": {"int8": "onnx/model.onnx", "fp16": "onnx/model_fp16.onnx", "fp32": "onnx/model.onnx"},
            "preprocessor_config.json": "preprocessor_config.json",
            "config.json": "config.json",
        },
    },
    "dinov2-base": {
        "repo": "onnx-community/dinov2-base-ONNX",
        "license": "Apache-2.0",
        "files": {
            "model.onnx": {"int8": "onnx/model_quantized.onnx", "fp16": "onnx/model_fp16.onnx", "fp32": "onnx/model.onnx"},
            "preprocessor_config.json": "preprocessor_config.json",
            "config.json": "config.json",
        },
    },
    # Optional local vision-language model (album titles/captions, query rewriting). Never part of
    # the default set: the app works fully without it and only loads it when enabled in Settings.
    # Licence verified on the model card (Apache-2.0) on 2026-10-07, revision 7b375e1b.
    "smolvlm2-500m": {
        "repo": "HuggingFaceTB/SmolVLM2-500M-Video-Instruct",
        "license": "Apache-2.0",
        "files": {
            "vision_encoder.onnx": {"int8": "onnx/vision_encoder_quantized.onnx", "fp16": "onnx/vision_encoder_fp16.onnx",
                                    "fp32": "onnx/vision_encoder.onnx"},
            "embed_tokens.onnx": {"int8": "onnx/embed_tokens_quantized.onnx", "fp16": "onnx/embed_tokens_fp16.onnx",
                                  "fp32": "onnx/embed_tokens.onnx"},
            "decoder.onnx": {"int8": "onnx/decoder_model_merged_q4.onnx", "fp16": "onnx/decoder_model_merged_fp16.onnx",
                             "fp32": "onnx/decoder_model_merged.onnx"},
            "tokenizer.json": "tokenizer.json",
            "config.json": "config.json",
            "generation_config.json": "generation_config.json",
            "preprocessor_config.json": "preprocessor_config.json",
            "processor_config.json": "processor_config.json",
            "chat_template.json": "chat_template.json",
        },
    },
}
DEFAULT = ("siglip2-base-patch16-224", "dinov2-small")
PIN_FILE = Path(__file__).with_name("model_sources.json")


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def download(url: str, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    request = urllib.request.Request(url, headers={"User-Agent": "face-hunger-fetch-models/1"})
    with urllib.request.urlopen(request, timeout=60) as response:
        total = int(response.headers.get("Content-Length") or 0)
        fd, tmp = tempfile.mkstemp(prefix=".part-", dir=target.parent)
        done = 0
        try:
            with os.fdopen(fd, "wb") as out:
                while chunk := response.read(1 << 20):
                    out.write(chunk)
                    done += len(chunk)
                    if total:
                        sys.stdout.write(f"\r    {target.name}: {done * 100 // total:3d}% of {total / 1e6:.0f} MB")
                        sys.stdout.flush()
            if not done or (total and done != total):
                raise OSError(f"Incomplete download for {target.name}: received {done} bytes")
            os.replace(tmp, target)
        except BaseException:
            Path(tmp).unlink(missing_ok=True)
            raise
    sys.stdout.write("\n")


def fetch(name: str, model_dir: Path, precision: str, revision: str | None, force: bool) -> None:
    spec = MODELS[name]
    pins = json.loads(PIN_FILE.read_text())[name]
    pinned_revision = pins["revision"]
    if (pins["repo"] != spec["repo"] or len(pinned_revision) != 40
            or any(c not in "0123456789abcdef" for c in pinned_revision)):
        raise ValueError(f"Invalid reviewed source pin for {name}")
    if revision is not None and revision != pinned_revision:
        raise ValueError(f"{name} requires the reviewed revision {pinned_revision}")

    dest = model_dir / name
    manifest_path = dest / "MANIFEST.json"
    try:
        previous = json.loads(manifest_path.read_text())
    except (FileNotFoundError, ValueError):
        previous = {}
    manifest = {"name": name, "repo": spec["repo"], "revision": pinned_revision, "precision": precision,
                "license": spec["license"], "files": {}}
    metadata_matches = isinstance(previous, dict) and all(previous.get(key) == manifest[key]
                                                           for key in ("name", "repo", "revision", "precision"))
    needed = []
    for local, remote in spec["files"].items():
        source = remote[precision] if isinstance(remote, dict) else remote
        expected = pins["files"][source]
        target = dest / local
        manifest["files"][local] = {"source": source, **expected}
        if target.is_symlink() or (target.exists() and not target.is_file()):
            raise ValueError(f"Expected a regular model file at {target.name}")
        if target.is_file() and not force:
            if metadata_matches and target.stat().st_size == expected["bytes"] and sha256(target) == expected["sha256"]:
                print(f"    {local}: verified")
                continue
            raise ValueError(f"{name}/{local} differs from the reviewed file or manifest. Use --force to replace it.")
        needed.append((local, source, expected))

    print(f"==> {name} ({spec['license']}) from {spec['repo']} [{precision}] -> {dest}")
    if dest.is_symlink():
        raise ValueError("Use a regular directory for the model installation")
    with tempfile.TemporaryDirectory(prefix=".model-stage-", dir=model_dir) as staging:
        stage = Path(staging)
        for local, source, expected in needed:
            artifact = stage / local
            download(HF.format(repo=spec["repo"], revision=pinned_revision, path=source), artifact)
            if artifact.stat().st_size != expected["bytes"] or sha256(artifact) != expected["sha256"]:
                raise ValueError(f"{name}/{local} did not match its reviewed digest")
        (stage / "MANIFEST.json").write_text(json.dumps(manifest, indent=2) + "\n")
        dest.mkdir(exist_ok=True)
        for local, _, _ in needed:
            os.replace(stage / local, dest / local)
        os.replace(stage / "MANIFEST.json", manifest_path)
    print(f"    wrote {manifest_path}")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--model-dir", default=os.environ.get("LFS_MODEL_DIR", "models"))
    parser.add_argument("--only", action="append", choices=sorted(MODELS), help="fetch only this model (repeatable)")
    parser.add_argument("--precision", choices=("int8", "fp16", "fp32"), default="int8",
                        help="int8 (default, smallest, CPU-friendly), fp16 (CUDA/CoreML), fp32")
    parser.add_argument("--revision", help="require this exact reviewed commit for the selected model")
    parser.add_argument("--force", action="store_true")
    parser.add_argument("--list", action="store_true")
    args = parser.parse_args(argv)
    if args.list:
        for name, spec in MODELS.items():
            print(f"{name:28s} {spec['license']:11s} {spec['repo']}")
        return 0
    model_dir = Path(args.model_dir).expanduser().resolve()
    model_dir.mkdir(parents=True, exist_ok=True)
    free = shutil.disk_usage(model_dir).free
    if free < 2_000_000_000:
        print(f"warning: only {free / 1e9:.1f} GB free in {model_dir}")
    selected = args.only or DEFAULT
    for name in selected:
        try:
            fetch(name, model_dir, args.precision, args.revision, args.force)
        except (OSError, ValueError, KeyError) as exc:
            print(f"Could not install {name}: {exc}", file=sys.stderr)
            return 1
    if "siglip2-base-patch16-224" in selected:
        head = model_dir / "siglip2-base-patch16-224" / "aesthetic_head.json"
        if not head.is_file():
            print("Aesthetic scoring needs a separate aesthetic_head.json. Other quality signals remain available.")
    print("Done. Restart Face Hunger; Settings > Models shows the provider in use.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
