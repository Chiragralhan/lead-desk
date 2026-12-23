-- Idempotency registry for enquiry submissions.
-- Avoids altering or failing on historical duplicate rows in leads.
CREATE TABLE lead_submissions (
  submission_id TEXT PRIMARY KEY NOT NULL,
  lead_id INTEGER NOT NULL REFERENCES leads(id),
  payload_hash TEXT NOT NULL,
  email_status TEXT NOT NULL DEFAULT 'sending'
    CHECK (email_status IN ('pending', 'sending', 'sent')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
