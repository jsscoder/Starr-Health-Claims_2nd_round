# Starr Health — AI Claims Copilot (M1–M7)

An end-to-end health insurance claims adjudication copilot built for **Starr Health** (~40,000 claims/month): async OCR ingestion (on-prem Tesseract `eng+hin` + optional Gemini Vision), **admission-date-versioned deterministic rules engine** (`v1_2026` / `v2_2027` with 1 Jan 2027 cutoff), clause-cited reasoning, fraud detection, Officer Workbench with source-page linking & grounded chat, SOAP 1.1 core system adapter, immutable audit trail, and reproducible evals.

---

## Quick Start

### Local Development
```bash
cd starr-claims-copilot
cp .env.example .env
npm install
npm run build:web
npm start
# Open http://localhost:3001
```

### On-Premises India Deployment (Bonus: Docker Compose)
```bash
docker compose up --build -d
# Runs 100% locally with USE_LOCAL_OCR_ONLY=true (zero PHI egress outside India)
```

### Run Unit Tests & Reproducible Evals
```bash
npm test   # 10 unit tests covering M3 + M7 (2027-01-01 cutoff, day-care, non-network, 30% cap, fraud, Hindi)
npm run eval  # Runs 20-claim real-OCR + live-SOAP gold set + 6 new M7 cases
```

---

## Automated Eval Test Hook (M3 + M7 Contract)

Enabled via `ENABLE_EVAL_HOOK=true`:

- **`POST /api/eval/claims`**
  ```json
  {
    "claim_id": "CLM101",
    "policy_number": "STH2400074",
    "files": ["https://.../scan_01.pdf", "https://.../IMG_1234.jpg"],
    "network": true
  }
  ```
  Returns `202 Accepted`: `{ "status_url": "/api/eval/claims/<id>" }`.

- **`GET /api/eval/claims/:id`**
  ```json
  {
    "status": "ready",
    "result": {
      "claim_type": "inpatient",
      "decision": "approve",
      "payable_amount": 51300,
      "fields": {
        "patient_name": "Geeta Menon",
        "admission_date": "2026-11-21",
        "discharge_date": "2026-11-27",
        "diagnosis": "Dengue fever",
        "total_billed": 51950
      },
      "fraud_flags": []
    }
  }
  ```
  `claim_type` is `"daycare"` or `"inpatient"` per M7.

---

## Evaluation Results (Before & After M7)

### 1. M7 Change Request Suite (6 New Cases: Day-Care, Non-Network, Combined 30% Cap, Cutoff Control)

| Metric | Before M7 (`v1_2026` only) | After M7 (`v1_2026` + `v2_2027`) |
|---|---:|---:|
| **Claim Type Accuracy** (`inpatient` / `daycare`) | 33.3% (2/6) | **100.0% (6/6)** |
| **Decision Accuracy** | 83.3% (5/6) | **100.0% (6/6)** |
| **Exact Payable Accuracy** (±₹1) | 16.7% (1/6) | **100.0% (6/6)** |
| **Payable Amount MAE** | ₹3,604 | **₹0** |

| Case | Scenario | Expected Type | Before M7 Payable | After M7 Payable | Expected Payable | Status |
|---|---|---|---:|---:|---:|---|
| `M7-001` | Day-care dialysis (2027-01-10, network, room rent waived) | `daycare` | ₹15,375 | **₹20,000** | ₹20,000 | PASS |
| `M7-002` | Inpatient non-network Family plan (2027-02-14, 15% co-pay) | `inpatient` | ₹40,000 | **₹34,000** | ₹34,000 | PASS |
| `M7-003` | Day-care cataract + non-network + Senior (20%+15% capped at 30%) | `daycare` | ₹24,000 | **₹21,000** | ₹21,000 | PASS |
| `M7-004` | Day-care chemo + non-network + Smart age 61+ (10%+15% = 25%) | `daycare` | ₹33,000 | **₹30,000** | ₹30,000 | PASS |
| `M7-005` | Senior inpatient non-network ₹50,000 (brief example, 30% cap) | `inpatient` | ₹40,000 | **₹35,000** | ₹35,000 | PASS |
| `M7-006` | Pre-2027 cutoff control (2026-12-31, same-day + non-network) | `inpatient` | ₹15,000 | **₹15,000** | ₹15,000 | PASS |

