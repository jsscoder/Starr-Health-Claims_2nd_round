import cors from 'cors';
import express from 'express';
import fs from 'node:fs';
import multer from 'multer';
import path from 'node:path';
import { db, getDataDir, logAudit } from './db.js';
import { enqueueClaim, processClaimJob, reAdjudicateClaim } from './queueWorker.js';
import { soapClient } from './soapClient.js';
import { answerOfficerQuestion, generateClauseReasoning } from './clauseReasoner.js';
import { adjudicateClaim } from './rulesEngine.js';
import { detectFraudSignals } from './fraudEngine.js';
import crypto from 'node:crypto';

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

const upload = multer({
  dest: path.join(getDataDir(), 'tmp_uploads'),
  limits: { fileSize: 25 * 1024 * 1024, files: 30 },
});

const ENABLE_EVAL_HOOK = (process.env.ENABLE_EVAL_HOOK ?? 'true').toLowerCase() !== 'false';
const CLAIMS_PACK_DIR = path.resolve(
  process.env.CLAIMS_PACK_DIR || '../1797832538736-starr_claims_v1'
);

// Health check
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'starr-claims-copilot',
    version: '2.0.0',
    eval_hook_enabled: ENABLE_EVAL_HOOK,
    rules_versions: ['v1_2026', 'v2_2027 (cutoff 2027-01-01)'],
  });
});

// =========================================================================
// AUTOMATED EVAL TEST HOOK (M3 + M7 exact contract)
// POST /api/eval/claims -> { status_url }
// GET  /api/eval/claims/:id -> { status, result: { claim_type, decision, payable_amount, fields, fraud_flags } }
// =========================================================================
app.post('/api/eval/claims', async (req, res) => {
  if (!ENABLE_EVAL_HOOK) {
    res.status(403).json({ error: 'Eval hook disabled. Set ENABLE_EVAL_HOOK=true to enable.' });
    return;
  }
  const { claim_id, policy_number, files, network } = req.body || {};
  if (!claim_id || !policy_number || !Array.isArray(files) || files.length === 0) {
    res.status(400).json({ error: 'Required: claim_id, policy_number, files[]' });
    return;
  }

  const pk = enqueueClaim({
    claimId: String(claim_id),
    policyNumber: String(policy_number),
    fileUrls: files.map(String),
    network: typeof network === 'boolean' ? network : null,
    networkSource: typeof network === 'boolean' ? 'eval_hook' : 'unknown',
  });

  // In Vercel serverless, finish processing before lambda suspends
  if (process.env.VERCEL) {
    await processClaimJob(pk);
  }

  res.status(202).json({
    status_url: `/api/eval/claims/${pk}`,
  });
});

app.get('/api/eval/claims/:id', (req, res) => {
  if (!ENABLE_EVAL_HOOK) {
    res.status(403).json({ error: 'Eval hook disabled.' });
    return;
  }
  const row = db.prepare('SELECT * FROM claims WHERE id = ?').get(req.params.id) as any;
  if (!row) {
    res.status(404).json({ error: 'Claim not found' });
    return;
  }

  if (row.status !== 'ready') {
    res.json({
      status: row.status,
      ...(row.error_message ? { error: row.error_message } : {}),
    });
    return;
  }

  const extracted = JSON.parse(row.extracted_json || '{}');
  const fraudFlags = JSON.parse(row.fraud_flags_json || '[]');

  res.json({
    status: 'ready',
    result: {
      claim_type: row.claim_type === 'daycare' ? 'daycare' : 'inpatient',
      decision: row.override_decision || row.decision,
      payable_amount: row.override_payable ?? row.payable_amount ?? 0,
      fields: {
        patient_name: extracted.patient_name || '',
        admission_date: extracted.admission_date || '',
        discharge_date: extracted.discharge_date || '',
        diagnosis: extracted.diagnosis || '',
        total_billed: extracted.total_billed ?? 0,
      },
      fraud_flags: fraudFlags,
    },
  });
});

// =========================================================================
// WORKBENCH APIs (M2, M5, M6, G2, Bonus Officer Chat)
// =========================================================================

