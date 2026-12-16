"""Framework-agnostic HTTP router and stdlib server for ClastarStudio Collaboration API."""

from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import pathlib
import re
import urllib.parse
from typing import Any, Dict, Iterator, List, Optional, Tuple

from .auth import AuthManager, OIDCConfig
from .db import Database
from .errors import CollabError
from .service import CollabService
from .storage import BlobStore, LocalBlobStore, S3BlobStore
from .validators import MAX_OBJECT_BYTES

API_PREFIX = "/api/collab/v1"


@dataclass
class HttpResponse:
    status: int
    headers: Dict[str, str] = field(default_factory=dict)
    body: Optional[bytes] = None
    stream: Optional[Iterator[bytes]] = None
    set_cookies: List[str] = field(default_factory=list)


def json_response(status: int, payload: Any, extra_headers: Optional[Dict[str, str]] = None, set_cookies: Optional[List[str]] = None) -> HttpResponse:
    raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    headers = {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "private, no-store",
        "Content-Length": str(len(raw)),
    }
    if extra_headers:
        headers.update(extra_headers)
    return HttpResponse(status=status, headers=headers, body=raw, set_cookies=list(set_cookies or ()))


class CollabRouter:
    def __init__(self, service: CollabService):
        self.service = service
        self.auth = service.auth

    def _require_session(self, headers: Dict[str, str], mutating: bool = False) -> Dict[str, Any]:
        sess = self.auth.authenticate_session(headers.get("cookie"))
        if sess is None:
            raise CollabError(401, "UNAUTHORIZED", "Authentication required.")
        if mutating:
            self.auth.verify_write_guards(
                session=sess,
                csrf_header=headers.get("x-csrf-token"),
                origin_header=headers.get("origin"),
                host_header=headers.get("host"),
            )
        return sess

    @staticmethod
    def _parse_json_body(body: bytes) -> Dict[str, Any]:
        if not body:
            return {}
        try:
            parsed = json.loads(body.decode("utf-8"))
        except Exception as exc:
            raise CollabError(400, "VALIDATION_ERROR", f"Invalid JSON request body: {exc}")
        if not isinstance(parsed, dict):
            raise CollabError(400, "VALIDATION_ERROR", "JSON request body must be an object.")
        return parsed

    def dispatch(
        self,
        method: str,
        raw_path: str,
        headers: Dict[str, str],
        body: bytes = b"",
    ) -> HttpResponse:
        norm_headers = {k.lower(): v for k, v in headers.items()}
        parsed = urllib.parse.urlsplit(raw_path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query, keep_blank_values=False)

        if path == "/healthz" and method == "GET":
            return json_response(200, {"ok": True, "instanceId": self.service.db.get_instance_id()})

        if not path.startswith(API_PREFIX):
            return json_response(404, CollabError(404, "NOT_FOUND", "Endpoint not found.").to_payload())

        sub = path[len(API_PREFIX) :] or "/"
        idem_key = norm_headers.get("idempotency-key")
        if idem_key is not None:
            idem_key = idem_key.strip()
            if not (8 <= len(idem_key) <= 128):
                return json_response(400, CollabError(400, "VALIDATION_ERROR", "Idempotency-Key must be 8..128 characters.").to_payload())

        try:
            return self._route(method.upper(), sub, query, norm_headers, body, idem_key)
        except CollabError as err:
            return json_response(err.status, err.to_payload())
        except Exception as exc:
            return json_response(500, {"code": "INTERNAL_ERROR", "message": str(exc), "details": {}})

    def _route(
        self,
        method: str,
        sub: str,
        query: Dict[str, List[str]],
        headers: Dict[str, str],
        body: bytes,
        idem_key: Optional[str],
    ) -> HttpResponse:
        # ── Instance & Auth ───────────────────────────────────────────────
        if sub == "/instance" and method == "GET":
            return json_response(200, self.service.get_instance_info())

        if sub == "/session" and method == "GET":
            sess = self.auth.authenticate_session(headers.get("cookie"))
            if sess is None:
                return json_response(200, {
                    "authenticated": False,
                    "instanceId": self.service.db.get_instance_id(),
                    "csrfToken": None,
                    "user": None,
                    "authModes": self.auth.auth_modes(),
                })
            return json_response(200, {
                "authenticated": True,
                "instanceId": self.service.db.get_instance_id(),
                "csrfToken": sess["csrfToken"],
                "user": sess["user"],
                "authModes": self.auth.auth_modes(),
            })

        if sub == "/auth/oidc/login" and method == "GET":
            redirect_url, _ = self.auth.start_oidc_login()
            return HttpResponse(status=302, headers={"Location": redirect_url, "Cache-Control": "private, no-store"}, body=b"")

        if sub == "/auth/oidc/callback" and method == "GET":
            code = (query.get("code") or [""])[0]
            state = (query.get("state") or [""])[0]
            created = self.auth.complete_oidc_callback(code=code, state=state)
            return HttpResponse(
                status=302,
                headers={"Location": "/", "Cache-Control": "private, no-store"},
                body=b"",
                set_cookies=[self.auth.build_set_cookie(created["sessionToken"])],
            )

        if sub == "/auth/dev/login" and method == "POST":
            data = self._parse_json_body(body)
            created = self.auth.dev_login(
                email=data.get("email", ""),
                display_name=data.get("displayName"),
                subject=data.get("subject"),
            )
            return json_response(
                200,
                {
                    "authenticated": True,
                    "instanceId": self.service.db.get_instance_id(),
                    "csrfToken": created["csrfToken"],
                    "user": created["user"],
                },
                set_cookies=[self.auth.build_set_cookie(created["sessionToken"])],
            )

        if sub == "/auth/logout" and method == "POST":
            self._require_session(headers, mutating=True)
            self.auth.revoke_session(headers.get("cookie"))
            return json_response(200, {"loggedOut": True}, set_cookies=[self.auth.build_clear_cookie()])

        if sub == "/auth/device/start" and method == "POST":
            data = self._parse_json_body(body)
            return json_response(
                201,
                self.service.start_device_auth(
                    client_name=data.get("clientName", "Clastar Desktop"),
                    scope_type=data.get("scopeType", "session"),
                    workspace_id=data.get("workspaceId"),
                ),
            )

        if sub == "/auth/device/approve" and method == "POST":
            sess = self._require_session(headers, mutating=True)
            data = self._parse_json_body(body)
            return json_response(
                200,
                self.service.approve_device_auth(
                    sess["user"],
                    user_code=data.get("userCode", ""),
                    workspace_id=data.get("workspaceId"),
                ),
            )

        if sub == "/auth/device/poll" and method == "POST":
            data = self._parse_json_body(body)
            return json_response(200, self.service.poll_device_auth(data.get("deviceCode", "")))

        # ── Agent Read-Only Delivery Endpoints ────────────────────────────
        if sub == "/agent/assets" and method == "GET":
            agent = self.auth.authenticate_agent(headers.get("authorization"))
            return json_response(
                200,
                self.service.agent_search_assets(
                    agent,
                    workspace_id=(query.get("workspaceId") or [None])[0],
                    q=(query.get("q") or [None])[0],
                    resource_location=(query.get("resourceLocation") or [None])[0],
                    limit=int((query.get("limit") or ["25"])[0]),
                    cursor=(query.get("cursor") or [None])[0],
                ),
            )

        m = re.fullmatch(r"/agent/assets/([^/]+)/([^/]+)/([^/]+)", sub)
        if m and method == "GET":
            agent = self.auth.authenticate_agent(headers.get("authorization"))
            return json_response(200, self.service.agent_get_asset(agent, m.group(1), m.group(2), m.group(3)))

        m = re.fullmatch(r"/agent/assets/([^/]+)/([^/]+)/([^/]+)/artifacts/([^/]+)", sub)
        if m and method == "GET":
            agent = self.auth.authenticate_agent(headers.get("authorization"))
            ctype, sha, size, stream = self.service.agent_download_artifact(agent, m.group(1), m.group(2), m.group(3), m.group(4))
            return HttpResponse(
                status=200,
                headers={
                    "Content-Type": ctype,
                    "Content-Length": str(size),
                    "ETag": f'"{sha}"',
                    "X-Content-SHA256": sha,
                    "Cache-Control": "private, no-store",
                },
                stream=stream,
            )

        # ── Workspaces & Members ──────────────────────────────────────────
        if sub == "/workspaces" and method == "GET":
            sess = self._require_session(headers, mutating=False)
            return json_response(200, self.service.list_workspaces(sess["user"]))

        if sub == "/workspaces" and method == "POST":
            sess = self._require_session(headers, mutating=True)
            data = self._parse_json_body(body)
            return json_response(201, self.service.create_workspace(sess["user"], data.get("name", "")))

        m = re.fullmatch(r"/workspaces/([^/]+)/invitations", sub)
        if m and method == "POST":
            sess = self._require_session(headers, mutating=True)
            data = self._parse_json_body(body)
            return json_response(
                201,
                self.service.create_invitation(
                    sess["user"],
                    m.group(1),
                    email=data.get("email", ""),
                    role=data.get("role", ""),
                    allow_source_download=bool(data.get("allowSourceDownload", False)),
                    expires_in_hours=int(data.get("expiresInHours", 168)),
                ),
            )

        m = re.fullmatch(r"/invitations/([^/]+)/accept", sub)
        if m and method == "POST":
            sess = self._require_session(headers, mutating=True)
            return json_response(200, self.service.accept_invitation(sess["user"], m.group(1)))

        m = re.fullmatch(r"/workspaces/([^/]+)/members/([^/]+)", sub)
        if m and method == "PATCH":
            sess = self._require_session(headers, mutating=True)
            data = self._parse_json_body(body)
            return json_response(
                200,
                self.service.update_member(
                    sess["user"],
                    m.group(1),
                    m.group(2),
                    role=data.get("role"),
                    allow_source_download=data.get("allowSourceDownload"),
                ),
            )
        if m and method == "DELETE":
            sess = self._require_session(headers, mutating=True)
            return json_response(200, self.service.remove_member(sess["user"], m.group(1), m.group(2)))

        # ── Snapshot & Events ─────────────────────────────────────────────
        m = re.fullmatch(r"/workspaces/([^/]+)/snapshot", sub)
        if m and method == "GET":
            sess = self._require_session(headers, mutating=False)
            return json_response(200, self.service.get_workspace_snapshot(sess["user"], m.group(1)))

        m = re.fullmatch(r"/workspaces/([^/]+)/events", sub)
        if m and method == "GET":
            sess = self._require_session(headers, mutating=False)
            after = int((query.get("after") or ["0"])[0])
            limit = int((query.get("limit") or ["100"])[0])
            return json_response(200, self.service.get_workspace_events(sess["user"], m.group(1), after=after, limit=limit))

        m = re.fullmatch(r"/workspaces/([^/]+)/stream", sub)
        if m and method == "GET":
            sess = self._require_session(headers, mutating=False)
            timeout_sec = float((query.get("timeout") or ["25"])[0])
            max_events = int((query.get("maxEvents") or ["0"])[0])
            stream = self.service.stream_workspace_wakeups(sess["user"], m.group(1), timeout_sec=timeout_sec, max_events=max_events)
            return HttpResponse(
                status=200,
                headers={
                    "Content-Type": "text/event-stream; charset=utf-8",
                    "Cache-Control": "private, no-store, no-cache",
                    "X-Accel-Buffering": "no",
                },
                stream=stream,
            )

        # ── Uploads ───────────────────────────────────────────────────────
        m = re.fullmatch(r"/workspaces/([^/]+)/uploads", sub)
        if m and method == "POST":
            sess = self._require_session(headers, mutating=True)
            data = self._parse_json_body(body)
            return json_response(
                201,
                self.service.create_upload(
                    sess["user"],
                    m.group(1),
                    kind=data.get("kind", ""),
                    sha256=data.get("sha256", ""),
                    size=data.get("size", 0),
                ),
            )

        m = re.fullmatch(r"/workspaces/([^/]+)/uploads/([^/]+)/content", sub)
        if m and method == "PUT":
            sess = self._require_session(headers, mutating=True)
            return json_response(200, self.service.put_upload_content(sess["user"], m.group(1), m.group(2), body))

        # ── Cards & Revisions ─────────────────────────────────────────────
        m = re.fullmatch(r"/workspaces/([^/]+)/cards", sub)
        if m and method == "POST":
            sess = self._require_session(headers, mutating=True)
            data = self._parse_json_body(body)
            status, payload = self.service.create_card(
                sess["user"],
                m.group(1),
                title=data.get("title", ""),
                kind=data.get("kind", "minecraft.texture"),
                idempotency_key=idem_key,
            )
            return json_response(status, payload)

        m = re.fullmatch(r"/workspaces/([^/]+)/cards/([^/]+)/revisions", sub)
        if m and method == "GET":
            sess = self._require_session(headers, mutating=False)
            return json_response(200, self.service.list_card_revisions(sess["user"], m.group(1), m.group(2)))
        if m and method == "POST":
            sess = self._require_session(headers, mutating=True)
            data = self._parse_json_body(body)
            status, payload = self.service.create_revision(
                sess["user"],
                m.group(1),
                m.group(2),
                base_revision_id=data.get("baseRevisionId"),
                manifest=data.get("manifest"),
                uploads=data.get("uploads"),
                idempotency_key=idem_key,
            )
            return json_response(status, payload)

        m = re.fullmatch(r"/workspaces/([^/]+)/cards/([^/]+)/revisions/([^/]+)", sub)
        if m and method == "GET":
            sess = self._require_session(headers, mutating=False)
            return json_response(200, self.service.get_revision(sess["user"], m.group(1), m.group(2), m.group(3)))

        m = re.fullmatch(r"/workspaces/([^/]+)/cards/([^/]+)/revisions/([^/]+)/artifacts/([^/]+)", sub)
        if m and method == "GET":
            sess = self._require_session(headers, mutating=False)
            ctype, sha, size, stream = self.service.download_revision_artifact(
                sess["user"], m.group(1), m.group(2), m.group(3), m.group(4)
            )
            return HttpResponse(
                status=200,
                headers={
                    "Content-Type": ctype,
                    "Content-Length": str(size),
                    "ETag": f'"{sha}"',
                    "X-Content-SHA256": sha,
                    "Cache-Control": "private, no-store",
                },
                stream=stream,
            )

        m = re.fullmatch(r"/workspaces/([^/]+)/cards/([^/]+)/revisions/([^/]+)/comments", sub)
        if m and method == "POST":
            sess = self._require_session(headers, mutating=True)
            data = self._parse_json_body(body)
            status, payload = self.service.create_comment(
                sess["user"],
                m.group(1),
                m.group(2),
                m.group(3),
                body=data.get("body", ""),
                frame_index=data.get("frameIndex"),
                x=data.get("x"),
                y=data.get("y"),
                idempotency_key=idem_key,
            )
            return json_response(status, payload)

        m = re.fullmatch(r"/workspaces/([^/]+)/cards/([^/]+)/revisions/([^/]+)/review", sub)
        if m and method == "PUT":
            sess = self._require_session(headers, mutating=True)
            data = self._parse_json_body(body)
            status, payload = self.service.submit_review(
                sess["user"],
                m.group(1),
                m.group(2),
                m.group(3),
                decision=data.get("decision", ""),
                expected_status=data.get("expectedStatus"),
                note=data.get("note"),
                idempotency_key=idem_key,
            )
            return json_response(status, payload)

        m = re.fullmatch(r"/workspaces/([^/]+)/cards/([^/]+)/revisions/([^/]+)/assignee", sub)
        if m and method == "PATCH":
            sess = self._require_session(headers, mutating=True)
            data = self._parse_json_body(body)
            return json_response(
                200,
                self.service.assign_reviewer(sess["user"], m.group(1), m.group(2), m.group(3), data.get("assigneeId")),
            )

        m = re.fullmatch(r"/workspaces/([^/]+)/cards/([^/]+)/conflict-branches", sub)
        if m and method == "GET":
            sess = self._require_session(headers, mutating=False)
            return json_response(200, self.service.list_conflict_branches(sess["user"], m.group(1), m.group(2)))
        if m and method == "POST":
            sess = self._require_session(headers, mutating=True)
            data = self._parse_json_body(body)
            return json_response(
                201,
                self.service.create_conflict_branch(
                    sess["user"],
                    m.group(1),
                    m.group(2),
                    base_revision_id=data.get("baseRevisionId"),
                    manifest=data.get("manifest"),
                    uploads=data.get("uploads"),
                    title=data.get("title"),
                ),
            )

        m = re.fullmatch(r"/workspaces/([^/]+)/cards/([^/]+)/conflict-branches/([^/]+)", sub)
        if m and method == "PATCH":
            sess = self._require_session(headers, mutating=True)
            data = self._parse_json_body(body)
            return json_response(
                200,
                self.service.update_conflict_branch_status(sess["user"], m.group(1), m.group(2), m.group(3), data.get("status", "")),
            )

        m = re.fullmatch(r"/workspaces/([^/]+)/cards/([^/]+)/release", sub)
        if m and method == "PUT":
            sess = self._require_session(headers, mutating=True)
            data = self._parse_json_body(body)
            status, payload = self.service.publish_release(
                sess["user"],
                m.group(1),
                m.group(2),
                revision_id=data.get("revisionId", ""),
                expected_released_revision_id=data.get("expectedReleasedRevisionId"),
                idempotency_key=idem_key,
            )
            return json_response(status, payload)

        m = re.fullmatch(r"/workspaces/([^/]+)/cards/([^/]+)/releases/([^/]+)", sub)
        if m and method == "DELETE":
            sess = self._require_session(headers, mutating=True)
            return json_response(200, self.service.withdraw_release(sess["user"], m.group(1), m.group(2), m.group(3)))

        # ── Single-Card Shares ────────────────────────────────────────────
        m = re.fullmatch(r"/workspaces/([^/]+)/cards/([^/]+)/shares", sub)
        if m and method == "POST":
            sess = self._require_session(headers, mutating=True)
            data = self._parse_json_body(body)
            return json_response(
                201,
                self.service.create_card_share(
                    sess["user"],
                    m.group(1),
                    m.group(2),
                    revision_id=data.get("revisionId", ""),
                    invited_email=data.get("email", ""),
                    allow_comments=bool(data.get("allowComments", False)),
                    allow_source_download=bool(data.get("allowSourceDownload", False)),
                    expires_in_hours=data.get("expiresInHours", 168),
                ),
            )

        m = re.fullmatch(r"/card-shares/([^/]+)", sub)
        if m and method == "GET":
            sess = self._require_session(headers, mutating=False)
            return json_response(200, self.service.get_card_share(sess["user"], m.group(1)))
        if m and method == "DELETE":
            sess = self._require_session(headers, mutating=True)
            return json_response(200, self.service.revoke_card_share(sess["user"], m.group(1)))

        m = re.fullmatch(r"/card-shares/([^/]+)/artifacts/([^/]+)", sub)
        if m and method == "GET":
            sess = self._require_session(headers, mutating=False)
            ctype, sha, size, stream = self.service.download_share_artifact(sess["user"], m.group(1), m.group(2))
            return HttpResponse(
                status=200,
                headers={
                    "Content-Type": ctype,
                    "Content-Length": str(size),
                    "ETag": f'"{sha}"',
                    "X-Content-SHA256": sha,
                    "Cache-Control": "private, no-store",
                },
                stream=stream,
            )

        m = re.fullmatch(r"/card-shares/([^/]+)/comments", sub)
        if m and method == "POST":
            sess = self._require_session(headers, mutating=True)
            data = self._parse_json_body(body)
            return json_response(
                201,
                self.service.create_share_comment(
                    sess["user"],
                    m.group(1),
                    body=data.get("body", ""),
                    frame_index=data.get("frameIndex"),
                    x=data.get("x"),
                    y=data.get("y"),
                ),
            )

        # ── Agent Grants ──────────────────────────────────────────────────
        if sub == "/agent-grants" and method == "GET":
            sess = self._require_session(headers, mutating=False)
            return json_response(200, self.service.list_agent_grants(sess["user"]))
        if sub == "/agent-grants" and method == "POST":
            sess = self._require_session(headers, mutating=True)
            data = self._parse_json_body(body)
            return json_response(
                201,
                self.service.create_agent_grant(
                    sess["user"],
                    scope_type=data.get("scopeType", "workspace"),
                    workspace_id=data.get("workspaceId"),
                    share_id=data.get("shareId"),
                    label=data.get("label", "PC Agent"),
                    expires_in_days=int(data.get("expiresInDays", 30)),
                ),
            )

        m = re.fullmatch(r"/agent-grants/([^/]+)", sub)
        if m and method == "DELETE":
            sess = self._require_session(headers, mutating=True)
            return json_response(200, self.service.revoke_agent_grant(sess["user"], m.group(1)))

        raise CollabError(404, "NOT_FOUND", "Endpoint not found.")


