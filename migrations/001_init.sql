CREATE SEQUENCE case_number_seq;              -- number in the case ID

CREATE TABLE cases (
  id              TEXT PRIMARY KEY,            -- GMT-2026-0001
  drive_file_id   TEXT NOT NULL UNIQUE,        -- prevents processing twice
  status          TEXT NOT NULL,
  previous_status TEXT,
  requisition     JSONB,                       -- NULL until extracted
  criteria        JSONB NOT NULL,              -- copy of the rules used
  deadline_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at       TIMESTAMPTZ
);

CREATE TABLE rfqs (                            -- request sent to one supplier
  id               BIGSERIAL PRIMARY KEY,
  case_id          TEXT NOT NULL REFERENCES cases(id),
  supplier_name    TEXT NOT NULL,
  supplier_email   TEXT NOT NULL,
  source           TEXT NOT NULL CHECK (source IN ('approved_list', 'external')),
  status           TEXT NOT NULL CHECK (status IN ('PENDING','SENDING','SENT','ANSWERED','EXPIRED','FAILED')),
  gmail_thread_id  TEXT UNIQUE,
  sent_at          TIMESTAMPTZ,
  UNIQUE (case_id, supplier_email)
);

CREATE TABLE inbound_emails (
  gmail_message_id TEXT PRIMARY KEY,           -- prevents duplicates
  rfq_id           BIGINT REFERENCES rfqs(id), -- NULL if not matched
  sender           TEXT NOT NULL,
  received_at      TIMESTAMPTZ NOT NULL,
  processed_at     TIMESTAMPTZ
);

CREATE TABLE quotes (
  id               BIGSERIAL PRIMARY KEY,
  rfq_id           BIGINT NOT NULL REFERENCES rfqs(id),
  version          INT NOT NULL DEFAULT 1,     -- a correction creates a new version
  drive_file_id    TEXT NOT NULL,
  file_sha256      TEXT NOT NULL,
  extracted        JSONB,                      -- NULL until evaluation
  is_late          BOOLEAN NOT NULL DEFAULT false, -- arrived after collection closed
  normalized_total NUMERIC(14,2),              -- base currency, before tax
  score            NUMERIC(5,2),
  UNIQUE (rfq_id, version)
);

CREATE TABLE reviews (                         -- verdict per offer and department
  id             BIGSERIAL PRIMARY KEY,
  quote_id       BIGINT NOT NULL REFERENCES quotes(id),
  department     TEXT NOT NULL CHECK (department IN ('engineering','legal','accounting')),
  agent_verdict  TEXT NOT NULL CHECK (agent_verdict IN ('PASS','FAIL','NEEDS_INFO')),
  agent_checks   JSONB NOT NULL,
  final_verdict  TEXT CHECK (final_verdict IN ('PASS','FAIL')),
  final_reason   TEXT,
  UNIQUE (quote_id, department)
);

CREATE TABLE approvals (                       -- human decisions
  id              BIGSERIAL PRIMARY KEY,
  case_id         TEXT NOT NULL REFERENCES cases(id),
  role            TEXT NOT NULL CHECK (role IN ('engineering','legal','accounting','director')),
  decision        TEXT NOT NULL CHECK (decision IN ('CONFIRMED','CORRECTED','APPROVED','REJECTED')),
  quote_id        BIGINT REFERENCES quotes(id),
  reason          TEXT,
  slack_user_id   TEXT NOT NULL,
  slack_user_name TEXT NOT NULL,
  snapshot        JSONB NOT NULL,              -- what the person saw when deciding
  decided_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (case_id, role)                       -- one decision per role
);

CREATE TABLE audit_events (
  id          BIGSERIAL PRIMARY KEY,
  case_id     TEXT NOT NULL REFERENCES cases(id),
  actor_type  TEXT NOT NULL CHECK (actor_type IN ('human','agent','supplier','system')),
  actor_id    TEXT NOT NULL,
  action      TEXT NOT NULL,
  details     JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE FUNCTION reject_audit_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_append_only
BEFORE UPDATE OR DELETE ON audit_events
FOR EACH ROW EXECUTE FUNCTION reject_audit_change();