// List claims queue + turnaround metrics
app.get('/api/claims', (req, res) => {
  const statusFilter = req.query.status ? String(req.query.status) : null;
  const rows = statusFilter
    ? (db.prepare('SELECT * FROM claims WHERE status = ? ORDER BY created_at DESC LIMIT 200').all(statusFilter) as any[])
    : (db.prepare('SELECT * FROM claims ORDER BY created_at DESC LIMIT 200').all() as any[]);

  const claims = rows.map((r) => {
    const extracted = r.extracted_json ? JSON.parse(r.extracted_json) : null;
    const timings = r.step_timings_json ? JSON.parse(r.step_timings_json) : {};
    return {
      id: r.id,
      claim_id: r.claim_id,
      policy_number: r.policy_number,
      status: r.status,
      progress_step: r.progress_step,
      progress_pct: r.progress_pct,
      claim_type: r.claim_type,
      rule_version: r.rule_version,
      network: r.network === 1 ? true : r.network === 0 ? false : null,
      network_source: r.network_source,
      patient_name: extracted?.patient_name || null,
      diagnosis: extracted?.diagnosis || null,
      admission_date: extracted?.admission_date || null,
      discharge_date: extracted?.discharge_date || null,
      total_billed: extracted?.total_billed ?? null,
      decision: r.override_decision || r.decision,
      auto_decision: r.decision,
      payable_amount: r.override_payable ?? r.payable_amount,
      is_overridden: Boolean(r.override_decision),
      fraud_flags: JSON.parse(r.fraud_flags_json || '[]'),
      soap_reference: r.soap_reference,
      soap_status: r.soap_status,
      total_ms: timings.total_ms || null,
      cost_inr: r.cost_inr || 0,
      created_at: r.created_at,
      completed_at: r.completed_at,
    };
  });

  // Compute turnaround metrics
  const ready = claims.filter((c) => c.status === 'ready');
  const avgMs = ready.length
    ? Math.round(ready.reduce((s, c) => s + (c.total_ms || 0), 0) / ready.length)
    : 0;
  const overrideCount = ready.filter((c) => c.is_overridden).length;
  const fraudFlaggedCount = ready.filter((c) => c.fraud_flags.length > 0).length;
  const daycareCount = ready.filter((c) => c.claim_type === 'daycare').length;

  res.json({
    claims,
    metrics: {
      total_claims: claims.length,
      ready_count: ready.length,
      processing_count: claims.filter((c) => c.status === 'queued' || c.status === 'processing').length,
      avg_processing_ms: avgMs,
      override_rate_pct: ready.length ? Math.round((overrideCount / ready.length) * 1000) / 10 : 0,
      fraud_flagged_count: fraudFlaggedCount,
      daycare_count: daycareCount,
      total_payable_inr: ready.reduce((s, c) => s + (c.payable_amount || 0), 0),
    },
  });
});

// Upload a new claim (multi-file upload)
app.post('/api/claims/upload', upload.array('files', 25), (req, res) => {
  const { claim_id, policy_number, network } = req.body || {};
  const files = (req.files as Express.Multer.File[]) || [];
  if (!claim_id || !policy_number || files.length === 0) {
    res.status(400).json({ error: 'Provide claim_id, policy_number, and at least one file.' });
    return;
  }

  let parsedNetwork: boolean | null = null;
  if (network === 'true' || network === true) parsedNetwork = true;
  else if (network === 'false' || network === false) parsedNetwork = false;

  const pk = enqueueClaim({
    claimId: String(claim_id).trim(),
    policyNumber: String(policy_number).trim(),
    network: parsedNetwork,
    networkSource: parsedNetwork !== null ? 'upload_form' : 'unknown',
    localFiles: files.map((f) => ({ filename: f.originalname, path: f.path })),
  });

  res.status(202).json({ id: pk, status: 'queued' });
});

