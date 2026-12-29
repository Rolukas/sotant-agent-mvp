ALTER TABLE cases ADD COLUMN proposal JSONB;   -- ranking and document shown to the director

CREATE TABLE slack_messages (                  -- one message per case and purpose
  case_id    TEXT NOT NULL REFERENCES cases(id),
  kind       TEXT NOT NULL,                    -- review:legal, director, result, error:<event id>
  ts         TEXT NOT NULL,                    -- Slack's message ID, needed to update it
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (case_id, kind)
);
