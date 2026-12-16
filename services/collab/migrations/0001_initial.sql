-- ClastarStudio Collaboration Service - Initial PostgreSQL Migration (0001)
-- Enforces workspace-scoped composite foreign keys, immutable revisions,
-- idempotent mutation receipts, and active released resource_location uniqueness.

CREATE TABLE IF NOT EXISTS instance_meta (
    singleton_key SMALLINT PRIMARY KEY CHECK (singleton_key = 1),
    instance_id UUID NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY,
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    email TEXT,
    email_verified BOOLEAN NOT NULL DEFAULT FALSE,
    display_name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (issuer, subject)
);

CREATE TABLE IF NOT EXISTS sessions (
    id UUID PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash CHAR(64) NOT NULL UNIQUE,
    csrf_token TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS workspaces (
    id UUID PRIMARY KEY,
    name TEXT NOT NULL,
    created_by UUID NOT NULL REFERENCES users(id),
    min_retained_seq BIGINT NOT NULL DEFAULT 0,
    next_seq BIGINT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS memberships (
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('owner', 'reviewer', 'editor', 'viewer')),
    allow_source_download BOOLEAN NOT NULL DEFAULT FALSE,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE IF NOT EXISTS invitations (
    id UUID PRIMARY KEY,
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    invited_email TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('owner', 'reviewer', 'editor', 'viewer')),
    allow_source_download BOOLEAN NOT NULL DEFAULT FALSE,
    invited_by UUID NOT NULL REFERENCES users(id),
    expires_at TIMESTAMPTZ NOT NULL,
    accepted_by UUID REFERENCES users(id),
    accepted_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS blobs (
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    sha256 CHAR(64) NOT NULL,
    size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
    content_type TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    quarantined_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, sha256)
);

CREATE TABLE IF NOT EXISTS uploads (
    id UUID PRIMARY KEY,
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    uploader_id UUID NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL CHECK (kind IN ('source', 'texture', 'animationMeta')),
    sha256 CHAR(64) NOT NULL,
    size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
    status TEXT NOT NULL CHECK (status IN ('pending', 'validated', 'expired')),
    validation_meta JSONB,
    expires_at TIMESTAMPTZ NOT NULL,
    validated_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS cards (
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    id UUID NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('minecraft.texture')),
    title TEXT NOT NULL,
    head_revision_id UUID,
    released_revision_id UUID,
    released_resource_location TEXT,
    archived_at TIMESTAMPTZ,
    created_by UUID NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_active_release_resource_location
    ON cards (workspace_id, released_resource_location)
    WHERE released_revision_id IS NOT NULL
      AND released_resource_location IS NOT NULL
      AND archived_at IS NULL;

CREATE TABLE IF NOT EXISTS revisions (
    workspace_id UUID NOT NULL,
    card_id UUID NOT NULL,
    id UUID NOT NULL,
    parent_revision_id UUID,
    author_id UUID NOT NULL REFERENCES users(id),
    manifest JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, card_id, id),
    FOREIGN KEY (workspace_id, card_id) REFERENCES cards(workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS revision_artifacts (
    workspace_id UUID NOT NULL,
    card_id UUID NOT NULL,
    revision_id UUID NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('source', 'texture', 'animationMeta')),
    blob_sha256 CHAR(64) NOT NULL,
    size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
    format TEXT NOT NULL,
    PRIMARY KEY (workspace_id, card_id, revision_id, kind),
    FOREIGN KEY (workspace_id, card_id, revision_id)
        REFERENCES revisions(workspace_id, card_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, blob_sha256)
        REFERENCES blobs(workspace_id, sha256)
);

CREATE TABLE IF NOT EXISTS reviews (
    workspace_id UUID NOT NULL,
    card_id UUID NOT NULL,
    revision_id UUID NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'changes_requested')),
    assignee_id UUID REFERENCES users(id),
    reviewer_id UUID REFERENCES users(id),
    note TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, card_id, revision_id),
    FOREIGN KEY (workspace_id, card_id, revision_id)
        REFERENCES revisions(workspace_id, card_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS conflict_branches (
    id UUID PRIMARY KEY,
    workspace_id UUID NOT NULL,
    card_id UUID NOT NULL,
    base_revision_id UUID,
    head_revision_id UUID,
    author_id UUID NOT NULL REFERENCES users(id),
    title TEXT NOT NULL,
    manifest JSONB NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'discarded')) DEFAULT 'open',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (workspace_id, card_id) REFERENCES cards(workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS device_authorizations (
    device_code_hash CHAR(64) PRIMARY KEY,
    user_code TEXT NOT NULL UNIQUE,
    client_name TEXT NOT NULL,
    scope_type TEXT NOT NULL CHECK (scope_type IN ('session', 'agent_workspace')),
    workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'consumed', 'expired')),
    approved_user_id UUID REFERENCES users(id),
    issued_token TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS releases (
    workspace_id UUID NOT NULL,
    card_id UUID NOT NULL,
    revision_id UUID NOT NULL,
    resource_location TEXT,
    published_by UUID NOT NULL REFERENCES users(id),
    published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    withdrawn_by UUID REFERENCES users(id),
    withdrawn_at TIMESTAMPTZ,
    PRIMARY KEY (workspace_id, card_id, revision_id),
    FOREIGN KEY (workspace_id, card_id, revision_id)
        REFERENCES revisions(workspace_id, card_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS card_shares (
    id UUID PRIMARY KEY,
    workspace_id UUID NOT NULL,
    card_id UUID NOT NULL,
    revision_id UUID NOT NULL,
    invited_email TEXT NOT NULL,
    guest_user_id UUID REFERENCES users(id),
    allow_comments BOOLEAN NOT NULL DEFAULT FALSE,
    allow_source_download BOOLEAN NOT NULL DEFAULT FALSE,
    created_by UUID NOT NULL REFERENCES users(id),
    expires_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (workspace_id, card_id, revision_id)
        REFERENCES revisions(workspace_id, card_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS comments (
    id UUID PRIMARY KEY,
    workspace_id UUID NOT NULL,
    card_id UUID NOT NULL,
    revision_id UUID NOT NULL,
    author_id UUID NOT NULL REFERENCES users(id),
    audience TEXT NOT NULL,
    body TEXT NOT NULL,
    frame_index INTEGER,
    x INTEGER,
    y INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (workspace_id, card_id, revision_id)
        REFERENCES revisions(workspace_id, card_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agent_grants (
    id UUID PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scope_type TEXT NOT NULL CHECK (scope_type IN ('workspace', 'card_share')),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    share_id UUID REFERENCES card_shares(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    token_hash CHAR(64) NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS workspace_events (
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    seq BIGINT NOT NULL,
    type TEXT NOT NULL,
    actor_id UUID NOT NULL REFERENCES users(id),
    payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, seq)
);

CREATE TABLE IF NOT EXISTS mutation_receipts (
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    actor_id UUID NOT NULL REFERENCES users(id),
    idempotency_key TEXT NOT NULL,
    request_digest CHAR(64) NOT NULL,
    status_code INTEGER NOT NULL,
    response_body JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, actor_id, idempotency_key)
);
