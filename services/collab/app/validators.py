"""Strict validation for resource locations, PNGs, .mcmeta, pw-texture-source-v1, and manifests."""

import base64
import hashlib
import io
import json
import math
import re
import uuid
from typing import Any, Dict, Optional, Tuple

from PIL import Image

from .errors import CollabError

MAX_OBJECT_BYTES = 32 * 1024 * 1024
MAX_MCMETA_BYTES = 64 * 1024
MAX_PNG_PIXELS = 16 * 1024 * 1024
MAX_FRAMES = 64
MAX_LAYERS = 128

_NS_RE = re.compile(r"^[a-z0-9_.-]+$")
_SEG_RE = re.compile(r"^[a-z0-9_.-]+$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_HEX8_RE = re.compile(r"^#[0-9a-fA-F]{8}$")
_DISALLOWED_EXTENSIONS = (".png", ".mcmeta", ".json", ".jpg", ".jpeg", ".webp", ".zip")

ARTIFACT_KINDS = ("source", "texture", "animationMeta")
DELIVERY_ARTIFACT_KINDS = ("texture", "animationMeta")
VALID_ROLES = ("owner", "reviewer", "editor", "viewer")


def validate_uuid(raw: Any, field: str = "id") -> str:
    if not isinstance(raw, str):
        raise CollabError(400, "VALIDATION_ERROR", f"{field} must be a UUID string.", {"field": field})
    try:
        parsed = uuid.UUID(raw.strip())
    except Exception:
        raise CollabError(400, "VALIDATION_ERROR", f"{field} is not a valid UUID.", {"field": field})
    return str(parsed)


def validate_sha256(raw: Any, field: str = "sha256") -> str:
    if not isinstance(raw, str) or not _SHA256_RE.match(raw):
        raise CollabError(400, "VALIDATION_ERROR", f"{field} must be a 64-char lowercase hex SHA-256.", {"field": field})
    return raw


def validate_resource_location(raw: Any) -> Optional[str]:
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise CollabError(400, "VALIDATION_ERROR", "resourceLocation must be a string or null.", {"field": "resourceLocation"})
    value = raw.strip()
    if not value:
        return None
    if len(value) > 256 or "\\" in value or ":" not in value:
        raise CollabError(400, "VALIDATION_ERROR", "Invalid resourceLocation format.", {"field": "resourceLocation"})
    parts = value.split(":")
    if len(parts) != 2:
        raise CollabError(400, "VALIDATION_ERROR", "resourceLocation must contain exactly one ':'.", {"field": "resourceLocation"})
    ns, rel = parts
    if not _NS_RE.match(ns) or ns in (".", ".."):
        raise CollabError(400, "VALIDATION_ERROR", "Invalid resourceLocation namespace.", {"field": "resourceLocation"})
    if not rel or rel.startswith("/") or rel.endswith("/") or "//" in rel:
        raise CollabError(400, "VALIDATION_ERROR", "Invalid resourceLocation path.", {"field": "resourceLocation"})
    segments = rel.split("/")
    for seg in segments:
        if not seg or seg in (".", "..") or not _SEG_RE.match(seg):
            raise CollabError(400, "VALIDATION_ERROR", f"Invalid resourceLocation segment: {seg}", {"field": "resourceLocation"})
    low = segments[-1].lower()
    if any(low.endswith(ext) for ext in _DISALLOWED_EXTENSIONS):
        raise CollabError(400, "VALIDATION_ERROR", "resourceLocation must not include a file extension.", {"field": "resourceLocation"})
    return f"{ns}:{rel}"


def suggested_resource_paths(resource_location: Optional[str], has_mcmeta: bool = False) -> Dict[str, Optional[str]]:
    if not resource_location:
        return {"texturePath": None, "animationMetaPath": None}
    ns, rel = resource_location.split(":", 1)
    tex = f"assets/{ns}/textures/{rel}.png"
    return {
        "texturePath": tex,
        "animationMetaPath": f"{tex}.mcmeta" if has_mcmeta else None,
    }


def validate_png_bytes(data: bytes) -> Dict[str, Any]:
    if not data or len(data) > MAX_OBJECT_BYTES:
        raise CollabError(413 if len(data) > MAX_OBJECT_BYTES else 400, "PAYLOAD_TOO_LARGE" if len(data) > MAX_OBJECT_BYTES else "VALIDATION_ERROR", "PNG byte size out of allowed range.")
    if not data.startswith(b"\x89PNG\r\n\x1a\n"):
        raise CollabError(400, "VALIDATION_ERROR", "Uploaded texture is not a valid PNG file.")
    prev_max = Image.MAX_IMAGE_PIXELS
    Image.MAX_IMAGE_PIXELS = MAX_PNG_PIXELS
    try:
        with Image.open(io.BytesIO(data)) as img:
            if img.format != "PNG":
                raise CollabError(400, "VALIDATION_ERROR", "Image format must be PNG.")
            w, h = img.size
            if w < 1 or h < 1 or w > 4096 or h > 16384 or (w * h) > MAX_PNG_PIXELS:
                raise CollabError(400, "VALIDATION_ERROR", "PNG dimensions exceed policy limits.", {"width": w, "height": h})
            img.load()
            return {"width": int(w), "height": int(h), "mode": str(img.mode)}
    except CollabError:
        raise
    except Exception as exc:
        raise CollabError(400, "VALIDATION_ERROR", f"PNG decode failed: {exc}")
    finally:
        Image.MAX_IMAGE_PIXELS = prev_max


def validate_mcmeta_bytes(data: bytes, frame_count: Optional[int] = None) -> Dict[str, Any]:
    if not data:
        raise CollabError(400, "VALIDATION_ERROR", "Empty .mcmeta payload.")
    if len(data) > MAX_MCMETA_BYTES:
        raise CollabError(413, "PAYLOAD_TOO_LARGE", ".mcmeta exceeds 64 KiB limit.")
    try:
        parsed = json.loads(data.decode("utf-8"))
    except Exception as exc:
        raise CollabError(400, "VALIDATION_ERROR", f"Invalid .mcmeta JSON: {exc}")
    if not isinstance(parsed, dict):
        raise CollabError(400, "VALIDATION_ERROR", ".mcmeta root must be a JSON object.")
    anim = parsed.get("animation")
    if anim is not None:
        if not isinstance(anim, dict):
            raise CollabError(400, "VALIDATION_ERROR", ".mcmeta animation field must be an object.")
        if "frametime" in anim:
            ft = anim["frametime"]
            if not isinstance(ft, int) or isinstance(ft, bool) or ft < 1 or ft > 72000:
                raise CollabError(400, "VALIDATION_ERROR", ".mcmeta animation.frametime must be a positive integer.")
        if "interpolate" in anim and not isinstance(anim["interpolate"], bool):
            raise CollabError(400, "VALIDATION_ERROR", ".mcmeta animation.interpolate must be a boolean.")
        if "width" in anim and (not isinstance(anim["width"], int) or anim["width"] < 1):
            raise CollabError(400, "VALIDATION_ERROR", ".mcmeta animation.width must be a positive integer.")
        if "height" in anim and (not isinstance(anim["height"], int) or anim["height"] < 1):
            raise CollabError(400, "VALIDATION_ERROR", ".mcmeta animation.height must be a positive integer.")
        if "frames" in anim:
            frames_list = anim["frames"]
            if not isinstance(frames_list, list) or len(frames_list) > 4096:
                raise CollabError(400, "VALIDATION_ERROR", ".mcmeta animation.frames must be a bounded list.")
            for entry in frames_list:
                if isinstance(entry, int) and not isinstance(entry, bool):
                    idx = entry
                elif isinstance(entry, dict) and isinstance(entry.get("index"), int) and not isinstance(entry.get("index"), bool):
                    idx = entry["index"]
                    if "time" in entry and (not isinstance(entry["time"], int) or isinstance(entry["time"], bool) or entry["time"] < 1):
                        raise CollabError(400, "VALIDATION_ERROR", ".mcmeta frame entry time must be a positive integer.")
                else:
                    raise CollabError(400, "VALIDATION_ERROR", "Invalid .mcmeta animation.frames entry.")
                if idx < 0 or (frame_count is not None and idx >= frame_count):
                    raise CollabError(400, "VALIDATION_ERROR", f".mcmeta frame index {idx} out of range.", {"index": idx, "frameCount": frame_count})
    tex = parsed.get("texture")
    if tex is not None:
        if not isinstance(tex, dict):
            raise CollabError(400, "VALIDATION_ERROR", ".mcmeta texture field must be an object.")
        for key in ("blur", "clamp"):
            if key in tex and not isinstance(tex[key], bool):
                raise CollabError(400, "VALIDATION_ERROR", f".mcmeta texture.{key} must be boolean.")
    return parsed


def validate_texture_source_bytes(data: bytes) -> Dict[str, Any]:
    if not data:
        raise CollabError(400, "VALIDATION_ERROR", "Empty texture source payload.")
    if len(data) > MAX_OBJECT_BYTES:
        raise CollabError(413, "PAYLOAD_TOO_LARGE", "Texture source exceeds 32 MiB limit.")
    try:
        parsed = json.loads(data.decode("utf-8"))
    except Exception as exc:
        raise CollabError(400, "VALIDATION_ERROR", f"Invalid pw-texture-source-v1 JSON: {exc}")
    if not isinstance(parsed, dict):
        raise CollabError(400, "VALIDATION_ERROR", "Texture source root must be an object.")
    if parsed.get("schemaVersion") != 1:
        raise CollabError(400, "VALIDATION_ERROR", "Unsupported texture source schemaVersion.")
    fmt = parsed.get("format")
    if fmt is not None and fmt != "pw-texture-source-v1":
        raise CollabError(400, "VALIDATION_ERROR", "Unsupported texture source format.")
    tex_size = parsed.get("texSize")
    anim_doc = parsed.get("animDoc")
    if not isinstance(tex_size, dict) or not isinstance(anim_doc, dict):
        raise CollabError(400, "VALIDATION_ERROR", "Texture source requires texSize and animDoc.")
    w = tex_size.get("w")
    h = tex_size.get("h")
    frames = tex_size.get("frames")
    if not all(isinstance(v, int) and not isinstance(v, bool) for v in (w, h, frames)):
        raise CollabError(400, "VALIDATION_ERROR", "texSize w/h/frames must be integers.")
    if w < 1 or w > 2048 or h < 1 or h > 2048 or frames < 1 or frames > MAX_FRAMES:
        raise CollabError(400, "VALIDATION_ERROR", "texSize dimensions or frame count out of range.")
    if (w * h * frames) > MAX_PNG_PIXELS:
        raise CollabError(400, "VALIDATION_ERROR", "Total source pixels exceed 16 MP limit.")
    if anim_doc.get("v") != 1 or anim_doc.get("w") != w or anim_doc.get("h") != h or anim_doc.get("frames") != frames:
        raise CollabError(400, "VALIDATION_ERROR", "animDoc dimensions do not match texSize.")
    layers = anim_doc.get("layers")
    if not isinstance(layers, list) or not (1 <= len(layers) <= MAX_LAYERS):
        raise CollabError(400, "VALIDATION_ERROR", "animDoc.layers must contain 1..128 layers.")
    pixels = w * h
    expected_raw_b64_len = math.ceil(pixels * 4 / 3) * 4
    expected_idx_b64_len = math.ceil(pixels / 3) * 4
    for li, layer in enumerate(layers):
        if not isinstance(layer, dict):
            raise CollabError(400, "VALIDATION_ERROR", f"Layer {li} must be an object.")
        cells = layer.get("cells")
        if not isinstance(cells, list) or len(cells) != frames:
            raise CollabError(400, "VALIDATION_ERROR", f"Layer {li} cells length must equal frames ({frames}).")
        for fi, cell in enumerate(cells):
            if not isinstance(cell, dict):
                raise CollabError(400, "VALIDATION_ERROR", f"Layer {li} cell {fi} must be an object.")
            if "raw" in cell:
                raw_b64 = cell["raw"]
                if not isinstance(raw_b64, str) or len(raw_b64) != expected_raw_b64_len:
                    raise CollabError(400, "VALIDATION_ERROR", f"Layer {li} cell {fi} raw pixel length invalid.")
                try:
                    raw_bytes = base64.b64decode(raw_b64, validate=True)
                except Exception:
                    raise CollabError(400, "VALIDATION_ERROR", f"Layer {li} cell {fi} raw base64 invalid.")
                if len(raw_bytes) != pixels * 4:
                    raise CollabError(400, "VALIDATION_ERROR", f"Layer {li} cell {fi} decoded RGBA length invalid.")
            else:
                pal = cell.get("pal")
                idx_b64 = cell.get("idx")
                if not isinstance(pal, list) or not (1 <= len(pal) <= 256):
                    raise CollabError(400, "VALIDATION_ERROR", f"Layer {li} cell {fi} palette invalid.")
                for color in pal:
                    if not isinstance(color, str) or not _HEX8_RE.match(color):
                        raise CollabError(400, "VALIDATION_ERROR", f"Layer {li} cell {fi} palette color invalid.")
                if not isinstance(idx_b64, str) or len(idx_b64) != expected_idx_b64_len:
                    raise CollabError(400, "VALIDATION_ERROR", f"Layer {li} cell {fi} index length invalid.")
                try:
                    idx_bytes = base64.b64decode(idx_b64, validate=True)
                except Exception:
                    raise CollabError(400, "VALIDATION_ERROR", f"Layer {li} cell {fi} index base64 invalid.")
                if len(idx_bytes) != pixels:
                    raise CollabError(400, "VALIDATION_ERROR", f"Layer {li} cell {fi} decoded index count invalid.")
                max_idx = len(pal) - 1
                if any(b > max_idx for b in idx_bytes):
                    raise CollabError(400, "VALIDATION_ERROR", f"Layer {li} cell {fi} palette index out of range.")
    return {
        "frameWidth": w,
        "frameHeight": h,
        "frameCount": frames,
        "layerCount": len(layers),
    }


def validate_upload_content(kind: str, data: bytes, expected_sha256: str, expected_size: int) -> Dict[str, Any]:
    if len(data) != expected_size:
        raise CollabError(400, "UPLOAD_MISMATCH", "Uploaded byte size does not match upload lease.", {"expected": expected_size, "actual": len(data)})
    actual_sha = hashlib.sha256(data).hexdigest()
    if actual_sha != expected_sha256:
        raise CollabError(400, "UPLOAD_MISMATCH", "Uploaded SHA-256 does not match upload lease.", {"expected": expected_sha256, "actual": actual_sha})
    if kind == "texture":
        return validate_png_bytes(data)
    if kind == "animationMeta":
        return {"mcmeta": validate_mcmeta_bytes(data)}
    if kind == "source":
        return validate_texture_source_bytes(data)
    raise CollabError(400, "VALIDATION_ERROR", f"Unknown artifact kind: {kind}")


def normalize_and_validate_manifest(manifest: Any) -> Dict[str, Any]:
    if not isinstance(manifest, dict):
        raise CollabError(400, "VALIDATION_ERROR", "manifest must be a JSON object.")
    if manifest.get("schemaVersion") != 1:
        raise CollabError(400, "VALIDATION_ERROR", "manifest.schemaVersion must be 1.")
    kind = manifest.get("kind")
    if kind != "minecraft.texture":
        raise CollabError(400, "VALIDATION_ERROR", "Only kind 'minecraft.texture' is supported in v1.")
    title = manifest.get("title")
    if not isinstance(title, str) or not (1 <= len(title.strip()) <= 120):
        raise CollabError(400, "VALIDATION_ERROR", "manifest.title must be 1..120 characters.")
    rl = validate_resource_location(manifest.get("resourceLocation"))
    size = manifest.get("size")
    if not isinstance(size, dict):
        raise CollabError(400, "VALIDATION_ERROR", "manifest.size must be an object.")
    width, height = size.get("width"), size.get("height")
    if not (isinstance(width, int) and not isinstance(width, bool) and 1 <= width <= 4096):
        raise CollabError(400, "VALIDATION_ERROR", "manifest.size.width invalid.")
    if not (isinstance(height, int) and not isinstance(height, bool) and 1 <= height <= 16384):
        raise CollabError(400, "VALIDATION_ERROR", "manifest.size.height invalid.")
    if width * height > MAX_PNG_PIXELS:
        raise CollabError(400, "VALIDATION_ERROR", "manifest.size exceeds 16 MP limit.")

    anim = manifest.get("animation")
    norm_anim = None
    if anim is not None:
        if not isinstance(anim, dict):
            raise CollabError(400, "VALIDATION_ERROR", "manifest.animation must be an object or null.")
        fw, fh, fc = anim.get("frameWidth"), anim.get("frameHeight"), anim.get("frameCount")
        if not all(isinstance(v, int) and not isinstance(v, bool) for v in (fw, fh, fc)):
            raise CollabError(400, "VALIDATION_ERROR", "manifest.animation fields must be integers.")
        if not (1 <= fw <= 2048 and 1 <= fh <= 2048 and 1 <= fc <= MAX_FRAMES):
            raise CollabError(400, "VALIDATION_ERROR", "manifest.animation dimensions out of range.")
        norm_anim = {"frameWidth": fw, "frameHeight": fh, "frameCount": fc}

    artifacts = manifest.get("artifacts")
    if not isinstance(artifacts, dict):
        raise CollabError(400, "VALIDATION_ERROR", "manifest.artifacts must be an object.")
    expected_formats = {
        "source": "pw-texture-source-v1",
        "texture": "png",
        "animationMeta": "mcmeta-json",
    }
    norm_artifacts: Dict[str, Dict[str, Any]] = {}
    for key in artifacts:
        if key not in expected_formats:
            raise CollabError(400, "VALIDATION_ERROR", f"Unsupported artifact kind in manifest: {key}")
    for req in ("source", "texture"):
        if req not in artifacts:
            raise CollabError(400, "VALIDATION_ERROR", f"manifest.artifacts.{req} is required.")
    for key, entry in artifacts.items():
        if not isinstance(entry, dict):
            raise CollabError(400, "VALIDATION_ERROR", f"manifest.artifacts.{key} must be an object.")
        if entry.get("format") != expected_formats[key]:
            raise CollabError(400, "VALIDATION_ERROR", f"manifest.artifacts.{key}.format must be {expected_formats[key]}.")
        sha = validate_sha256(entry.get("sha256"), f"manifest.artifacts.{key}.sha256")
        sz = entry.get("size")
        limit = MAX_MCMETA_BYTES if key == "animationMeta" else MAX_OBJECT_BYTES
        if not isinstance(sz, int) or isinstance(sz, bool) or sz < 1 or sz > limit:
            raise CollabError(400, "VALIDATION_ERROR", f"manifest.artifacts.{key}.size invalid.")
        norm_artifacts[key] = {"format": expected_formats[key], "sha256": sha, "size": sz}

    note = manifest.get("note")
    if note is not None:
        if not isinstance(note, str) or len(note) > 2000:
            raise CollabError(400, "VALIDATION_ERROR", "manifest.note must be a string up to 2000 chars.")

    out: Dict[str, Any] = {
        "schemaVersion": 1,
        "kind": kind,
        "title": title.strip(),
        "resourceLocation": rl,
        "size": {"width": width, "height": height},
        "animation": norm_anim,
        "artifacts": norm_artifacts,
    }
    if note is not None:
        out["note"] = note
    return out


def compute_request_digest(route: str, payload: Any) -> str:
    canonical = json.dumps({"route": route, "payload": payload}, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()