### 2. 20-Claim Gold Set Regression (Real On-Prem Tesseract OCR + Live SOAP Core)

| Metric | Initial Baseline | After OCR Hardening (Current) |
|---|---:|---:|
| **Field-Level F1** (5 fields × 20 claims) | 79.0% | **87.0%** |
| **Decision Accuracy** | 65.0% (13/20) | **90.0% (18/20)** |
| **Exact Payable Accuracy** (±₹1) | 75.0% (15/20) | **95.0% (19/20)** |
| **Payable Amount MAE** | ₹31,036 | **₹3** |
| **Fraud Recall** (`CLM008`, `CLM016`) | 100% (2/2) | **100% (2/2)** |
| **Avg OCR Latency** (5 pages/claim) | 2.97s | **2.86s** |
| **Avg SOAP Policy Lookup Latency** | 4.18s (cold) | **0ms (cached) / 4.18s (cold)** |
| **Avg Adjudication Latency** | 1ms | **1ms** |
| **API Cost per Claim (On-Prem Mode)** | ₹0.00 | **₹0.00** |

*Full per-claim output is written to [`evals/latest_results.json`](evals/latest_results.json).*

---

## Requirements Coverage

- **M1 Discovery, Architecture & Rollout:** [`docs/ARCHITECTURE_AND_ROLLOUT.md`](docs/ARCHITECTURE_AND_ROLLOUT.md) — 5-officer pilot, metrics, risks, India data residency, and M7 zero-downtime rollout.
- **M2 Ingestion Pipeline:** [`server/pdfExtractor.ts`](server/pdfExtractor.ts), [`server/ocrService.ts`](server/ocrService.ts), [`server/queueWorker.ts`](server/queueWorker.ts) — multi-file upload, page classification, structured extraction with source attribution, async SQLite queue with retries and progress.
- **M3 Adjudication & Clause Citations:** [`server/rulesEngine.ts`](server/rulesEngine.ts), [`server/clauseReasoner.ts`](server/clauseReasoner.ts), [`server/policyData.ts`](server/policyData.ts).
- **M4 Fraud Signals:** [`server/fraudEngine.ts`](server/fraudEngine.ts) — `duplicate_bill`, `impossible_dates`, `total_mismatch`, `name_age_mismatch`.
- **M5 Officer Workbench:** [`web/src/App.tsx`](web/src/App.tsx) — queue, turnaround metrics, split-pane document viewer with clickable field-to-source links, claim-type & network status controls, override logging, SOAP push/reconcile.
- **M6 SOAP Core Adapter:** [`server/soapClient.ts`](server/soapClient.ts) — automatic `Login` & session refresh (before 5m / 25 calls), `SESSION_EXPIRED` & `SYSTEM_BUSY` retries, deterministic `RequestId` idempotency, `GetClaimStatus` reconciliation.
- **M7 Change Request:** [`server/rulesEngine.ts`](server/rulesEngine.ts), [`CHANGELOG.md`](CHANGELOG.md), [`tests/rulesEngine.test.ts`](tests/rulesEngine.test.ts), [`evals/m7_cases.json`](evals/m7_cases.json).
- **Bonus Features:** Hindi (`eng+hin`) day-care & prescription OCR support, single-claim grounded Officer Chat (`/api/claims/:id/chat`), and on-prem `Dockerfile` + `docker-compose.yml`.

---

## Walkthrough Q&A

1. **Which decisions are kept out of the LLM and why?**
   All financial math, waiting-period date comparisons, room-rent/proportionate ratios, cataract sub-limits, age + non-network co-pay stacking (30% cap), fraud flags, and the `2027-01-01` rule-version cutoff live strictly in deterministic, unit-tested TypeScript (`server/rulesEngine.ts`, `server/fraudEngine.ts`). Regulated IRDAI payouts must be 100% reproducible to the exact rupee.
