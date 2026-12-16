"""Comprehensive backend tests for ClastarStudio Collaboration Service (Phase 1A & Section 9)."""

import hashlib
import json
import pathlib
import shutil
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[3]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from services.collab.app.auth import OIDCConfig
from services.collab.app.http_app import CollabRouter, build_service

FIXTURES = ROOT / "contracts" / "collab" / "fixtures"


class SessionClient:
    """Thin stateful HTTP test helper simulating one browser user."""

    def __init__(self, router: CollabRouter, origin: str = "https://studio.local"):
        self.router = router
        self.origin = origin
        self.cookie = ""
        self.csrf = ""
        self.user = None

    def req(self, method: str, path: str, body=None, headers=None, raw_bytes=None):
        hdrs = {"Host": "studio.local"}
        if self.cookie:
            hdrs["Cookie"] = self.cookie
        if method in ("POST", "PUT", "PATCH", "DELETE"):
            hdrs["Origin"] = self.origin
            if self.csrf:
                hdrs["X-CSRF-Token"] = self.csrf
        if headers:
            hdrs.update(headers)
        if raw_bytes is not None:
            payload = raw_bytes
        elif body is not None:
            payload = json.dumps(body).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
        else:
            payload = b""
        resp = self.router.dispatch(method, "/api/collab/v1" + path, hdrs, payload)
        for c in resp.set_cookies:
            pair = c.split(";", 1)[0]
            if pair.endswith("="):
                self.cookie = ""
            else:
                self.cookie = pair
        data = b"".join(resp.stream) if resp.stream is not None else (resp.body or b"")
        parsed = None
        if resp.headers.get("Content-Type", "").startswith("application/json") and data:
            parsed = json.loads(data.decode("utf-8"))
        return resp.status, parsed, data, resp.headers

    def login(self, email: str, display_name: str):
        st, body, _, _ = self.req("POST", "/auth/dev/login", {"email": email, "displayName": display_name})
        assert st == 200, (st, body)
        self.csrf = body["csrfToken"]
        self.user = body["user"]
        return body["user"]


def load_fixture(name: str):
    fdir = FIXTURES / name
    manifest = json.loads((fdir / "manifest.json").read_text(encoding="utf-8"))
    files = {
        "source": (fdir / "source.pwtex.json").read_bytes(),
        "texture": (fdir / "texture.png").read_bytes(),
    }
    mcmeta_path = fdir / "texture.png.mcmeta"
    if mcmeta_path.is_file():
        files["animationMeta"] = mcmeta_path.read_bytes()
    return manifest, files


def upload_fixture(client: SessionClient, ws_id: str, manifest: dict, files: dict):
    uploads = {}
    for kind, raw in files.items():
        sha = hashlib.sha256(raw).hexdigest()
        st, up, _, _ = client.req("POST", f"/workspaces/{ws_id}/uploads", {"kind": kind, "sha256": sha, "size": len(raw)})
        assert st == 201, (kind, st, up)
        up_id = up["upload"]["id"]
        if up["upload"]["status"] != "validated":
            st2, up2, _, _ = client.req("PUT", f"/workspaces/{ws_id}/uploads/{up_id}/content", raw_bytes=raw)
            assert st2 == 200, (kind, st2, up2)
        uploads[kind] = up_id
    return uploads


