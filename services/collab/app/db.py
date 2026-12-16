"""Database abstraction supporting SQLite (local/CI) and PostgreSQL (production)."""

from contextlib import contextmanager
from datetime import datetime, timezone
import pathlib
import sqlite3
import threading
import uuid
from typing import Any, Dict, Iterator, List, Optional, Sequence

SQLITE_SCHEMA = """
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS instance_meta (
    singleton_key INTEGER PRIMARY KEY CHECK (singleton_key = 1),
    instance_id TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    email TEXT,
    email_verified INTEGER NOT NULL DEFAULT 0,
    display_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (issuer, subject)
);

CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    csrf_token TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_by TEXT NOT NULL REFERENCES users(id),
    min_retained_seq INTEGER NOT NULL DEFAULT 0,
    next_seq INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memberships (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('owner', 'reviewer', 'editor', 'viewer')),
    allow_source_download INTEGER NOT NULL DEFAULT 0,
    joined_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE IF NOT EXISTS invitations (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    invited_email TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('owner', 'reviewer', 'editor', 'viewer')),
    allow_source_download INTEGER NOT NULL DEFAULT 0,
    invited_by TEXT NOT NULL REFERENCES users(id),
    expires_at TEXT NOT NULL,
    accepted_by TEXT REFERENCES users(id),
    accepted_at TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS blobs (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
    content_type TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    quarantined_at TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, sha256)
);

CREATE TABLE IF NOT EXISTS uploads (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    uploader_id TEXT NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL CHECK (kind IN ('source', 'texture', 'animationMeta')),
    sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
    status TEXT NOT NULL CHECK (status IN ('pending', 'validated', 'expired')),
    validation_meta TEXT,
    expires_at TEXT NOT NULL,
    validated_at TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cards (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('minecraft.texture')),
    title TEXT NOT NULL,
    head_revision_id TEXT,
    released_revision_id TEXT,
    released_resource_location TEXT,
    archived_at TEXT,
    created_by TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_active_release_resource_location
    ON cards (workspace_id, released_resource_location)
    WHERE released_revision_id IS NOT NULL
      AND released_resource_location IS NOT NULL
      AND archived_at IS NULL;

CREATE TABLE IF NOT EXISTS revisions (
    workspace_id TEXT NOT NULL,
    card_id TEXT NOT NULL,
    id TEXT NOT NULL,
    parent_revision_id TEXT,
    author_id TEXT NOT NULL REFERENCES users(id),
    manifest TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, card_id, id),
    FOREIGN KEY (workspace_id, card_id) REFERENCES cards(workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS revision_artifacts (
    workspace_id TEXT NOT NULL,
    card_id TEXT NOT NULL,
    revision_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('source', 'texture', 'animationMeta')),
    blob_sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
    format TEXT NOT NULL,
    PRIMARY KEY (workspace_id, card_id, revision_id, kind),
    FOREIGN KEY (workspace_id, card_id, revision_id)
        REFERENCES revisions(workspace_id, card_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, blob_sha256)
        REFERENCES blobs(workspace_id, sha256)
);

CREATE TABLE IF NOT EXISTS reviews (
    workspace_id TEXT NOT NULL,
    card_id TEXT NOT NULL,
    revision_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'changes_requested')),
    assignee_id TEXT REFERENCES users(id),
    reviewer_id TEXT REFERENCES users(id),
    note TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, card_id, revision_id),
    FOREIGN KEY (workspace_id, card_id, revision_id)
        REFERENCES revisions(workspace_id, card_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS conflict_branches (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    card_id TEXT NOT NULL,
    base_revision_id TEXT,
    head_revision_id TEXT,
    author_id TEXT NOT NULL REFERENCES users(id),
    title TEXT NOT NULL,
    manifest TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'discarded')) DEFAULT 'open',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (workspace_id, card_id) REFERENCES cards(workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS device_authorizations (
    device_code_hash TEXT PRIMARY KEY,
    user_code TEXT NOT NULL UNIQUE,
    client_name TEXT NOT NULL,
    scope_type TEXT NOT NULL CHECK (scope_type IN ('session', 'agent_workspace')),
    workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'consumed', 'expired')),
    approved_user_id TEXT REFERENCES users(id),
    issued_token TEXT,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS releases (
    workspace_id TEXT NOT NULL,
    card_id TEXT NOT NULL,
    revision_id TEXT NOT NULL,
    resource_location TEXT,
    published_by TEXT NOT NULL REFERENCES users(id),
    published_at TEXT NOT NULL,
    withdrawn_by TEXT REFERENCES users(id),
    withdrawn_at TEXT,
    PRIMARY KEY (workspace_id, card_id, revision_id),
    FOREIGN KEY (workspace_id, card_id, revision_id)
        REFERENCES revisions(workspace_id, card_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS card_shares (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    card_id TEXT NOT NULL,
    revision_id TEXT NOT NULL,
    invited_email TEXT NOT NULL,
    guest_user_id TEXT REFERENCES users(id),
    allow_comments INTEGER NOT NULL DEFAULT 0,
    allow_source_download INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL REFERENCES users(id),
    expires_at TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (workspace_id, card_id, revision_id)
        REFERENCES revisions(workspace_id, card_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS comments (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    card_id TEXT NOT NULL,
    revision_id TEXT NOT NULL,
    author_id TEXT NOT NULL REFERENCES users(id),
    audience TEXT NOT NULL,
    body TEXT NOT NULL,
    frame_index INTEGER,
    x INTEGER,
    y INTEGER,
    created_at TEXT NOT NULL,
    FOREIGN KEY (workspace_id, card_id, revision_id)
        REFERENCES revisions(workspace_id, card_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agent_grants (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scope_type TEXT NOT NULL CHECK (scope_type IN ('workspace', 'card_share')),
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    share_id TEXT REFERENCES card_shares(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_events (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    actor_id TEXT NOT NULL REFERENCES users(id),
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, seq)
);

CREATE TABLE IF NOT EXISTS mutation_receipts (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    actor_id TEXT NOT NULL REFERENCES users(id),
    idempotency_key TEXT NOT NULL,
    request_digest TEXT NOT NULL,
    status_code INTEGER NOT NULL,
    response_body TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, actor_id, idempotency_key)
);
"""