def build_service(
    *,
    db_dsn: str,
    blob_dir: Optional[str] = None,
    s3_bucket: Optional[str] = None,
    s3_endpoint: Optional[str] = None,
    s3_access_key: Optional[str] = None,
    s3_secret_key: Optional[str] = None,
    s3_region: Optional[str] = None,
    instance_id: Optional[str] = None,
    allow_dev_auth: bool = False,
    secure_cookies: bool = True,
    allowed_origins: Optional[set[str]] = None,
    oidc: Optional[OIDCConfig] = None,
) -> CollabService:
    db = Database(db_dsn, instance_id=instance_id)
    if s3_bucket:
        store: BlobStore = S3BlobStore(
            bucket=s3_bucket,
            endpoint_url=s3_endpoint,
            region_name=s3_region,
            access_key=s3_access_key,
            secret_key=s3_secret_key,
        )
    else:
        store = LocalBlobStore(blob_dir or pathlib.Path(".collab-data/blobs"))
    auth = AuthManager(
        db=db,
        oidc=oidc,
        allowed_origins=allowed_origins,
        allow_dev_auth=allow_dev_auth,
        secure_cookies=secure_cookies,
    )
    return CollabService(db=db, store=store, auth=auth)


def build_service_from_env() -> CollabService:
    data_dir = pathlib.Path(os.environ.get("COLLAB_DATA_DIR", ".collab-data")).resolve()
    dsn = os.environ.get("DATABASE_URL") or f"sqlite:///{data_dir / 'collab.sqlite3'}"
    origins = {o.strip() for o in os.environ.get("COLLAB_ALLOWED_ORIGINS", "").split(",") if o.strip()}
    oidc = OIDCConfig(
        issuer=os.environ.get("OIDC_ISSUER", ""),
        client_id=os.environ.get("OIDC_CLIENT_ID", ""),
        client_secret=os.environ.get("OIDC_CLIENT_SECRET", ""),
        authorization_endpoint=os.environ.get("OIDC_AUTH_ENDPOINT", ""),
        token_endpoint=os.environ.get("OIDC_TOKEN_ENDPOINT", ""),
        userinfo_endpoint=os.environ.get("OIDC_USERINFO_ENDPOINT", ""),
        redirect_uri=os.environ.get("OIDC_REDIRECT_URI", ""),
    )
    return build_service(
        db_dsn=dsn,
        blob_dir=os.environ.get("COLLAB_BLOB_DIR") or str(data_dir / "blobs"),
        s3_bucket=os.environ.get("COLLAB_S3_BUCKET") or None,
        s3_endpoint=os.environ.get("COLLAB_S3_ENDPOINT") or None,
        s3_access_key=os.environ.get("COLLAB_S3_ACCESS_KEY") or None,
        s3_secret_key=os.environ.get("COLLAB_S3_SECRET_KEY") or None,
        s3_region=os.environ.get("COLLAB_S3_REGION") or None,
        instance_id=os.environ.get("COLLAB_INSTANCE_ID") or None,
        allow_dev_auth=os.environ.get("COLLAB_ALLOW_DEV_AUTH", "0") == "1",
        secure_cookies=os.environ.get("COLLAB_SECURE_COOKIES", "1") != "0",
        allowed_origins=origins,
        oidc=oidc,
    )


