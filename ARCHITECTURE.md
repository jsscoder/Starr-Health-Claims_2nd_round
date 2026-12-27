# Starr Health AI Claims Copilot — System Architecture

## 1. High-Level Architecture Diagram

```mermaid
flowchart TB
  subgraph Client["Officer Workbench & Automated Eval Harness"]
    UI["React + Vite Workbench (Split-pane Source Viewer, Overrides, Grounded Chat)"]
    HOOK["Automated Eval Hook: POST /api/eval/claims & GET /api/eval/claims/:id"]
  end

  subgraph API["Express API & Async Queue (Node.js / Vercel Serverless)"]
    REST["REST API (server/index.ts)"]
    Q["Async Job Queue + Retries (server/queueWorker.ts)"]
  end

  subgraph Ingestion["M2 Document Ingestion & OCR"]
    PDF["Pure-Node PDF JPEG Extractor (server/pdfExtractor.ts)"]
    OCR["On-Prem Tesseract.js (eng+hin) / Optional Gemini Vision (server/ocrService.ts)"]
    CLS["Page Classifier & Structured Field Extractor with Source Links"]
  end

  subgraph Adjudication["M3/M4/M7 Deterministic Engine & Reasoning"]
    FRAUD["Fraud Engine: duplicate_bill, impossible_dates, total_mismatch, name_age_mismatch"]
    RULES["Date-Versioned Rules Engine: v1_2026 (< 2027-01-01) | v2_2027 (>= 2027-01-01)"]
    LLM["Clause Reasoner & Single-Claim Grounded Chat (server/clauseReasoner.ts)"]
  end

  subgraph Core["M6 Legacy Core & Storage"]
    SOAP["SOAP 1.1 Adapter: Session Cache, Retries, Idempotent RequestId (server/soapClient.ts)"]
    DB["SQLite (node:sqlite): claims, documents, bill_fingerprints, audit_log, policy_cache"]
    LEGACY["Starr Health Legacy SOAP Core System"]
  end

  UI --> REST
  HOOK --> REST
  REST --> Q
  Q --> PDF --> OCR --> CLS
  CLS --> FRAUD
  CLS --> SOAP
  SOAP <--> LEGACY
  FRAUD --> RULES
  SOAP --> RULES
  RULES --> LLM
  LLM --> DB
  REST <--> DB
  UI --> SOAP
```

---

## 2. Data Model (SQLite — `server/db.ts`)

| Table | Primary Key | Key Columns | Purpose |
|---|---|---|---|
| `claims` | `id` (UUID) | `claim_id`, `policy_number`, `status`, `progress_step`, `progress_pct`, `network`, `network_source`, `claim_type`, `rule_version`, `extracted_json`, `policy_json`, `fraud_flags_json`, `adjudication_json`, `decision`, `payable_amount`, `override_*`, `soap_reference`, `soap_status`, `soap_request_id`, `step_timings_json`, `cost_inr` | Core claim lifecycle, immutable rule version (`v1_2026` / `v2_2027`), adjudication snapshot, officer overrides, SOAP reconciliation, and telemetry. |
| `documents` | `id` (UUID) | `claim_pk` (FK), `filename`, `local_path`, `image_path`, `mime_type`, `sha256`, `doc_type`, `confidence`, `ocr_text`, `extracted_fields_json`, `is_duplicate_page` | Stores every uploaded page, its extracted JPEG preview, SHA-256 hash for intra-claim deduplication, page classification, and OCR text. |
| `bill_fingerprints` | `id` (auto) | `claim_pk`, `claim_id`, `bill_number`, `bill_hash`, `image_sha256` | Cross-claim duplicate bill detection (`duplicate_bill` fraud signal). |
| `audit_log` | `id` (auto) | `claim_pk`, `claim_id`, `actor`, `action`, `details_json`, `created_at` | Append-only audit trail for every automated adjudication, network update, officer override, grounded chat query, and SOAP push/reconciliation. |
| `policy_cache` | `policy_number` | `policy_json`, `fetched_at` | Caches SOAP `GetPolicy` lookups (which take 2–6s) while allowing on-demand refresh. |

---

## 3. Key Architectural Trade-Offs

1. **Deterministic Rules Engine vs. LLM Adjudication**
   - *Decision:* Keep 100% of financial calculations (waiting periods, room-rent capping, proportionate deductions, cataract sub-limits, age + non-network co-pay stacking with 30% cap, and the `2027-01-01` M7 cutoff) in unit-tested TypeScript (`server/rulesEngine.ts`). Use the LLM strictly for optional Vision OCR, plain-English clause explanations, and grounded officer chat.
   - *Trade-off:* Adding new policy rules requires a code deploy + unit test (as demonstrated in M7), rather than editing a prompt — in exchange for **zero arithmetic hallucination**, exact-rupee reproducibility, and IRDAI auditability.

2. **On-Prem Tesseract.js Default vs. Cloud Vision LLM**
   - *Decision:* Default to pure-Node PDF JPEG extraction + local `tesseract.js` (`eng+hin`) with `GEMINI_API_KEY` as an opt-in upgrade.
   - *Trade-off:* Local OCR achieves ₹0/claim API cost and 100% India data residency (zero PHI egress), with 95% exact payable accuracy and ₹3 MAE on the 20-claim gold set; messy handwritten notes benefit when optional India-region Gemini Vision is enabled.

3. **Admission-Date Rule Versioning (`v1_2026` / `v2_2027`)**
   - *Decision:* Resolve rules strictly by `admission_date >= '2027-01-01'` and persist `rule_version` on every claim row.
   - *Trade-off:* Slightly more branching in the engine, but guarantees zero breakage for pre-2027 claims already in the officer queue when M7 ships.

4. **Embedded SQLite (`node:sqlite`) vs. Managed Postgres**
   - *Decision:* Use Node's built-in `node:sqlite` (WAL mode) for zero-dependency single-container on-prem deployment (`docker-compose.yml`) and Vercel `/tmp` serverless execution.
   - *Trade-off:* Ideal for pilot (5 officers) and self-contained evaluation; for full 40,000 claims/month horizontal scale across multiple replicas, swap the repository layer to India-region Postgres + Redis/BullMQ.

---

## 4. Data Residency & Rollout Plan
See [`docs/ARCHITECTURE_AND_ROLLOUT.md`](docs/ARCHITECTURE_AND_ROLLOUT.md) for the complete 5-officer phased pilot plan, success metrics, risk register, and India-only deployment blueprint.
