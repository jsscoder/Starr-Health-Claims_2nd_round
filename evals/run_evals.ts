import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareDocumentForOcr } from '../server/pdfExtractor.js';
import {
  mergeParsedDocuments,
  parseDocumentText,
  runOcrOnImage,
  shutdownOcrWorker,
  type ExtractedClaim,
  type ParsedDocument,
} from '../server/ocrService.js';
import { detectFraudSignals } from '../server/fraudEngine.js';
import { adjudicateClaim } from '../server/rulesEngine.js';
import { soapClient, type PolicyRecord } from '../server/soapClient.js';

const CLAIMS_PACK_DIR = path.resolve(
  process.env.CLAIMS_PACK_DIR || '../1797832538736-starr_claims_v1'
);

interface GoldClaim {
  claim_id: string;
  decision: string;
  payable_amount: number;
  reason: string;
  policy_clauses: string[];
  patient_name: string;
  admission_date: string;
  discharge_date: string;
  diagnosis: string;
  total_billed: number;
}

function normalizeStr(s?: string | null): string {
  return (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

async function runGoldSetEval() {
  const goldPath = path.join(CLAIMS_PACK_DIR, 'gold_set_20.json');
  const indexPath = path.join(CLAIMS_PACK_DIR, 'claims_index.json');
  const gold = JSON.parse(fs.readFileSync(goldPath, 'utf-8')) as GoldClaim[];
  const index = JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as Array<{
    claim_id: string;
    policy_number: string;
    files: string[];
  }>;
  const indexMap = new Map(index.map((i) => [i.claim_id, i]));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'starr-eval-'));

  let totalFields = 0;
  let matchedFields = 0;
  let decisionMatches = 0;
  let payableAbsErrorSum = 0;
  let exactPayableMatches = 0;
  let totalOcrMs = 0;
  let totalSoapMs = 0;
  let totalAdjMs = 0;
  let totalCostInr = 0;

  const perClaimResults: any[] = [];

  for (const g of gold) {
    const idx = indexMap.get(g.claim_id);
    if (!idx) continue;

    const claimDir = path.join(CLAIMS_PACK_DIR, 'claims', g.claim_id);
    const tOcr = Date.now();
    const parsedDocs: ParsedDocument[] = [];
    const seenHashes = new Set<string>();
    let billSha: string | null = null;

    for (let i = 0; i < idx.files.length; i++) {
      const fn = idx.files[i];
      const fullPath = path.join(claimDir, fn);
      if (!fs.existsSync(fullPath)) continue;
      const docId = `${g.claim_id}_${i}`;
      const prep = prepareDocumentForOcr(fullPath, tmpDir, docId);
      if (seenHashes.has(prep.imageSha256)) continue;
      seenHashes.add(prep.imageSha256);

      const ocr = await runOcrOnImage(prep.imagePath, prep.mimeType);
      totalCostInr += ocr.costInr;
      const parsed = parseDocumentText(docId, fn, ocr.text, ocr.confidence);
      if (parsed.docType === 'bill' && !billSha) billSha = prep.imageSha256;
      parsedDocs.push(parsed);
    }
    const ocrMs = Date.now() - tOcr;
    totalOcrMs += ocrMs;

    const extracted = mergeParsedDocuments(parsedDocs, idx.policy_number);

    const tSoap = Date.now();
    const policy = await soapClient.getPolicy(idx.policy_number);
    const soapMs = Date.now() - tSoap;
    totalSoapMs += soapMs;

    const tAdj = Date.now();
    const fraud = detectFraudSignals({
      claimPk: `eval-${g.claim_id}`,
      claimId: g.claim_id,
      extracted,
      policy,
      billImageSha256: billSha,
      checkDatabaseDuplicates: false,
    });
    const adj = adjudicateClaim({
      extracted,
      policy,
      network: true,
      fraudFlags: fraud.flags,
      fraudDetails: fraud.details,
    });
    const adjMs = Date.now() - tAdj;
    totalAdjMs += adjMs;

    // Field-level accuracy (5 fields per claim)
    const checks = [
      normalizeStr(extracted.patient_name) === normalizeStr(g.patient_name),
      extracted.admission_date === g.admission_date,
      extracted.discharge_date === g.discharge_date,
      normalizeStr(extracted.diagnosis) === normalizeStr(g.diagnosis),
      Math.abs(extracted.total_billed - g.total_billed) <= 1,
    ];
    totalFields += checks.length;
    matchedFields += checks.filter(Boolean).length;

    const decOk = adj.decision === g.decision;
    if (decOk) decisionMatches++;
    const payErr = Math.abs(adj.payable_amount - g.payable_amount);
    payableAbsErrorSum += payErr;
    if (payErr <= 2) exactPayableMatches++;

    perClaimResults.push({
      claim_id: g.claim_id,
      expected_decision: g.decision,
      got_decision: adj.decision,
      expected_payable: g.payable_amount,
      got_payable: adj.payable_amount,
      payable_err: payErr,
      fields_ok: `${checks.filter(Boolean).length}/5`,
      fraud_flags: fraud.flags,
      ocr_ms: ocrMs,
      soap_ms: soapMs,
    });
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });

  const n = perClaimResults.length;
  return {
    count: n,
    field_f1: Number((matchedFields / totalFields).toFixed(4)),
    decision_accuracy: Number((decisionMatches / n).toFixed(4)),
    exact_payable_accuracy: Number((exactPayableMatches / n).toFixed(4)),
    payable_mae_inr: Math.round(payableAbsErrorSum / n),
    avg_ocr_ms: Math.round(totalOcrMs / n),
    avg_soap_ms: Math.round(totalSoapMs / n),
    avg_adj_ms: Math.round(totalAdjMs / n),
    avg_cost_inr: Number((totalCostInr / n).toFixed(4)),
    details: perClaimResults,
  };
}

