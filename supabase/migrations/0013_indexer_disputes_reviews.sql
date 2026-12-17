-- Migration 0013: Indexer checkpointing, dispute evidence, and signed project reviews (#351, #354, #355, #356)

-- 1. Indexer tables (previously only declared in schema.prisma) -----------------------------------
CREATE TABLE IF NOT EXISTS processed_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id TEXT UNIQUE NOT NULL,
    tx_hash TEXT,
    contract_id TEXT NOT NULL,
    topic TEXT NOT NULL,
    ledger BIGINT NOT NULL,
    ledger_closed_at TIMESTAMP WITH TIME ZONE,
    data_json TEXT,
    status TEXT DEFAULT 'processed',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_processed_events_tx_hash ON processed_events(tx_hash);
CREATE INDEX IF NOT EXISTS idx_processed_events_ledger ON processed_events(ledger);

-- last_ledger is the last ledger whose events were all processed; polling resumes at last_ledger + 1.
CREATE TABLE IF NOT EXISTS indexer_state (
    id TEXT PRIMARY KEY DEFAULT 'soroban_escrow_indexer',
    last_ledger BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL
);

-- 2. Statuses and columns the API and indexer already write ---------------------------------------
-- Without these the database rejects 'cancelled' projects and 'in_revision' milestones.
ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_status_check;
ALTER TABLE projects ADD CONSTRAINT projects_status_check
    CHECK (status IN ('draft', 'open', 'in_progress', 'disputed', 'completed', 'cancelled'));

ALTER TABLE milestones DROP CONSTRAINT IF EXISTS milestones_status_check;
ALTER TABLE milestones ADD CONSTRAINT milestones_status_check
    CHECK (status IN ('pending', 'submitted', 'in_revision', 'approved', 'disputed'));

ALTER TABLE milestones ADD COLUMN IF NOT EXISTS revisions_remaining INTEGER;

-- 3. Disputes -------------------------------------------------------------------------------------
ALTER TABLE disputes
    ADD COLUMN IF NOT EXISTS resolved_by TEXT,
    ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMP WITH TIME ZONE;

CREATE INDEX IF NOT EXISTS idx_disputes_project_id ON disputes(project_id);
CREATE INDEX IF NOT EXISTS idx_disputes_status ON disputes(status, created_at DESC);
-- At most one open dispute per project, even under concurrent requests.
CREATE UNIQUE INDEX IF NOT EXISTS uq_disputes_one_open_per_project ON disputes(project_id) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS dispute_evidence (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    dispute_id UUID NOT NULL REFERENCES disputes(id) ON DELETE CASCADE,
    submitted_by TEXT NOT NULL,
    file_name TEXT NOT NULL,
    file_url TEXT NOT NULL,
    file_type TEXT,
    file_size BIGINT,
    content_hash TEXT,
    description TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dispute_evidence_dispute_id ON dispute_evidence(dispute_id);

-- 4. Reviews --------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS reviews (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    reviewer_address TEXT NOT NULL,
    reviewee_address TEXT NOT NULL,
    rating DECIMAL(2, 1) NOT NULL CHECK (rating BETWEEN 1 AND 5),
    quality_rating INTEGER CHECK (quality_rating BETWEEN 1 AND 5),
    communication_rating INTEGER CHECK (communication_rating BETWEEN 1 AND 5),
    timeliness_rating INTEGER CHECK (timeliness_rating BETWEEN 1 AND 5),
    comment TEXT,
    skills TEXT[] NOT NULL DEFAULT '{}',
    signature TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
    CONSTRAINT uq_reviews_project_reviewer UNIQUE (project_id, reviewer_address)
);
CREATE INDEX IF NOT EXISTS idx_reviews_reviewee ON reviews(reviewee_address);
