"""Core transactional business logic for ClastarStudio Collaboration Service."""

from datetime import datetime, timedelta, timezone
import json
import queue
import secrets
import sqlite3
import threading
import uuid
from typing import Any, Dict, Iterator, List, Optional, Tuple

from .auth import AuthManager, generate_token, hash_secret
from .db import Database, Tx, parse_iso, utcnow_iso
from .errors import CollabError
from .storage import BlobStore
from .validators import (
    ARTIFACT_KINDS,
    DELIVERY_ARTIFACT_KINDS,
    MAX_MCMETA_BYTES,
    MAX_OBJECT_BYTES,
    MAX_PNG_PIXELS,
    VALID_ROLES,
    compute_request_digest,
    normalize_and_validate_manifest,
    suggested_resource_paths,
    validate_mcmeta_bytes,
    validate_resource_location,
    validate_sha256,
    validate_upload_content,
    validate_uuid,
)

UPLOAD_LEASE_HOURS = 24
DEFAULT_AGENT_GRANT_DAYS = 30
ARTIFACT_CONTENT_TYPES = {
    "source": "application/json; charset=utf-8",
    "texture": "image/png",
    "animationMeta": "application/json; charset=utf-8",
}
WRITE_ROLES = {"owner", "reviewer", "editor"}
REVIEW_ROLES = {"owner", "reviewer"}