class CollabBackendTests(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="clastar-collab-test-")).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.service = build_service(
            db_dsn=f"sqlite:///{self.tmp / 'collab.db'}",
            blob_dir=str(self.tmp / "blobs"),
            allow_dev_auth=True,
            secure_cookies=False,
            allowed_origins={"https://studio.local"},
            oidc=OIDCConfig(
                issuer="https://idp.example.com",
                client_id="clastar-web",
                client_secret="secret",
                authorization_endpoint="https://idp.example.com/auth",
                token_endpoint="https://idp.example.com/token",
                redirect_uri="https://studio.local/api/collab/v1/auth/oidc/callback",
            ),
        )
        self.addCleanup(self.service.db.close)
        self.router = CollabRouter(self.service)
        self.owner = SessionClient(self.router)
        self.editor = SessionClient(self.router)
        self.outsider = SessionClient(self.router)
        self.guest = SessionClient(self.router)
        self.owner.login("lead@example.com", "Lead Reviewer")
        self.editor.login("artist@example.com", "Android Artist")
        self.outsider.login("outsider@example.com", "Outsider")
        self.guest.login("guest@example.com", "External Guest")

    def _setup_workspace_with_editor(self):
        st, ws_res, _, _ = self.owner.req("POST", "/workspaces", {"name": "Sea Mod Team"})
        self.assertEqual(st, 201)
        ws_id = ws_res["workspace"]["id"]
        st, inv_res, _, _ = self.owner.req(
            "POST",
            f"/workspaces/{ws_id}/invitations",
            {"email": "artist@example.com", "role": "editor"},
        )
        self.assertEqual(st, 201)
        inv_id = inv_res["invitation"]["id"]
        # Outsider cannot accept artist's invite
        st_bad, _, _, _ = self.outsider.req("POST", f"/invitations/{inv_id}/accept")
        self.assertEqual(st_bad, 404)
        st, acc, _, _ = self.editor.req("POST", f"/invitations/{inv_id}/accept")
        self.assertEqual(st, 200)
        self.assertEqual(acc["membership"]["role"], "editor")
        return ws_id

    def test_full_review_publish_pinned_ref_and_withdrawal(self):
        ws_id = self._setup_workspace_with_editor()
        m1, f1 = load_fixture("animated_sea_singularity")
        m2, f2 = load_fixture("conflict_variant")

        # Editor creates card and commits rev1
        st, card_res, _, _ = self.editor.req(
            "POST",
            f"/workspaces/{ws_id}/cards",
            {"title": "海蓝奇点"},
            headers={"Idempotency-Key": "card-create-key-0001"},
        )
        self.assertEqual(st, 201)
        card_id = card_res["card"]["id"]

        uploads1 = upload_fixture(self.editor, ws_id, m1, f1)
        st, rev1_res, _, _ = self.editor.req(
            "POST",
            f"/workspaces/{ws_id}/cards/{card_id}/revisions",
            {"baseRevisionId": None, "manifest": m1, "uploads": uploads1},
            headers={"Idempotency-Key": "rev-commit-key-0001"},
        )
        self.assertEqual(st, 201)
        rev1_id = rev1_res["revision"]["id"]

        # Reviewer comments on frame 3 (x=7, y=7) and requests changes
        st, cm_res, _, _ = self.owner.req(
            "POST",
            f"/workspaces/{ws_id}/cards/{card_id}/revisions/{rev1_id}/comments",
            {"body": "第3帧波纹亮一点", "frameIndex": 3, "x": 7, "y": 7},
            headers={"Idempotency-Key": "cm-key-0001"},
        )
        self.assertEqual(st, 201)
        self.assertEqual(cm_res["comment"]["frameIndex"], 3)

        st, revw, _, _ = self.owner.req(
            "PUT",
            f"/workspaces/{ws_id}/cards/{card_id}/revisions/{rev1_id}/review",
            {"decision": "changes_requested", "expectedStatus": "pending", "note": "调整高光"},
        )
        self.assertEqual(st, 200)
        self.assertEqual(revw["review"]["status"], "changes_requested")

        # Cannot publish unapproved revision
        st_unapp, err_unapp, _, _ = self.owner.req(
            "PUT",
            f"/workspaces/{ws_id}/cards/{card_id}/release",
            {"revisionId": rev1_id, "expectedReleasedRevisionId": None},
        )
        self.assertEqual(st_unapp, 409)
        self.assertEqual(err_unapp["code"], "REVIEW_CONFLICT")

        # Approve and publish rev1
        st, _, _, _ = self.owner.req(
            "PUT",
            f"/workspaces/{ws_id}/cards/{card_id}/revisions/{rev1_id}/review",
            {"decision": "approve", "expectedStatus": "changes_requested"},
        )
        self.assertEqual(st, 200)
        st, rel1, _, _ = self.owner.req(
            "PUT",
            f"/workspaces/{ws_id}/cards/{card_id}/release",
            {"revisionId": rev1_id, "expectedReleasedRevisionId": None},
        )
        self.assertEqual(st, 200)
        self.assertTrue(rel1["release"]["assetRef"].startswith("clastar://asset/"))

        # Create Agent grant
        st, ag_res, _, _ = self.owner.req("POST", "/agent-grants", {"scopeType": "workspace", "workspaceId": ws_id, "label": "PC Dev"})
        self.assertEqual(st, 201)
        agent_hdr = {"Authorization": f"Bearer {ag_res['token']}"}

        # Editor submits rev2, reviewer approves and publishes rev2
        uploads2 = upload_fixture(self.editor, ws_id, m2, f2)
        st, rev2_res, _, _ = self.editor.req(
            "POST",
            f"/workspaces/{ws_id}/cards/{card_id}/revisions",
            {"baseRevisionId": rev1_id, "manifest": m2, "uploads": uploads2},
            headers={"Idempotency-Key": "rev-commit-key-0002"},
        )
        self.assertEqual(st, 201)
        rev2_id = rev2_res["revision"]["id"]
        self.owner.req("PUT", f"/workspaces/{ws_id}/cards/{card_id}/revisions/{rev2_id}/review", {"decision": "approve"})
        st, _, _, _ = self.owner.req(
            "PUT",
            f"/workspaces/{ws_id}/cards/{card_id}/release",
            {"revisionId": rev2_id, "expectedReleasedRevisionId": rev1_id},
        )
        self.assertEqual(st, 200)

        # Pinned rev1 still returns exact rev1 PNG & mcmeta bytes twice even after rev2 is published
        st_a, _, png_v1_a, hdr_a = self.outsider.req(
            "GET", f"/agent/assets/{ws_id}/{card_id}/{rev1_id}/artifacts/texture", headers=agent_hdr
        )
        st_b, _, png_v1_b, _ = self.outsider.req(
            "GET", f"/agent/assets/{ws_id}/{card_id}/{rev1_id}/artifacts/texture", headers=agent_hdr
        )
        self.assertEqual(st_a, 200)
        self.assertEqual(st_b, 200)
        self.assertEqual(png_v1_a, f1["texture"])
        self.assertEqual(png_v1_b, f1["texture"])
        self.assertEqual(hdr_a.get("Cache-Control"), "private, no-store")

        # Agent forbidden from downloading source
        st_src, err_src, _, _ = self.outsider.req(
            "GET", f"/agent/assets/{ws_id}/{card_id}/{rev1_id}/artifacts/source", headers=agent_hdr
        )
        self.assertEqual(st_src, 403)
        self.assertEqual(err_src["code"], "FORBIDDEN")

        # Withdraw rev1 -> rev1 returns 410 RELEASE_WITHDRAWN while rev2 continues working
        st_w, _, _, _ = self.owner.req("DELETE", f"/workspaces/{ws_id}/cards/{card_id}/releases/{rev1_id}")
        self.assertEqual(st_w, 200)
        st_gone, err_gone, _, _ = self.outsider.req("GET", f"/agent/assets/{ws_id}/{card_id}/{rev1_id}", headers=agent_hdr)
        self.assertEqual(st_gone, 410)
        self.assertEqual(err_gone["code"], "RELEASE_WITHDRAWN")

        st_v2, body_v2, _, _ = self.outsider.req("GET", f"/agent/assets/{ws_id}/{card_id}/{rev2_id}", headers=agent_hdr)
        self.assertEqual(st_v2, 200)
        self.assertEqual(body_v2["asset"]["revisionId"], rev2_id)

        # Revoke agent grant -> subsequent request returns 401
        st_rv, _, _, _ = self.owner.req("DELETE", f"/agent-grants/{ag_res['grant']['id']}")
        self.assertEqual(st_rv, 200)
        st_denied, _, _, _ = self.outsider.req("GET", f"/agent/assets/{ws_id}/{card_id}/{rev2_id}", headers=agent_hdr)
        self.assertEqual(st_denied, 401)

    def test_idempotency_replay_conflict_and_expired_upload_recovery(self):
        ws_id = self._setup_workspace_with_editor()
        m1, f1 = load_fixture("static_texture")
        m2, f2 = load_fixture("animated_sea_singularity")
        _, card_res, _, _ = self.editor.req("POST", f"/workspaces/{ws_id}/cards", {"title": "海蓝结晶"})
        card_id = card_res["card"]["id"]

        uploads1 = upload_fixture(self.editor, ws_id, m1, f1)
        # First commit succeeds
        st1, body1, _, _ = self.editor.req(
            "POST",
            f"/workspaces/{ws_id}/cards/{card_id}/revisions",
            {"baseRevisionId": None, "manifest": m1, "uploads": uploads1},
            headers={"Idempotency-Key": "idem-rev-alpha-1"},
        )
        self.assertEqual(st1, 201)

        # Expire upload leases; retrying with SAME idempotency key STILL returns original receipt!
        for uid in uploads1.values():
            self.service.expire_upload_for_test(uid)
        st_replay, body_replay, _, _ = self.editor.req(
            "POST",
            f"/workspaces/{ws_id}/cards/{card_id}/revisions",
            {"baseRevisionId": None, "manifest": m1, "uploads": uploads1},
            headers={"Idempotency-Key": "idem-rev-alpha-1"},
        )
        self.assertEqual(st_replay, 201)
        self.assertEqual(body_replay["revision"]["id"], body1["revision"]["id"])

        # Same idempotency key with DIFFERENT manifest -> 409 IDEMPOTENCY_KEY_REUSED
        st_reused, err_reused, _, _ = self.editor.req(
            "POST",
            f"/workspaces/{ws_id}/cards/{card_id}/revisions",
            {"baseRevisionId": None, "manifest": m2, "uploads": uploads1},
            headers={"Idempotency-Key": "idem-rev-alpha-1"},
        )
        self.assertEqual(st_reused, 409)
        self.assertEqual(err_reused["code"], "IDEMPOTENCY_KEY_REUSED")

        # Concurrent edit from same baseline: owner commits first, editor collides -> 409 HEAD_CONFLICT
        base_id = body1["revision"]["id"]
        owner_up = upload_fixture(self.owner, ws_id, m2, f2)
        editor_up = upload_fixture(self.editor, ws_id, m2, f2)
        st_o, body_o, _, _ = self.owner.req(
            "POST",
            f"/workspaces/{ws_id}/cards/{card_id}/revisions",
            {"baseRevisionId": base_id, "manifest": m2, "uploads": owner_up},
            headers={"Idempotency-Key": "owner-commit-0001"},
        )
        self.assertEqual(st_o, 201)
        st_e, err_e, _, _ = self.editor.req(
            "POST",
            f"/workspaces/{ws_id}/cards/{card_id}/revisions",
            {"baseRevisionId": base_id, "manifest": m2, "uploads": editor_up},
            headers={"Idempotency-Key": "editor-commit-0001"},
        )
        self.assertEqual(st_e, 409)
        self.assertEqual(err_e["code"], "HEAD_CONFLICT")
        self.assertEqual(err_e["details"]["currentHeadRevisionId"], body_o["revision"]["id"])

        # Expired upload before commit returns 410 UPLOAD_EXPIRED; re-acquiring upload allows same Idempotency-Key
        fresh_up = upload_fixture(self.editor, ws_id, m1, f1)
        self.service.expire_upload_for_test(fresh_up["texture"])
        st_exp, err_exp, _, _ = self.editor.req(
            "POST",
            f"/workspaces/{ws_id}/cards/{card_id}/revisions",
            {"baseRevisionId": body_o["revision"]["id"], "manifest": m1, "uploads": fresh_up},
            headers={"Idempotency-Key": "editor-retry-after-expiry"},
        )
        self.assertEqual(st_exp, 410)
        self.assertEqual(err_exp["code"], "UPLOAD_EXPIRED")

        renewed_up = upload_fixture(self.editor, ws_id, m1, f1)
        st_ok, _, _, _ = self.editor.req(
            "POST",
            f"/workspaces/{ws_id}/cards/{card_id}/revisions",
            {"baseRevisionId": body_o["revision"]["id"], "manifest": m1, "uploads": renewed_up},
            headers={"Idempotency-Key": "editor-retry-after-expiry"},
        )
        self.assertEqual(st_ok, 201)

    def test_single_card_share_isolation_and_negative_security_checks(self):
        ws_id = self._setup_workspace_with_editor()
        m1, f1 = load_fixture("static_texture")
        _, card_res, _, _ = self.owner.req("POST", f"/workspaces/{ws_id}/cards", {"title": "海蓝结晶"})
        card_id = card_res["card"]["id"]
        up = upload_fixture(self.owner, ws_id, m1, f1)
        _, rev_res, _, _ = self.owner.req(
            "POST",
            f"/workspaces/{ws_id}/cards/{card_id}/revisions",
            {"baseRevisionId": None, "manifest": m1, "uploads": up},
        )
        rev_id = rev_res["revision"]["id"]
        # Internal team comment must NEVER leak into share
        self.owner.req("POST", f"/workspaces/{ws_id}/cards/{card_id}/revisions/{rev_id}/comments", {"body": "内部评审意见"})

        # Create share for guest@example.com with comments allowed, source download disallowed
        st, sh_res, _, _ = self.owner.req(
            "POST",
            f"/workspaces/{ws_id}/cards/{card_id}/shares",
            {"revisionId": rev_id, "email": "guest@example.com", "allowComments": True, "allowSourceDownload": False},
        )
        self.assertEqual(st, 201)
        share_id = sh_res["share"]["id"]

        # Another logged-in account (outsider) gets 404 NOT_FOUND
        st_out, err_out, _, _ = self.outsider.req("GET", f"/card-shares/{share_id}")
        self.assertEqual(st_out, 404)
        self.assertEqual(err_out["code"], "NOT_FOUND")

        # Guest accesses share, sees 0 team comments, can download PNG, blocked from source, can post share comment
        st_g, body_g, _, _ = self.guest.req("GET", f"/card-shares/{share_id}")
        self.assertEqual(st_g, 200)
        self.assertEqual(body_g["share"]["comments"], [])
        st_png, _, png_bytes, _ = self.guest.req("GET", f"/card-shares/{share_id}/artifacts/texture")
        self.assertEqual(st_png, 200)
        self.assertEqual(png_bytes, f1["texture"])
        st_src, _, _, _ = self.guest.req("GET", f"/card-shares/{share_id}/artifacts/source")
        self.assertEqual(st_src, 403)
        st_cm, _, _, _ = self.guest.req("POST", f"/card-shares/{share_id}/comments", {"body": "外部访客反馈"})
        self.assertEqual(st_cm, 201)

        # Guest cannot view workspace snapshot or events (404)
        st_ws, _, _, _ = self.guest.req("GET", f"/workspaces/{ws_id}/snapshot")
        self.assertEqual(st_ws, 404)
        st_ev, _, _, _ = self.guest.req("GET", f"/workspaces/{ws_id}/events?after=0")
        self.assertEqual(st_ev, 404)

        # Forged artifact kind -> 400; forged card/revision IDs -> 404
        st_kind, _, _, _ = self.owner.req("GET", f"/workspaces/{ws_id}/cards/{card_id}/revisions/{rev_id}/artifacts/bogus")
        self.assertEqual(st_kind, 400)
        st_forged, _, _, _ = self.owner.req("GET", f"/workspaces/{ws_id}/cards/00000000-0000-0000-0000-000000000001/revisions/{rev_id}")
        self.assertEqual(st_forged, 404)

        # Missing CSRF / cross-origin rejected on write
        st_csrf, err_csrf, _, _ = self.owner.req("POST", "/workspaces", {"name": "Bad"}, headers={"X-CSRF-Token": "wrong"})
        self.assertEqual(st_csrf, 403)
        self.assertEqual(err_csrf["code"], "CSRF_INVALID")
        st_orig, err_orig, _, _ = self.owner.req("POST", "/workspaces", {"name": "Bad"}, headers={"Origin": "https://evil.example"})
        self.assertEqual(st_orig, 403)
        self.assertEqual(err_orig["code"], "ORIGIN_MISMATCH")

        # Revoke share -> guest loses access immediately
        st_rev, _, _, _ = self.owner.req("DELETE", f"/card-shares/{share_id}")
        self.assertEqual(st_rev, 200)
        st_after, _, _, _ = self.guest.req("GET", f"/card-shares/{share_id}")
        self.assertEqual(st_after, 404)

    def test_resource_location_uniqueness_last_owner_cursor_expired_and_oidc_pkce(self):
        ws_id = self._setup_workspace_with_editor()
        m1, f1 = load_fixture("static_texture")

        # Cannot remove or demote last owner
        st_rm, err_rm, _, _ = self.owner.req("DELETE", f"/workspaces/{ws_id}/members/{self.owner.user['id']}")
        self.assertEqual(st_rm, 409)
        self.assertEqual(err_rm["code"], "LAST_OWNER_PROTECTED")

        # Two cards cannot publish the same non-empty resourceLocation simultaneously
        _, c1, _, _ = self.owner.req("POST", f"/workspaces/{ws_id}/cards", {"title": "Card 1"})
        _, c2, _, _ = self.owner.req("POST", f"/workspaces/{ws_id}/cards", {"title": "Card 2"})
        up1 = upload_fixture(self.owner, ws_id, m1, f1)
        _, r1, _, _ = self.owner.req("POST", f"/workspaces/{ws_id}/cards/{c1['card']['id']}/revisions", {"baseRevisionId": None, "manifest": m1, "uploads": up1})
        self.owner.req("PUT", f"/workspaces/{ws_id}/cards/{c1['card']['id']}/revisions/{r1['revision']['id']}/review", {"decision": "approve"})
        st_p1, _, _, _ = self.owner.req("PUT", f"/workspaces/{ws_id}/cards/{c1['card']['id']}/release", {"revisionId": r1["revision"]["id"]})
        self.assertEqual(st_p1, 200)

        up2 = upload_fixture(self.owner, ws_id, m1, f1)
        _, r2, _, _ = self.owner.req("POST", f"/workspaces/{ws_id}/cards/{c2['card']['id']}/revisions", {"baseRevisionId": None, "manifest": m1, "uploads": up2})
        self.owner.req("PUT", f"/workspaces/{ws_id}/cards/{c2['card']['id']}/revisions/{r2['revision']['id']}/review", {"decision": "approve"})
        st_p2, err_p2, _, _ = self.owner.req("PUT", f"/workspaces/{ws_id}/cards/{c2['card']['id']}/release", {"revisionId": r2["revision"]["id"]})
        self.assertEqual(st_p2, 409)
        self.assertEqual(err_p2["code"], "RESOURCE_LOCATION_CONFLICT")

        # Cursor compaction returns 410 CURSOR_EXPIRED
        self.service.compact_events(ws_id, keep_after_seq=3)
        st_ev, err_ev, _, _ = self.owner.req("GET", f"/workspaces/{ws_id}/events?after=1")
        self.assertEqual(st_ev, 410)
        self.assertEqual(err_ev["code"], "CURSOR_EXPIRED")

        # OIDC PKCE + state + nonce check
        url, state = self.service.auth.start_oidc_login()
        self.assertIn("code_challenge_method=S256", url)
        sess = self.service.auth.complete_oidc_callback(
            code="auth-code-1",
            state=state,
            exchange_fn=lambda code, verifier, expected_nonce: {
                "iss": "https://idp.example.com",
                "sub": "user-42",
                "nonce": expected_nonce,
                "email": "oidc@example.com",
                "email_verified": True,
                "name": "OIDC User",
            },
        )
        self.assertEqual(sess["user"]["email"], "oidc@example.com")

        # Blob GC quarantine & cleanup of unreferenced uploads
        orphan_bytes = b'{"animation":{"frametime":3}}'
        orphan_sha = hashlib.sha256(orphan_bytes).hexdigest()
        st_u, up_o, _, _ = self.owner.req("POST", f"/workspaces/{ws_id}/uploads", {"kind": "animationMeta", "sha256": orphan_sha, "size": len(orphan_bytes)})
        self.assertEqual(st_u, 201)
        self.owner.req("PUT", f"/workspaces/{ws_id}/uploads/{up_o['upload']['id']}/content", raw_bytes=orphan_bytes)
        self.service.expire_upload_for_test(up_o["upload"]["id"])
        gc1 = self.service.run_blob_gc(quarantine_grace_seconds=0)
        self.assertEqual(gc1["quarantined"], 1)
        gc2 = self.service.run_blob_gc(quarantine_grace_seconds=0)
        self.assertEqual(gc2["deleted"], 1)

    def test_p1_assignee_conflict_branch_sse_and_device_auth(self):
        import threading
        import time

        ws_id = self._setup_workspace_with_editor()
        m1, f1 = load_fixture("static_texture")
        m2, f2 = load_fixture("animated_sea_singularity")

        _, c, _, _ = self.editor.req("POST", f"/workspaces/{ws_id}/cards", {"title": "海蓝结晶"})
        card_id = c["card"]["id"]
        up1 = upload_fixture(self.editor, ws_id, m1, f1)
        _, r1, _, _ = self.editor.req("POST", f"/workspaces/{ws_id}/cards/{card_id}/revisions", {"baseRevisionId": None, "manifest": m1, "uploads": up1})
        rev1_id = r1["revision"]["id"]

        # 1. Assign reviewer
        st_asg, body_asg, _, _ = self.editor.req(
            "PATCH",
            f"/workspaces/{ws_id}/cards/{card_id}/revisions/{rev1_id}/assignee",
            {"assigneeId": self.owner.user["id"]},
        )
        self.assertEqual(st_asg, 200)
        self.assertEqual(body_asg["review"]["assigneeId"], self.owner.user["id"])

        # Cannot assign non-reviewer (editor)
        st_bad_asg, _, _, _ = self.editor.req(
            "PATCH",
            f"/workspaces/{ws_id}/cards/{card_id}/revisions/{rev1_id}/assignee",
            {"assigneeId": self.editor.user["id"]},
        )
        self.assertEqual(st_bad_asg, 400)

        # 2. Server-side conflict branch preservation & status update
        up2 = upload_fixture(self.editor, ws_id, m2, f2)
        st_cb, cb_res, _, _ = self.editor.req(
            "POST",
            f"/workspaces/{ws_id}/cards/{card_id}/conflict-branches",
            {"baseRevisionId": rev1_id, "manifest": m2, "uploads": up2, "title": "安卓端冲突分支"},
        )
        self.assertEqual(st_cb, 201)
        branch_id = cb_res["conflictBranch"]["id"]
        st_list, list_res, _, _ = self.owner.req("GET", f"/workspaces/{ws_id}/cards/{card_id}/conflict-branches")
        self.assertEqual(st_list, 200)
        self.assertEqual(len(list_res["conflictBranches"]), 1)
        st_res, _, _, _ = self.owner.req(
            "PATCH",
            f"/workspaces/{ws_id}/cards/{card_id}/conflict-branches/{branch_id}",
            {"status": "resolved"},
        )
        self.assertEqual(st_res, 200)

        # 3. SSE lightweight wakeup stream receives wakeup on new event
        resp = self.router.dispatch(
            "GET",
            f"/api/collab/v1/workspaces/{ws_id}/stream?timeout=2&maxEvents=1",
            {"Host": "studio.local", "Cookie": self.owner.cookie},
        )
        self.assertEqual(resp.status, 200)
        chunks = []

        def emit_later():
            time.sleep(0.05)
            self.editor.req("POST", f"/workspaces/{ws_id}/cards/{card_id}/revisions/{rev1_id}/comments", {"body": "SSE ping"})

        t = threading.Thread(target=emit_later, daemon=True)
        t.start()
        for ch in resp.stream:
            chunks.append(ch.decode("utf-8"))
        t.join(timeout=2)
        joined = "".join(chunks)
        self.assertIn("event: ready", joined)
        self.assertIn("event: wakeup", joined)
        self.assertIn("comment.created", joined)

        # 4. Device Authorization start -> approve -> single-use poll
        st_ds, ds, _, _ = self.outsider.req("POST", "/auth/device/start", {"clientName": "Clastar Desktop", "scopeType": "session"})
        self.assertEqual(st_ds, 201)
        st_p0, p0, _, _ = self.outsider.req("POST", "/auth/device/poll", {"deviceCode": ds["deviceCode"]})
        self.assertEqual(st_p0, 200)
        self.assertEqual(p0["status"], "pending")

        st_ap, ap, _, _ = self.owner.req("POST", "/auth/device/approve", {"userCode": ds["userCode"]})
        self.assertEqual(st_ap, 200)
        self.assertTrue(ap["approved"])

        st_p1, p1, _, _ = self.outsider.req("POST", "/auth/device/poll", {"deviceCode": ds["deviceCode"]})
        self.assertEqual(st_p1, 200)
        self.assertEqual(p1["status"], "approved")
        self.assertTrue(p1["token"].startswith("cs_sess_"))

        # Second poll is consumed and does not re-issue token
        st_p2, p2, _, _ = self.outsider.req("POST", "/auth/device/poll", {"deviceCode": ds["deviceCode"]})
        self.assertEqual(st_p2, 200)
        self.assertEqual(p2["status"], "consumed")
        self.assertNotIn("token", p2)


if __name__ == "__main__":
    unittest.main()
