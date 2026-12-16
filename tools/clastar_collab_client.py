#!/usr/bin/env python3
"""PC Agent read-only collaboration client and verified asset staging manager.

Works independently of the Clastar Studio browser tab (even when closed).
Supports:
- Strict `clastar://asset/{instanceId}/{workspaceId}/{cardId}/{revisionId}` parsing
- Per-instance HTTPS endpoint mapping + OS credential storage (Windows Credential Manager
  with restricted-file fallback)
- Zero-redirect authenticated HTTP requests with `instanceId` verification
- Strict `CLASTAR_COLLAB_STAGE_DIR` boundary validation (rejects relative paths, symlinks,
  Windows reparse points, filesystem roots, and real Minecraft mod resource directories)
- Atomic SHA-256 verified staging of PNG + optional `.png.mcmeta` + `receipt.json`
"""

import argparse
import ctypes
from ctypes import wintypes
from datetime import datetime, timezone
import hashlib
import json
import os
import pathlib
import stat
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Any, Dict, Optional, Tuple

STAGE_ROOT_ENV = "CLASTAR_COLLAB_STAGE_DIR"
CONFIG_PATH_ENV = "CLASTAR_COLLAB_CONFIG"
CRED_FALLBACK_ENV = "CLASTAR_COLLAB_CRED_FILE"
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
MAX_STAGE_BYTES = 32 * 1024 * 1024
FILE_ATTRIBUTE_REPARSE_POINT = 0x0400

_MOD_ROOT_MARKERS = (
    "pack.mcmeta",
    "fabric.mod.json",
    "quilt.mod.json",
    "mods.toml",
    "neoforge.mods.toml",
    "build.gradle",
    "build.gradle.kts",
    "settings.gradle",
    "settings.gradle.kts",
    "pom.xml",
)


class CollabClientError(Exception):
    def __init__(self, code: str, message: str, status: Optional[int] = None, details: Optional[Dict[str, Any]] = None):
        super().__init__(message)
        self.code = str(code)
        self.message = str(message)
        self.status = status
        self.details = dict(details or {})

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"ok": False, "code": self.code, "message": self.message}
        if self.status is not None:
            out["status"] = self.status
        if self.details:
            out["details"] = self.details
        return out


# ── AssetRef Parser ───────────────────────────────────────────────────────

def parse_asset_ref(asset_ref: Any) -> Dict[str, str]:
    if not isinstance(asset_ref, str) or not asset_ref.startswith("clastar://asset/"):
        raise CollabClientError(
            "INVALID_ASSET_REF",
            "assetRef must match clastar://asset/{instanceId}/{workspaceId}/{cardId}/{revisionId}.",
        )
    tail = asset_ref[len("clastar://asset/") :]
    parts = tail.split("/")
    if len(parts) != 4:
        raise CollabClientError(
            "INVALID_ASSET_REF",
            "assetRef must have exactly 4 UUID segments: instanceId/workspaceId/cardId/revisionId.",
        )
    names = ("instanceId", "workspaceId", "cardId", "revisionId")
    out: Dict[str, str] = {}
    for name, raw in zip(names, parts):
        try:
            out[name] = str(uuid.UUID(raw))
        except Exception:
            raise CollabClientError("INVALID_ASSET_REF", f"Invalid UUID in assetRef.{name}: {raw}")
    out["assetRef"] = f"clastar://asset/{out['instanceId']}/{out['workspaceId']}/{out['cardId']}/{out['revisionId']}"
    return out


# ── Instance Config & Credential Storage ──────────────────────────────────

def _default_config_path() -> pathlib.Path:
    override = os.environ.get(CONFIG_PATH_ENV, "").strip()
    if override:
        return pathlib.Path(override).expanduser().resolve()
    return (pathlib.Path.home() / ".clastar-studio" / "collab-instances.json").resolve()


def _fallback_cred_path() -> pathlib.Path:
    override = os.environ.get(CRED_FALLBACK_ENV, "").strip()
    if override:
        return pathlib.Path(override).expanduser().resolve()
    return (pathlib.Path.home() / ".clastar-studio" / "collab-credentials.json").resolve()


def _win_cred_target(instance_id: str) -> str:
    return f"ClastarStudioCollab:{instance_id}"


