import crypto from 'node:crypto';
import { db } from './db.js';
import type { ExtractedClaim } from './ocrService.js';
import type { PolicyRecord } from './soapClient.js';

export type FraudFlag =
  | 'duplicate_bill'
  | 'impossible_dates'
  | 'total_mismatch'
  | 'name_age_mismatch';

export interface FraudDetail {
  flag: FraudFlag;
  clause: string;
  severity: 'high' | 'medium';
  message: string;
  evidence: Record<string, unknown>;
}

export interface FraudCheckInput {
  claimPk: string;
  claimId: string;
  extracted: ExtractedClaim;
  policy: PolicyRecord | null;
  billImageSha256?: string | null;
  checkDatabaseDuplicates?: boolean;
}

function normalizeName(name?: string | null): string {
  return (name || '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function namesRoughlyMatch(a: string, b: string): boolean {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (!na || !nb) return true;
  if (na === nb) return true;
  // Allow minor OCR speckle / I-vs-l confusion via Levenshtein distance
  const dist = levenshtein(na.replace(/l/g, 'i'), nb.replace(/l/g, 'i'));
  return dist <= 2;
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] =
        a[i - 1] === b[j - 1]
          ? dp[i - 1][j - 1]
          : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}

export function computeBillHash(extracted: ExtractedClaim): string | null {
  if (!extracted.line_items.length) return null;
  const sig = [
    normalizeName(extracted.hospital_name),
    extracted.admission_date,
    extracted.discharge_date,
    ...extracted.line_items.map((l) => `${l.particulars.toLowerCase().trim()}:${Math.round(l.amount)}`),
  ].join('|');
  return crypto.createHash('sha256').update(sig).digest('hex');
}