def utcnow_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def parse_iso(raw: Optional[str]) -> Optional[datetime]:
    if not raw:
        return None
    val = str(raw)
    if val.endswith("Z"):
        val = val[:-1] + "+00:00"
    dt = datetime.fromisoformat(val)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


class Tx:
    def __init__(self, conn: Any, dialect: str):
        self._conn = conn
        self.dialect = dialect

    def _sql(self, sql: str) -> str:
        if self.dialect == "postgres":
            return sql.replace("?", "%s")
        return sql

    def execute(self, sql: str, params: Sequence[Any] = ()) -> Any:
        cur = self._conn.cursor()
        cur.execute(self._sql(sql), tuple(params))
        return cur

    def fetchone(self, sql: str, params: Sequence[Any] = ()) -> Optional[Dict[str, Any]]:
        cur = self.execute(sql, params)
        row = cur.fetchone()
        if row is None:
            return None
        if isinstance(row, dict):
            return dict(row)
        cols = [d[0] for d in cur.description]
        return {cols[i]: row[i] for i in range(len(cols))}

    def fetchall(self, sql: str, params: Sequence[Any] = ()) -> List[Dict[str, Any]]:
        cur = self.execute(sql, params)
        rows = cur.fetchall()
        if not rows:
            return []
        if isinstance(rows[0], dict):
            return [dict(r) for r in rows]
        cols = [d[0] for d in cur.description]
        return [{cols[i]: r[i] for i in range(len(cols))} for r in rows]

    def lock_workspace(self, workspace_id: str) -> Optional[Dict[str, Any]]:
        if self.dialect == "postgres":
            return self.fetchone(
                "SELECT * FROM workspaces WHERE id = ? FOR UPDATE",
                (workspace_id,),
            )
        return self.fetchone("SELECT * FROM workspaces WHERE id = ?", (workspace_id,))

    def lock_card(self, workspace_id: str, card_id: str) -> Optional[Dict[str, Any]]:
        if self.dialect == "postgres":
            return self.fetchone(
                "SELECT * FROM cards WHERE workspace_id = ? AND id = ? FOR UPDATE",
                (workspace_id, card_id),
            )
        return self.fetchone(
            "SELECT * FROM cards WHERE workspace_id = ? AND id = ?",
            (workspace_id, card_id),
        )