class _CREDENTIALW(ctypes.Structure):
    _fields_ = [
        ("Flags", wintypes.DWORD),
        ("Type", wintypes.DWORD),
        ("TargetName", wintypes.LPWSTR),
        ("Comment", wintypes.LPWSTR),
        ("LastWritten", wintypes.FILETIME),
        ("CredentialBlobSize", wintypes.DWORD),
        ("CredentialBlob", ctypes.POINTER(ctypes.c_char)),
        ("Persist", wintypes.DWORD),
        ("AttributeCount", wintypes.DWORD),
        ("Attributes", ctypes.c_void_p),
        ("TargetAlias", wintypes.LPWSTR),
        ("UserName", wintypes.LPWSTR),
    ]


def _use_windows_vault() -> bool:
    return os.name == "nt" and not os.environ.get(CRED_FALLBACK_ENV)


def store_token(instance_id: str, token: str) -> str:
    if _use_windows_vault():
        try:
            advapi = ctypes.windll.advapi32
            blob = token.encode("utf-16-le")
            cred = _CREDENTIALW()
            cred.Type = 1  # CRED_TYPE_GENERIC
            cred.TargetName = _win_cred_target(instance_id)
            cred.CredentialBlobSize = len(blob)
            cred.CredentialBlob = ctypes.cast(ctypes.create_string_buffer(blob, len(blob)), ctypes.POINTER(ctypes.c_char))
            cred.Persist = 2  # CRED_PERSIST_LOCAL_MACHINE / ENTERPRISE (2 = LOCAL_MACHINE)
            cred.UserName = "clastar-agent"
            if advapi.CredWriteW(ctypes.byref(cred), 0):
                return "windows-credential-manager"
        except Exception:
            pass
    path = _fallback_cred_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    data: Dict[str, str] = {}
    if path.is_file():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            data = {}
    data[instance_id] = token
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return "restricted-file"


def read_token(instance_id: str) -> Optional[str]:
    env_tok = os.environ.get("CLASTAR_COLLAB_TOKEN", "").strip()
    if env_tok:
        return env_tok
    if _use_windows_vault():
        try:
            advapi = ctypes.windll.advapi32
            pcred = ctypes.POINTER(_CREDENTIALW)()
            if advapi.CredReadW(_win_cred_target(instance_id), 1, 0, ctypes.byref(pcred)):
                try:
                    c = pcred.contents
                    raw = ctypes.string_at(c.CredentialBlob, c.CredentialBlobSize)
                    return raw.decode("utf-16-le")
                finally:
                    advapi.CredFree(pcred)
        except Exception:
            pass
    path = _fallback_cred_path()
    if path.is_file():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            tok = data.get(instance_id)
            if isinstance(tok, str) and tok.strip():
                return tok.strip()
        except Exception:
            pass
    return None


def delete_token(instance_id: str) -> None:
    if _use_windows_vault():
        try:
            ctypes.windll.advapi32.CredDeleteW(_win_cred_target(instance_id), 1, 0)
        except Exception:
            pass
    path = _fallback_cred_path()
    if path.is_file():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if instance_id in data:
                del data[instance_id]
                path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass


def load_instances_config() -> Dict[str, Any]:
    path = _default_config_path()
    if not path.is_file():
        return {"defaultInstanceId": None, "instances": {}}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("instances"), dict):
            return data
    except Exception:
        pass
    return {"defaultInstanceId": None, "instances": {}}


def save_instances_config(cfg: Dict[str, Any]) -> None:
    path = _default_config_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")


def validate_base_url(base_url: str, allow_insecure_loopback: bool = False) -> str:
    clean = (base_url or "").strip().rstrip("/")
    parsed = urllib.parse.urlsplit(clean)
    host = (parsed.hostname or "").lower()
    if not host or parsed.scheme not in ("https", "http"):
        raise CollabClientError("INVALID_INSTANCE_URL", "Instance baseUrl must be a valid HTTPS URL.")
    if parsed.scheme == "http":
        if not (allow_insecure_loopback and host in LOOPBACK_HOSTS):
            raise CollabClientError(
                "INSECURE_INSTANCE_URL",
                "Only HTTPS instance URLs are permitted (loopback HTTP requires explicit local-dev opt-in).",
            )
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise CollabClientError("INVALID_INSTANCE_URL", "Instance baseUrl must not include credentials, query, or fragment.")
    return clean