def make_stdlib_server(router: CollabRouter, host: str = "127.0.0.1", port: int = 8780) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        def _handle(self) -> None:
            length = int(self.headers.get("Content-Length") or "0")
            if length > MAX_OBJECT_BYTES + 1024 * 1024:
                resp = json_response(413, {"code": "PAYLOAD_TOO_LARGE", "message": "Request body exceeds limit.", "details": {}})
            else:
                body = self.rfile.read(length) if length > 0 else b""
                hdrs = {k: v for k, v in self.headers.items()}
                resp = router.dispatch(self.command, self.path, hdrs, body)
            self.send_response(resp.status)
            for k, v in resp.headers.items():
                self.send_header(k, v)
            for c in resp.set_cookies:
                self.send_header("Set-Cookie", c)
            self.end_headers()
            if resp.stream is not None:
                for chunk in resp.stream:
                    self.wfile.write(chunk)
            elif resp.body:
                self.wfile.write(resp.body)

        do_GET = _handle
        do_POST = _handle
        do_PUT = _handle
        do_PATCH = _handle
        do_DELETE = _handle

        def log_message(self, format: str, *args: Any) -> None:
            if os.environ.get("COLLAB_SILENT_LOGS") == "1":
                return
            super().log_message(format, *args)

    return ThreadingHTTPServer((host, port), Handler)


if __name__ == "__main__":
    svc = build_service_from_env()
    router = CollabRouter(svc)
    host = os.environ.get("COLLAB_HOST", "127.0.0.1")
    port = int(os.environ.get("COLLAB_PORT", "8780"))
    server = make_stdlib_server(router, host=host, port=port)
    print(f"ClastarStudio Collab Service listening on http://{host}:{port} (instance={svc.db.get_instance_id()})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        svc.db.close()
