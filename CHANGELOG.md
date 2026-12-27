# Changelog

All notable changes to the Starr Health Claims Copilot are documented in this file.

## [2.0.0] - 2026-12-25 — M7 Policy Year 2027 Change Request

### Why
Starr Health approved two policy rule updates effective for the new policy year starting **1 January 2027** (admission date `>= 2027-01-01`). Claims admitted prior to `2027-01-01` must continue to be adjudicated under the existing 2026 policy wording without disruption to in-flight claims in the officer queue.

### What Changed
1. **Admission-Date-Versioned Rules Engine (`v1_2026` vs `v2_2027`)**
   - Added `resolveRuleVersion(admissionDate)` in `server/rulesEngine.ts` with cutoff `POLICY_YEAR_2027_CUTOFF = '2027-01-01'`.
   - Every adjudication and audit log entry records its immutable `rule_version` (`v1_2026` or `v2_2027`).
2. **New Claim Type: Day-Care Procedures (Clause 2.2, `v2_2027` only)**
   - Added `determineClaimType()` in `server/rulesEngine.ts`: classifies a claim as `"daycare"` when `admission_date >= 2027-01-01` AND either the discharge summary mentions `"day care"` / `"day-care"` (including Hindi `"डे केयर"`) or `admission_date === discharge_date`; otherwise `"inpatient"`.
   - Waived room-rent capping (Clause 4.1) and proportionate deduction (Clause 4.2) for `"daycare"` claims.
   - Preserved non-payable deductions (Clause 5.1), waiting periods (Clauses 3.1 & 3.2), cataract sub-limits (Clause 4.3), and co-pays (Clauses 6.1 & 6.2).
   - Surfaced `claim_type` in the Officer Workbench queue, claim detail view, decision reason, and automated eval test hook (`"claim_type": "inpatient" | "daycare"`).
3. **New Non-Network Hospital Co-Pay (Clause 6.2, `v2_2027` only)**
   - Added a 15% non-network hospital co-pay applied after all other deductions and sub-limits, stacked on top of age/plan co-pay (Smart 10% at 61+, Senior 20%), and strictly capped at **30% combined co-pay**.
   - Wired the eval test hook `"network": true | false` directly into adjudication.
   - Added hospital-directory network inference plus an officer override toggle (`PATCH /api/claims/:id/network`) in the Officer Workbench for unknown hospitals, automatically re-adjudicating and auditing the change.
4. **Tests & Evals**
   - Added unit tests in `tests/rulesEngine.test.ts` covering the `2026-12-31` vs `2027-01-01` cutoff, day-care waiver, cataract sub-limit on day-care, non-network 15% co-pay, Senior+non-network 30% cap, and Hindi day-care extraction.
   - Added 6 new M7 eval cases in `evals/m7_cases.json` and recorded before/after metrics in `README.md`.

## [1.0.0] - 2026-12-22 — Initial Release (M1–M6)
- Shipped async OCR ingestion pipeline (Tesseract.js on-prem + optional Gemini Vision), deterministic M3 rules engine (`v1_2026`), M4 fraud detection (`duplicate_bill`, `impossible_dates`, `total_mismatch`, `name_age_mismatch`), M5 Officer Workbench with source page links and audit trail, M6 SOAP Core Adapter with session management, retries, and idempotency, and G1 eval harness.