def configure_instance(
    instance_id: str,
    base_url: str,
    token: str,
    allow_insecure_loopback: bool = False,
    set_default: bool = True,
) -> Dict[str, Any]:
    try:
        norm_id = str(uuid.UUID(instance_id))
    except Exception:
        raise CollabClientError("INVALID_INSTANCE_ID", "instance_id must be a valid UUID.")
    norm_url = validate_base_url(base_url, allow_insecure_loopback=allow_insecure_loopback)
    if not token or not token.strip():
        raise CollabClientError("INVALID_TOKEN", "Agent token must not be empty.")
    backend = store_token(norm_id, token.strip())
    cfg = load_instances_config()
    cfg["instances"][norm_id] = {
        "baseUrl": norm_url,
        "allowInsecureLoopback": bool(allow_insecure_loopback),
        "updatedAt": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
    }
    if set_default or not cfg.get("defaultInstanceId"):
        cfg["defaultInstanceId"] = norm_id
    save_instances_config(cfg)
    return {"ok": True, "instanceId": norm_id, "baseUrl": norm_url, "credentialBackend": backend}


def _resolve_instance(instance_id: Optional[str] = None) -> Tuple[str, str, str]:
    cfg = load_instances_config()
    iid = instance_id or cfg.get("defaultInstanceId")
    if not iid:
        raise CollabClientError(
            "INSTANCE_NOT_CONFIGURED",
            "No collaboration instance is configured. Run `python tools/clastar_collab_client.py configure ...` first.",
        )
    entry = (cfg.get("instances") or {}).get(iid)
    if not isinstance(entry, dict) or not entry.get("baseUrl"):
        raise CollabClientError(
            "INSTANCE_NOT_CONFIGURED",
            f"Collaboration instance {iid} is not configured on this machine.",
            details={"instanceId": iid},
        )
    base_url = validate_base_url(entry["baseUrl"], allow_insecure_loopback=bool(entry.get("allowInsecureLoopback")))
    token = read_token(iid)
    if not token:
        raise CollabClientError(
            "CREDENTIALS_MISSING",
            f"No Agent token stored for instance {iid}.",
            details={"instanceId": iid},
        )
    return iid, base_url, token


# ── Strict No-Redirect HTTP Client ────────────────────────────────────────

class _RejectRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise CollabClientError(
            "REDIRECT_FORBIDDEN",
            f"Refusing HTTP redirect ({code}) on authenticated collaboration request.",
            status=code,
        )