class WorkspaceWakeupHub:
    """In-process lightweight SSE wakeup broadcaster (clients still pull authoritative state via events cursor)."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._subs: Dict[str, List[queue.Queue]] = {}

    def subscribe(self, workspace_id: str) -> queue.Queue:
        q: queue.Queue = queue.Queue(maxsize=64)
        with self._lock:
            self._subs.setdefault(workspace_id, []).append(q)
        return q

    def unsubscribe(self, workspace_id: str, q: queue.Queue) -> None:
        with self._lock:
            lst = self._subs.get(workspace_id)
            if lst and q in lst:
                lst.remove(q)
                if not lst:
                    self._subs.pop(workspace_id, None)

    def notify(self, workspace_id: str, seq: int, event_type: str) -> None:
        with self._lock:
            targets = list(self._subs.get(workspace_id, ()))
        payload = {"seq": seq, "type": event_type}
        for q in targets:
            try:
                q.put_nowait(payload)
            except queue.Full:
                pass


class CollabService:
    def __init__(self, db: Database, store: BlobStore, auth: AuthManager):
        self.db = db
        self.store = store
        self.auth = auth
        self.wakeup_hub = WorkspaceWakeupHub()

    def get_instance_info(self) -> Dict[str, Any]:
        return {
            "instanceId": self.db.get_instance_id(),
            "apiVersion": "1",
            "authModes": self.auth.auth_modes(),
            "limits": {
                "maxObjectBytes": MAX_OBJECT_BYTES,
                "maxMcmetaBytes": MAX_MCMETA_BYTES,
                "maxPngPixels": MAX_PNG_PIXELS,
                "uploadLeaseHours": UPLOAD_LEASE_HOURS,
            },
        }

    # ── Internal Helpers ──────────────────────────────────────────────────

    def _require_member(self, tx: Tx, workspace_id: str, user_id: str) -> Dict[str, Any]:
        row = tx.fetchone(
            "SELECT * FROM memberships WHERE workspace_id = ? AND user_id = ?",
            (workspace_id, user_id),
        )
        if row is None:
            raise CollabError(404, "NOT_FOUND", "Workspace not found.")
        return row

    def _require_role(self, tx: Tx, workspace_id: str, user_id: str, roles: set[str]) -> Dict[str, Any]:
        member = self._require_member(tx, workspace_id, user_id)
        if member["role"] not in roles:
            raise CollabError(403, "FORBIDDEN", "Insufficient workspace permissions for this operation.")
        return member

    def _emit_event(self, tx: Tx, workspace_id: str, event_type: str, actor_id: str, payload: Dict[str, Any]) -> int:
        ws = tx.fetchone("SELECT next_seq FROM workspaces WHERE id = ?", (workspace_id,))
        if ws is None:
            raise CollabError(404, "NOT_FOUND", "Workspace not found.")
        next_seq = int(ws["next_seq"]) + 1
        tx.execute("UPDATE workspaces SET next_seq = ? WHERE id = ?", (next_seq, workspace_id))
        tx.execute(
            "INSERT INTO workspace_events (workspace_id, seq, type, actor_id, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            (workspace_id, next_seq, event_type, actor_id, json.dumps(payload, ensure_ascii=False), utcnow_iso()),
        )
        self.wakeup_hub.notify(workspace_id, next_seq, event_type)
        return next_seq

    def _check_receipt(
        self,
        tx: Tx,
        workspace_id: str,
        actor_id: str,
        idempotency_key: Optional[str],
        request_digest: str,
    ) -> Optional[Tuple[int, Dict[str, Any]]]:
        if not idempotency_key:
            return None
        row = tx.fetchone(
            "SELECT request_digest, status_code, response_body FROM mutation_receipts WHERE workspace_id = ? AND actor_id = ? AND idempotency_key = ?",
            (workspace_id, actor_id, idempotency_key),
        )
        if row is None:
            return None
        if row["request_digest"] != request_digest:
            raise CollabError(
                409,
                "IDEMPOTENCY_KEY_REUSED",
                "Idempotency-Key was already used with different request parameters.",
                {"idempotencyKey": idempotency_key},
            )
        body = row["response_body"]
        if isinstance(body, str):
            body = json.loads(body)
        return int(row["status_code"]), body

    def _save_receipt(
        self,
        tx: Tx,
        workspace_id: str,
        actor_id: str,
        idempotency_key: Optional[str],
        request_digest: str,
        status_code: int,
        response_body: Dict[str, Any],
    ) -> None:
        if not idempotency_key:
            return
        tx.execute(
            "INSERT INTO mutation_receipts (workspace_id, actor_id, idempotency_key, request_digest, status_code, response_body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (
                workspace_id,
                actor_id,
                idempotency_key,
                request_digest,
                int(status_code),
                json.dumps(response_body, ensure_ascii=False),
                utcnow_iso(),
            ),
        )

    def _asset_ref(self, workspace_id: str, card_id: str, revision_id: str) -> str:
        return f"clastar://asset/{self.db.get_instance_id()}/{workspace_id}/{card_id}/{revision_id}"

    @staticmethod
    def _parse_json(raw: Any) -> Any:
        if isinstance(raw, str):
            return json.loads(raw)
        return raw

    # ── Workspaces, Invitations, Members ──────────────────────────────────

    def list_workspaces(self, user: Dict[str, Any]) -> Dict[str, Any]:
        with self.db.transaction(write=False) as tx:
            rows = tx.fetchall(
                """
                SELECT w.id, w.name, w.created_at, m.role, m.allow_source_download
                FROM memberships m
                JOIN workspaces w ON w.id = m.workspace_id
                WHERE m.user_id = ?
                ORDER BY w.created_at ASC
                """,
                (user["id"],),
            )
        return {
            "workspaces": [
                {
                    "id": r["id"],
                    "name": r["name"],
                    "role": r["role"],
                    "allowSourceDownload": bool(r["allow_source_download"]),
                    "createdAt": r["created_at"],
                }
                for r in rows
            ]
        }

    def create_workspace(self, user: Dict[str, Any], name: str) -> Dict[str, Any]:
        clean = (name or "").strip()
        if not (1 <= len(clean) <= 80):
            raise CollabError(400, "VALIDATION_ERROR", "Workspace name must be 1..80 characters.")
        ws_id = str(uuid.uuid4())
        now = utcnow_iso()
        with self.db.transaction(write=True) as tx:
            tx.execute(
                "INSERT INTO workspaces (id, name, created_by, min_retained_seq, next_seq, created_at) VALUES (?, ?, ?, 0, 0, ?)",
                (ws_id, clean, user["id"], now),
            )
            tx.execute(
                "INSERT INTO memberships (workspace_id, user_id, role, allow_source_download, joined_at) VALUES (?, ?, 'owner', 1, ?)",
                (ws_id, user["id"], now),
            )
            self._emit_event(tx, ws_id, "member.joined", user["id"], {"userId": user["id"], "role": "owner"})
        return {
            "workspace": {
                "id": ws_id,
                "name": clean,
                "role": "owner",
                "allowSourceDownload": True,
                "createdAt": now,
            }
        }

    def create_invitation(
        self,
        user: Dict[str, Any],
        workspace_id: str,
        email: str,
        role: str,
        allow_source_download: bool = False,
        expires_in_hours: int = 168,
    ) -> Dict[str, Any]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        norm_email = (email or "").strip().lower()
        if not norm_email or "@" not in norm_email:
            raise CollabError(400, "VALIDATION_ERROR", "Valid invited email is required.")
        if role not in VALID_ROLES:
            raise CollabError(400, "VALIDATION_ERROR", f"Invalid role: {role}")
        hours = max(1, min(720, int(expires_in_hours or 168)))
        inv_id = str(uuid.uuid4())
        now = utcnow_iso()
        expires = (datetime.now(timezone.utc) + timedelta(hours=hours)).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        with self.db.transaction(write=True) as tx:
            if tx.lock_workspace(ws_id) is None:
                raise CollabError(404, "NOT_FOUND", "Workspace not found.")
            self._require_role(tx, ws_id, user["id"], {"owner"})
            tx.execute(
                """
                INSERT INTO invitations
                (id, workspace_id, invited_email, role, allow_source_download, invited_by, expires_at, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (inv_id, ws_id, norm_email, role, 1 if allow_source_download else 0, user["id"], expires, now),
            )
        return {
            "invitation": {
                "id": inv_id,
                "workspaceId": ws_id,
                "email": norm_email,
                "role": role,
                "allowSourceDownload": bool(allow_source_download),
                "expiresAt": expires,
                "createdAt": now,
            }
        }

    def accept_invitation(self, user: Dict[str, Any], invite_id: str) -> Dict[str, Any]:
        inv_id = validate_uuid(invite_id, "inviteId")
        now = utcnow_iso()
        now_dt = datetime.now(timezone.utc)
        with self.db.transaction(write=True) as tx:
            inv = tx.fetchone("SELECT * FROM invitations WHERE id = ?", (inv_id,))
            if inv is None or inv["revoked_at"] or inv["accepted_at"]:
                raise CollabError(404, "NOT_FOUND", "Invitation not found or no longer active.")
            exp = parse_iso(inv["expires_at"])
            if exp and exp <= now_dt:
                raise CollabError(404, "NOT_FOUND", "Invitation has expired.")
            if not user.get("emailVerified") or not user.get("email") or user["email"].lower() != inv["invited_email"].lower():
                raise CollabError(404, "NOT_FOUND", "Invitation not found.")
            ws_id = inv["workspace_id"]
            tx.lock_workspace(ws_id)
            existing = tx.fetchone("SELECT * FROM memberships WHERE workspace_id = ? AND user_id = ?", (ws_id, user["id"]))
            if existing is None:
                tx.execute(
                    "INSERT INTO memberships (workspace_id, user_id, role, allow_source_download, joined_at) VALUES (?, ?, ?, ?, ?)",
                    (ws_id, user["id"], inv["role"], inv["allow_source_download"], now),
                )
            else:
                tx.execute(
                    "UPDATE memberships SET role = ?, allow_source_download = ? WHERE workspace_id = ? AND user_id = ?",
                    (inv["role"], inv["allow_source_download"], ws_id, user["id"]),
                )
            tx.execute(
                "UPDATE invitations SET accepted_by = ?, accepted_at = ? WHERE id = ?",
                (user["id"], now, inv_id),
            )
            self._emit_event(tx, ws_id, "member.joined", user["id"], {"userId": user["id"], "role": inv["role"]})
        return {
            "membership": {
                "workspaceId": ws_id,
                "userId": user["id"],
                "role": inv["role"],
                "allowSourceDownload": bool(inv["allow_source_download"]),
                "joinedAt": now,
            }
        }

    def update_member(
        self,
        user: Dict[str, Any],
        workspace_id: str,
        target_user_id: str,
        role: Optional[str] = None,
        allow_source_download: Optional[bool] = None,
    ) -> Dict[str, Any]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        uid = validate_uuid(target_user_id, "userId")
        if role is not None and role not in VALID_ROLES:
            raise CollabError(400, "VALIDATION_ERROR", f"Invalid role: {role}")
        with self.db.transaction(write=True) as tx:
            if tx.lock_workspace(ws_id) is None:
                raise CollabError(404, "NOT_FOUND", "Workspace not found.")
            self._require_role(tx, ws_id, user["id"], {"owner"})
            target = tx.fetchone("SELECT * FROM memberships WHERE workspace_id = ? AND user_id = ?", (ws_id, uid))
            if target is None:
                raise CollabError(404, "NOT_FOUND", "Member not found.")
            new_role = role if role is not None else target["role"]
            new_allow = (1 if allow_source_download else 0) if allow_source_download is not None else target["allow_source_download"]
            if target["role"] == "owner" and new_role != "owner":
                owners = tx.fetchall("SELECT user_id FROM memberships WHERE workspace_id = ? AND role = 'owner'", (ws_id,))
                if len(owners) <= 1:
                    raise CollabError(409, "LAST_OWNER_PROTECTED", "Workspace must retain at least one owner.")
            tx.execute(
                "UPDATE memberships SET role = ?, allow_source_download = ? WHERE workspace_id = ? AND user_id = ?",
                (new_role, new_allow, ws_id, uid),
            )
            self._emit_event(
                tx,
                ws_id,
                "member.updated",
                user["id"],
                {"userId": uid, "role": new_role, "allowSourceDownload": bool(new_allow)},
            )
        return {
            "membership": {
                "workspaceId": ws_id,
                "userId": uid,
                "role": new_role,
                "allowSourceDownload": bool(new_allow),
            }
        }

    def remove_member(self, user: Dict[str, Any], workspace_id: str, target_user_id: str) -> Dict[str, Any]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        uid = validate_uuid(target_user_id, "userId")
        with self.db.transaction(write=True) as tx:
            if tx.lock_workspace(ws_id) is None:
                raise CollabError(404, "NOT_FOUND", "Workspace not found.")
            self._require_role(tx, ws_id, user["id"], {"owner"})
            target = tx.fetchone("SELECT * FROM memberships WHERE workspace_id = ? AND user_id = ?", (ws_id, uid))
            if target is None:
                raise CollabError(404, "NOT_FOUND", "Member not found.")
            if target["role"] == "owner":
                owners = tx.fetchall("SELECT user_id FROM memberships WHERE workspace_id = ? AND role = 'owner'", (ws_id,))
                if len(owners) <= 1:
                    raise CollabError(409, "LAST_OWNER_PROTECTED", "Workspace must retain at least one owner.")
            tx.execute("DELETE FROM memberships WHERE workspace_id = ? AND user_id = ?", (ws_id, uid))
            self._emit_event(tx, ws_id, "member.removed", user["id"], {"userId": uid})
        return {"removed": True, "workspaceId": ws_id, "userId": uid}

    # ── Snapshot & Events ─────────────────────────────────────────────────

    def get_workspace_snapshot(self, user: Dict[str, Any], workspace_id: str) -> Dict[str, Any]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        with self.db.transaction(write=False) as tx:
            ws = tx.fetchone("SELECT * FROM workspaces WHERE id = ?", (ws_id,))
            if ws is None:
                raise CollabError(404, "NOT_FOUND", "Workspace not found.")
            member = self._require_member(tx, ws_id, user["id"])
            members = tx.fetchall(
                """
                SELECT m.user_id, m.role, m.allow_source_download, m.joined_at, u.display_name, u.email
                FROM memberships m
                JOIN users u ON u.id = m.user_id
                WHERE m.workspace_id = ?
                ORDER BY m.joined_at ASC
                """,
                (ws_id,),
            )
            cards_rows = tx.fetchall(
                """
                SELECT c.*, rev.manifest AS head_manifest, rev.created_at AS head_created_at,
                       r.status AS head_review_status, r.note AS head_review_note,
                       r.assignee_id AS head_assignee_id, au.display_name AS head_assignee_name,
                       (SELECT COUNT(*) FROM conflict_branches cb
                        WHERE cb.workspace_id = c.workspace_id AND cb.card_id = c.id AND cb.status = 'open') AS open_conflict_count
                FROM cards c
                LEFT JOIN revisions rev
                  ON rev.workspace_id = c.workspace_id AND rev.card_id = c.id AND rev.id = c.head_revision_id
                LEFT JOIN reviews r
                  ON r.workspace_id = c.workspace_id AND r.card_id = c.id AND r.revision_id = c.head_revision_id
                LEFT JOIN users au ON au.id = r.assignee_id
                WHERE c.workspace_id = ? AND c.archived_at IS NULL
                ORDER BY c.updated_at DESC
                """,
                (ws_id,),
            )
            cards = []
            for row in cards_rows:
                manifest = self._parse_json(row["head_manifest"]) if row["head_manifest"] else None
                cards.append(
                    {
                        "id": row["id"],
                        "workspaceId": row["workspace_id"],
                        "kind": row["kind"],
                        "title": row["title"],
                        "resourceLocation": (manifest or {}).get("resourceLocation"),
                        "size": (manifest or {}).get("size"),
                        "animation": (manifest or {}).get("animation"),
                        "headRevisionId": row["head_revision_id"],
                        "releasedRevisionId": row["released_revision_id"],
                        "releasedResourceLocation": row["released_resource_location"],
                        "releasedAssetRef": self._asset_ref(ws_id, row["id"], row["released_revision_id"]) if row["released_revision_id"] else None,
                        "headReviewStatus": row["head_review_status"],
                        "headReviewNote": row["head_review_note"],
                        "headAssigneeId": row["head_assignee_id"],
                        "headAssigneeName": row["head_assignee_name"],
                        "openConflictCount": int(row["open_conflict_count"] or 0),
                        "archivedAt": row["archived_at"],
                        "createdAt": row["created_at"],
                        "updatedAt": row["updated_at"],
                    }
                )
            return {
                "instanceId": self.db.get_instance_id(),
                "workspace": {
                    "id": ws["id"],
                    "name": ws["name"],
                    "role": member["role"],
                    "allowSourceDownload": bool(member["allow_source_download"]),
                    "createdAt": ws["created_at"],
                },
                "cursor": int(ws["next_seq"]),
                "members": [
                    {
                        "userId": m["user_id"],
                        "displayName": m["display_name"],
                        "email": m["email"],
                        "role": m["role"],
                        "allowSourceDownload": bool(m["allow_source_download"]),
                        "joinedAt": m["joined_at"],
                    }
                    for m in members
                ],
                "cards": cards,
            }

    def get_workspace_events(self, user: Dict[str, Any], workspace_id: str, after: int = 0, limit: int = 100) -> Dict[str, Any]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        after_seq = max(0, int(after))
        lim = max(1, min(500, int(limit or 100)))
        with self.db.transaction(write=False) as tx:
            ws = tx.fetchone("SELECT id, min_retained_seq, next_seq FROM workspaces WHERE id = ?", (ws_id,))
            if ws is None:
                raise CollabError(404, "NOT_FOUND", "Workspace not found.")
            self._require_member(tx, ws_id, user["id"])
            min_retained = int(ws["min_retained_seq"])
            if after_seq < min_retained:
                raise CollabError(
                    410,
                    "CURSOR_EXPIRED",
                    "Requested event cursor has been compacted; re-fetch workspace snapshot.",
                    {"minRetainedSeq": min_retained, "currentCursor": int(ws["next_seq"])},
                )
            rows = tx.fetchall(
                """
                SELECT seq, workspace_id, type, actor_id, payload, created_at
                FROM workspace_events
                WHERE workspace_id = ? AND seq > ?
                ORDER BY seq ASC
                LIMIT ?
                """,
                (ws_id, after_seq, lim + 1),
            )
            has_more = len(rows) > lim
            items = rows[:lim]
            next_cursor = int(items[-1]["seq"]) if items else after_seq
            return {
                "events": [
                    {
                        "seq": int(r["seq"]),
                        "workspaceId": r["workspace_id"],
                        "type": r["type"],
                        "actorId": r["actor_id"],
                        "payload": self._parse_json(r["payload"]),
                        "createdAt": r["created_at"],
                    }
                    for r in items
                ],
                "nextCursor": next_cursor,
                "hasMore": has_more,
            }

    def compact_events(self, workspace_id: str, keep_after_seq: int) -> None:
        """Advance min_retained_seq for testing/maintenance event log retention."""
        ws_id = validate_uuid(workspace_id, "workspaceId")
        with self.db.transaction(write=True) as tx:
            tx.lock_workspace(ws_id)
            tx.execute("DELETE FROM workspace_events WHERE workspace_id = ? AND seq <= ?", (ws_id, int(keep_after_seq)))
            tx.execute("UPDATE workspaces SET min_retained_seq = ? WHERE id = ?", (int(keep_after_seq), ws_id))

    # ── Uploads & Binary Validation ───────────────────────────────────────

    def create_upload(
        self,
        user: Dict[str, Any],
        workspace_id: str,
        kind: str,
        sha256: str,
        size: int,
    ) -> Dict[str, Any]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        if kind not in ARTIFACT_KINDS:
            raise CollabError(400, "VALIDATION_ERROR", f"Invalid artifact kind: {kind}")
        sha = validate_sha256(sha256)
        limit = MAX_MCMETA_BYTES if kind == "animationMeta" else MAX_OBJECT_BYTES
        if not isinstance(size, int) or isinstance(size, bool) or size < 1:
            raise CollabError(400, "VALIDATION_ERROR", "Upload size must be a positive integer.")
        if size > limit:
            raise CollabError(413, "PAYLOAD_TOO_LARGE", f"Upload size exceeds limit ({limit} bytes).")

        upload_id = str(uuid.uuid4())
        now = utcnow_iso()
        expires = (datetime.now(timezone.utc) + timedelta(hours=UPLOAD_LEASE_HOURS)).replace(microsecond=0).isoformat().replace("+00:00", "Z")

        with self.db.transaction(write=True) as tx:
            if tx.lock_workspace(ws_id) is None:
                raise CollabError(404, "NOT_FOUND", "Workspace not found.")
            self._require_role(tx, ws_id, user["id"], WRITE_ROLES)

            existing_blob = tx.fetchone(
                "SELECT * FROM blobs WHERE workspace_id = ? AND sha256 = ?",
                (ws_id, sha),
            )
            reused = False
            status = "pending"
            validation_meta_json = None
            validated_at = None
            if existing_blob and int(existing_blob["size_bytes"]) == size and self.store.exists(existing_blob["storage_key"]):
                raw = self.store.read_bytes(existing_blob["storage_key"])
                meta = validate_upload_content(kind, raw, sha, size)
                validation_meta_json = json.dumps(meta, ensure_ascii=False)
                tx.execute(
                    "UPDATE blobs SET quarantined_at = NULL WHERE workspace_id = ? AND sha256 = ?",
                    (ws_id, sha),
                )
                status = "validated"
                validated_at = now
                reused = True

            tx.execute(
                """
                INSERT INTO uploads
                (id, workspace_id, uploader_id, kind, sha256, size_bytes, status, validation_meta, expires_at, validated_at, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (upload_id, ws_id, user["id"], kind, sha, size, status, validation_meta_json, expires, validated_at, now),
            )
        return {
            "upload": {
                "id": upload_id,
                "workspaceId": ws_id,
                "kind": kind,
                "sha256": sha,
                "size": size,
                "status": status,
                "reused": reused,
                "expiresAt": expires,
            }
        }

    def put_upload_content(self, user: Dict[str, Any], workspace_id: str, upload_id: str, data: bytes) -> Dict[str, Any]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        up_id = validate_uuid(upload_id, "uploadId")
        now = utcnow_iso()
        now_dt = datetime.now(timezone.utc)

        with self.db.transaction(write=False) as tx:
            self._require_role(tx, ws_id, user["id"], WRITE_ROLES)
            up = tx.fetchone("SELECT * FROM uploads WHERE id = ? AND workspace_id = ?", (up_id, ws_id))
            if up is None or up["uploader_id"] != user["id"]:
                raise CollabError(404, "NOT_FOUND", "Upload lease not found.")
            exp = parse_iso(up["expires_at"])
            if exp and exp <= now_dt:
                raise CollabError(410, "UPLOAD_EXPIRED", "Upload lease has expired; request a new upload lease.")
            kind = up["kind"]
            expected_sha = up["sha256"]
            expected_size = int(up["size_bytes"])

        # Validate bytes outside lock, then persist atomically inside workspace lock
        meta = validate_upload_content(kind, data, expected_sha, expected_size)
        content_type = ARTIFACT_CONTENT_TYPES[kind]
        storage_key = self.store.put_bytes(ws_id, expected_sha, data, content_type)

        with self.db.transaction(write=True) as tx:
            tx.lock_workspace(ws_id)
            self._require_role(tx, ws_id, user["id"], WRITE_ROLES)
            up = tx.fetchone("SELECT * FROM uploads WHERE id = ? AND workspace_id = ?", (up_id, ws_id))
            if up is None or up["uploader_id"] != user["id"]:
                raise CollabError(404, "NOT_FOUND", "Upload lease not found.")
            exp = parse_iso(up["expires_at"])
            if exp and exp <= datetime.now(timezone.utc):
                raise CollabError(410, "UPLOAD_EXPIRED", "Upload lease has expired; request a new upload lease.")

            existing_blob = tx.fetchone("SELECT * FROM blobs WHERE workspace_id = ? AND sha256 = ?", (ws_id, expected_sha))
            if existing_blob is None:
                tx.execute(
                    "INSERT INTO blobs (workspace_id, sha256, size_bytes, content_type, storage_key, quarantined_at, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)",
                    (ws_id, expected_sha, expected_size, content_type, storage_key, now),
                )
            else:
                tx.execute(
                    "UPDATE blobs SET quarantined_at = NULL WHERE workspace_id = ? AND sha256 = ?",
                    (ws_id, expected_sha),
                )
            tx.execute(
                "UPDATE uploads SET status = 'validated', validation_meta = ?, validated_at = ? WHERE id = ?",
                (json.dumps(meta, ensure_ascii=False), now, up_id),
            )
        return {
            "upload": {
                "id": up_id,
                "workspaceId": ws_id,
                "kind": kind,
                "sha256": expected_sha,
                "size": expected_size,
                "status": "validated",
                "validation": meta,
            }
        }

    def expire_upload_for_test(self, upload_id: str) -> None:
        past = (datetime.now(timezone.utc) - timedelta(hours=1)).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        with self.db.transaction(write=True) as tx:
            tx.execute("UPDATE uploads SET expires_at = ? WHERE id = ?", (past, upload_id))

    # ── Cards & Revisions ─────────────────────────────────────────────────

    def create_card(
        self,
        user: Dict[str, Any],
        workspace_id: str,
        title: str,
        kind: str = "minecraft.texture",
        idempotency_key: Optional[str] = None,
    ) -> Tuple[int, Dict[str, Any]]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        clean_title = (title or "").strip()
        if not (1 <= len(clean_title) <= 120):
            raise CollabError(400, "VALIDATION_ERROR", "Card title must be 1..120 characters.")
        if kind != "minecraft.texture":
            raise CollabError(400, "VALIDATION_ERROR", "Only card kind 'minecraft.texture' is supported.")
        digest = compute_request_digest(f"POST /workspaces/{ws_id}/cards", {"title": clean_title, "kind": kind})

        with self.db.transaction(write=True) as tx:
            if tx.lock_workspace(ws_id) is None:
                raise CollabError(404, "NOT_FOUND", "Workspace not found.")
            self._require_role(tx, ws_id, user["id"], WRITE_ROLES)
            cached = self._check_receipt(tx, ws_id, user["id"], idempotency_key, digest)
            if cached is not None:
                return cached
            card_id = str(uuid.uuid4())
            now = utcnow_iso()
            tx.execute(
                """
                INSERT INTO cards
                (workspace_id, id, kind, title, head_revision_id, released_revision_id, released_resource_location, archived_at, created_by, created_at, updated_at)
                VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?)
                """,
                (ws_id, card_id, kind, clean_title, user["id"], now, now),
            )
            self._emit_event(tx, ws_id, "card.created", user["id"], {"cardId": card_id, "kind": kind, "title": clean_title})
            body = {
                "card": {
                    "id": card_id,
                    "workspaceId": ws_id,
                    "kind": kind,
                    "title": clean_title,
                    "headRevisionId": None,
                    "releasedRevisionId": None,
                    "createdAt": now,
                    "updatedAt": now,
                }
            }
            self._save_receipt(tx, ws_id, user["id"], idempotency_key, digest, 201, body)
            return 201, body

    def create_revision(
        self,
        user: Dict[str, Any],
        workspace_id: str,
        card_id: str,
        base_revision_id: Optional[str],
        manifest: Dict[str, Any],
        uploads: Dict[str, str],
        idempotency_key: Optional[str] = None,
    ) -> Tuple[int, Dict[str, Any]]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        c_id = validate_uuid(card_id, "cardId")
        base_id = validate_uuid(base_revision_id, "baseRevisionId") if base_revision_id is not None else None
        norm_manifest = normalize_and_validate_manifest(manifest)
        if not isinstance(uploads, dict):
            raise CollabError(400, "VALIDATION_ERROR", "uploads mapping is required.")

        # Request digest intentionally excludes ephemeral uploadIds so retrying after lease renewal preserves idempotency
        digest = compute_request_digest(
            f"POST /workspaces/{ws_id}/cards/{c_id}/revisions",
            {"baseRevisionId": base_id, "manifest": norm_manifest},
        )
        now = utcnow_iso()
        now_dt = datetime.now(timezone.utc)

        with self.db.transaction(write=True) as tx:
            if tx.lock_workspace(ws_id) is None:
                raise CollabError(404, "NOT_FOUND", "Workspace not found.")
            card = tx.lock_card(ws_id, c_id)
            self._require_role(tx, ws_id, user["id"], WRITE_ROLES)
            if card is None or card["archived_at"] is not None:
                raise CollabError(404, "NOT_FOUND", "Card not found.")

            # Check idempotency receipt BEFORE checking upload lease expiry
            cached = self._check_receipt(tx, ws_id, user["id"], idempotency_key, digest)
            if cached is not None:
                return cached

            current_head = card["head_revision_id"]
            if base_id != current_head:
                raise CollabError(
                    409,
                    "HEAD_CONFLICT",
                    "Revision baseRevisionId does not match current card head.",
                    {"currentHeadRevisionId": current_head},
                )

            # Verify every artifact in manifest has a matching, validated, non-expired upload owned by this user
            manifest_artifacts = norm_manifest["artifacts"]
            if set(uploads.keys()) != set(manifest_artifacts.keys()):
                raise CollabError(
                    400,
                    "VALIDATION_ERROR",
                    "uploads keys must exactly match manifest.artifacts keys.",
                    {"expected": sorted(manifest_artifacts.keys()), "actual": sorted(uploads.keys())},
                )

            resolved_uploads: Dict[str, Dict[str, Any]] = {}
            for kind, art_meta in manifest_artifacts.items():
                up_id = validate_uuid(uploads[kind], f"uploads.{kind}")
                up = tx.fetchone("SELECT * FROM uploads WHERE id = ? AND workspace_id = ?", (up_id, ws_id))
                if up is None or up["uploader_id"] != user["id"] or up["kind"] != kind:
                    raise CollabError(400, "UPLOAD_MISMATCH", f"Upload record for {kind} is invalid or not owned by caller.")
                exp = parse_iso(up["expires_at"])
                if exp and exp <= now_dt:
                    raise CollabError(410, "UPLOAD_EXPIRED", f"Upload lease for {kind} has expired; re-request upload and retry.")
                if up["status"] != "validated":
                    raise CollabError(400, "UPLOAD_MISMATCH", f"Upload for {kind} has not been uploaded/validated yet.")
                if up["sha256"] != art_meta["sha256"] or int(up["size_bytes"]) != int(art_meta["size"]):
                    raise CollabError(400, "UPLOAD_MISMATCH", f"Upload digest/size for {kind} does not match manifest.")
                blob = tx.fetchone("SELECT * FROM blobs WHERE workspace_id = ? AND sha256 = ?", (ws_id, up["sha256"]))
                if blob is None:
                    raise CollabError(400, "UPLOAD_MISMATCH", f"Backing blob missing for {kind}.")
                tx.execute("UPDATE blobs SET quarantined_at = NULL WHERE workspace_id = ? AND sha256 = ?", (ws_id, up["sha256"]))
                resolved_uploads[kind] = up

            # Cross-validate dimensions between PNG, source, manifest, and .mcmeta frame indices
            tex_meta = self._parse_json(resolved_uploads["texture"]["validation_meta"]) or {}
            src_meta = self._parse_json(resolved_uploads["source"]["validation_meta"]) or {}
            if tex_meta.get("width") != norm_manifest["size"]["width"] or tex_meta.get("height") != norm_manifest["size"]["height"]:
                raise CollabError(400, "VALIDATION_ERROR", "PNG dimensions do not match manifest.size.")
            anim_cfg = norm_manifest.get("animation")
            if anim_cfg:
                if (
                    src_meta.get("frameWidth") != anim_cfg["frameWidth"]
                    or src_meta.get("frameHeight") != anim_cfg["frameHeight"]
                    or src_meta.get("frameCount") != anim_cfg["frameCount"]
                ):
                    raise CollabError(400, "VALIDATION_ERROR", "Source dimensions/frames do not match manifest.animation.")
                if "animationMeta" in resolved_uploads:
                    blob = tx.fetchone(
                        "SELECT storage_key FROM blobs WHERE workspace_id = ? AND sha256 = ?",
                        (ws_id, resolved_uploads["animationMeta"]["sha256"]),
                    )
                    validate_mcmeta_bytes(self.store.read_bytes(blob["storage_key"]), frame_count=anim_cfg["frameCount"])
            else:
                if src_meta.get("frameCount", 1) != 1 or src_meta.get("frameWidth") != norm_manifest["size"]["width"] or src_meta.get("frameHeight") != norm_manifest["size"]["height"]:
                    raise CollabError(400, "VALIDATION_ERROR", "Static texture source dimensions do not match manifest.size.")

            rev_id = str(uuid.uuid4())
            tx.execute(
                """
                INSERT INTO revisions (workspace_id, card_id, id, parent_revision_id, author_id, manifest, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (ws_id, c_id, rev_id, base_id, user["id"], json.dumps(norm_manifest, ensure_ascii=False), now),
            )
            for kind, art_meta in manifest_artifacts.items():
                tx.execute(
                    """
                    INSERT INTO revision_artifacts (workspace_id, card_id, revision_id, kind, blob_sha256, size_bytes, format)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (ws_id, c_id, rev_id, kind, art_meta["sha256"], art_meta["size"], art_meta["format"]),
                )
            tx.execute(
                """
                INSERT INTO reviews (workspace_id, card_id, revision_id, status, reviewer_id, note, updated_at)
                VALUES (?, ?, ?, 'pending', NULL, NULL, ?)
                """,
                (ws_id, c_id, rev_id, now),
            )
            tx.execute(
                "UPDATE cards SET head_revision_id = ?, title = ?, updated_at = ? WHERE workspace_id = ? AND id = ?",
                (rev_id, norm_manifest["title"], now, ws_id, c_id),
            )
            self._emit_event(
                tx,
                ws_id,
                "revision.created",
                user["id"],
                {"cardId": c_id, "revisionId": rev_id, "parentRevisionId": base_id, "authorId": user["id"]},
            )
            body = {
                "revision": {
                    "id": rev_id,
                    "workspaceId": ws_id,
                    "cardId": c_id,
                    "parentRevisionId": base_id,
                    "authorId": user["id"],
                    "authorName": user["displayName"],
                    "manifest": norm_manifest,
                    "reviewStatus": "pending",
                    "released": False,
                    "withdrawn": False,
                    "assetRef": None,
                    "createdAt": now,
                }
            }
            self._save_receipt(tx, ws_id, user["id"], idempotency_key, digest, 201, body)
            return 201, body

    def list_card_revisions(self, user: Dict[str, Any], workspace_id: str, card_id: str) -> Dict[str, Any]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        c_id = validate_uuid(card_id, "cardId")
        with self.db.transaction(write=False) as tx:
            self._require_member(tx, ws_id, user["id"])
            card = tx.fetchone("SELECT * FROM cards WHERE workspace_id = ? AND id = ?", (ws_id, c_id))
            if card is None:
                raise CollabError(404, "NOT_FOUND", "Card not found.")
            rows = tx.fetchall(
                """
                SELECT rev.*, u.display_name AS author_name,
                       r.status AS review_status, r.note AS review_note,
                       rel.published_at, rel.withdrawn_at
                FROM revisions rev
                JOIN users u ON u.id = rev.author_id
                LEFT JOIN reviews r ON r.workspace_id = rev.workspace_id AND r.card_id = rev.card_id AND r.revision_id = rev.id
                LEFT JOIN releases rel ON rel.workspace_id = rev.workspace_id AND rel.card_id = rev.card_id AND rel.revision_id = rev.id
                WHERE rev.workspace_id = ? AND rev.card_id = ?
                ORDER BY rev.created_at DESC
                """,
                (ws_id, c_id),
            )
            out = []
            for row in rows:
                released = bool(row["published_at"]) and not bool(row["withdrawn_at"])
                out.append(
                    {
                        "id": row["id"],
                        "workspaceId": ws_id,
                        "cardId": c_id,
                        "parentRevisionId": row["parent_revision_id"],
                        "authorId": row["author_id"],
                        "authorName": row["author_name"],
                        "manifest": self._parse_json(row["manifest"]),
                        "reviewStatus": row["review_status"] or "pending",
                        "reviewNote": row["review_note"],
                        "released": released,
                        "withdrawn": bool(row["withdrawn_at"]),
                        "assetRef": self._asset_ref(ws_id, c_id, row["id"]) if released else None,
                        "createdAt": row["created_at"],
                    }
                )
            return {"revisions": out}

    def get_revision(self, user: Dict[str, Any], workspace_id: str, card_id: str, revision_id: str) -> Dict[str, Any]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        c_id = validate_uuid(card_id, "cardId")
        r_id = validate_uuid(revision_id, "revisionId")
        with self.db.transaction(write=False) as tx:
            member = self._require_member(tx, ws_id, user["id"])
            row = tx.fetchone(
                """
                SELECT rev.*, u.display_name AS author_name,
                       r.status AS review_status, r.assignee_id, au.display_name AS assignee_name,
                       r.reviewer_id, r.note AS review_note, r.updated_at AS review_updated_at,
                       rel.published_at, rel.published_by, rel.withdrawn_at, rel.resource_location AS released_rl
                FROM revisions rev
                JOIN users u ON u.id = rev.author_id
                LEFT JOIN reviews r ON r.workspace_id = rev.workspace_id AND r.card_id = rev.card_id AND r.revision_id = rev.id
                LEFT JOIN users au ON au.id = r.assignee_id
                LEFT JOIN releases rel ON rel.workspace_id = rev.workspace_id AND rel.card_id = rev.card_id AND rel.revision_id = rev.id
                WHERE rev.workspace_id = ? AND rev.card_id = ? AND rev.id = ?
                """,
                (ws_id, c_id, r_id),
            )
            if row is None:
                raise CollabError(404, "NOT_FOUND", "Revision not found.")
            comments = tx.fetchall(
                """
                SELECT cm.*, u.display_name AS author_name
                FROM comments cm
                JOIN users u ON u.id = cm.author_id
                WHERE cm.workspace_id = ? AND cm.card_id = ? AND cm.revision_id = ? AND cm.audience = 'team'
                ORDER BY cm.created_at ASC
                """,
                (ws_id, c_id, r_id),
            )
            manifest = self._parse_json(row["manifest"])
            released = bool(row["published_at"]) and not bool(row["withdrawn_at"])
            can_download_source = member["role"] != "viewer" or bool(member["allow_source_download"])
            return {
                "revision": {
                    "id": row["id"],
                    "workspaceId": ws_id,
                    "cardId": c_id,
                    "parentRevisionId": row["parent_revision_id"],
                    "authorId": row["author_id"],
                    "authorName": row["author_name"],
                    "manifest": manifest,
                    "reviewStatus": row["review_status"] or "pending",
                    "assigneeId": row["assignee_id"],
                    "assigneeName": row["assignee_name"],
                    "reviewNote": row["review_note"],
                    "reviewerId": row["reviewer_id"],
                    "released": released,
                    "withdrawn": bool(row["withdrawn_at"]),
                    "publishedAt": row["published_at"],
                    "withdrawnAt": row["withdrawn_at"],
                    "assetRef": self._asset_ref(ws_id, c_id, r_id) if released else None,
                    "canDownloadSource": can_download_source,
                    "suggestedPaths": suggested_resource_paths(manifest.get("resourceLocation"), "animationMeta" in manifest.get("artifacts", {})),
                    "createdAt": row["created_at"],
                },
                "comments": [self._format_comment(cm) for cm in comments],
            }

    def download_revision_artifact(
        self, user: Dict[str, Any], workspace_id: str, card_id: str, revision_id: str, kind: str
    ) -> Tuple[str, str, int, Iterator[bytes]]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        c_id = validate_uuid(card_id, "cardId")
        r_id = validate_uuid(revision_id, "revisionId")
        if kind not in ARTIFACT_KINDS:
            raise CollabError(400, "VALIDATION_ERROR", f"Invalid artifact kind: {kind}")
        with self.db.transaction(write=False) as tx:
            member = self._require_member(tx, ws_id, user["id"])
            if kind == "source" and member["role"] == "viewer" and not member["allow_source_download"]:
                raise CollabError(403, "FORBIDDEN", "Viewer requires explicit authorization to download source artifacts.")
            art = tx.fetchone(
                """
                SELECT ra.blob_sha256, ra.size_bytes, b.content_type, b.storage_key
                FROM revision_artifacts ra
                JOIN blobs b ON b.workspace_id = ra.workspace_id AND b.sha256 = ra.blob_sha256
                WHERE ra.workspace_id = ? AND ra.card_id = ? AND ra.revision_id = ? AND ra.kind = ?
                """,
                (ws_id, c_id, r_id, kind),
            )
            if art is None:
                raise CollabError(404, "NOT_FOUND", "Artifact not found.")
            return art["content_type"], art["blob_sha256"], int(art["size_bytes"]), self.store.iter_chunks(art["storage_key"])

    # ── Comments & Reviews ────────────────────────────────────────────────

    def create_comment(
        self,
        user: Dict[str, Any],
        workspace_id: str,
        card_id: str,
        revision_id: str,
        body: str,
        frame_index: Optional[int] = None,
        x: Optional[int] = None,
        y: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> Tuple[int, Dict[str, Any]]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        c_id = validate_uuid(card_id, "cardId")
        r_id = validate_uuid(revision_id, "revisionId")
        text = (body or "").strip()
        if not (1 <= len(text) <= 4000):
            raise CollabError(400, "VALIDATION_ERROR", "Comment body must be 1..4000 characters.")
        self._validate_pin(frame_index, x, y)
        digest = compute_request_digest(
            f"POST /workspaces/{ws_id}/cards/{c_id}/revisions/{r_id}/comments",
            {"body": text, "frameIndex": frame_index, "x": x, "y": y},
        )
        with self.db.transaction(write=True) as tx:
            if tx.lock_workspace(ws_id) is None:
                raise CollabError(404, "NOT_FOUND", "Workspace not found.")
            self._require_role(tx, ws_id, user["id"], WRITE_ROLES)
            rev = tx.fetchone("SELECT id FROM revisions WHERE workspace_id = ? AND card_id = ? AND id = ?", (ws_id, c_id, r_id))
            if rev is None:
                raise CollabError(404, "NOT_FOUND", "Revision not found.")
            cached = self._check_receipt(tx, ws_id, user["id"], idempotency_key, digest)
            if cached is not None:
                return cached
            cm_id = str(uuid.uuid4())
            now = utcnow_iso()
            tx.execute(
                """
                INSERT INTO comments (id, workspace_id, card_id, revision_id, author_id, audience, body, frame_index, x, y, created_at)
                VALUES (?, ?, ?, ?, ?, 'team', ?, ?, ?, ?, ?)
                """,
                (cm_id, ws_id, c_id, r_id, user["id"], text, frame_index, x, y, now),
            )
            self._emit_event(
                tx,
                ws_id,
                "comment.created",
                user["id"],
                {"cardId": c_id, "revisionId": r_id, "commentId": cm_id, "audience": "team"},
            )
            resp = {
                "comment": {
                    "id": cm_id,
                    "cardId": c_id,
                    "revisionId": r_id,
                    "authorId": user["id"],
                    "authorName": user["displayName"],
                    "audience": "team",
                    "body": text,
                    "frameIndex": frame_index,
                    "x": x,
                    "y": y,
                    "createdAt": now,
                }
            }
            self._save_receipt(tx, ws_id, user["id"], idempotency_key, digest, 201, resp)
            return 201, resp

    def submit_review(
        self,
        user: Dict[str, Any],
        workspace_id: str,
        card_id: str,
        revision_id: str,
        decision: str,
        expected_status: Optional[str] = None,
        note: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Tuple[int, Dict[str, Any]]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        c_id = validate_uuid(card_id, "cardId")
        r_id = validate_uuid(revision_id, "revisionId")
        if decision not in ("approve", "changes_requested"):
            raise CollabError(400, "VALIDATION_ERROR", "decision must be 'approve' or 'changes_requested'.")
        target_status = "approved" if decision == "approve" else "changes_requested"
        clean_note = note.strip()[:2000] if isinstance(note, str) and note.strip() else None
        digest = compute_request_digest(
            f"PUT /workspaces/{ws_id}/cards/{c_id}/revisions/{r_id}/review",
            {"decision": decision, "expectedStatus": expected_status, "note": clean_note},
        )

        with self.db.transaction(write=True) as tx:
            if tx.lock_workspace(ws_id) is None:
                raise CollabError(404, "NOT_FOUND", "Workspace not found.")
            tx.lock_card(ws_id, c_id)
            self._require_role(tx, ws_id, user["id"], REVIEW_ROLES)
            cached = self._check_receipt(tx, ws_id, user["id"], idempotency_key, digest)
            if cached is not None:
                return cached
            review = tx.fetchone(
                "SELECT * FROM reviews WHERE workspace_id = ? AND card_id = ? AND revision_id = ?",
                (ws_id, c_id, r_id),
            )
            if review is None:
                raise CollabError(404, "NOT_FOUND", "Revision not found.")
            if expected_status is not None and review["status"] != expected_status:
                raise CollabError(
                    409,
                    "REVIEW_CONFLICT",
                    "Review status changed concurrently.",
                    {"currentStatus": review["status"]},
                )
            now = utcnow_iso()
            tx.execute(
                "UPDATE reviews SET status = ?, reviewer_id = ?, note = ?, updated_at = ? WHERE workspace_id = ? AND card_id = ? AND revision_id = ?",
                (target_status, user["id"], clean_note, now, ws_id, c_id, r_id),
            )
            self._emit_event(
                tx,
                ws_id,
                "review.updated",
                user["id"],
                {"cardId": c_id, "revisionId": r_id, "status": target_status, "reviewerId": user["id"]},
            )
            resp = {
                "review": {
                    "workspaceId": ws_id,
                    "cardId": c_id,
                    "revisionId": r_id,
                    "status": target_status,
                    "reviewerId": user["id"],
                    "note": clean_note,
                    "updatedAt": now,
                }
            }
            self._save_receipt(tx, ws_id, user["id"], idempotency_key, digest, 200, resp)
            return 200, resp

    # ── Releases & Withdrawals ────────────────────────────────────────────

    def publish_release(
        self,
        user: Dict[str, Any],
        workspace_id: str,
        card_id: str,
        revision_id: str,
        expected_released_revision_id: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Tuple[int, Dict[str, Any]]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        c_id = validate_uuid(card_id, "cardId")
        r_id = validate_uuid(revision_id, "revisionId")
        exp_rel = validate_uuid(expected_released_revision_id, "expectedReleasedRevisionId") if expected_released_revision_id is not None else None
        digest = compute_request_digest(
            f"PUT /workspaces/{ws_id}/cards/{c_id}/release",
            {"revisionId": r_id, "expectedReleasedRevisionId": exp_rel},
        )

        with self.db.transaction(write=True) as tx:
            if tx.lock_workspace(ws_id) is None:
                raise CollabError(404, "NOT_FOUND", "Workspace not found.")
            card = tx.lock_card(ws_id, c_id)
            self._require_role(tx, ws_id, user["id"], REVIEW_ROLES)
            if card is None or card["archived_at"] is not None:
                raise CollabError(404, "NOT_FOUND", "Card not found.")
            cached = self._check_receipt(tx, ws_id, user["id"], idempotency_key, digest)
            if cached is not None:
                return cached
            if exp_rel != card["released_revision_id"]:
                raise CollabError(
                    409,
                    "HEAD_CONFLICT",
                    "Card released revision pointer changed concurrently.",
                    {"currentReleasedRevisionId": card["released_revision_id"]},
                )
            if card["head_revision_id"] != r_id:
                raise CollabError(
                    409,
                    "HEAD_CONFLICT",
                    "Only the current head revision can be published.",
                    {"currentHeadRevisionId": card["head_revision_id"]},
                )
            review = tx.fetchone(
                "SELECT status FROM reviews WHERE workspace_id = ? AND card_id = ? AND revision_id = ?",
                (ws_id, c_id, r_id),
            )
            if review is None or review["status"] != "approved":
                raise CollabError(409, "REVIEW_CONFLICT", "Revision must be approved before publishing.")

            rev = tx.fetchone("SELECT manifest FROM revisions WHERE workspace_id = ? AND card_id = ? AND id = ?", (ws_id, c_id, r_id))
            manifest = self._parse_json(rev["manifest"])
            rl = validate_resource_location(manifest.get("resourceLocation"))

            if rl is not None:
                clash = tx.fetchone(
                    """
                    SELECT id, title FROM cards
                    WHERE workspace_id = ? AND released_revision_id IS NOT NULL
                      AND released_resource_location = ? AND id != ? AND archived_at IS NULL
                    """,
                    (ws_id, rl, c_id),
                )
                if clash is not None:
                    raise CollabError(
                        409,
                        "RESOURCE_LOCATION_CONFLICT",
                        f"Resource location '{rl}' is already published by another card in this workspace.",
                        {"resourceLocation": rl, "conflictingCardId": clash["id"]},
                    )

            now = utcnow_iso()
            existing_rel = tx.fetchone(
                "SELECT * FROM releases WHERE workspace_id = ? AND card_id = ? AND revision_id = ?",
                (ws_id, c_id, r_id),
            )
            if existing_rel is None:
                tx.execute(
                    """
                    INSERT INTO releases (workspace_id, card_id, revision_id, resource_location, published_by, published_at, withdrawn_by, withdrawn_at)
                    VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)
                    """,
                    (ws_id, c_id, r_id, rl, user["id"], now),
                )
            else:
                tx.execute(
                    """
                    UPDATE releases SET resource_location = ?, published_by = ?, published_at = ?, withdrawn_by = NULL, withdrawn_at = NULL
                    WHERE workspace_id = ? AND card_id = ? AND revision_id = ?
                    """,
                    (rl, user["id"], now, ws_id, c_id, r_id),
                )

            try:
                tx.execute(
                    "UPDATE cards SET released_revision_id = ?, released_resource_location = ?, updated_at = ? WHERE workspace_id = ? AND id = ?",
                    (r_id, rl, now, ws_id, c_id),
                )
            except sqlite3.IntegrityError:
                raise CollabError(409, "RESOURCE_LOCATION_CONFLICT", f"Resource location '{rl}' conflicts with another published card.")

            self._emit_event(
                tx,
                ws_id,
                "release.published",
                user["id"],
                {"cardId": c_id, "revisionId": r_id, "resourceLocation": rl, "publishedBy": user["id"]},
            )
            resp = {
                "release": {
                    "workspaceId": ws_id,
                    "cardId": c_id,
                    "revisionId": r_id,
                    "resourceLocation": rl,
                    "assetRef": self._asset_ref(ws_id, c_id, r_id),
                    "publishedBy": user["id"],
                    "publishedAt": now,
                    "withdrawnAt": None,
                }
            }
            self._save_receipt(tx, ws_id, user["id"], idempotency_key, digest, 200, resp)
            return 200, resp

    def withdraw_release(self, user: Dict[str, Any], workspace_id: str, card_id: str, revision_id: str) -> Dict[str, Any]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        c_id = validate_uuid(card_id, "cardId")
        r_id = validate_uuid(revision_id, "revisionId")
        now = utcnow_iso()
        with self.db.transaction(write=True) as tx:
            if tx.lock_workspace(ws_id) is None:
                raise CollabError(404, "NOT_FOUND", "Workspace not found.")
            card = tx.lock_card(ws_id, c_id)
            self._require_role(tx, ws_id, user["id"], REVIEW_ROLES)
            if card is None:
                raise CollabError(404, "NOT_FOUND", "Card not found.")
            rel = tx.fetchone(
                "SELECT * FROM releases WHERE workspace_id = ? AND card_id = ? AND revision_id = ?",
                (ws_id, c_id, r_id),
            )
            if rel is None:
                raise CollabError(404, "NOT_FOUND", "Release record not found.")
            if not rel["withdrawn_at"]:
                tx.execute(
                    "UPDATE releases SET withdrawn_by = ?, withdrawn_at = ? WHERE workspace_id = ? AND card_id = ? AND revision_id = ?",
                    (user["id"], now, ws_id, c_id, r_id),
                )
            if card["released_revision_id"] == r_id:
                tx.execute(
                    "UPDATE cards SET released_revision_id = NULL, released_resource_location = NULL, updated_at = ? WHERE workspace_id = ? AND id = ?",
                    (now, ws_id, c_id),
                )
            self._emit_event(
                tx,
                ws_id,
                "release.withdrawn",
                user["id"],
                {"cardId": c_id, "revisionId": r_id, "withdrawnBy": user["id"]},
            )
        return {"withdrawn": True, "workspaceId": ws_id, "cardId": c_id, "revisionId": r_id, "withdrawnAt": now}

    # ── Single-Card Shares ────────────────────────────────────────────────

    def create_card_share(
        self,
        user: Dict[str, Any],
        workspace_id: str,
        card_id: str,
        revision_id: str,
        invited_email: str,
        allow_comments: bool = False,
        allow_source_download: bool = False,
        expires_in_hours: Optional[int] = 168,
    ) -> Dict[str, Any]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        c_id = validate_uuid(card_id, "cardId")
        r_id = validate_uuid(revision_id, "revisionId")
        norm_email = (invited_email or "").strip().lower()
        if not norm_email or "@" not in norm_email:
            raise CollabError(400, "VALIDATION_ERROR", "Valid invited email is required for single-card share.")
        share_id = str(uuid.uuid4())
        now = utcnow_iso()
        expires = None
        if expires_in_hours is not None:
            hrs = max(1, min(24 * 365, int(expires_in_hours)))
            expires = (datetime.now(timezone.utc) + timedelta(hours=hrs)).replace(microsecond=0).isoformat().replace("+00:00", "Z")

        with self.db.transaction(write=True) as tx:
            if tx.lock_workspace(ws_id) is None:
                raise CollabError(404, "NOT_FOUND", "Workspace not found.")
            self._require_role(tx, ws_id, user["id"], {"owner"})
            rev = tx.fetchone("SELECT id FROM revisions WHERE workspace_id = ? AND card_id = ? AND id = ?", (ws_id, c_id, r_id))
            if rev is None:
                raise CollabError(404, "NOT_FOUND", "Revision not found.")
            tx.execute(
                """
                INSERT INTO card_shares
                (id, workspace_id, card_id, revision_id, invited_email, guest_user_id, allow_comments, allow_source_download, created_by, expires_at, revoked_at, created_at)
                VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?)
                """,
                (share_id, ws_id, c_id, r_id, norm_email, 1 if allow_comments else 0, 1 if allow_source_download else 0, user["id"], expires, now),
            )
            self._emit_event(tx, ws_id, "share.created", user["id"], {"shareId": share_id, "cardId": c_id, "revisionId": r_id})
        return {
            "share": {
                "id": share_id,
                "workspaceId": ws_id,
                "cardId": c_id,
                "revisionId": r_id,
                "invitedEmail": norm_email,
                "allowComments": bool(allow_comments),
                "allowSourceDownload": bool(allow_source_download),
                "expiresAt": expires,
                "createdAt": now,
            }
        }

    def _resolve_active_share(self, tx: Tx, share_id: str, user: Dict[str, Any], bind_guest: bool = False) -> Dict[str, Any]:
        s_id = validate_uuid(share_id, "shareId")
        share = tx.fetchone("SELECT * FROM card_shares WHERE id = ?", (s_id,))
        if share is None or share["revoked_at"]:
            raise CollabError(404, "NOT_FOUND", "Card share not found.")
        exp = parse_iso(share["expires_at"])
        if exp and exp <= datetime.now(timezone.utc):
            raise CollabError(404, "NOT_FOUND", "Card share not found.")

        # Check invited guest OR workspace owner
        is_owner = tx.fetchone(
            "SELECT role FROM memberships WHERE workspace_id = ? AND user_id = ? AND role = 'owner'",
            (share["workspace_id"], user["id"]),
        )
        if share["guest_user_id"]:
            if share["guest_user_id"] != user["id"] and not is_owner:
                raise CollabError(404, "NOT_FOUND", "Card share not found.")
        else:
            email_match = bool(user.get("emailVerified") and user.get("email") and user["email"].lower() == share["invited_email"].lower())
            if not email_match and not is_owner:
                raise CollabError(404, "NOT_FOUND", "Card share not found.")
            if email_match and bind_guest:
                tx.execute("UPDATE card_shares SET guest_user_id = ? WHERE id = ?", (user["id"], s_id))
                share["guest_user_id"] = user["id"]
        return share

    def get_card_share(self, user: Dict[str, Any], share_id: str) -> Dict[str, Any]:
        with self.db.transaction(write=True) as tx:
            share = self._resolve_active_share(tx, share_id, user, bind_guest=True)
            rev = tx.fetchone(
                """
                SELECT rev.*, rel.published_at, rel.withdrawn_at
                FROM revisions rev
                LEFT JOIN releases rel ON rel.workspace_id = rev.workspace_id AND rel.card_id = rev.card_id AND rel.revision_id = rev.id
                WHERE rev.workspace_id = ? AND rev.card_id = ? AND rev.id = ?
                """,
                (share["workspace_id"], share["card_id"], share["revision_id"]),
            )
            if rev is None:
                raise CollabError(404, "NOT_FOUND", "Card share revision not found.")
            comments = []
            if share["allow_comments"]:
                rows = tx.fetchall(
                    """
                    SELECT cm.*, u.display_name AS author_name
                    FROM comments cm
                    JOIN users u ON u.id = cm.author_id
                    WHERE cm.workspace_id = ? AND cm.card_id = ? AND cm.revision_id = ? AND cm.audience = ?
                    ORDER BY cm.created_at ASC
                    """,
                    (share["workspace_id"], share["card_id"], share["revision_id"], f"share:{share['id']}"),
                )
                comments = [self._format_comment(r) for r in rows]
            manifest = self._parse_json(rev["manifest"])
            # Strip source digest metadata if source download is not permitted? Keeping manifest structure clean while enforcing download ACL.
            released = bool(rev["published_at"]) and not bool(rev["withdrawn_at"])
            return {
                "share": {
                    "id": share["id"],
                    "workspaceId": share["workspace_id"],
                    "cardId": share["card_id"],
                    "revisionId": share["revision_id"],
                    "allowComments": bool(share["allow_comments"]),
                    "allowSourceDownload": bool(share["allow_source_download"]),
                    "expiresAt": share["expires_at"],
                    "released": released,
                    "assetRef": self._asset_ref(share["workspace_id"], share["card_id"], share["revision_id"]) if released else None,
                    "manifest": manifest,
                    "comments": comments,
                }
            }

    def download_share_artifact(self, user: Dict[str, Any], share_id: str, kind: str) -> Tuple[str, str, int, Iterator[bytes]]:
        if kind not in ARTIFACT_KINDS:
            raise CollabError(400, "VALIDATION_ERROR", f"Invalid artifact kind: {kind}")
        with self.db.transaction(write=False) as tx:
            share = self._resolve_active_share(tx, share_id, user, bind_guest=False)
            if kind == "source" and not share["allow_source_download"]:
                raise CollabError(403, "FORBIDDEN", "Source download is not enabled for this share.")
            art = tx.fetchone(
                """
                SELECT ra.blob_sha256, ra.size_bytes, b.content_type, b.storage_key
                FROM revision_artifacts ra
                JOIN blobs b ON b.workspace_id = ra.workspace_id AND b.sha256 = ra.blob_sha256
                WHERE ra.workspace_id = ? AND ra.card_id = ? AND ra.revision_id = ? AND ra.kind = ?
                """,
                (share["workspace_id"], share["card_id"], share["revision_id"], kind),
            )
            if art is None:
                raise CollabError(404, "NOT_FOUND", "Artifact not found.")
            return art["content_type"], art["blob_sha256"], int(art["size_bytes"]), self.store.iter_chunks(art["storage_key"])

    def create_share_comment(
        self,
        user: Dict[str, Any],
        share_id: str,
        body: str,
        frame_index: Optional[int] = None,
        x: Optional[int] = None,
        y: Optional[int] = None,
    ) -> Dict[str, Any]:
        text = (body or "").strip()
        if not (1 <= len(text) <= 4000):
            raise CollabError(400, "VALIDATION_ERROR", "Comment body must be 1..4000 characters.")
        self._validate_pin(frame_index, x, y)
        with self.db.transaction(write=True) as tx:
            share = self._resolve_active_share(tx, share_id, user, bind_guest=True)
            if not share["allow_comments"]:
                raise CollabError(403, "FORBIDDEN", "Comments are disabled on this share.")
            cm_id = str(uuid.uuid4())
            now = utcnow_iso()
            audience = f"share:{share['id']}"
            tx.execute(
                """
                INSERT INTO comments (id, workspace_id, card_id, revision_id, author_id, audience, body, frame_index, x, y, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (cm_id, share["workspace_id"], share["card_id"], share["revision_id"], user["id"], audience, text, frame_index, x, y, now),
            )
        return {
            "comment": {
                "id": cm_id,
                "cardId": share["card_id"],
                "revisionId": share["revision_id"],
                "authorId": user["id"],
                "authorName": user["displayName"],
                "audience": audience,
                "body": text,
                "frameIndex": frame_index,
                "x": x,
                "y": y,
                "createdAt": now,
            }
        }

    def revoke_card_share(self, user: Dict[str, Any], share_id: str) -> Dict[str, Any]:
        s_id = validate_uuid(share_id, "shareId")
        now = utcnow_iso()
        with self.db.transaction(write=True) as tx:
            share = tx.fetchone("SELECT * FROM card_shares WHERE id = ?", (s_id,))
            if share is None:
                raise CollabError(404, "NOT_FOUND", "Card share not found.")
            tx.lock_workspace(share["workspace_id"])
            self._require_role(tx, share["workspace_id"], user["id"], {"owner"})
            tx.execute("UPDATE card_shares SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", (now, s_id))
            self._emit_event(
                tx,
                share["workspace_id"],
                "share.revoked",
                user["id"],
                {"shareId": s_id, "cardId": share["card_id"], "revisionId": share["revision_id"]},
            )
        return {"revoked": True, "shareId": s_id, "revokedAt": now}

    # ── Agent Grants & Read-Only Engineering Delivery ─────────────────────

    def create_agent_grant(
        self,
        user: Dict[str, Any],
        scope_type: str,
        workspace_id: Optional[str] = None,
        share_id: Optional[str] = None,
        label: str = "PC Agent",
        expires_in_days: int = DEFAULT_AGENT_GRANT_DAYS,
    ) -> Dict[str, Any]:
        if scope_type not in ("workspace", "card_share"):
            raise CollabError(400, "VALIDATION_ERROR", "scopeType must be 'workspace' or 'card_share'.")
        clean_label = (label or "PC Agent").strip()[:80]
        days = max(1, min(365, int(expires_in_days or DEFAULT_AGENT_GRANT_DAYS)))
        now = utcnow_iso()
        expires = (datetime.now(timezone.utc) + timedelta(days=days)).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        grant_id = str(uuid.uuid4())
        plaintext_token = generate_token("cs_ag_")

        with self.db.transaction(write=True) as tx:
            resolved_ws = None
            resolved_share = None
            if scope_type == "workspace":
                resolved_ws = validate_uuid(workspace_id, "workspaceId")
                self._require_member(tx, resolved_ws, user["id"])
            else:
                resolved_share = validate_uuid(share_id, "shareId")
                share = self._resolve_active_share(tx, resolved_share, user, bind_guest=True)
                rel = tx.fetchone(
                    "SELECT published_at, withdrawn_at FROM releases WHERE workspace_id = ? AND card_id = ? AND revision_id = ?",
                    (share["workspace_id"], share["card_id"], share["revision_id"]),
                )
                if rel is None or rel["withdrawn_at"] is not None:
                    raise CollabError(403, "FORBIDDEN", "Agent grants for a card share require a published, non-withdrawn revision.")
                resolved_ws = share["workspace_id"]

            tx.execute(
                """
                INSERT INTO agent_grants (id, user_id, scope_type, workspace_id, share_id, label, token_hash, expires_at, revoked_at, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
                """,
                (grant_id, user["id"], scope_type, resolved_ws, resolved_share, clean_label, hash_secret(plaintext_token), expires, now),
            )
        return {
            "grant": {
                "id": grant_id,
                "scopeType": scope_type,
                "workspaceId": resolved_ws,
                "shareId": resolved_share,
                "label": clean_label,
                "expiresAt": expires,
                "createdAt": now,
            },
            "token": plaintext_token,
        }

    def list_agent_grants(self, user: Dict[str, Any]) -> Dict[str, Any]:
        with self.db.transaction(write=False) as tx:
            rows = tx.fetchall(
                """
                SELECT id, scope_type, workspace_id, share_id, label, expires_at, revoked_at, created_at
                FROM agent_grants
                WHERE user_id = ?
                ORDER BY created_at DESC
                """,
                (user["id"],),
            )
        return {
            "grants": [
                {
                    "id": r["id"],
                    "scopeType": r["scope_type"],
                    "workspaceId": r["workspace_id"],
                    "shareId": r["share_id"],
                    "label": r["label"],
                    "expiresAt": r["expires_at"],
                    "revokedAt": r["revoked_at"],
                    "createdAt": r["created_at"],
                }
                for r in rows
            ]
        }

    def revoke_agent_grant(self, user: Dict[str, Any], grant_id: str) -> Dict[str, Any]:
        g_id = validate_uuid(grant_id, "grantId")
        now = utcnow_iso()
        with self.db.transaction(write=True) as tx:
            row = tx.fetchone("SELECT id, user_id FROM agent_grants WHERE id = ?", (g_id,))
            if row is None or row["user_id"] != user["id"]:
                raise CollabError(404, "NOT_FOUND", "Agent grant not found.")
            tx.execute("UPDATE agent_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", (now, g_id))
        return {"revoked": True, "grantId": g_id, "revokedAt": now}

    def _verify_agent_live_access(self, tx: Tx, agent: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """Re-check underlying membership or share on every Agent request."""
        if agent["scopeType"] == "workspace":
            member = tx.fetchone(
                "SELECT * FROM memberships WHERE workspace_id = ? AND user_id = ?",
                (agent["workspaceId"], agent["userId"]),
            )
            if member is None:
                raise CollabError(403, "FORBIDDEN", "Granting user is no longer a workspace member.")
            return None
        share = tx.fetchone("SELECT * FROM card_shares WHERE id = ?", (agent["shareId"],))
        if share is None or share["revoked_at"]:
            raise CollabError(403, "FORBIDDEN", "Underlying card share is revoked or missing.")
        exp = parse_iso(share["expires_at"])
        if exp and exp <= datetime.now(timezone.utc):
            raise CollabError(403, "FORBIDDEN", "Underlying card share has expired.")
        return share

    def agent_search_assets(
        self,
        agent: Dict[str, Any],
        workspace_id: Optional[str] = None,
        q: Optional[str] = None,
        resource_location: Optional[str] = None,
        limit: int = 25,
        cursor: Optional[str] = None,
    ) -> Dict[str, Any]:
        lim = max(1, min(100, int(limit or 25)))
        offset = max(0, int(cursor or 0))
        if workspace_id:
            req_ws = validate_uuid(workspace_id, "workspaceId")
            if req_ws != agent["workspaceId"]:
                return {"assets": [], "nextCursor": None}

        with self.db.transaction(write=False) as tx:
            share = self._verify_agent_live_access(tx, agent)
            if share is not None:
                rows = tx.fetchall(
                    """
                    SELECT c.workspace_id, c.id AS card_id, rev.id AS revision_id,
                           rev.manifest, rel.published_at, rel.withdrawn_at, rel.resource_location
                    FROM revisions rev
                    JOIN cards c ON c.workspace_id = rev.workspace_id AND c.id = rev.card_id
                    JOIN releases rel ON rel.workspace_id = rev.workspace_id AND rel.card_id = rev.card_id AND rel.revision_id = rev.id
                    WHERE rev.workspace_id = ? AND rev.card_id = ? AND rev.id = ? AND rel.withdrawn_at IS NULL
                    """,
                    (share["workspace_id"], share["card_id"], share["revision_id"]),
                )
            else:
                rows = tx.fetchall(
                    """
                    SELECT c.workspace_id, c.id AS card_id, c.released_revision_id AS revision_id,
                           rev.manifest, rel.published_at, rel.withdrawn_at, rel.resource_location
                    FROM cards c
                    JOIN revisions rev ON rev.workspace_id = c.workspace_id AND rev.card_id = c.id AND rev.id = c.released_revision_id
                    JOIN releases rel ON rel.workspace_id = rev.workspace_id AND rel.card_id = rev.card_id AND rel.revision_id = rev.id
                    WHERE c.workspace_id = ? AND c.released_revision_id IS NOT NULL AND c.archived_at IS NULL AND rel.withdrawn_at IS NULL
                    ORDER BY rel.published_at DESC
                    """,
                    (agent["workspaceId"],),
                )

        needle = (q or "").strip().lower()
        rl_filter = (resource_location or "").strip().lower()
        matched = []
        for row in rows:
            manifest = self._parse_json(row["manifest"])
            title = str(manifest.get("title") or "")
            rl = str(row["resource_location"] or manifest.get("resourceLocation") or "")
            if needle and needle not in title.lower() and needle not in rl.lower():
                continue
            if rl_filter and rl.lower() != rl_filter:
                continue
            has_meta = "animationMeta" in (manifest.get("artifacts") or {})
            matched.append(
                {
                    "assetRef": self._asset_ref(row["workspace_id"], row["card_id"], row["revision_id"]),
                    "workspaceId": row["workspace_id"],
                    "cardId": row["card_id"],
                    "revisionId": row["revision_id"],
                    "kind": manifest.get("kind"),
                    "title": title,
                    "resourceLocation": row["resource_location"],
                    "suggestedPaths": suggested_resource_paths(row["resource_location"], has_meta),
                    "size": manifest.get("size"),
                    "animation": manifest.get("animation"),
                    "publishedAt": row["published_at"],
                }
            )
        page = matched[offset : offset + lim]
        next_cursor = str(offset + lim) if (offset + lim) < len(matched) else None
        return {"assets": page, "nextCursor": next_cursor, "total": len(matched)}

    def _agent_lookup_release(
        self, tx: Tx, agent: Dict[str, Any], workspace_id: str, card_id: str, revision_id: str
    ) -> Dict[str, Any]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        c_id = validate_uuid(card_id, "cardId")
        r_id = validate_uuid(revision_id, "revisionId")
        share = self._verify_agent_live_access(tx, agent)
        if ws_id != agent["workspaceId"]:
            raise CollabError(404, "NOT_FOUND", "Published asset not found.")
        if share is not None and (c_id != share["card_id"] or r_id != share["revision_id"]):
            raise CollabError(404, "NOT_FOUND", "Published asset not found.")
        row = tx.fetchone(
            """
            SELECT rev.manifest, rev.created_at, rel.resource_location, rel.published_at, rel.withdrawn_at
            FROM releases rel
            JOIN revisions rev ON rev.workspace_id = rel.workspace_id AND rev.card_id = rel.card_id AND rev.id = rel.revision_id
            WHERE rel.workspace_id = ? AND rel.card_id = ? AND rel.revision_id = ?
            """,
            (ws_id, c_id, r_id),
        )
        if row is None:
            raise CollabError(404, "NOT_FOUND", "Published asset not found.")
        if row["withdrawn_at"] is not None:
            raise CollabError(
                410,
                "RELEASE_WITHDRAWN",
                "This pinned release has been withdrawn by the team.",
                {"workspaceId": ws_id, "cardId": c_id, "revisionId": r_id, "withdrawnAt": row["withdrawn_at"]},
            )
        return row

    def agent_get_asset(self, agent: Dict[str, Any], workspace_id: str, card_id: str, revision_id: str) -> Dict[str, Any]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        c_id = validate_uuid(card_id, "cardId")
        r_id = validate_uuid(revision_id, "revisionId")
        with self.db.transaction(write=False) as tx:
            row = self._agent_lookup_release(tx, agent, ws_id, c_id, r_id)
            manifest = self._parse_json(row["manifest"])
            delivery_artifacts = {
                k: v for k, v in (manifest.get("artifacts") or {}).items() if k in DELIVERY_ARTIFACT_KINDS
            }
            return {
                "asset": {
                    "assetRef": self._asset_ref(ws_id, c_id, r_id),
                    "instanceId": self.db.get_instance_id(),
                    "workspaceId": ws_id,
                    "cardId": c_id,
                    "revisionId": r_id,
                    "kind": manifest.get("kind"),
                    "title": manifest.get("title"),
                    "resourceLocation": row["resource_location"],
                    "suggestedPaths": suggested_resource_paths(row["resource_location"], "animationMeta" in delivery_artifacts),
                    "size": manifest.get("size"),
                    "animation": manifest.get("animation"),
                    "artifacts": delivery_artifacts,
                    "publishedAt": row["published_at"],
                }
            }

    def agent_download_artifact(
        self, agent: Dict[str, Any], workspace_id: str, card_id: str, revision_id: str, kind: str
    ) -> Tuple[str, str, int, Iterator[bytes]]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        c_id = validate_uuid(card_id, "cardId")
        r_id = validate_uuid(revision_id, "revisionId")
        if kind == "source":
            raise CollabError(403, "FORBIDDEN", "Agents may only download engineering delivery artifacts, never editable source.")
        if kind not in DELIVERY_ARTIFACT_KINDS:
            raise CollabError(400, "VALIDATION_ERROR", f"Invalid delivery artifact kind: {kind}")
        with self.db.transaction(write=False) as tx:
            self._agent_lookup_release(tx, agent, ws_id, c_id, r_id)
            art = tx.fetchone(
                """
                SELECT ra.blob_sha256, ra.size_bytes, b.content_type, b.storage_key
                FROM revision_artifacts ra
                JOIN blobs b ON b.workspace_id = ra.workspace_id AND b.sha256 = ra.blob_sha256
                WHERE ra.workspace_id = ? AND ra.card_id = ? AND ra.revision_id = ? AND ra.kind = ?
                """,
                (ws_id, c_id, r_id, kind),
            )
            if art is None:
                raise CollabError(404, "NOT_FOUND", "Delivery artifact not found.")
            return art["content_type"], art["blob_sha256"], int(art["size_bytes"]), self.store.iter_chunks(art["storage_key"])

    # ── P1: Review Assignee, Conflict Branches, SSE Stream, Device Auth ───

    def assign_reviewer(
        self,
        user: Dict[str, Any],
        workspace_id: str,
        card_id: str,
        revision_id: str,
        assignee_id: Optional[str],
    ) -> Dict[str, Any]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        c_id = validate_uuid(card_id, "cardId")
        r_id = validate_uuid(revision_id, "revisionId")
        target_uid = validate_uuid(assignee_id, "assigneeId") if assignee_id else None
        now = utcnow_iso()
        with self.db.transaction(write=True) as tx:
            if tx.lock_workspace(ws_id) is None:
                raise CollabError(404, "NOT_FOUND", "Workspace not found.")
            self._require_role(tx, ws_id, user["id"], WRITE_ROLES)
            review = tx.fetchone(
                "SELECT * FROM reviews WHERE workspace_id = ? AND card_id = ? AND revision_id = ?",
                (ws_id, c_id, r_id),
            )
            if review is None:
                raise CollabError(404, "NOT_FOUND", "Revision not found.")
            assignee_name = None
            if target_uid:
                m = tx.fetchone(
                    """
                    SELECT m.role, u.display_name FROM memberships m
                    JOIN users u ON u.id = m.user_id
                    WHERE m.workspace_id = ? AND m.user_id = ?
                    """,
                    (ws_id, target_uid),
                )
                if m is None or m["role"] not in REVIEW_ROLES:
                    raise CollabError(400, "VALIDATION_ERROR", "Assignee must be an owner or reviewer in this workspace.")
                assignee_name = m["display_name"]
            tx.execute(
                "UPDATE reviews SET assignee_id = ?, updated_at = ? WHERE workspace_id = ? AND card_id = ? AND revision_id = ?",
                (target_uid, now, ws_id, c_id, r_id),
            )
            self._emit_event(
                tx,
                ws_id,
                "review.assigned",
                user["id"],
                {"cardId": c_id, "revisionId": r_id, "assigneeId": target_uid},
            )
        return {
            "review": {
                "workspaceId": ws_id,
                "cardId": c_id,
                "revisionId": r_id,
                "assigneeId": target_uid,
                "assigneeName": assignee_name,
                "updatedAt": now,
            }
        }

    def create_conflict_branch(
        self,
        user: Dict[str, Any],
        workspace_id: str,
        card_id: str,
        base_revision_id: Optional[str],
        manifest: Dict[str, Any],
        uploads: Dict[str, str],
        title: Optional[str] = None,
    ) -> Dict[str, Any]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        c_id = validate_uuid(card_id, "cardId")
        base_id = validate_uuid(base_revision_id, "baseRevisionId") if base_revision_id else None
        norm_manifest = normalize_and_validate_manifest(manifest)
        branch_title = (title or (norm_manifest["title"] + " (冲突分支)")).strip()[:120]
        now = utcnow_iso()
        now_dt = datetime.now(timezone.utc)
        branch_id = str(uuid.uuid4())

        with self.db.transaction(write=True) as tx:
            if tx.lock_workspace(ws_id) is None:
                raise CollabError(404, "NOT_FOUND", "Workspace not found.")
            card = tx.lock_card(ws_id, c_id)
            self._require_role(tx, ws_id, user["id"], WRITE_ROLES)
            if card is None or card["archived_at"] is not None:
                raise CollabError(404, "NOT_FOUND", "Card not found.")
            for kind, art_meta in norm_manifest["artifacts"].items():
                up_id = validate_uuid((uploads or {}).get(kind), f"uploads.{kind}")
                up = tx.fetchone("SELECT * FROM uploads WHERE id = ? AND workspace_id = ?", (up_id, ws_id))
                if up is None or up["uploader_id"] != user["id"] or up["kind"] != kind or up["status"] != "validated":
                    raise CollabError(400, "UPLOAD_MISMATCH", f"Validated upload required for conflict branch artifact {kind}.")
                exp = parse_iso(up["expires_at"])
                if exp and exp <= now_dt:
                    raise CollabError(410, "UPLOAD_EXPIRED", f"Upload lease expired for {kind}.")
                if up["sha256"] != art_meta["sha256"] or int(up["size_bytes"]) != int(art_meta["size"]):
                    raise CollabError(400, "UPLOAD_MISMATCH", f"Upload digest/size mismatch for {kind}.")
                tx.execute("UPDATE blobs SET quarantined_at = NULL WHERE workspace_id = ? AND sha256 = ?", (ws_id, up["sha256"]))

            tx.execute(
                """
                INSERT INTO conflict_branches
                (id, workspace_id, card_id, base_revision_id, head_revision_id, author_id, title, manifest, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
                """,
                (branch_id, ws_id, c_id, base_id, card["head_revision_id"], user["id"], branch_title, json.dumps(norm_manifest, ensure_ascii=False), now, now),
            )
            self._emit_event(
                tx,
                ws_id,
                "conflict.created",
                user["id"],
                {"branchId": branch_id, "cardId": c_id, "baseRevisionId": base_id, "headRevisionId": card["head_revision_id"]},
            )
        return {
            "conflictBranch": {
                "id": branch_id,
                "workspaceId": ws_id,
                "cardId": c_id,
                "baseRevisionId": base_id,
                "headRevisionId": card["head_revision_id"],
                "authorId": user["id"],
                "authorName": user["displayName"],
                "title": branch_title,
                "manifest": norm_manifest,
                "status": "open",
                "createdAt": now,
            }
        }

    def list_conflict_branches(self, user: Dict[str, Any], workspace_id: str, card_id: str) -> Dict[str, Any]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        c_id = validate_uuid(card_id, "cardId")
        with self.db.transaction(write=False) as tx:
            self._require_member(tx, ws_id, user["id"])
            rows = tx.fetchall(
                """
                SELECT cb.*, u.display_name AS author_name
                FROM conflict_branches cb
                JOIN users u ON u.id = cb.author_id
                WHERE cb.workspace_id = ? AND cb.card_id = ?
                ORDER BY cb.created_at DESC
                """,
                (ws_id, c_id),
            )
        return {
            "conflictBranches": [
                {
                    "id": r["id"],
                    "workspaceId": ws_id,
                    "cardId": c_id,
                    "baseRevisionId": r["base_revision_id"],
                    "headRevisionId": r["head_revision_id"],
                    "authorId": r["author_id"],
                    "authorName": r["author_name"],
                    "title": r["title"],
                    "manifest": self._parse_json(r["manifest"]),
                    "status": r["status"],
                    "createdAt": r["created_at"],
                    "updatedAt": r["updated_at"],
                }
                for r in rows
            ]
        }

    def update_conflict_branch_status(
        self, user: Dict[str, Any], workspace_id: str, card_id: str, branch_id: str, status: str
    ) -> Dict[str, Any]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        c_id = validate_uuid(card_id, "cardId")
        b_id = validate_uuid(branch_id, "branchId")
        if status not in ("open", "resolved", "discarded"):
            raise CollabError(400, "VALIDATION_ERROR", "Conflict branch status must be open, resolved, or discarded.")
        now = utcnow_iso()
        with self.db.transaction(write=True) as tx:
            if tx.lock_workspace(ws_id) is None:
                raise CollabError(404, "NOT_FOUND", "Workspace not found.")
            self._require_role(tx, ws_id, user["id"], WRITE_ROLES)
            row = tx.fetchone(
                "SELECT id FROM conflict_branches WHERE id = ? AND workspace_id = ? AND card_id = ?",
                (b_id, ws_id, c_id),
            )
            if row is None:
                raise CollabError(404, "NOT_FOUND", "Conflict branch not found.")
            tx.execute("UPDATE conflict_branches SET status = ?, updated_at = ? WHERE id = ?", (status, now, b_id))
            self._emit_event(tx, ws_id, "conflict.updated", user["id"], {"branchId": b_id, "cardId": c_id, "status": status})
        return {"conflictBranch": {"id": b_id, "workspaceId": ws_id, "cardId": c_id, "status": status, "updatedAt": now}}

    def stream_workspace_wakeups(
        self, user: Dict[str, Any], workspace_id: str, timeout_sec: float = 25.0, max_events: int = 0
    ) -> Iterator[bytes]:
        ws_id = validate_uuid(workspace_id, "workspaceId")
        with self.db.transaction(write=False) as tx:
            ws = tx.fetchone("SELECT next_seq FROM workspaces WHERE id = ?", (ws_id,))
            if ws is None:
                raise CollabError(404, "NOT_FOUND", "Workspace not found.")
            self._require_member(tx, ws_id, user["id"])
            cur_seq = int(ws["next_seq"])

        def _gen() -> Iterator[bytes]:
            q = self.wakeup_hub.subscribe(ws_id)
            sent = 0
            try:
                yield f"event: ready\ndata: {json.dumps({'cursor': cur_seq})}\n\n".encode("utf-8")
                if max_events == 1:
                    try:
                        ev = q.get(timeout=timeout_sec)
                        yield f"event: wakeup\ndata: {json.dumps(ev)}\n\n".encode("utf-8")
                    except queue.Empty:
                        yield b": keepalive\n\n"
                    return
                while True:
                    try:
                        ev = q.get(timeout=timeout_sec)
                        yield f"event: wakeup\ndata: {json.dumps(ev)}\n\n".encode("utf-8")
                        sent += 1
                        if max_events > 0 and sent >= max_events:
                            return
                    except queue.Empty:
                        yield b": keepalive\n\n"
                        if max_events > 0:
                            return
            finally:
                self.wakeup_hub.unsubscribe(ws_id, q)

        return _gen()

    def start_device_auth(self, client_name: str = "Clastar Desktop", scope_type: str = "session", workspace_id: Optional[str] = None) -> Dict[str, Any]:
        if scope_type not in ("session", "agent_workspace"):
            raise CollabError(400, "VALIDATION_ERROR", "scopeType must be 'session' or 'agent_workspace'.")
        ws_id = validate_uuid(workspace_id, "workspaceId") if workspace_id else None
        clean_name = (client_name or "Clastar Desktop").strip()[:80]
        device_code = generate_token("cs_dev_")
        alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
        user_code = "".join(secrets.choice(alphabet) for _ in range(4)) + "-" + "".join(secrets.choice(alphabet) for _ in range(4))
        now = utcnow_iso()
        expires = (datetime.now(timezone.utc) + timedelta(minutes=10)).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        with self.db.transaction(write=True) as tx:
            tx.execute(
                """
                INSERT INTO device_authorizations
                (device_code_hash, user_code, client_name, scope_type, workspace_id, status, approved_user_id, issued_token, expires_at, created_at)
                VALUES (?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?)
                """,
                (hash_secret(device_code), user_code, clean_name, scope_type, ws_id, expires, now),
            )
        return {
            "deviceCode": device_code,
            "userCode": user_code,
            "verificationPath": f"/#collab-device?code={user_code}",
            "expiresAt": expires,
            "intervalSeconds": 2,
        }

    def approve_device_auth(self, user: Dict[str, Any], user_code: str, workspace_id: Optional[str] = None) -> Dict[str, Any]:
        code = (user_code or "").strip().upper()
        if not code:
            raise CollabError(400, "VALIDATION_ERROR", "userCode is required.")
        now = utcnow_iso()
        now_dt = datetime.now(timezone.utc)
        with self.db.transaction(write=True) as tx:
            row = tx.fetchone("SELECT * FROM device_authorizations WHERE user_code = ?", (code,))
            if row is None or row["status"] != "pending":
                raise CollabError(404, "NOT_FOUND", "Device authorization code not found or already used.")
            exp = parse_iso(row["expires_at"])
            if exp and exp <= now_dt:
                tx.execute("UPDATE device_authorizations SET status = 'expired' WHERE user_code = ?", (code,))
                raise CollabError(410, "DEVICE_CODE_EXPIRED", "Device authorization code has expired.")

            if row["scope_type"] == "agent_workspace":
                target_ws = validate_uuid(workspace_id or row["workspace_id"], "workspaceId")
                self._require_member(tx, target_ws, user["id"])
                grant_id = str(uuid.uuid4())
                token = generate_token("cs_ag_")
                g_exp = (datetime.now(timezone.utc) + timedelta(days=DEFAULT_AGENT_GRANT_DAYS)).replace(microsecond=0).isoformat().replace("+00:00", "Z")
                tx.execute(
                    """
                    INSERT INTO agent_grants (id, user_id, scope_type, workspace_id, share_id, label, token_hash, expires_at, revoked_at, created_at)
                    VALUES (?, ?, 'workspace', ?, NULL, ?, ?, ?, NULL, ?)
                    """,
                    (grant_id, user["id"], target_ws, row["client_name"], hash_secret(token), g_exp, now),
                )
            else:
                sess_id = str(uuid.uuid4())
                token = generate_token("cs_sess_")
                csrf = secrets.token_urlsafe(24)
                s_exp = (datetime.now(timezone.utc) + timedelta(days=14)).replace(microsecond=0).isoformat().replace("+00:00", "Z")
                tx.execute(
                    "INSERT INTO sessions (id, user_id, token_hash, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                    (sess_id, user["id"], hash_secret(token), csrf, s_exp, now),
                )
            tx.execute(
                "UPDATE device_authorizations SET status = 'approved', approved_user_id = ?, issued_token = ? WHERE user_code = ?",
                (user["id"], token, code),
            )
        return {"approved": True, "userCode": code, "clientName": row["client_name"], "scopeType": row["scope_type"]}

    def poll_device_auth(self, device_code: str) -> Dict[str, Any]:
        if not device_code:
            raise CollabError(400, "VALIDATION_ERROR", "deviceCode is required.")
        dhash = hash_secret(device_code)
        now_dt = datetime.now(timezone.utc)
        with self.db.transaction(write=True) as tx:
            row = tx.fetchone("SELECT * FROM device_authorizations WHERE device_code_hash = ?", (dhash,))
            if row is None:
                raise CollabError(404, "NOT_FOUND", "Device authorization not found.")
            exp = parse_iso(row["expires_at"])
            if exp and exp <= now_dt and row["status"] == "pending":
                tx.execute("UPDATE device_authorizations SET status = 'expired' WHERE device_code_hash = ?", (dhash,))
                return {"status": "expired"}
            if row["status"] == "pending":
                return {"status": "pending"}
            if row["status"] == "approved" and row["issued_token"]:
                token = row["issued_token"]
                tx.execute(
                    "UPDATE device_authorizations SET status = 'consumed', issued_token = NULL WHERE device_code_hash = ?",
                    (dhash,),
                )
                return {
                    "status": "approved",
                    "scopeType": row["scope_type"],
                    "token": token,
                    "instanceId": self.db.get_instance_id(),
                }
            return {"status": row["status"]}

    # ── Blob GC ───────────────────────────────────────────────────────────

    def run_blob_gc(self, quarantine_grace_seconds: int = 3600) -> Dict[str, int]:
        now = utcnow_iso()
        now_dt = datetime.now(timezone.utc)
        quarantined = 0
        deleted = 0
        keys_to_delete: List[str] = []
        with self.db.transaction(write=True) as tx:
            # Mark expired pending uploads
            tx.execute(
                "UPDATE uploads SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?",
                (now,),
            )
            unreferenced = tx.fetchall(
                """
                SELECT b.workspace_id, b.sha256, b.storage_key, b.quarantined_at
                FROM blobs b
                WHERE NOT EXISTS (
                    SELECT 1 FROM revision_artifacts ra
                    WHERE ra.workspace_id = b.workspace_id AND ra.blob_sha256 = b.sha256
                )
                AND NOT EXISTS (
                    SELECT 1 FROM uploads u
                    WHERE u.workspace_id = b.workspace_id AND u.sha256 = b.sha256
                      AND u.status = 'validated' AND u.expires_at > ?
                )
                """,
                (now,),
            )
            for row in unreferenced:
                q_at = parse_iso(row["quarantined_at"])
                if q_at is None:
                    tx.execute(
                        "UPDATE blobs SET quarantined_at = ? WHERE workspace_id = ? AND sha256 = ?",
                        (now, row["workspace_id"], row["sha256"]),
                    )
                    quarantined += 1
                elif (now_dt - q_at).total_seconds() >= quarantine_grace_seconds:
                    tx.execute(
                        "DELETE FROM blobs WHERE workspace_id = ? AND sha256 = ?",
                        (row["workspace_id"], row["sha256"]),
                    )
                    keys_to_delete.append(row["storage_key"])
                    deleted += 1
        for key in keys_to_delete:
            self.store.delete(key)
        return {"quarantined": quarantined, "deleted": deleted}

    @staticmethod
    def _validate_pin(frame_index: Optional[int], x: Optional[int], y: Optional[int]) -> None:
        for name, val in (("frameIndex", frame_index), ("x", x), ("y", y)):
            if val is not None:
                if not isinstance(val, int) or isinstance(val, bool) or val < 0 or val > 16384:
                    raise CollabError(400, "VALIDATION_ERROR", f"{name} must be a non-negative integer.")

    @staticmethod
    def _format_comment(row: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "id": row["id"],
            "cardId": row["card_id"],
            "revisionId": row["revision_id"],
            "authorId": row["author_id"],
            "authorName": row["author_name"],
            "audience": row["audience"],
            "body": row["body"],
            "frameIndex": row["frame_index"],
            "x": row["x"],
            "y": row["y"],
            "createdAt": row["created_at"],
        }