class Database:
    def __init__(self, dsn: str, instance_id: Optional[str] = None):
        self.dsn = dsn
        self._lock = threading.RLock()
        if dsn.startswith(("postgres://", "postgresql://")):
            self.dialect = "postgres"
        else:
            self.dialect = "sqlite"
            if dsn.startswith("sqlite:///"):
                self.sqlite_path = dsn[len("sqlite:///") :]
            else:
                self.sqlite_path = dsn
            if self.sqlite_path != ":memory:":
                pathlib.Path(self.sqlite_path).resolve().parent.mkdir(parents=True, exist_ok=True)
            self._sqlite_conn = sqlite3.connect(
                self.sqlite_path,
                check_same_thread=False,
                isolation_level=None,
            )
            self._sqlite_conn.row_factory = sqlite3.Row
        self.init_schema(instance_id=instance_id)

    def init_schema(self, instance_id: Optional[str] = None) -> None:
        if self.dialect == "sqlite":
            with self._lock:
                self._sqlite_conn.execute("PRAGMA foreign_keys = ON")
                if self.sqlite_path != ":memory:":
                    self._sqlite_conn.execute("PRAGMA journal_mode = WAL")
                self._sqlite_conn.executescript(SQLITE_SCHEMA)
        else:
            import psycopg  # type: ignore

            mig_path = pathlib.Path(__file__).resolve().parents[1] / "migrations" / "0001_initial.sql"
            sql_text = mig_path.read_text(encoding="utf-8")
            with psycopg.connect(self.dsn, autocommit=True) as conn:
                conn.execute(sql_text)

        with self.transaction(write=True) as tx:
            row = tx.fetchone("SELECT instance_id FROM instance_meta WHERE singleton_key = 1")
            if row is None:
                chosen = instance_id or str(uuid.uuid4())
                tx.execute(
                    "INSERT INTO instance_meta (singleton_key, instance_id, created_at) VALUES (1, ?, ?)",
                    (chosen, utcnow_iso()),
                )
                self._instance_id = chosen
            else:
                self._instance_id = str(row["instance_id"])

    def get_instance_id(self) -> str:
        return self._instance_id

    @contextmanager
    def transaction(self, write: bool = True) -> Iterator[Tx]:
        if self.dialect == "sqlite":
            with self._lock:
                conn = self._sqlite_conn
                conn.execute("PRAGMA foreign_keys = ON")
                conn.execute("BEGIN IMMEDIATE" if write else "BEGIN DEFERRED")
                tx = Tx(conn, "sqlite")
                try:
                    yield tx
                    conn.execute("COMMIT")
                except Exception:
                    try:
                        conn.execute("ROLLBACK")
                    except Exception:
                        pass
                    raise
        else:
            import psycopg  # type: ignore

            with psycopg.connect(self.dsn) as conn:
                tx = Tx(conn, "postgres")
                try:
                    yield tx
                    conn.commit()
                except Exception:
                    conn.rollback()
                    raise

    def close(self) -> None:
        if self.dialect == "sqlite":
            with self._lock:
                self._sqlite_conn.close()
