"""Authentication, OIDC PKCE/state/nonce flow, CSRF/Origin checks, and Agent token hashing."""

import base64
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import secrets
import time
import urllib.parse
import urllib.request
from typing import Any, Dict, Optional, Set, Tuple

from .db import Database, parse_iso, utcnow_iso
from .errors import CollabError

SESSION_COOKIE_NAME = "clastar_collab_session"
SESSION_TTL_DAYS = 14


def hash_secret(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def generate_token(prefix: str = "cs_") -> str:
    return prefix + secrets.token_urlsafe(32)


def pkce_challenge_s256(verifier: str) -> str:
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


@dataclass
class OIDCConfig:
    issuer: str = ""
    client_id: str = ""
    client_secret: str = ""
    authorization_endpoint: str = ""
    token_endpoint: str = ""
    userinfo_endpoint: str = ""
    redirect_uri: str = ""
    scopes: str = "openid profile email"

    @property
    def enabled(self) -> bool:
        return bool(self.issuer and self.client_id and self.authorization_endpoint and self.token_endpoint and self.redirect_uri)


class AuthManager:
    def __init__(
        self,
        db: Database,
        oidc: Optional[OIDCConfig] = None,
        allowed_origins: Optional[Set[str]] = None,
        allow_dev_auth: bool = False,
        secure_cookies: bool = True,
    ):
        self.db = db
        self.oidc = oidc or OIDCConfig()
        self.allowed_origins = set(allowed_origins or ())
        self.allow_dev_auth = allow_dev_auth
        self.secure_cookies = secure_cookies
        self._pending_oidc: Dict[str, Dict[str, Any]] = {}

    def auth_modes(self) -> list[str]:
        modes = []
        if self.oidc.enabled:
            modes.append("oidc")
        if self.allow_dev_auth:
            modes.append("dev")
        return modes

    def start_oidc_login(self) -> Tuple[str, str]:
        if not self.oidc.enabled:
            raise CollabError(400, "OIDC_NOT_CONFIGURED", "OIDC login is not configured on this instance.")
        now = time.time()
        # Prune expired states
        self._pending_oidc = {k: v for k, v in self._pending_oidc.items() if v["expires"] > now}
        state = secrets.token_urlsafe(24)
        nonce = secrets.token_urlsafe(24)
        verifier = secrets.token_urlsafe(48)
        challenge = pkce_challenge_s256(verifier)
        self._pending_oidc[state] = {
            "nonce": nonce,
            "verifier": verifier,
            "expires": now + 600,
        }
        params = urllib.parse.urlencode(
            {
                "response_type": "code",
                "client_id": self.oidc.client_id,
                "redirect_uri": self.oidc.redirect_uri,
                "scope": self.oidc.scopes,
                "state": state,
                "nonce": nonce,
                "code_challenge": challenge,
                "code_challenge_method": "S256",
            }
        )
        return f"{self.oidc.authorization_endpoint}?{params}", state

    def complete_oidc_callback(self, code: str, state: str, exchange_fn=None) -> Dict[str, Any]:
        entry = self._pending_oidc.pop(state, None)
        if not entry or entry["expires"] < time.time():
            raise CollabError(400, "OIDC_STATE_INVALID", "Invalid or expired OIDC state.")
        if not code:
            raise CollabError(400, "OIDC_CODE_MISSING", "Missing authorization code.")

        if exchange_fn is not None:
            claims = exchange_fn(code=code, verifier=entry["verifier"], expected_nonce=entry["nonce"])
        else:
            claims = self._exchange_oidc_code(code, entry["verifier"])

        if claims.get("nonce") != entry["nonce"]:
            raise CollabError(401, "OIDC_NONCE_MISMATCH", "OIDC ID token nonce mismatch.")
        issuer = str(claims.get("iss") or self.oidc.issuer).strip()
        subject = str(claims.get("sub") or "").strip()
        if not issuer or not subject:
            raise CollabError(401, "OIDC_CLAIMS_INVALID", "OIDC token missing iss or sub.")
        email = claims.get("email")
        email_verified = bool(claims.get("email_verified", False))
        display_name = str(claims.get("name") or claims.get("preferred_username") or email or subject).strip()[:80]
        return self.upsert_user_and_create_session(
            issuer=issuer,
            subject=subject,
            email=email.strip().lower() if isinstance(email, str) and email.strip() else None,
            email_verified=email_verified,
            display_name=display_name,
        )

    def _exchange_oidc_code(self, code: str, verifier: str) -> Dict[str, Any]:
        form = urllib.parse.urlencode(
            {
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": self.oidc.redirect_uri,
                "client_id": self.oidc.client_id,
                "client_secret": self.oidc.client_secret,
                "code_verifier": verifier,
            }
        ).encode("utf-8")
        req = urllib.request.Request(
            self.oidc.token_endpoint,
            data=form,
            headers={"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            token_data = json.loads(resp.read().decode("utf-8"))
        id_token = token_data.get("id_token") or ""
        parts = id_token.split(".")
        if len(parts) != 3:
            raise CollabError(401, "OIDC_TOKEN_INVALID", "Invalid id_token returned by OIDC provider.")
        padded = parts[1] + "=" * (-len(parts[1]) % 4)
        claims = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
        if self.oidc.userinfo_endpoint and token_data.get("access_token"):
            u_req = urllib.request.Request(
                self.oidc.userinfo_endpoint,
                headers={"Authorization": f"Bearer {token_data['access_token']}", "Accept": "application/json"},
            )
            with urllib.request.urlopen(u_req, timeout=15) as u_resp:
                u_data = json.loads(u_resp.read().decode("utf-8"))
                for k in ("email", "email_verified", "name", "preferred_username"):
                    if k in u_data and k not in claims:
                        claims[k] = u_data[k]
        return claims

    def upsert_user_and_create_session(
        self,
        *,
        issuer: str,
        subject: str,
        email: Optional[str],
        email_verified: bool,
        display_name: str,
    ) -> Dict[str, Any]:
        import uuid

        now = utcnow_iso()
        expires = (datetime.now(timezone.utc) + timedelta(days=SESSION_TTL_DAYS)).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        raw_token = generate_token("cs_sess_")
        csrf_token = secrets.token_urlsafe(24)
        session_id = str(uuid.uuid4())

        with self.db.transaction(write=True) as tx:
            user = tx.fetchone(
                "SELECT * FROM users WHERE issuer = ? AND subject = ?",
                (issuer, subject),
            )
            if user is None:
                user_id = str(uuid.uuid4())
                tx.execute(
                    "INSERT INTO users (id, issuer, subject, email, email_verified, display_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (user_id, issuer, subject, email, 1 if email_verified else 0, display_name, now),
                )
                user = {
                    "id": user_id,
                    "issuer": issuer,
                    "subject": subject,
                    "email": email,
                    "email_verified": 1 if email_verified else 0,
                    "display_name": display_name,
                }
            else:
                tx.execute(
                    "UPDATE users SET email = ?, email_verified = ?, display_name = ? WHERE id = ?",
                    (email or user["email"], 1 if (email_verified or user["email_verified"]) else 0, display_name or user["display_name"], user["id"]),
                )
                user = tx.fetchone("SELECT * FROM users WHERE id = ?", (user["id"],))

            tx.execute(
                "INSERT INTO sessions (id, user_id, token_hash, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                (session_id, user["id"], hash_secret(raw_token), csrf_token, expires, now),
            )

        return {
            "sessionId": session_id,
            "sessionToken": raw_token,
            "csrfToken": csrf_token,
            "expiresAt": expires,
            "user": self._format_user(user),
        }

    def dev_login(self, email: str, display_name: Optional[str] = None, subject: Optional[str] = None) -> Dict[str, Any]:
        if not self.allow_dev_auth:
            raise CollabError(403, "FORBIDDEN", "Development login is disabled.")
        norm_email = (email or "").strip().lower()
        if not norm_email or "@" not in norm_email:
            raise CollabError(400, "VALIDATION_ERROR", "Valid email is required for dev login.")
        sub = (subject or norm_email).strip()
        name = (display_name or norm_email.split("@")[0]).strip()[:80]
        return self.upsert_user_and_create_session(
            issuer="dev://local",
            subject=sub,
            email=norm_email,
            email_verified=True,
            display_name=name,
        )

    def authenticate_session(self, cookie_header: Optional[str]) -> Optional[Dict[str, Any]]:
        token = self._extract_cookie(cookie_header, SESSION_COOKIE_NAME)
        if not token:
            return None
        th = hash_secret(token)
        now_dt = datetime.now(timezone.utc)
        with self.db.transaction(write=False) as tx:
            row = tx.fetchone(
                """
                SELECT s.id AS session_id, s.csrf_token, s.expires_at, s.revoked_at,
                       u.id AS user_id, u.issuer, u.subject, u.email, u.email_verified, u.display_name
                FROM sessions s
                JOIN users u ON u.id = s.user_id
                WHERE s.token_hash = ?
                """,
                (th,),
            )
            if not row or row["revoked_at"]:
                return None
            exp = parse_iso(row["expires_at"])
            if exp and exp <= now_dt:
                return None
            return {
                "sessionId": row["session_id"],
                "csrfToken": row["csrf_token"],
                "user": {
                    "id": row["user_id"],
                    "issuer": row["issuer"],
                    "subject": row["subject"],
                    "email": row["email"],
                    "emailVerified": bool(row["email_verified"]),
                    "displayName": row["display_name"],
                },
            }

    def revoke_session(self, cookie_header: Optional[str]) -> None:
        token = self._extract_cookie(cookie_header, SESSION_COOKIE_NAME)
        if not token:
            return
        with self.db.transaction(write=True) as tx:
            tx.execute(
                "UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
                (utcnow_iso(), hash_secret(token)),
            )

    def verify_write_guards(
        self,
        *,
        session: Dict[str, Any],
        csrf_header: Optional[str],
        origin_header: Optional[str],
        host_header: Optional[str],
    ) -> None:
        expected = session.get("csrfToken") or ""
        if not csrf_header or not hmac.compare_digest(csrf_header, expected):
            raise CollabError(403, "CSRF_INVALID", "Missing or invalid X-CSRF-Token header.")
        if origin_header:
            parsed = urllib.parse.urlparse(origin_header)
            origin_norm = f"{parsed.scheme}://{parsed.netloc}".lower()
            allowed = {o.lower() for o in self.allowed_origins}
            if host_header:
                allowed.add(f"https://{host_header}".lower())
                allowed.add(f"http://{host_header}".lower())
            if origin_norm not in allowed:
                raise CollabError(403, "ORIGIN_MISMATCH", "Cross-origin state-changing request rejected.", {"origin": origin_header})

    def authenticate_agent(self, auth_header: Optional[str]) -> Dict[str, Any]:
        if not auth_header or not auth_header.startswith("Bearer "):
            raise CollabError(401, "UNAUTHORIZED", "Missing Bearer Agent token.")
        token = auth_header[7:].strip()
        if not token:
            raise CollabError(401, "UNAUTHORIZED", "Empty Bearer Agent token.")
        th = hash_secret(token)
        now_dt = datetime.now(timezone.utc)
        with self.db.transaction(write=False) as tx:
            grant = tx.fetchone(
                """
                SELECT g.*, u.email, u.email_verified, u.display_name
                FROM agent_grants g
                JOIN users u ON u.id = g.user_id
                WHERE g.token_hash = ?
                """,
                (th,),
            )
            if not grant or grant["revoked_at"]:
                raise CollabError(401, "UNAUTHORIZED", "Agent token is invalid or revoked.")
            exp = parse_iso(grant["expires_at"])
            if exp and exp <= now_dt:
                raise CollabError(401, "UNAUTHORIZED", "Agent token has expired.")
            return {
                "grantId": grant["id"],
                "userId": grant["user_id"],
                "scopeType": grant["scope_type"],
                "workspaceId": grant["workspace_id"],
                "shareId": grant["share_id"],
                "userEmail": grant["email"],
                "userEmailVerified": bool(grant["email_verified"]),
            }

    def build_set_cookie(self, token: str, max_age: int = SESSION_TTL_DAYS * 86400) -> str:
        parts = [
            f"{SESSION_COOKIE_NAME}={token}",
            "Path=/",
            f"Max-Age={max_age}",
            "HttpOnly",
            "SameSite=Lax",
        ]
        if self.secure_cookies:
            parts.append("Secure")
        return "; ".join(parts)

    def build_clear_cookie(self) -> str:
        parts = [
            f"{SESSION_COOKIE_NAME}=",
            "Path=/",
            "Max-Age=0",
            "HttpOnly",
            "SameSite=Lax",
        ]
        if self.secure_cookies:
            parts.append("Secure")
        return "; ".join(parts)

    @staticmethod
    def _extract_cookie(cookie_header: Optional[str], name: str) -> Optional[str]:
        if not cookie_header:
            return None
        for part in cookie_header.split(";"):
            if "=" not in part:
                continue
            k, v = part.split("=", 1)
            if k.strip() == name:
                return v.strip()
        return None

    @staticmethod
    def _format_user(user: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "id": user["id"],
            "issuer": user["issuer"],
            "subject": user["subject"],
            "email": user["email"],
            "emailVerified": bool(user["email_verified"]),
            "displayName": user["display_name"],
        }
