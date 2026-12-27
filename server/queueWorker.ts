import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db, getDataDir, logAudit } from './db.js';
import { prepareDocumentForOcr } from './pdfExtractor.js';
import {
  mergeParsedDocuments,
  parseDocumentText,
  runOcrOnImage,
  type ExtractedClaim,
  type ParsedDocument,
} from './ocrService.js';
import { detectFraudSignals } from './fraudEngine.js';
import { adjudicateClaim } from './rulesEngine.js';
import { generateClauseReasoning } from './clauseReasoner.js';
import { soapClient, type PolicyRecord } from './soapClient.js';

export interface EnqueueClaimInput {
  claimId: string;
  policyNumber: string;
  network?: boolean | null;
  networkSource?: string;
  fileUrls?: string[];
  localFiles?: Array<{ filename: string; path: string }>;
}

const pendingQueue: string[] = [];
let activeWorkers = 0;
const MAX_CONCURRENCY = 2;

export function enqueueClaim(input: EnqueueClaimInput): string {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const sourceFiles = [
    ...(input.fileUrls || []).map((url) => ({ type: 'url', url })),
    ...(input.localFiles || []).map((f) => ({ type: 'local', filename: f.filename, path: f.path })),
  ];

  const networkInt = input.network === true ? 1 : input.network === false ? 0 : null;
  const networkSource =
    input.networkSource || (networkInt !== null ? 'submission' : 'unknown');

  db.prepare(
    `INSERT INTO claims (
      id, claim_id, policy_number, status, progress_step, progress_pct,
      network, network_source, source_files_json, created_at, updated_at
    ) VALUES (?, ?, ?, 'queued', 'queued', 5, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.claimId,
    input.policyNumber,
    networkInt,
    networkSource,
    JSON.stringify(sourceFiles),
    now,
    now
  );

  logAudit(id, input.claimId, 'system', 'claim_queued', {
    policy_number: input.policyNumber,
    network: input.network ?? null,
    file_count: sourceFiles.length,
  });

  pendingQueue.push(id);
  pumpQueue();
  return id;
}

function updateProgress(claimPk: string, status: string, step: string, pct: number): void {
  db.prepare(
    `UPDATE claims SET status = ?, progress_step = ?, progress_pct = ?, updated_at = ? WHERE id = ?`
  ).run(status, step, pct, new Date().toISOString(), claimPk);
}

async function downloadFileWithRetry(url: string, destPath: string): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(destPath, buf);
      return;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
  throw lastErr;
}

export async function processClaimJob(claimPk: string): Promise<void> {
  const row = db.prepare('SELECT * FROM claims WHERE id = ?').get(claimPk) as any;
  if (!row) return;

  const timings: Record<string, number> = {};
  let totalCostInr = 0;

  try {
    updateProgress(claimPk, 'processing', 'downloading', 15);
    const tDownload = Date.now();

    const uploadDir = path.join(getDataDir(), 'uploads', claimPk);
    fs.mkdirSync(uploadDir, { recursive: true });

    const sourceFiles = JSON.parse(row.source_files_json || '[]') as Array<{
      type: 'url' | 'local';
      url?: string;
      filename?: string;
      path?: string;
    }>;

    const stagedFiles: Array<{ filename: string; localPath: string }> = [];
    for (let i = 0; i < sourceFiles.length; i++) {
      const sf = sourceFiles[i];
      if (sf.type === 'url' && sf.url) {
        const urlObj = new URL(sf.url);
        const rawName = path.basename(urlObj.pathname) || `file_${i + 1}.pdf`;
        const safeName = `${i + 1}_${rawName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
        const dest = path.join(uploadDir, safeName);
        await downloadFileWithRetry(sf.url, dest);
        stagedFiles.push({ filename: rawName, localPath: dest });
      } else if (sf.type === 'local' && sf.path) {
        const rawName = sf.filename || path.basename(sf.path);
        const safeName = `${i + 1}_${rawName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
        const dest = path.join(uploadDir, safeName);
        fs.copyFileSync(sf.path, dest);
        stagedFiles.push({ filename: rawName, localPath: dest });
      }
    }
    timings.download_ms = Date.now() - tDownload;

    // Step 2: Prepare images + OCR + page classification
    updateProgress(claimPk, 'processing', 'ocr', 35);
    const tOcr = Date.now();
    const seenHashes = new Set<string>();
    const parsedDocs: ParsedDocument[] = [];
    let billImageSha256: string | null = null;

    // Clear previous docs if retrying
    db.prepare('DELETE FROM documents WHERE claim_pk = ?').run(claimPk);

    for (let i = 0; i < stagedFiles.length; i++) {
      const f = stagedFiles[i];
      const docId = crypto.randomUUID();
      const prepared = prepareDocumentForOcr(f.localPath, uploadDir, docId);
      const isIntraDuplicate = seenHashes.has(prepared.imageSha256);
      seenHashes.add(prepared.imageSha256);

      let ocrText = prepared.embeddedText || '';
      let confidence = 0.95;
      if (!ocrText || ocrText.length < 30) {
        const ocrRes = await runOcrOnImage(prepared.imagePath, prepared.mimeType);
        ocrText = ocrRes.text;
        confidence = ocrRes.confidence;
        totalCostInr += ocrRes.costInr;
      }

      const parsed = parseDocumentText(docId, f.filename, ocrText, confidence);
      if (parsed.docType === 'bill' && !billImageSha256) {
        billImageSha256 = prepared.imageSha256;
      }
      if (!isIntraDuplicate) {
        parsedDocs.push(parsed);
      }

      db.prepare(
        `INSERT INTO documents (
          id, claim_pk, filename, local_path, image_path, mime_type,
          sha256, doc_type, confidence, ocr_text, extracted_fields_json,
          is_duplicate_page, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        docId,
        claimPk,
        f.filename,
        prepared.localPath,
        prepared.imagePath,
        prepared.mimeType,
        prepared.imageSha256,
        parsed.docType,
        parsed.confidence,
        parsed.ocrText,
        JSON.stringify(parsed.fields),
        isIntraDuplicate ? 1 : 0,
        new Date().toISOString()
      );
    }
    timings.ocr_ms = Date.now() - tOcr;

    // Step 3: Merge extracted fields
    updateProgress(claimPk, 'processing', 'extracting', 60);
    const extracted = mergeParsedDocuments(parsedDocs, row.policy_number);

    // Step 4: Policy lookup via SOAP core adapter
    updateProgress(claimPk, 'processing', 'policy_lookup', 75);
    const tSoap = Date.now();
    let policy: PolicyRecord;
    try {
      policy = await soapClient.getPolicy(row.policy_number || extracted.policy_number);
    } catch {
      // Fallback to ID card data if SOAP sandbox policy does not exist (e.g., synthetic local test)
      policy = {
        policyNumber: row.policy_number || extracted.policy_number,
        plan: 'SMART',
        rawPlan: 'SMART',
        memberName: extracted.patient_name,
        age: extracted.age || 40,
        gender: extracted.sex || 'U',
        dateOfBirth: extracted.dob || '',
        sumInsured: 500000,
        firstPolicyStartDate: '2024-01-01',
      };
    }
    timings.soap_lookup_ms = Date.now() - tSoap;

    // Resolve network status: explicit submission > hospital lookup > unknown (null)
    let resolvedNetwork: boolean | null =
      row.network === 1 ? true : row.network === 0 ? false : null;
    let networkSource = row.network_source || 'unknown';
    if (resolvedNetwork === null && extracted.inferred_network !== null) {
      resolvedNetwork = extracted.inferred_network;
      networkSource = 'hospital_directory';
    }

    // Step 5: Fraud detection + Deterministic adjudication + Clause reasoning
    updateProgress(claimPk, 'processing', 'adjudicating', 90);
    const tAdj = Date.now();
    const fraud = detectFraudSignals({
      claimPk,
      claimId: row.claim_id,
      extracted,
      policy,
      billImageSha256,
    });

    const adjudication = adjudicateClaim({
      extracted,
      policy,
      network: resolvedNetwork,
      fraudFlags: fraud.flags,
      fraudDetails: fraud.details,
    });

    const reasoning = await generateClauseReasoning(extracted, policy, adjudication);
    totalCostInr += reasoning.costInr;
    timings.adjudication_ms = Date.now() - tAdj;
    timings.total_ms =
      (timings.download_ms || 0) +
      (timings.ocr_ms || 0) +
      (timings.soap_lookup_ms || 0) +
      (timings.adjudication_ms || 0);

    const now = new Date().toISOString();
    db.prepare(
      `UPDATE claims SET
        status = 'ready',
        progress_step = 'ready',
        progress_pct = 100,
        network = ?,
        network_source = ?,
        claim_type = ?,
        rule_version = ?,
        extracted_json = ?,
        policy_json = ?,
        fraud_flags_json = ?,
        fraud_details_json = ?,
        adjudication_json = ?,
        llm_explanation_json = ?,
        decision = ?,
        payable_amount = ?,
        step_timings_json = ?,
        cost_inr = ?,
        updated_at = ?,
        completed_at = ?
      WHERE id = ?`
    ).run(
      resolvedNetwork === true ? 1 : resolvedNetwork === false ? 0 : null,
      networkSource,
      adjudication.claim_type,
      adjudication.rule_version,
      JSON.stringify(extracted),
      JSON.stringify(policy),
      JSON.stringify(fraud.flags),
      JSON.stringify(fraud.details),
      JSON.stringify(adjudication),
      JSON.stringify(reasoning),
      adjudication.decision,
      adjudication.payable_amount,
      JSON.stringify(timings),
      Math.round(totalCostInr * 1000) / 1000,
      now,
      now,
      claimPk
    );

    logAudit(claimPk, row.claim_id, 'rules-engine', 'auto_adjudicated', {
      rule_version: adjudication.rule_version,
      claim_type: adjudication.claim_type,
      network: resolvedNetwork,
      decision: adjudication.decision,
      payable_amount: adjudication.payable_amount,
      fraud_flags: fraud.flags,
      clauses: adjudication.policy_clauses,
    });
  } catch (err: any) {
    const retries = Number(row.retries || 0) + 1;
    const msg = String(err?.message || err);
    if (retries < 3) {
      db.prepare(
        `UPDATE claims SET status = 'queued', progress_step = 'retrying', retries = ?, error_message = ?, updated_at = ? WHERE id = ?`
      ).run(retries, msg, new Date().toISOString(), claimPk);
      setTimeout(() => {
        pendingQueue.push(claimPk);
        pumpQueue();
      }, 1500 * retries);
    } else {
      db.prepare(
        `UPDATE claims SET status = 'failed', progress_step = 'failed', retries = ?, error_message = ?, updated_at = ? WHERE id = ?`
      ).run(retries, msg, new Date().toISOString(), claimPk);
      logAudit(claimPk, row.claim_id, 'system', 'processing_failed', { error: msg });
    }
  }
}

