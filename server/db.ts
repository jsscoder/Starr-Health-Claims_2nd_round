import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve(
  process.env.DATA_DIR || (process.env.VERCEL ? '/tmp/starr-data' : './data')
);
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'uploads'), { recursive: true });

const DB_PATH = path.join(DATA_DIR, 'starr_claims.db');
export const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS claims (
    id TEXT PRIMARY KEY,
    claim_id TEXT NOT NULL,
    policy_number TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    progress_step TEXT NOT NULL DEFAULT 'queued',
    progress_pct INTEGER NOT NULL DEFAULT 0,
    network INTEGER, -- 1=network, 0=non-network, NULL=unknown
    network_source TEXT DEFAULT 'unknown',
    claim_type TEXT DEFAULT 'inpatient',
    rule_version TEXT DEFAULT 'v1_2026',
    source_files_json TEXT DEFAULT '[]',
    extracted_json TEXT,
    policy_json TEXT,
    fraud_flags_json TEXT DEFAULT '[]',
    fraud_details_json TEXT DEFAULT '[]',
    adjudication_json TEXT,
    llm_explanation_json TEXT,
    decision TEXT,
    payable_amount INTEGER,
    override_decision TEXT,
    override_payable INTEGER,
    override_reason TEXT,
    override_by TEXT,
    soap_reference TEXT,
    soap_status TEXT,
    soap_request_id TEXT,
    error_message TEXT,
    retries INTEGER NOT NULL DEFAULT 0,
    step_timings_json TEXT DEFAULT '{}',
    cost_inr REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_claims_claim_id ON claims(claim_id);
  CREATE INDEX IF NOT EXISTS idx_claims_status ON claims(status);

  CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    claim_pk TEXT NOT NULL,
    filename TEXT NOT NULL,
    local_path TEXT NOT NULL,
    image_path TEXT,
    mime_type TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    doc_type TEXT DEFAULT 'other',
    confidence REAL DEFAULT 0,
    ocr_text TEXT DEFAULT '',
    extracted_fields_json TEXT DEFAULT '{}',
    is_duplicate_page INTEGER DEFAULT 0,
    created_at TEXT NOT NULL,
    FOREIGN KEY (claim_pk) REFERENCES claims(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_documents_claim_pk ON documents(claim_pk);
  CREATE INDEX IF NOT EXISTS idx_documents_sha256 ON documents(sha256);

  CREATE TABLE IF NOT EXISTS bill_fingerprints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    claim_pk TEXT NOT NULL,
    claim_id TEXT NOT NULL,
    bill_number TEXT,
    bill_hash TEXT,
    image_sha256 TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_bf_bill_no ON bill_fingerprints(bill_number);
  CREATE INDEX IF NOT EXISTS idx_bf_hash ON bill_fingerprints(bill_hash);

  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    claim_pk TEXT NOT NULL,
    claim_id TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    details_json TEXT DEFAULT '{}',
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_audit_claim_pk ON audit_log(claim_pk);

  CREATE TABLE IF NOT EXISTS policy_cache (
    policy_number TEXT PRIMARY KEY,
    policy_json TEXT NOT NULL,
    fetched_at TEXT NOT NULL
  );
`);

export function getDataDir(): string {
  return DATA_DIR;
}

export function logAudit(
  claimPk: string,
  claimId: string,
  actor: string,
  action: string,
  details: Record<string, unknown> = {}
): void {
  const stmt = db.prepare(
    `INSERT INTO audit_log (claim_pk, claim_id, actor, action, details_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  stmt.run(claimPk, claimId, actor, action, JSON.stringify(details), new Date().toISOString());
}
