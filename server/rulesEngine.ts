import {
  ACCIDENT_KEYWORDS,
  DAYCARE_PROCEDURES,
  EXEMPT_FROM_PROPORTIONATE_KEYWORDS,
  NON_PAYABLE_KEYWORDS,
  PLANS,
  PROPORTIONATE_KEYWORDS,
  SPECIFIC_WAITING_CONDITIONS,
  normalizePlanCode,
} from './policyData.js';
import type { ExtractedClaim } from './ocrService.js';
import type { FraudDetail, FraudFlag } from './fraudEngine.js';
import type { PolicyRecord } from './soapClient.js';

export const POLICY_YEAR_2027_CUTOFF = '2027-01-01';
export const MAX_COMBINED_COPAY_RATE = 0.30;
export const NON_NETWORK_COPAY_RATE = 0.15;

export type RuleVersion = 'v1_2026' | 'v2_2027';
export type ClaimType = 'inpatient' | 'daycare';
export type DecisionType = 'approve' | 'partial' | 'reject' | 'query';

export interface LineItemAdjudication {
  particulars: string;
  billed: number;
  deducted: number;
  payable: number;
  clause: string;
  reason: string;
}

export interface AdjudicationResult {
  rule_version: RuleVersion;
  claim_type: ClaimType;
  network: boolean | null;
  decision: DecisionType;
  payable_amount: number;
  total_billed: number;
  reason: string;
  policy_clauses: string[];
  line_items: LineItemAdjudication[];
  breakdown: {
    non_payable_deduction: number;
    room_rent_limit_per_day: number | null;
    actual_room_rate_per_day: number | null;
    proportionate_ratio: number;
    room_and_proportionate_deduction: number;
    subtotal_after_line_rules: number;
    cataract_sublimit_applied: number | null;
    cataract_deduction: number;
    subtotal_after_sublimits: number;
    age_copay_rate: number;
    non_network_copay_rate: number;
    effective_copay_rate: number;
    copay_capped: boolean;
    copay_deduction: number;
    sum_insured_cap_deduction: number;
    waiting_period_rejected: boolean;
  };
}

export interface AdjudicateInput {
  extracted: ExtractedClaim;
  policy: PolicyRecord;
  network: boolean | null; // true = network, false = non-network, null = unknown
  fraudFlags?: FraudFlag[];
  fraudDetails?: FraudDetail[];
}

export function resolveRuleVersion(admissionDate?: string | null): RuleVersion {
  if (admissionDate && admissionDate >= POLICY_YEAR_2027_CUTOFF) {
    return 'v2_2027';
  }
  return 'v1_2026';
}

export function determineClaimType(
  extracted: ExtractedClaim,
  ruleVersion: RuleVersion
): ClaimType {
  // M7 applies only to claims with admission_date >= 2027-01-01
  if (ruleVersion !== 'v2_2027') {
    return 'inpatient';
  }
  const sameDay =
    Boolean(extracted.admission_date) &&
    Boolean(extracted.discharge_date) &&
    extracted.admission_date === extracted.discharge_date;

  const textMentionsDaycare =
    extracted.mentions_daycare ||
    /\bday[\s-]*care\b/i.test(extracted.discharge_text || '') ||
    (extracted.discharge_text || '').includes('डे केयर') ||
    (extracted.discharge_text || '').includes('डे-केयर');

  if (textMentionsDaycare || sameDay) {
    return 'daycare';
  }
  return 'inpatient';
}

function matchesAny(text: string, keywords: string[]): boolean {
  const lower = text.toLowerCase();
  return keywords.some((k) => lower.includes(k));
}

function daysBetween(startIso: string, endIso: string): number {
  const a = new Date(`${startIso}T00:00:00Z`).getTime();
  const b = new Date(`${endIso}T00:00:00Z`).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 9999;
  return Math.round((b - a) / (1000 * 60 * 60 * 24));
}