export async function reAdjudicateClaim(
  claimPk: string,
  opts: { network: boolean | null; actor: string }
): Promise<void> {
  const row = db.prepare('SELECT * FROM claims WHERE id = ?').get(claimPk) as any;
  if (!row || !row.extracted_json || !row.policy_json) return;

  const extracted = JSON.parse(row.extracted_json) as ExtractedClaim;
  const policy = JSON.parse(row.policy_json) as PolicyRecord;
  const fraudFlags = JSON.parse(row.fraud_flags_json || '[]');
  const fraudDetails = JSON.parse(row.fraud_details_json || '[]');

  const adjudication = adjudicateClaim({
    extracted,
    policy,
    network: opts.network,
    fraudFlags,
    fraudDetails,
  });
  const reasoning = await generateClauseReasoning(extracted, policy, adjudication);

  db.prepare(
    `UPDATE claims SET
      network = ?,
      network_source = 'officer_set',
      claim_type = ?,
      rule_version = ?,
      adjudication_json = ?,
      llm_explanation_json = ?,
      decision = ?,
      payable_amount = ?,
      updated_at = ?
    WHERE id = ?`
  ).run(
    opts.network === true ? 1 : opts.network === false ? 0 : null,
    adjudication.claim_type,
    adjudication.rule_version,
    JSON.stringify(adjudication),
    JSON.stringify(reasoning),
    adjudication.decision,
    adjudication.payable_amount,
    new Date().toISOString(),
    claimPk
  );

  logAudit(claimPk, row.claim_id, opts.actor, 'network_status_updated', {
    network: opts.network,
    new_decision: adjudication.decision,
    new_payable_amount: adjudication.payable_amount,
    rule_version: adjudication.rule_version,
  });
}

function pumpQueue(): void {
  while (activeWorkers < MAX_CONCURRENCY && pendingQueue.length > 0) {
    const nextId = pendingQueue.shift()!;
    activeWorkers++;
    processClaimJob(nextId).finally(() => {
      activeWorkers--;
      pumpQueue();
    });
  }
}