def _http_request(
    base_url: str,
    path: str,
    *,
    token: Optional[str] = None,
    expect_json: bool = True,
    timeout: float = 20.0,
) -> Tuple[Any, Dict[str, str]]:
    url = base_url + "/api/collab/v1" + path
    headers = {"Accept": "application/json" if expect_json else "*/*"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    opener = urllib.request.build_opener(_RejectRedirects)
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read(MAX_STAGE_BYTES + 1)
            if len(raw) > MAX_STAGE_BYTES:
                raise CollabClientError("PAYLOAD_TOO_LARGE", "Downloaded artifact exceeds 32 MiB limit.")
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            if expect_json:
                return json.loads(raw.decode("utf-8")), resp_headers
            return raw, resp_headers
    except CollabClientError:
        raise
    except urllib.error.HTTPError as err:
        raw_err = err.read(65536)
        payload: Dict[str, Any] = {}
        try:
            payload = json.loads(raw_err.decode("utf-8"))
        except Exception:
            pass
        code = str(payload.get("code") or f"HTTP_{err.code}")
        msg = str(payload.get("message") or err.reason or f"HTTP {err.code}")
        raise CollabClientError(code, msg, status=err.code, details=payload.get("details") or {})
    except Exception as exc:
        raise CollabClientError("NETWORK_ERROR", f"Collaboration request failed: {exc}")


def _verify_instance_identity(expected_instance_id: str, base_url: str) -> None:
    info, _ = _http_request(base_url, "/instance", token=None, expect_json=True)
    actual = str(info.get("instanceId") or "")
    if actual != expected_instance_id:
        raise CollabClientError(
            "INSTANCE_ID_MISMATCH",
            "Remote server instanceId does not match the configured/referenced instanceId.",
            details={"expected": expected_instance_id, "actual": actual},
        )


# ── Strict Staging Directory Boundary Validation ──────────────────────────

def _is_link_or_reparse(st: os.stat_result) -> bool:
    if stat.S_ISLNK(st.st_mode):
        return True
    attrs = getattr(st, "st_file_attributes", 0)
    return bool(attrs & FILE_ATTRIBUTE_REPARSE_POINT)


def _assert_path_no_links(p: pathlib.Path, code: str) -> None:
    parts = p.parts
    if not parts:
        raise CollabClientError(code, "Empty staging root path.")
    cur = pathlib.Path(parts[0])
    for part in parts[1:]:
        cur = cur / part
        try:
            st = os.lstat(cur)
        except FileNotFoundError:
            raise CollabClientError(code, f"Staging directory does not exist: {cur}")
        except OSError as exc:
            raise CollabClientError(code, f"Cannot access staging path {cur}: {exc}")
        if _is_link_or_reparse(st):
            raise CollabClientError(code, f"Staging path must not traverse symlinks or Windows reparse points: {cur}")


def _looks_like_mod_resource_root(p: pathlib.Path) -> bool:
    # Check current directory and ancestors for mod project/resource signatures
    for cand in (p, *p.parents):
        low = cand.name.lower()
        if low in ("assets", "data") and cand == p:
            return True
        if low == "resources" and cand.parent.name.lower() == "main" and cand.parent.parent.name.lower() == "src":
            return True
    # Check direct markers inside p
    for marker in _MOD_ROOT_MARKERS:
        if (p / marker).exists():
            return True
    if (p / "assets").is_dir() or (p / "META-INF").is_dir() or (p / "src" / "main" / "resources").is_dir():
        return True
    return False


def resolve_stage_root() -> pathlib.Path:
    raw = os.environ.get(STAGE_ROOT_ENV, "").strip()
    if not raw:
        raise CollabClientError(
            "STAGE_ROOT_NOT_CONFIGURED",
            f"Set {STAGE_ROOT_ENV} to an existing dedicated staging directory before staging shared assets.",
        )
    p = pathlib.Path(raw)
    if not p.is_absolute():
        raise CollabClientError("STAGE_ROOT_INVALID", f"{STAGE_ROOT_ENV} must be an absolute path.")
    _assert_path_no_links(p, "STAGE_ROOT_INVALID")
    try:
        st = os.lstat(p)
    except OSError as exc:
        raise CollabClientError("STAGE_ROOT_INVALID", f"{STAGE_ROOT_ENV} is not accessible: {exc}")
    if _is_link_or_reparse(st) or not stat.S_ISDIR(st.st_mode):
        raise CollabClientError("STAGE_ROOT_INVALID", f"{STAGE_ROOT_ENV} must be a real, non-symlink directory.")
    resolved = p.resolve()
    if resolved == resolved.parent:
        raise CollabClientError("STAGE_ROOT_INVALID", f"{STAGE_ROOT_ENV} must not be a filesystem root.")
    if _looks_like_mod_resource_root(resolved):
        raise CollabClientError(
            "STAGE_ROOT_IS_MOD_RESOURCE_ROOT",
            f"{STAGE_ROOT_ENV} must be an isolated staging directory, not a real Minecraft mod/resource directory.",
        )
    return resolved


def _ensure_subdir_no_links(root: pathlib.Path, rel_parts: Tuple[str, ...]) -> pathlib.Path:
    cur = root
    for seg in rel_parts:
        cur = cur / seg
        if os.path.lexists(str(cur)):
            st = os.lstat(cur)
            if _is_link_or_reparse(st) or not stat.S_ISDIR(st.st_mode):
                raise CollabClientError("STAGE_PATH_UNSAFE", f"Staging path contains symlink/non-directory: {cur}")
        else:
            cur.mkdir(exist_ok=False)
    return cur


# ── Public MCP Tool Implementations ───────────────────────────────────────

def search_shared_assets(
    *,
    instance_id: Optional[str] = None,
    workspace_id: Optional[str] = None,
    query: Optional[str] = None,
    resource_location: Optional[str] = None,
    limit: int = 25,
    cursor: Optional[str] = None,
) -> Dict[str, Any]:
    iid, base_url, token = _resolve_instance(instance_id)
    _verify_instance_identity(iid, base_url)
    params: Dict[str, str] = {"limit": str(max(1, min(100, int(limit or 25))))}
    if workspace_id:
        params["workspaceId"] = str(uuid.UUID(workspace_id))
    if query:
        params["q"] = str(query)
    if resource_location:
        params["resourceLocation"] = str(resource_location)
    if cursor:
        params["cursor"] = str(cursor)
    qs = urllib.parse.urlencode(params)
    data, _ = _http_request(base_url, f"/agent/assets?{qs}", token=token, expect_json=True)
    return {
        "ok": True,
        "instanceId": iid,
        "assets": data.get("assets") or [],
        "nextCursor": data.get("nextCursor"),
        "total": data.get("total", len(data.get("assets") or [])),
    }


def get_shared_asset(asset_ref: str) -> Dict[str, Any]:
    parsed = parse_asset_ref(asset_ref)
    iid, base_url, token = _resolve_instance(parsed["instanceId"])
    _verify_instance_identity(iid, base_url)
    path = f"/agent/assets/{parsed['workspaceId']}/{parsed['cardId']}/{parsed['revisionId']}"
    data, _ = _http_request(base_url, path, token=token, expect_json=True)
    return {"ok": True, "asset": data["asset"]}


def _file_sha256(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _atomic_write_bytes(dest: pathlib.Path, data: bytes) -> None:
    fd, tmp_name = tempfile.mkstemp(prefix=".stage-", dir=str(dest.parent))
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        os.replace(tmp_name, dest)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def stage_shared_asset(asset_ref: str) -> Dict[str, Any]:
    parsed = parse_asset_ref(asset_ref)
    stage_root = resolve_stage_root()
    iid, base_url, token = _resolve_instance(parsed["instanceId"])
    _verify_instance_identity(iid, base_url)

    meta_path = f"/agent/assets/{parsed['workspaceId']}/{parsed['cardId']}/{parsed['revisionId']}"
    data, _ = _http_request(base_url, meta_path, token=token, expect_json=True)
    asset = data["asset"]
    artifacts = asset.get("artifacts") or {}
    if "texture" not in artifacts:
        raise CollabClientError("INVALID_MANIFEST", "Published asset manifest is missing texture artifact.")

    rel_dir_parts = ("staged", parsed["workspaceId"], parsed["cardId"], parsed["revisionId"])
    target_dir = _ensure_subdir_no_links(stage_root, rel_dir_parts)
    rel_dir_posix = "/".join(rel_dir_parts)
    receipt_path = target_dir / "receipt.json"
    error_path = target_dir / "stage_error.json"

    expected_files: Dict[str, Tuple[str, str]] = {
        "texture": ("texture.png", artifacts["texture"]["sha256"]),
    }
    if "animationMeta" in artifacts:
        expected_files["animationMeta"] = ("texture.png.mcmeta", artifacts["animationMeta"]["sha256"])

    # Reuse existing receipt ONLY after verifying every on-disk file SHA-256 matches manifest
    if receipt_path.is_file() and not _is_link_or_reparse(os.lstat(receipt_path)):
        try:
            existing = json.loads(receipt_path.read_text(encoding="utf-8"))
            if existing.get("assetRef") == parsed["assetRef"]:
                all_valid = True
                for kind, (fname, want_sha) in expected_files.items():
                    fp = target_dir / fname
                    if not fp.is_file() or _is_link_or_reparse(os.lstat(fp)) or _file_sha256(fp) != want_sha:
                        all_valid = False
                        break
                if all_valid:
                    return {
                        "ok": True,
                        "reused": True,
                        "receiptPath": f"{rel_dir_posix}/receipt.json",
                        "receipt": existing,
                    }
        except Exception:
            pass

    # Download all artifacts into temp files and verify SHA-256 before committing receipt
    downloaded: Dict[str, Tuple[str, bytes, str]] = {}
    try:
        for kind, (fname, want_sha) in expected_files.items():
            art_bytes, _ = _http_request(base_url, f"{meta_path}/artifacts/{kind}", token=token, expect_json=False)
            got_sha = hashlib.sha256(art_bytes).hexdigest()
            if got_sha != want_sha:
                raise CollabClientError(
                    "ARTIFACT_DIGEST_MISMATCH",
                    f"Downloaded {kind} SHA-256 does not match published manifest.",
                    details={"kind": kind, "expected": want_sha, "actual": got_sha},
                )
            downloaded[kind] = (fname, art_bytes, got_sha)

        staged_files: Dict[str, Dict[str, Any]] = {}
        for kind, (fname, art_bytes, got_sha) in downloaded.items():
            dest = target_dir / fname
            if os.path.lexists(str(dest)) and _is_link_or_reparse(os.lstat(dest)):
                raise CollabClientError("STAGE_PATH_UNSAFE", f"Refusing to overwrite symlink at {dest}")
            _atomic_write_bytes(dest, art_bytes)
            staged_files[kind] = {
                "relativePath": f"{rel_dir_posix}/{fname}",
                "sha256": got_sha,
                "size": len(art_bytes),
            }

        receipt = {
            "schemaVersion": 1,
            "assetRef": parsed["assetRef"],
            "instanceId": parsed["instanceId"],
            "workspaceId": parsed["workspaceId"],
            "cardId": parsed["cardId"],
            "revisionId": parsed["revisionId"],
            "title": asset.get("title"),
            "resourceLocation": asset.get("resourceLocation"),
            "suggestedPaths": asset.get("suggestedPaths"),
            "size": asset.get("size"),
            "animation": asset.get("animation"),
            "publishedAt": asset.get("publishedAt"),
            "stagedAt": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
            "files": staged_files,
        }
        _atomic_write_bytes(receipt_path, (json.dumps(receipt, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
        if error_path.exists():
            try:
                error_path.unlink()
            except OSError:
                pass
        return {
            "ok": True,
            "reused": False,
            "receiptPath": f"{rel_dir_posix}/receipt.json",
            "receipt": receipt,
        }
    except CollabClientError as exc:
        diag = {
            "assetRef": parsed["assetRef"],
            "failedAt": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
            "error": exc.to_dict(),
        }
        try:
            _atomic_write_bytes(error_path, (json.dumps(diag, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
        except Exception:
            pass
        raise


# ── CLI for Local Instance & Credential Configuration ─────────────────────

def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Configure ClastarStudio Collaboration Agent credentials")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_cfg = sub.add_parser("configure", help="Register a collaboration instance and store its Agent token")
    p_cfg.add_argument("--instance-id", required=True, help="Collaboration server instance UUID")
    p_cfg.add_argument("--base-url", required=True, help="HTTPS base URL of the collaboration site")
    p_cfg.add_argument("--token", required=True, help="One-time Agent Bearer token")
    p_cfg.add_argument("--allow-insecure-loopback", action="store_true", help="Allow http://127.0.0.1 for local dev")

    sub.add_parser("list", help="List configured collaboration instances (tokens are never printed)")

    p_rm = sub.add_parser("remove", help="Remove a configured collaboration instance and its stored token")
    p_rm.add_argument("--instance-id", required=True)

    args = parser.parse_args(argv)
    try:
        if args.cmd == "configure":
            res = configure_instance(
                args.instance_id,
                args.base_url,
                args.token,
                allow_insecure_loopback=args.allow_insecure_loopback,
            )
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0
        if args.cmd == "list":
            cfg = load_instances_config()
            print(json.dumps(cfg, ensure_ascii=False, indent=2))
            return 0
        if args.cmd == "remove":
            cfg = load_instances_config()
            cfg.get("instances", {}).pop(args.instance_id, None)
            if cfg.get("defaultInstanceId") == args.instance_id:
                cfg["defaultInstanceId"] = next(iter(cfg.get("instances", {})), None)
            save_instances_config(cfg)
            delete_token(args.instance_id)
            print(json.dumps({"ok": True, "removed": args.instance_id}, ensure_ascii=False))
            return 0
    except CollabClientError as exc:
        print(json.dumps(exc.to_dict(), ensure_ascii=False, indent=2), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