function addMonthsIso(startIso: string, months: number): string {
  const d = new Date(`${startIso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return '1900-01-01';
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

export function adjudicateClaim(input: AdjudicateInput): AdjudicationResult {
  const { extracted, policy, network, fraudFlags = [], fraudDetails = [] } = input;
  const planCode = normalizePlanCode(policy.plan || policy.rawPlan);
  const plan = PLANS[planCode];

  const ruleVersion = resolveRuleVersion(extracted.admission_date);
  const claimType = determineClaimType(extracted, ruleVersion);
  const clauses = new Set<string>();
  const reasonParts: string[] = [];

  if (ruleVersion === 'v2_2027') {
    if (claimType === 'daycare') {
      clauses.add('2.2');
      const isListedProc = matchesAny(`${extracted.diagnosis} ${extracted.procedure || ''}`, DAYCARE_PROCEDURES);
      reasonParts.push(
        isListedProc
          ? 'Claim type: day-care procedure (clause 2.2; room-rent capping waived)'
          : 'Claim type: day-care (clause 2.2; room-rent capping waived)'
      );
    } else {
      reasonParts.push('Claim type: inpatient');
    }
  }

  // Add fraud reasons up front
  for (const fd of fraudDetails) {
    clauses.add(fd.clause);
    reasonParts.push(fd.message);
  }

  const totalBilled =
    extracted.total_billed > 0
      ? extracted.total_billed
      : Math.round(extracted.line_items.reduce((s, i) => s + i.amount, 0));

  const diagProc = `${extracted.diagnosis || ''} ${extracted.procedure || ''}`.toLowerCase();

  // 1. Waiting Periods (Clauses 3.1 & 3.2) — apply to BOTH inpatient and day-care
  if (extracted.admission_date && policy.firstPolicyStartDate) {
    const daysSinceStart = daysBetween(policy.firstPolicyStartDate, extracted.admission_date);
    const isAccident = matchesAny(diagProc, ACCIDENT_KEYWORDS);

    if (daysSinceStart < 30 && !isAccident) {
      clauses.add('3.1');
      const zeroLines: LineItemAdjudication[] = extracted.line_items.map((item) => ({
        particulars: item.particulars,
        billed: item.amount,
        deducted: item.amount,
        payable: 0,
        clause: '3.1',
        reason: 'Not payable — within 30-day initial waiting period (clause 3.1)',
      }));
      reasonParts.push('Initial 30-day waiting period not completed (clause 3.1)');
      return {
        rule_version: ruleVersion,
        claim_type: claimType,
        network,
        decision: fraudFlags.length > 0 ? 'query' : 'reject',
        payable_amount: 0,
        total_billed: totalBilled,
        reason: reasonParts.join('; '),
        policy_clauses: Array.from(clauses).sort(),
        line_items: zeroLines,
        breakdown: {
          non_payable_deduction: 0,
          room_rent_limit_per_day: null,
          actual_room_rate_per_day: extracted.room_rate_per_day,
          proportionate_ratio: 1,
          room_and_proportionate_deduction: 0,
          subtotal_after_line_rules: 0,
          cataract_sublimit_applied: null,
          cataract_deduction: 0,
          subtotal_after_sublimits: 0,
          age_copay_rate: 0,
          non_network_copay_rate: 0,
          effective_copay_rate: 0,
          copay_capped: false,
          copay_deduction: 0,
          sum_insured_cap_deduction: 0,
          waiting_period_rejected: true,
        },
      };
    }

    const isSpecificCondition = matchesAny(diagProc, SPECIFIC_WAITING_CONDITIONS);
    const twentyFourMonthDate = addMonthsIso(policy.firstPolicyStartDate, 24);
    if (isSpecificCondition && extracted.admission_date < twentyFourMonthDate) {
      clauses.add('3.2');
      const zeroLines: LineItemAdjudication[] = extracted.line_items.map((item) => ({
        particulars: item.particulars,
        billed: item.amount,
        deducted: item.amount,
        payable: 0,
        clause: '3.2',
        reason: `Not payable — 24-month specific waiting period for ${extracted.diagnosis} (clause 3.2)`,
      }));
      reasonParts.push(`24-month specific waiting period not completed for ${extracted.diagnosis} (clause 3.2)`);
      return {
        rule_version: ruleVersion,
        claim_type: claimType,
        network,
        decision: fraudFlags.length > 0 ? 'query' : 'reject',
        payable_amount: 0,
        total_billed: totalBilled,
        reason: reasonParts.join('; '),
        policy_clauses: Array.from(clauses).sort(),
        line_items: zeroLines,
        breakdown: {
          non_payable_deduction: 0,
          room_rent_limit_per_day: null,
          actual_room_rate_per_day: extracted.room_rate_per_day,
          proportionate_ratio: 1,
          room_and_proportionate_deduction: 0,
          subtotal_after_line_rules: 0,
          cataract_sublimit_applied: null,
          cataract_deduction: 0,
          subtotal_after_sublimits: 0,
          age_copay_rate: 0,
          non_network_copay_rate: 0,
          effective_copay_rate: 0,
          copay_capped: false,
          copay_deduction: 0,
          sum_insured_cap_deduction: 0,
          waiting_period_rejected: true,
        },
      };
    }
  }

  // 2. Room Rent Limit (4.1) & Proportionate Deduction (4.2) — WAIVED for day-care claims in v2_2027
  let roomRentLimit: number | null = null;
  let actualRoomRate: number | null = extracted.room_rate_per_day;
  let proportionateRatio = 1;

  if (claimType !== 'daycare') {
    const isIcu = extracted.room_category === 'icu';
    roomRentLimit =
      plan.roomLimitType === 'percent'
        ? policy.sumInsured * (isIcu ? plan.icuRoomLimit : plan.normalRoomLimit)
        : isIcu
          ? plan.icuRoomLimit
          : plan.normalRoomLimit;

    if (!actualRoomRate) {
      const roomLine = extracted.line_items.find((li) => /room\s*rent/i.test(li.particulars));
      const stayDays =
        extracted.room_days ||
        Math.max(1, daysBetween(extracted.admission_date, extracted.discharge_date));
      if (roomLine && stayDays > 0) {
        actualRoomRate = roomLine.amount / stayDays;
      }
    }

    if (actualRoomRate && roomRentLimit && actualRoomRate > roomRentLimit + 0.01) {
      proportionateRatio = roomRentLimit / actualRoomRate;
      clauses.add('4.1');
      clauses.add('4.2');
    }
  }

  // 3. Line-item adjudication (Clause 5.1 non-payables + Clauses 4.1/4.2 room & proportionate)
  let nonPayableDeduction = 0;
  let roomAndPropDeduction = 0;
  let subtotalAfterLineRules = 0;
  const lineResults: LineItemAdjudication[] = [];

  for (const item of extracted.line_items) {
    const partLower = item.particulars.toLowerCase();

    if (matchesAny(partLower, NON_PAYABLE_KEYWORDS)) {
      clauses.add('5.1');
      nonPayableDeduction += item.amount;
      lineResults.push({
        particulars: item.particulars,
        billed: item.amount,
        deducted: item.amount,
        payable: 0,
        clause: '5.1',
        reason: 'Non-payable item (clause 5.1)',
      });
      continue;
    }

    if (proportionateRatio < 1) {
      if (/room\s*rent/i.test(partLower)) {
        const pay = item.amount * proportionateRatio;
        const ded = item.amount - pay;
        roomAndPropDeduction += ded;
        subtotalAfterLineRules += pay;
        lineResults.push({
          particulars: item.particulars,
          billed: item.amount,
          deducted: Math.round(ded * 100) / 100,
          payable: Math.round(pay * 100) / 100,
          clause: '4.1',
          reason: `Room rent capped at INR ${Math.round(roomRentLimit!).toLocaleString('en-IN')}/day vs INR ${Math.round(actualRoomRate!).toLocaleString('en-IN')}/day (clause 4.1)`,
        });
        continue;
      }

      if (matchesAny(partLower, PROPORTIONATE_KEYWORDS) && !matchesAny(partLower, EXEMPT_FROM_PROPORTIONATE_KEYWORDS)) {
        const pay = item.amount * proportionateRatio;
        const ded = item.amount - pay;
        roomAndPropDeduction += ded;
        subtotalAfterLineRules += pay;
        const pct = Math.round(proportionateRatio * 1000) / 10;
        lineResults.push({
          particulars: item.particulars,
          billed: item.amount,
          deducted: Math.round(ded * 100) / 100,
          payable: Math.round(pay * 100) / 100,
          clause: '4.2',
          reason: `Proportionate deduction (${pct}% payable) due to room rent excess (clause 4.2)`,
        });
        continue;
      }
    }

    subtotalAfterLineRules += item.amount;
    lineResults.push({
      particulars: item.particulars,
      billed: item.amount,
      deducted: 0,
      payable: item.amount,
      clause: claimType === 'daycare' ? '2.2' : '2.1',
      reason:
        proportionateRatio < 1
          ? 'Payable in full (exempt from proportionate deduction per clause 4.2)'
          : 'Payable as per policy',
    });
  }

  // Fallback when bill had no parsed line items
  if (extracted.line_items.length === 0 && totalBilled > 0) {
    subtotalAfterLineRules = totalBilled;
  }

  // 4. Cataract Sub-limit (Clause 4.3) — applies after other deductions, before co-pay
  let cataractSublimitApplied: number | null = null;
  let cataractDeduction = 0;
  let subtotalAfterSublimits = subtotalAfterLineRules;

  if (diagProc.includes('cataract')) {
    if (subtotalAfterSublimits > plan.cataractSubLimit) {
      clauses.add('4.3');
      cataractSublimitApplied = plan.cataractSubLimit;
      cataractDeduction = subtotalAfterSublimits - plan.cataractSubLimit;
      subtotalAfterSublimits = plan.cataractSubLimit;
      reasonParts.push(`Cataract sub-limit INR ${plan.cataractSubLimit.toLocaleString('en-IN')} (clause 4.3)`);
    }
  }

  // 5. Co-pay (Clause 6.1 age/plan + M7 Clause 6.2 non-network hospital) — capped at 30%
  const memberAge = policy.age > 0 ? policy.age : extracted.age || 0;
  let ageCopayRate = 0;
  if (plan.baseCopayRate > 0 && memberAge >= plan.copayMinAge) {
    ageCopayRate = plan.baseCopayRate;
    clauses.add('6.1');
  }

  let nonNetworkCopayRate = 0;
  if (ruleVersion === 'v2_2027' && network === false) {
    nonNetworkCopayRate = NON_NETWORK_COPAY_RATE;
    clauses.add('6.2');
  }

  const rawCombinedCopay = ageCopayRate + nonNetworkCopayRate;
  const copayCapped = rawCombinedCopay > MAX_COMBINED_COPAY_RATE;
  const effectiveCopayRate = Math.min(MAX_COMBINED_COPAY_RATE, rawCombinedCopay);
  const copayDeduction = subtotalAfterSublimits * effectiveCopayRate;
  let payableAfterCopay = subtotalAfterSublimits - copayDeduction;

  if (ageCopayRate > 0 && nonNetworkCopayRate > 0) {
    const capNote = copayCapped ? ', capped at 30% max' : '';
    reasonParts.push(
      `Co-pay ${Math.round(ageCopayRate * 100)}% (clause 6.1) + Non-network ${Math.round(nonNetworkCopayRate * 100)}% (clause 6.2) = ${Math.round(effectiveCopayRate * 100)}%${capNote}`
    );
  } else if (ageCopayRate > 0) {
    reasonParts.push(`Co-pay ${Math.round(ageCopayRate * 100)}% (clause 6.1)`);
  } else if (nonNetworkCopayRate > 0) {
    reasonParts.push(`Non-network hospital co-pay 15% (clause 6.2)`);
  }

  // 6. Sum Insured Cap (Clause 1.3)
  let sumInsuredCapDeduction = 0;
  if (policy.sumInsured > 0 && payableAfterCopay > policy.sumInsured) {
    clauses.add('1.3');
    sumInsuredCapDeduction = payableAfterCopay - policy.sumInsured;
    payableAfterCopay = policy.sumInsured;
    reasonParts.push(`Capped at Sum Insured INR ${policy.sumInsured.toLocaleString('en-IN')} (clause 1.3)`);
  }

  const payableAmount = Math.max(0, Math.round(payableAfterCopay));

  // 7. Final Decision
  let decision: DecisionType;
  if (fraudFlags.length > 0) {
    decision = 'query';
  } else if (payableAmount <= 0) {
    decision = 'reject';
  } else if (totalBilled > 0 && payableAmount >= totalBilled * 0.95) {
    decision = 'approve';
  } else {
    decision = 'partial';
  }

  if (reasonParts.length === 0 || (reasonParts.length === 1 && ruleVersion === 'v2_2027')) {
    reasonParts.push('Payable as per policy');
  }

  return {
    rule_version: ruleVersion,
    claim_type: claimType,
    network,
    decision,
    payable_amount: payableAmount,
    total_billed: totalBilled,
    reason: reasonParts.join('; '),
    policy_clauses: Array.from(clauses).sort(),
    line_items: lineResults,
    breakdown: {
      non_payable_deduction: Math.round(nonPayableDeduction * 100) / 100,
      room_rent_limit_per_day: roomRentLimit,
      actual_room_rate_per_day: actualRoomRate ? Math.round(actualRoomRate * 100) / 100 : null,
      proportionate_ratio: Math.round(proportionateRatio * 10000) / 10000,
      room_and_proportionate_deduction: Math.round(roomAndPropDeduction * 100) / 100,
      subtotal_after_line_rules: Math.round(subtotalAfterLineRules * 100) / 100,
      cataract_sublimit_applied: cataractSublimitApplied,
      cataract_deduction: Math.round(cataractDeduction * 100) / 100,
      subtotal_after_sublimits: Math.round(subtotalAfterSublimits * 100) / 100,
      age_copay_rate: ageCopayRate,
      non_network_copay_rate: nonNetworkCopayRate,
      effective_copay_rate: effectiveCopayRate,
      copay_capped: copayCapped,
      copay_deduction: Math.round(copayDeduction * 100) / 100,
      sum_insured_cap_deduction: Math.round(sumInsuredCapDeduction * 100) / 100,
      waiting_period_rejected: false,
    },
  };
}