// Load sample claims from local Starr claims pack (or cloud demo fixtures on Vercel)
app.post('/api/claims/load-sample', async (req, res) => {
  const count = Math.min(20, Math.max(1, Number(req.body?.count || 5)));
  const indexPath = path.join(CLAIMS_PACK_DIR, 'claims_index.json');
  if (fs.existsSync(indexPath)) {
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as Array<{
      claim_id: string;
      policy_number: string;
      files: string[];
    }>;

    const queuedIds: string[] = [];
    for (const item of index.slice(0, count)) {
      const claimDir = path.join(CLAIMS_PACK_DIR, 'claims', item.claim_id);
      const localFiles = item.files
        .map((fn) => ({ filename: fn, path: path.join(claimDir, fn) }))
        .filter((f) => fs.existsSync(f.path));
      if (localFiles.length === 0) continue;

      const pk = enqueueClaim({
        claimId: item.claim_id,
        policyNumber: item.policy_number,
        network: null,
        networkSource: 'unknown',
        localFiles,
      });
      queuedIds.push(pk);
    }
    res.status(202).json({ queued: queuedIds.length, ids: queuedIds });
    return;
  }

  // Cloud/Vercel fallback: seed 5 representative Starr Health claims (2026 + M7 2027 + Fraud)
  const demoFixtures = [
    {
      claim_id: 'CLM001',
      policy_number: 'STH2400074',
      network: true,
      policy: { policyNumber: 'STH2400074', plan: 'SMART' as const, rawPlan: 'SMART', memberName: 'Geeta Menon', age: 52, gender: 'F', dateOfBirth: '1974-03-09', sumInsured: 500000, firstPolicyStartDate: '2024-01-20' },
      extracted: {
        patient_name: 'Geeta Menon', age: 52, sex: 'F', dob: '1974-03-09', policy_number: 'STH2400074',
        hospital_name: 'Apollo Lite Clinic', inferred_network: true, bill_number: 'APO/2026/17113',
        bill_date: '2026-11-27', admission_date: '2026-11-21', discharge_date: '2026-11-27',
        diagnosis: 'Dengue fever', procedure: 'Medical management', room_category: 'normal' as const,
        room_rate_per_day: 5000, room_days: 6, mentions_daycare: false, discharge_text: 'Inpatient stay for Dengue fever.',
        line_items: [
          { particulars: 'Room rent', amount: 30000 }, { particulars: 'Nursing charges', amount: 4800 },
          { particulars: 'Doctor visit charges', amount: 7200 }, { particulars: 'Pharmacy', amount: 5300 },
          { particulars: 'Diagnostics', amount: 2800 }, { particulars: 'Consumables', amount: 1200 },
          { particulars: 'Diet charges for attendant', amount: 400 }, { particulars: 'Gloves', amount: 250 },
        ],
        printed_total: 51950, computed_line_sum: 51950, total_billed: 51950, field_sources: {}, all_dates: {}, all_identities: [],
      },
    },
    {
      claim_id: 'CLM008',
      policy_number: 'STH2402072',
      network: true,
      policy: { policyNumber: 'STH2402072', plan: 'SMART' as const, rawPlan: 'SMART', memberName: 'Arvind Rao', age: 35, gender: 'M', dateOfBirth: '1991-05-16', sumInsured: 500000, firstPolicyStartDate: '2023-08-10' },
      extracted: {
        patient_name: 'Arvind Rao', age: 35, sex: 'M', dob: '1991-05-16', policy_number: 'STH2402072',
        hospital_name: 'Apollo Lite Clinic', inferred_network: true, bill_number: 'APO/2026/61571',
        bill_date: '2026-11-22', admission_date: '2026-11-17', discharge_date: '2026-11-22',
        diagnosis: 'Dengue fever', procedure: 'Medical management', room_category: 'normal' as const,
        room_rate_per_day: 7000, room_days: 5, mentions_daycare: false, discharge_text: 'Inpatient dengue management.',
        line_items: [
          { particulars: 'Room rent', amount: 35000 }, { particulars: 'Nursing charges', amount: 4000 },
          { particulars: 'Doctor visit charges', amount: 6000 }, { particulars: 'Pharmacy', amount: 3100 },
          { particulars: 'Diagnostics', amount: 4400 }, { particulars: 'Consumables', amount: 4100 },
          { particulars: 'Cosmetic charges', amount: 250 }, { particulars: 'Telephone charges', amount: 400 },
        ],
        printed_total: 97250, computed_line_sum: 57250, total_billed: 57250, field_sources: {}, all_dates: {}, all_identities: [],
      },
    },
    {
      claim_id: 'M7-001',
      policy_number: 'STH2700001',
      network: true,
      policy: { policyNumber: 'STH2700001', plan: 'SMART' as const, rawPlan: 'SMART', memberName: 'Rohan Deshmukh', age: 48, gender: 'M', dateOfBirth: '1978-05-12', sumInsured: 500000, firstPolicyStartDate: '2024-01-01' },
      extracted: {
        patient_name: 'Rohan Deshmukh', age: 48, sex: 'M', dob: '1978-05-12', policy_number: 'STH2700001',
        hospital_name: 'Apollo Lite Clinic', inferred_network: true, bill_number: 'APO/2027/00101',
        bill_date: '2027-01-10', admission_date: '2027-01-10', discharge_date: '2027-01-10',
        diagnosis: 'Chronic kidney disease - Dialysis', procedure: 'Haemodialysis (day-care)', room_category: 'normal' as const,
        room_rate_per_day: 8000, room_days: 1, mentions_daycare: true, discharge_text: 'Day-care haemodialysis completed in 5 hours.',
        line_items: [
          { particulars: 'Room rent', amount: 8000 }, { particulars: 'Nursing charges', amount: 4000 },
          { particulars: 'Doctor visit charges', amount: 3000 }, { particulars: 'Consumables', amount: 5000 },
          { particulars: 'Gloves', amount: 400 },
        ],
        printed_total: 20400, computed_line_sum: 20400, total_billed: 20400, field_sources: {}, all_dates: {}, all_identities: [],
      },
    },
    {
      claim_id: 'M7-003',
      policy_number: 'STH2700003',
      network: false,
      policy: { policyNumber: 'STH2700003', plan: 'SENIOR' as const, rawPlan: 'SENIOR', memberName: 'Suresh Iyer', age: 69, gender: 'M', dateOfBirth: '1957-11-02', sumInsured: 500000, firstPolicyStartDate: '2022-01-15' },
      extracted: {
        patient_name: 'Suresh Iyer', age: 69, sex: 'M', dob: '1957-11-02', policy_number: 'STH2700003',
        hospital_name: 'Greenview Hospital', inferred_network: false, bill_number: 'GRN/2027/00412',
        bill_date: '2027-03-20', admission_date: '2027-03-20', discharge_date: '2027-03-20',
        diagnosis: 'Cataract', procedure: 'Phacoemulsification with IOL', room_category: 'normal' as const,
        room_rate_per_day: 9000, room_days: 1, mentions_daycare: true, discharge_text: 'Day care cataract surgery performed.',
        line_items: [
          { particulars: 'Room rent', amount: 9000 }, { particulars: 'Surgeon fees', amount: 25000 },
          { particulars: 'Implant IOL', amount: 18000 }, { particulars: 'Admission kit', amount: 500 },
        ],
        printed_total: 52500, computed_line_sum: 52500, total_billed: 52500, field_sources: {}, all_dates: {}, all_identities: [],
      },
    },
    {
      claim_id: 'M7-005',
      policy_number: 'STH2700005',
      network: false,
      policy: { policyNumber: 'STH2700005', plan: 'SENIOR' as const, rawPlan: 'SENIOR', memberName: 'Harish Menon', age: 72, gender: 'M', dateOfBirth: '1954-03-18', sumInsured: 500000, firstPolicyStartDate: '2021-04-01' },
      extracted: {
        patient_name: 'Harish Menon', age: 72, sex: 'M', dob: '1954-03-18', policy_number: 'STH2700005',
        hospital_name: 'Shanti Nursing Home', inferred_network: false, bill_number: 'SHN/2027/00918',
        bill_date: '2027-05-13', admission_date: '2027-05-10', discharge_date: '2027-05-13',
        diagnosis: 'Pneumonia', procedure: 'Medical management', room_category: 'normal' as const,
        room_rate_per_day: 5000, room_days: 3, mentions_daycare: false, discharge_text: 'Inpatient admission for pneumonia.',
        line_items: [
          { particulars: 'Room rent', amount: 15000 }, { particulars: 'Nursing charges', amount: 5000 },
          { particulars: 'Pharmacy', amount: 30000 },
        ],
        printed_total: 50000, computed_line_sum: 50000, total_billed: 50000, field_sources: {}, all_dates: {}, all_identities: [],
      },
    },
  ];

  const ids: string[] = [];
  const now = new Date().toISOString();
  for (const fx of demoFixtures.slice(0, count)) {
    const pk = crypto.randomUUID();
    const fraud = detectFraudSignals({
      claimPk: pk,
      claimId: fx.claim_id,
      extracted: fx.extracted,
      policy: fx.policy,
      checkDatabaseDuplicates: false,
    });
    const adj = adjudicateClaim({
      extracted: fx.extracted,
      policy: fx.policy,
      network: fx.network,
      fraudFlags: fraud.flags,
      fraudDetails: fraud.details,
    });
    const reasoning = await generateClauseReasoning(fx.extracted, fx.policy, adj);

    db.prepare(
      `INSERT INTO claims (
        id, claim_id, policy_number, status, progress_step, progress_pct,
        network, network_source, claim_type, rule_version,
        extracted_json, policy_json, fraud_flags_json, fraud_details_json,
        adjudication_json, llm_explanation_json, decision, payable_amount,
        step_timings_json, cost_inr, created_at, updated_at, completed_at
      ) VALUES (?, ?, ?, 'ready', 'ready', 100, ?, 'hospital_directory', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
    ).run(
      pk,
      fx.claim_id,
      fx.policy_number,
      fx.network ? 1 : 0,
      adj.claim_type,
      adj.rule_version,
      JSON.stringify(fx.extracted),
      JSON.stringify(fx.policy),
      JSON.stringify(fraud.flags),
      JSON.stringify(fraud.details),
      JSON.stringify(adj),
      JSON.stringify(reasoning),
      adj.decision,
      adj.payable_amount,
      JSON.stringify({ total_ms: 420 }),
      now,
      now,
      now
    );
    logAudit(pk, fx.claim_id, 'rules-engine', 'auto_adjudicated', {
      rule_version: adj.rule_version,
      claim_type: adj.claim_type,
      decision: adj.decision,
      payable_amount: adj.payable_amount,
    });
    ids.push(pk);
  }
  res.status(202).json({ queued: ids.length, ids, mode: 'cloud_demo' });
});

// Get full claim detail (documents, extracted fields + sources, adjudication, fraud, audit)
app.get('/api/claims/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM claims WHERE id = ?').get(req.params.id) as any;
  if (!row) {
    res.status(404).json({ error: 'Claim not found' });
    return;
  }
  const documents = db
    .prepare(
      `SELECT id, filename, mime_type, doc_type, confidence, ocr_text, extracted_fields_json, is_duplicate_page
       FROM documents WHERE claim_pk = ? ORDER BY created_at ASC`
    )
    .all(row.id) as any[];
  const audit = db
    .prepare('SELECT * FROM audit_log WHERE claim_pk = ? ORDER BY id DESC')
    .all(row.id) as any[];

  res.json({
    id: row.id,
    claim_id: row.claim_id,
    policy_number: row.policy_number,
    status: row.status,
    progress_step: row.progress_step,
    progress_pct: row.progress_pct,
    claim_type: row.claim_type,
    rule_version: row.rule_version,
    network: row.network === 1 ? true : row.network === 0 ? false : null,
    network_source: row.network_source,
    extracted: row.extracted_json ? JSON.parse(row.extracted_json) : null,
    policy: row.policy_json ? JSON.parse(row.policy_json) : null,
    fraud_flags: JSON.parse(row.fraud_flags_json || '[]'),
    fraud_details: JSON.parse(row.fraud_details_json || '[]'),
    adjudication: row.adjudication_json ? JSON.parse(row.adjudication_json) : null,
    llm_explanation: row.llm_explanation_json ? JSON.parse(row.llm_explanation_json) : null,
    decision: row.override_decision || row.decision,
    auto_decision: row.decision,
    payable_amount: row.override_payable ?? row.payable_amount,
    override: row.override_decision
      ? {
          decision: row.override_decision,
          payable_amount: row.override_payable,
          reason: row.override_reason,
          by: row.override_by,
        }
      : null,
    soap: {
      reference: row.soap_reference,
      status: row.soap_status,
      request_id: row.soap_request_id,
    },
    step_timings: JSON.parse(row.step_timings_json || '{}'),
    cost_inr: row.cost_inr,
    error_message: row.error_message,
    documents: documents.map((d) => ({
      ...d,
      extracted_fields: JSON.parse(d.extracted_fields_json || '{}'),
      image_url: `/api/documents/${d.id}/image`,
    })),
    audit_log: audit.map((a) => ({
      id: a.id,
      actor: a.actor,
      action: a.action,
      details: JSON.parse(a.details_json || '{}'),
      created_at: a.created_at,
    })),
  });
});

// Serve document preview image
app.get('/api/documents/:docId/image', (req, res) => {
  const doc = db.prepare('SELECT image_path, local_path, mime_type FROM documents WHERE id = ?').get(req.params.docId) as any;
  if (!doc) {
    res.status(404).end();
    return;
  }
  const filePath = doc.image_path && fs.existsSync(doc.image_path) ? doc.image_path : doc.local_path;
  if (!filePath || !fs.existsSync(filePath)) {
    res.status(404).end();
    return;
  }
  res.sendFile(path.resolve(filePath));
});

// M7 Workbench: Officer sets network status when unknown (or corrects it) -> re-adjudicates deterministically
app.patch('/api/claims/:id/network', async (req, res) => {
  const { network, officer } = req.body || {};
  if (typeof network !== 'boolean' && network !== null) {
    res.status(400).json({ error: 'network must be true, false, or null' });
    return;
  }
  await reAdjudicateClaim(req.params.id, {
    network,
    actor: String(officer || 'officer@starrhealth.in'),
  });
  res.json({ ok: true });
});

// M5 + G2: Officer Approve or Override with mandatory reason
app.post('/api/claims/:id/decision', (req, res) => {
  const row = db.prepare('SELECT * FROM claims WHERE id = ?').get(req.params.id) as any;
  if (!row) {
    res.status(404).json({ error: 'Claim not found' });
    return;
  }
  const { decision, payable_amount, reason, officer, is_override } = req.body || {};
  const valid = ['approve', 'partial', 'reject', 'query'];
  if (!valid.includes(decision)) {
    res.status(400).json({ error: 'Invalid decision' });
    return;
  }
  const actor = String(officer || 'officer@starrhealth.in');
  if (is_override && (!reason || String(reason).trim().length < 3)) {
    res.status(400).json({ error: 'Override requires a written reason for the audit log.' });
    return;
  }

  const finalPayable = Math.max(0, Math.round(Number(payable_amount ?? row.payable_amount ?? 0)));
  if (is_override) {
    db.prepare(
      `UPDATE claims SET override_decision = ?, override_payable = ?, override_reason = ?, override_by = ?, updated_at = ? WHERE id = ?`
    ).run(decision, finalPayable, String(reason).trim(), actor, new Date().toISOString(), row.id);
    logAudit(row.id, row.claim_id, actor, 'officer_override', {
      previous_decision: row.decision,
      previous_payable: row.payable_amount,
      new_decision: decision,
      new_payable: finalPayable,
      reason: String(reason).trim(),
    });
  } else {
    logAudit(row.id, row.claim_id, actor, 'officer_approved', {
      decision,
      payable_amount: finalPayable,
      reason: reason || 'Confirmed automated adjudication',
    });
  }

  res.json({ ok: true, decision, payable_amount: finalPayable });
});

// M6: Push decision to SOAP Core System (idempotent)
app.post('/api/claims/:id/push-soap', async (req, res) => {
  const row = db.prepare('SELECT * FROM claims WHERE id = ?').get(req.params.id) as any;
  if (!row) {
    res.status(404).json({ error: 'Claim not found' });
    return;
  }
  const decision = (row.override_decision || row.decision) as 'approve' | 'partial' | 'reject' | 'query';
  const payableAmount = row.override_payable ?? row.payable_amount ?? 0;
  const adjudication = row.adjudication_json ? JSON.parse(row.adjudication_json) : {};
  const remarks = row.override_reason
    ? `Override (${row.override_by}): ${row.override_reason}`
    : adjudication.reason || 'Adjudicated by Starr Claims Copilot';

  try {
    const requestId =
      row.soap_request_id ||
      soapClient.buildIdempotentRequestId(row.claim_id, decision, payableAmount);

    const result = await soapClient.submitClaimDecision({
      claimId: row.claim_id,
      decision,
      payableAmount,
      remarks,
      requestId,
    });

    db.prepare(
      `UPDATE claims SET soap_reference = ?, soap_status = ?, soap_request_id = ?, updated_at = ? WHERE id = ?`
    ).run(result.referenceNumber, result.status, result.requestId, new Date().toISOString(), row.id);

    logAudit(row.id, row.claim_id, String(req.body?.officer || 'officer@starrhealth.in'), 'soap_pushed', {
      reference_number: result.referenceNumber,
      status: result.status,
      request_id: result.requestId,
      decision,
      payable_amount: payableAmount,
    });

    res.json({ ok: true, ...result });
  } catch (err: any) {
    res.status(502).json({ error: String(err?.message || err) });
  }
});

// M6: Reconcile status with SOAP Core System
app.post('/api/claims/:id/reconcile-soap', async (req, res) => {
  const row = db.prepare('SELECT * FROM claims WHERE id = ?').get(req.params.id) as any;
  if (!row) {
    res.status(404).json({ error: 'Claim not found' });
    return;
  }
  try {
    const status = await soapClient.getClaimStatus(row.claim_id);
    db.prepare(
      `UPDATE claims SET soap_status = ?, soap_reference = COALESCE(NULLIF(?, ''), soap_reference), updated_at = ? WHERE id = ?`
    ).run(status.status, status.referenceNumber, new Date().toISOString(), row.id);

    logAudit(row.id, row.claim_id, 'system', 'soap_reconciled', { ...status });
    res.json({ ok: true, ...status });
  } catch (err: any) {
    res.status(502).json({ error: String(err?.message || err) });
  }
});

// Bonus: Grounded Officer Chat on a single claim's documents
app.post('/api/claims/:id/chat', async (req, res) => {
  const row = db.prepare('SELECT * FROM claims WHERE id = ?').get(req.params.id) as any;
  if (!row) {
    res.status(404).json({ error: 'Claim not found' });
    return;
  }
  const question = String(req.body?.question || '').trim();
  if (!question) {
    res.status(400).json({ error: 'Question is required' });
    return;
  }

  const docs = db
    .prepare('SELECT filename, doc_type, ocr_text FROM documents WHERE claim_pk = ?')
    .all(row.id) as Array<{ filename: string; doc_type: string; ocr_text: string }>;

  const reply = await answerOfficerQuestion({
    question,
    extracted: JSON.parse(row.extracted_json || '{}'),
    policy: row.policy_json ? JSON.parse(row.policy_json) : null,
    adjudication: row.adjudication_json ? JSON.parse(row.adjudication_json) : null,
    documents: docs,
  });

  logAudit(row.id, row.claim_id, String(req.body?.officer || 'officer@starrhealth.in'), 'officer_chat', {
    question,
    engine: reply.engine,
  });

  res.json(reply);
});

// Serve built frontend in production
const distDir = path.resolve('./dist/web');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

const PORT = Number(process.env.PORT || 3001);
if (process.env.NODE_ENV !== 'test' && !process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`[starr-claims-copilot] API listening on http://localhost:${PORT} (eval hook: ${ENABLE_EVAL_HOOK})`);
  });
}

export { app };
export default app;