function runM7Eval() {
  const cases = JSON.parse(
    fs.readFileSync(path.resolve('./evals/m7_cases.json'), 'utf-8')
  ) as Array<{
    claim_id: string;
    description: string;
    policy: PolicyRecord;
    network: boolean;
    extracted: Partial<ExtractedClaim>;
    expected: {
      claim_type: string;
      decision: string;
      payable_amount: number;
      pre_m7_payable: number;
    };
  }>;

  let afterExact = 0;
  let afterDecisionOk = 0;
  let afterClaimTypeOk = 0;
  let afterErrSum = 0;

  let beforeExact = 0;
  let beforeErrSum = 0;

  const rows: any[] = [];

  for (const c of cases) {
    const ext: ExtractedClaim = {
      patient_name: c.extracted.patient_name || '',
      age: c.extracted.age ?? null,
      sex: null,
      dob: null,
      policy_number: c.policy.policyNumber,
      hospital_name: 'Test Hospital',
      inferred_network: c.network,
      bill_number: `BILL-${c.claim_id}`,
      bill_date: c.extracted.discharge_date || '',
      admission_date: c.extracted.admission_date || '',
      discharge_date: c.extracted.discharge_date || '',
      diagnosis: c.extracted.diagnosis || '',
      procedure: c.extracted.procedure || null,
      room_category: c.extracted.room_category || 'normal',
      room_rate_per_day: c.extracted.room_rate_per_day ?? null,
      room_days: c.extracted.room_days ?? null,
      line_items: c.extracted.line_items || [],
      printed_total: c.extracted.total_billed ?? null,
      computed_line_sum: c.extracted.total_billed ?? 0,
      total_billed: c.extracted.total_billed ?? 0,
      mentions_daycare: Boolean(c.extracted.mentions_daycare),
      discharge_text: c.extracted.discharge_text || '',
      field_sources: {},
      all_dates: {},
      all_identities: [],
    };

    // AFTER M7 (current date-versioned engine)
    const after = adjudicateClaim({ extracted: ext, policy: c.policy, network: c.network });
    const afterErr = Math.abs(after.payable_amount - c.expected.payable_amount);
    afterErrSum += afterErr;
    if (afterErr <= 1) afterExact++;
    if (after.decision === c.expected.decision) afterDecisionOk++;
    if (after.claim_type === c.expected.claim_type) afterClaimTypeOk++;

    // BEFORE M7 baseline (simulating v1_2026 rules applied to all dates)
    const beforeErr = Math.abs(c.expected.pre_m7_payable - c.expected.payable_amount);
    beforeErrSum += beforeErr;
    if (beforeErr <= 1) beforeExact++;

    rows.push({
      claim_id: c.claim_id,
      claim_type: `${after.claim_type} (exp ${c.expected.claim_type})`,
      decision: `${after.decision} (exp ${c.expected.decision})`,
      before_m7_payable: c.expected.pre_m7_payable,
      after_m7_payable: after.payable_amount,
      expected_payable: c.expected.payable_amount,
      pass: afterErr <= 1 && after.decision === c.expected.decision && after.claim_type === c.expected.claim_type,
    });
  }

  const n = cases.length;
  return {
    count: n,
    before_m7: {
      exact_payable_accuracy: Number((beforeExact / n).toFixed(4)),
      payable_mae_inr: Math.round(beforeErrSum / n),
    },
    after_m7: {
      claim_type_accuracy: Number((afterClaimTypeOk / n).toFixed(4)),
      decision_accuracy: Number((afterDecisionOk / n).toFixed(4)),
      exact_payable_accuracy: Number((afterExact / n).toFixed(4)),
      payable_mae_inr: Math.round(afterErrSum / n),
    },
    rows,
  };
}

async function main() {
  console.log('=== Running Starr Health 20-Claim Gold Set Eval (Real OCR + Live SOAP) ===');
  const goldRes = await runGoldSetEval();
  console.table(goldRes.details);
  console.log('Gold Set Summary:', {
    count: goldRes.count,
    field_f1: goldRes.field_f1,
    decision_accuracy: goldRes.decision_accuracy,
    exact_payable_accuracy: goldRes.exact_payable_accuracy,
    payable_mae_inr: goldRes.payable_mae_inr,
    avg_ocr_ms: goldRes.avg_ocr_ms,
    avg_soap_ms: goldRes.avg_soap_ms,
    avg_adj_ms: goldRes.avg_adj_ms,
    avg_cost_inr: goldRes.avg_cost_inr,
  });

  console.log('\n=== Running M7 Change Request Eval (6 New Cases: Day-Care, Non-Network, Cutoff) ===');
  const m7Res = runM7Eval();
  console.table(m7Res.rows);
  console.log('M7 Before vs After:', {
    before_m7: m7Res.before_m7,
    after_m7: m7Res.after_m7,
  });

  const outPath = path.resolve('./evals/latest_results.json');
  fs.writeFileSync(
    outPath,
    JSON.stringify({ run_at: new Date().toISOString(), gold_set_20: goldRes, m7_6_cases: m7Res }, null, 2)
  );
  console.log(`\nSaved full eval report to ${outPath}`);
  await shutdownOcrWorker();
}

main().catch(async (err) => {
  console.error(err);
  await shutdownOcrWorker();
  process.exit(1);
});