export function detectFraudSignals(input: FraudCheckInput): { flags: FraudFlag[]; details: FraudDetail[] } {
  const flags: FraudFlag[] = [];
  const details: FraudDetail[] = [];
  const { extracted, policy, claimPk, claimId, billImageSha256 } = input;

  // 1. total_mismatch: printed total on bill != sum of line items
  if (
    extracted.printed_total !== null &&
    extracted.computed_line_sum > 0 &&
    Math.abs(extracted.printed_total - extracted.computed_line_sum) > 1
  ) {
    flags.push('total_mismatch');
    details.push({
      flag: 'total_mismatch',
      clause: '7.4',
      severity: 'high',
      message: `Bill total does not match its line items (printed INR ${extracted.printed_total.toLocaleString('en-IN')} vs line sum INR ${extracted.computed_line_sum.toLocaleString('en-IN')}) (clause 7.4)`,
      evidence: {
        printed_total: extracted.printed_total,
        computed_line_sum: extracted.computed_line_sum,
        difference: Math.round(extracted.printed_total - extracted.computed_line_sum),
      },
    });
  }

  // 2. impossible_dates: discharge before admission on any document, or bill date before admission
  const d = extracted.all_dates;
  const dateIssues: string[] = [];
  if (d.discharge_admission && d.discharge_discharge && d.discharge_discharge < d.discharge_admission) {
    dateIssues.push(`Discharge summary: discharge ${d.discharge_discharge} before admission ${d.discharge_admission}`);
  }
  if (d.bill_admission && d.bill_discharge && d.bill_discharge < d.bill_admission) {
    dateIssues.push(`Bill: discharge ${d.bill_discharge} before admission ${d.bill_admission}`);
  }
  if (d.bill_admission && d.bill_date && d.bill_date < d.bill_admission) {
    dateIssues.push(`Bill date ${d.bill_date} before admission ${d.bill_admission}`);
  }
  if (dateIssues.length > 0) {
    flags.push('impossible_dates');
    details.push({
      flag: 'impossible_dates',
      clause: '7.4',
      severity: 'high',
      message: `Discharge date before admission date on documents (clause 7.4)`,
      evidence: { issues: dateIssues, dates: d },
    });
  }

  // 3. name_age_mismatch: compare documents against SOAP policy record & across documents
  const mismatchReasons: string[] = [];
  if (policy && policy.memberName) {
    for (const id of extracted.all_identities) {
      if (id.patient_name && !namesRoughlyMatch(id.patient_name, policy.memberName)) {
        mismatchReasons.push(`${id.docType} (${id.filename}) patient "${id.patient_name}" != policy member "${policy.memberName}"`);
      }
      if (id.age !== undefined && policy.age > 0 && Math.abs(id.age - policy.age) > 2) {
        mismatchReasons.push(`${id.docType} (${id.filename}) age ${id.age} != policy age ${policy.age}`);
      }
    }
  }
  // Also check cross-document inconsistency (bill vs discharge)
  const namedDocs = extracted.all_identities.filter((x) => x.patient_name);
  if (namedDocs.length >= 2) {
    const first = namedDocs[0];
    for (const other of namedDocs.slice(1)) {
      if (first.patient_name && other.patient_name && !namesRoughlyMatch(first.patient_name, other.patient_name)) {
        mismatchReasons.push(`Name mismatch between ${first.docType} ("${first.patient_name}") and ${other.docType} ("${other.patient_name}")`);
      }
    }
  }
  const agedDocs = extracted.all_identities.filter((x) => x.age !== undefined);
  if (agedDocs.length >= 2) {
    const first = agedDocs[0];
    for (const other of agedDocs.slice(1)) {
      if (first.age !== undefined && other.age !== undefined && Math.abs(first.age - other.age) > 2) {
        mismatchReasons.push(`Age mismatch between ${first.docType} (${first.age}) and ${other.docType} (${other.age})`);
      }
    }
  }

  if (mismatchReasons.length > 0) {
    flags.push('name_age_mismatch');
    details.push({
      flag: 'name_age_mismatch',
      clause: '7.4',
      severity: 'high',
      message: `Patient name or age mismatch across documents/policy (clause 7.4)`,
      evidence: { reasons: mismatchReasons },
    });
  }

  // 4. duplicate_bill: check across OTHER claims in bill_fingerprints
  if (input.checkDatabaseDuplicates !== false) {
    const billHash = computeBillHash(extracted);
    const matches: Array<{ claim_id: string; match_type: string }> = [];

    if (extracted.bill_number) {
      const row = db
        .prepare(
          `SELECT claim_id FROM bill_fingerprints
           WHERE bill_number = ? AND claim_pk != ? AND claim_id != ? LIMIT 1`
        )
        .get(extracted.bill_number, claimPk, claimId) as { claim_id: string } | undefined;
      if (row) matches.push({ claim_id: row.claim_id, match_type: 'bill_number' });
    }
    if (billHash && matches.length === 0) {
      const row = db
        .prepare(
          `SELECT claim_id FROM bill_fingerprints
           WHERE bill_hash = ? AND claim_pk != ? AND claim_id != ? LIMIT 1`
        )
        .get(billHash, claimPk, claimId) as { claim_id: string } | undefined;
      if (row) matches.push({ claim_id: row.claim_id, match_type: 'line_items_hash' });
    }
    if (billImageSha256 && matches.length === 0) {
      const row = db
        .prepare(
          `SELECT claim_id FROM bill_fingerprints
           WHERE image_sha256 = ? AND claim_pk != ? AND claim_id != ? LIMIT 1`
        )
        .get(billImageSha256, claimPk, claimId) as { claim_id: string } | undefined;
      if (row) matches.push({ claim_id: row.claim_id, match_type: 'image_sha256' });
    }

    if (matches.length > 0) {
      flags.push('duplicate_bill');
      details.push({
        flag: 'duplicate_bill',
        clause: '7.4',
        severity: 'high',
        message: `Duplicate bill detected — matches prior claim ${matches[0].claim_id} (${matches[0].match_type}) (clause 7.4)`,
        evidence: { matches, bill_number: extracted.bill_number },
      });
    }

    // Record this claim's fingerprint if not already stored
    const exists = db
      .prepare('SELECT id FROM bill_fingerprints WHERE claim_pk = ? LIMIT 1')
      .get(claimPk);
    if (!exists && (extracted.bill_number || billHash || billImageSha256)) {
      db.prepare(
        `INSERT INTO bill_fingerprints (claim_pk, claim_id, bill_number, bill_hash, image_sha256, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(
        claimPk,
        claimId,
        extracted.bill_number || null,
        billHash,
        billImageSha256 || null,
        new Date().toISOString()
      );
    }
  }

  return { flags, details };
}
