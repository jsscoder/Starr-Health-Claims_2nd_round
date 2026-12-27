# Starr Health Claims Copilot — Discovery, Architecture & Rollout Plan (M1)

## 1. Problem & Operational Context
- **Volume:** 40,000 claims/month (~1,350 claims/day, 10–40 pages per claim).
- **Current bottleneck:** Claims officers manually read scanned PDFs, phone photos, handwritten prescriptions, and lab reports; cross-check policy rules (room rent capping, proportionate deductions, sub-limits, waiting periods, co-pay, non-payables); spot fraud; and key decisions into a legacy SOAP/XML core system.
- **Target:** Reduce turnaround time from **4 days** to **< 4 hours** (with automated pre-adjudication in seconds) while maintaining strict **India data residency** (IRDAI & DPDP Act compliance) and full auditability.

## 2. System Architecture

```mermaid
flowchart LR
  A["Multi-File Upload / Eval Hook"] --> B["Async Queue Worker (SQLite)"]
  B --> C["PDF JPEG Extractor + OCR (Tesseract On-Prem / Gemini Vision)"]
  C --> D["Page Classifier & Structured Field Extractor"]
  D --> E["SOAP Core Adapter (Session + Retries + Idempotency)"]
  D --> F["Fraud & Quality Engine (Clause 7.4)"]
  E --> G["Date-Versioned Deterministic Rules Engine (v1_2026 / v2_2027)"]
  F --> G
  G --> H["LLM Clause Reasoner & Verbatim Citations"]
  H --> I["Officer Workbench (Source Links, Overrides, Grounded Chat)"]
  I --> E
  I --> J["Immutable Audit Log"]
```

### Key Architectural Boundary: What Stays Out of the LLM (and Why)
- **Kept 100% deterministic (TypeScript code, unit-tested):**
  - Admission-date rule version selection (`v1_2026` vs `v2_2027` at `2027-01-01`).
  - Day-care classification (`"day care"` / `"day-care"` or `admission_date === discharge_date`).
  - Non-payable item filtering (Clause 5.1), waiting period date math (Clauses 3.1, 3.2), room-rent limit & proportionate deduction ratios (Clauses 4.1, 4.2), cataract sub-limits (Clause 4.3), age + non-network co-pay stacking with 30% cap (Clauses 6.1, 6.2), and sum insured capping (Clause 1.3).
  - Fraud rules (`total_mismatch`, `impossible_dates`, `duplicate_bill`, `name_age_mismatch`).
- **Why:** Financial adjudication is regulated by IRDAI and audited to the exact rupee. LLMs are probabilistic and cannot be trusted for arithmetic, date boundary comparisons, or regulatory caps. The LLM is used strictly for **document understanding (optional Vision OCR)**, **plain-English clause explanations with verbatim citations**, and **grounded officer Q&A**.

### How an Officer Can Trust a Number
1. **Clickable field-to-source links:** Every extracted field (`patient_name`, `admission_date`, `discharge_date`, `diagnosis`, `total_billed`) links directly to the exact source document page in the split-pane viewer.
2. **Line-by-line transparent math:** Every bill line item displays `Billed`, `Deducted`, `Payable`, and the exact policy clause (e.g., `4.1`, `4.2`, `5.1`).
3. **Verbatim policy citations:** Each applied clause displays the exact text from the policy wording alongside how it was applied.
4. **One-click override with audit trail:** Officers can override any decision or payable amount with a mandatory written reason, recorded immutably before pushing to the SOAP core system.

## 3. Data Residency Approach (India-Only)
- **On-prem / India VPC deployment:** Packaged as a self-contained Docker Compose stack (`docker-compose.yml`) that runs inside Starr Health's Mumbai/Hyderabad data center or AWS `ap-south-1` / GCP `asia-south1`.
- **Zero-egress default mode (`USE_LOCAL_OCR_ONLY=true`):** Uses local `tesseract.js` (`eng+hin`) + pure-Node PDF image extraction + local SQLite + deterministic clause grounding. **Zero PHI/PII leaves India or touches external APIs.**
- **Optional India-region Vertex AI / Gemini mode:** When enabled for complex handwritten notes, calls are pinned to `asia-south1` (Mumbai) with zero data retention agreements and PII redaction for non-clinical metadata.

## 4. Pilot Rollout Plan (5 Officers)
| Phase | Duration | Scope | Exit Criteria |
|---|---|---|---|
| **Phase 0: Shadow Mode** | Week 1 | 5 senior officers process claims normally while copilot runs in background on 100% of their queue. | Field F1 ≥ 95%, Payable MAE ≤ ₹500, Decision Agreement ≥ 92%. |
| **Phase 1: Assisted Copilot** | Weeks 2–3 | 5 pilot officers use the Workbench as primary UI; human confirmation required before every SOAP push. | Turnaround < 4 hours, Override rate < 10%, 0 unlogged overrides, 0 duplicate SOAP submissions. |
| **Phase 2: Straight-Through Green Lane** | Weeks 4–6 | Expand to 25 officers; clean `approve` claims < ₹50,000 with 0 fraud flags eligible for 1-click batch approval. | False-negative fraud rate < 1%, officer CSAT ≥ 4.2/5. |
| **Phase 3: Full Production** | Month 2+ | All claims teams (~40,000 claims/month) with horizontal worker scaling + Postgres migration. | SLA < 2 hours P95, ₹ cost/claim < ₹2. |

## 5. Rolling Out M7 Without Breaking In-Flight Claims
- **Admission-date versioning:** Rules are never mutated in place. `v1_2026` remains frozen for all claims with `admission_date < 2027-01-01`, while `v2_2027` activates automatically only for `admission_date >= 2027-01-01`.
- **In-flight queue safety:** Every claim already in the queue stores its `rule_version` and full `adjudication_json` snapshot. Deploying `v2.0.0` does not alter any pre-2027 claim's payable amount, decision, or SOAP `RequestId`.
- **Zero-downtime verification:** Before enabling in production, the 20-claim 2026 gold set is re-run as a regression gate (verifying 0 regressions on pre-2027 claims) alongside 6 new M7 test cases.

## 6. Risks & Mitigations
| Risk | Impact | Mitigation |
|---|---|---|
| Poor scan / handwritten prescription OCR | Wrong dates or diagnosis | Confidence score surfaced in UI; source page linked to every field; optional Gemini Vision fallback + Hindi (`hin`) support. |
| Legacy SOAP core timeouts / session expiry (`SESSION_EXPIRED`, `SYSTEM_BUSY`) | Failed policy lookups or duplicate payouts | Proactive session refresh (before 5m / 25 calls), exponential backoff retries, deterministic `RequestId` for idempotent `SubmitClaimDecision`, local policy cache. |
| Mid-week policy change (M7) | Breaking in-flight claims | Date-versioned deterministic rules engine (`v1_2026` vs `v2_2027`) + regression eval gate. |
| Fraud false positives slowing officers | Queue backlog | Separate `fraud_flags` with concrete evidence (e.g., exact printed vs computed sum, conflicting dates) so officers resolve queries in < 30 seconds. |