2. **How can an officer trust a number?**
   Every extracted field clicks directly to its source page in the split-pane document viewer; every bill line shows `Billed`, `Deducted`, `Payable`, and the exact policy clause; verbatim policy quotes are displayed alongside each deduction; and overrides require a logged reason.
3. **How was M7 rolled out without breaking claims already in the queue?**
   The rules engine is versioned by `admission_date` (`v1_2026` for `< 2027-01-01`, `v2_2027` for `>= 2027-01-01`). Pre-2027 claims in the queue keep their frozen `v1_2026` rules and snapshots, verified by re-running the 20-claim 2026 gold set as a zero-regression gate before enabling `v2_2027`.

---

## Test Logins & Environment

- **Officer Workbench UI:** No login wall required (works directly in an incognito window; actions are logged under pilot officer `priya.sharma@starrhealth.in`).
- **Starr Health SOAP Sandbox (pre-configured via `.env.example`):**
  - Endpoint: `https://d1zpa9eaxy19y4.cloudfront.net/core`
  - Username: `sandbox` | Password: `starr-sandbox`
- **Automated Eval Hook:** Enabled via `ENABLE_EVAL_HOOK=true` (`POST /api/eval/claims`, `GET /api/eval/claims/:id`).

---

## Feature Status

| Requirement | Status | Implementation |
|---|---|---|
| **M1** Discovery, architecture & 5-officer rollout | Complete | [`ARCHITECTURE.md`](ARCHITECTURE.md), [`docs/ARCHITECTURE_AND_ROLLOUT.md`](docs/ARCHITECTURE_AND_ROLLOUT.md) |
| **M2** Async OCR ingestion, classification & extraction | Complete | `server/pdfExtractor.ts`, `server/ocrService.ts`, `server/queueWorker.ts` |
| **M3** Deterministic adjudication + clause citations | Complete | `server/rulesEngine.ts`, `server/clauseReasoner.ts`, `server/policyData.ts` |
| **M4** Fraud & quality signals (4 planted types) | Complete | `server/fraudEngine.ts` |
| **M5** Officer Workbench, source links & overrides | Complete | `web/src/App.tsx` |
| **M6** SOAP core adapter (session, retries, idempotency) | Complete | `server/soapClient.ts` |
| **M7** Change request (day-care, non-network, 1 Jan 2027 cutoff) | Complete | `server/rulesEngine.ts`, `CHANGELOG.md`, `tests/rulesEngine.test.ts`, `evals/m7_cases.json` |
| **G1** Reproducible evals (F1, MAE, accuracy, cost, latency) | Complete | `evals/run_evals.ts`, `evals/latest_results.json` |
| **G2** Immutable audit trail | Complete | `server/db.ts` (`audit_log`), Workbench Audit tab |
| **Bonus** Hindi (`eng+hin`), Grounded Officer Chat, On-Prem Docker | Complete | `server/ocrService.ts`, `server/clauseReasoner.ts`, `Dockerfile`, `docker-compose.yml` |

---

## AI Usage Log

- **Coding & Engineering Assistance:** Built using Antigravity (Gemini) for scaffolding Express/React components, diagnosing Tesseract OCR edge cases on the 20-claim gold set, writing unit tests, and configuring Vercel serverless deployment. Every policy calculation, threshold, and test assertion was verified directly against the 3 Starr Health policy PDFs, live SOAP sandbox, and `gold_set_20.json`.
- **Runtime AI Boundary:** In production/on-prem mode (`USE_LOCAL_OCR_ONLY=true`), the copilot runs with **zero LLM calls in the financial decision path** (local Tesseract.js OCR + deterministic TypeScript rules engine + verbatim clause grounding). Optional Gemini Vision (`GEMINI_API_KEY`) is strictly limited to OCR transcription, plain-English clause summaries, and single-claim grounded officer Q&A.
