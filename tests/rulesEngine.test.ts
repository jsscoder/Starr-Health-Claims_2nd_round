import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { adjudicateClaim, resolveRuleVersion } from '../server/rulesEngine.js';
import { detectFraudSignals } from '../server/fraudEngine.js';
import { parseDocumentText } from '../server/ocrService.js';
import type { ExtractedClaim } from '../server/ocrService.js';
import type { PolicyRecord } from '../server/soapClient.js';

function makeClaim(overrides: Partial<ExtractedClaim> = {}): ExtractedClaim {
  return {
    patient_name: 'Test Patient',
    age: 45,
    sex: 'M',
    dob: '1981-01-01',
    policy_number: 'STH2400001',
    hospital_name: 'Apollo Lite Clinic',
    inferred_network: true,
    bill_number: 'BILL-001',
    bill_date: '2027-01-15',
    admission_date: '2027-01-15',
    discharge_date: '2027-01-18',
    diagnosis: 'Dengue fever',
    procedure: 'Medical management',
    room_category: 'normal',
    room_rate_per_day: 5000,
    room_days: 3,
    line_items: [
      { particulars: 'Room rent', amount: 15000 },
      { particulars: 'Nursing charges', amount: 3000 },
      { particulars: 'Doctor visit charges', amount: 6000 },
      { particulars: 'Pharmacy', amount: 4000 },
      { particulars: 'Gloves', amount: 500 },
    ],
    printed_total: 28500,
    computed_line_sum: 28500,
    total_billed: 28500,
    mentions_daycare: false,
    discharge_text: '',
    field_sources: {},
    all_dates: {},
    all_identities: [],
    ...overrides,
  };
}

function makePolicy(overrides: Partial<PolicyRecord> = {}): PolicyRecord {
  return {
    policyNumber: 'STH2400001',
    plan: 'SMART',
    rawPlan: 'SMART',
    memberName: 'Test Patient',
    age: 45,
    gender: 'M',
    dateOfBirth: '1981-01-01',
    sumInsured: 500000,
    firstPolicyStartDate: '2024-01-01',
    ...overrides,
  };
}

describe('Date-versioned rules engine (M3 + M7 cutoff 2027-01-01)', () => {
  it('uses v1_2026 for admission_date 2026-12-31 and v2_2027 for 2027-01-01', () => {
    assert.equal(resolveRuleVersion('2026-12-31'), 'v1_2026');
    assert.equal(resolveRuleVersion('2027-01-01'), 'v2_2027');
    assert.equal(resolveRuleVersion('2027-06-15'), 'v2_2027');
  });

  it('pre-2027 claim does NOT get day-care waiver or non-network 15% co-pay', () => {
    const claim = makeClaim({
      admission_date: '2026-12-31',
      discharge_date: '2026-12-31', // same day, but pre-2027
      mentions_daycare: true,
      room_rate_per_day: 10000, // exceeds 5000 limit
      room_days: 1,
      line_items: [
        { particulars: 'Room rent', amount: 10000 },
        { particulars: 'Nursing charges', amount: 4000 },
        { particulars: 'Pharmacy', amount: 6000 },
      ],
      total_billed: 20000,
      computed_line_sum: 20000,
      printed_total: 20000,
    });
    const res = adjudicateClaim({
      extracted: claim,
      policy: makePolicy({ plan: 'SMART', sumInsured: 500000 }),
      network: false, // non-network, but pre-2027
    });

    assert.equal(res.rule_version, 'v1_2026');
    assert.equal(res.claim_type, 'inpatient');
    // Room 10000->5000, Nursing 4000->2000, Pharmacy 6000 = 13000; NO non-network 15% co-pay!
    assert.equal(res.payable_amount, 13000);
    assert.equal(res.breakdown.non_network_copay_rate, 0);
  });

  it('M7 day-care (2027+): same-day or "day care" text waives room-rent & proportionate deduction', () => {
    const claim = makeClaim({
      admission_date: '2027-01-01',
      discharge_date: '2027-01-01',
      diagnosis: 'Dialysis',
      procedure: 'Haemodialysis (day-care)',
      mentions_daycare: true,
      room_rate_per_day: 10000, // would exceed 5000 limit if inpatient
      room_days: 1,
      line_items: [
        { particulars: 'Room rent', amount: 10000 },
        { particulars: 'Nursing charges', amount: 4000 },
        { particulars: 'Pharmacy', amount: 6000 },
        { particulars: 'Gloves', amount: 500 },
      ],
      total_billed: 20500,
      computed_line_sum: 20500,
      printed_total: 20500,
    });
    const res = adjudicateClaim({
      extracted: claim,
      policy: makePolicy({ plan: 'SMART', sumInsured: 500000 }),
      network: true,
    });

    assert.equal(res.rule_version, 'v2_2027');
    assert.equal(res.claim_type, 'daycare');
    assert.equal(res.breakdown.proportionate_ratio, 1);
    assert.equal(res.breakdown.non_payable_deduction, 500);
    // All 20,000 payable (gloves 500 deducted under 5.1; room/nursing NOT reduced!)
    assert.equal(res.payable_amount, 20000);
    assert.equal(res.decision, 'approve');
    assert.match(res.reason, /day-care/i);
  });

  it('M7 day-care cataract still enforces cataract sub-limit (4.3) and non-payables (5.1)', () => {
    const claim = makeClaim({
      admission_date: '2027-02-10',
      discharge_date: '2027-02-10',
      diagnosis: 'Cataract',
      procedure: 'Phacoemulsification with IOL',
      mentions_daycare: true,
      line_items: [
        { particulars: 'Surgeon fees', amount: 35000 },
        { particulars: 'OT charges', amount: 15000 },
        { particulars: 'Implant IOL', amount: 20000 },
        { particulars: 'Admission kit', amount: 500 },
      ],
      total_billed: 70500,
      computed_line_sum: 70500,
      printed_total: 70500,
    });
    const res = adjudicateClaim({
      extracted: claim,
      policy: makePolicy({ plan: 'SMART', sumInsured: 500000, age: 55 }),
      network: true,
    });

    assert.equal(res.claim_type, 'daycare');
    assert.equal(res.payable_amount, 40000); // SMART cataract sub-limit 40k
    assert.equal(res.decision, 'partial');
    assert.ok(res.policy_clauses.includes('4.3'));
    assert.ok(res.policy_clauses.includes('2.2'));
  });

  it('M7 non-network hospital (2027+): adds 15% co-pay after deductions', () => {
    const claim = makeClaim({
      admission_date: '2027-03-05',
      discharge_date: '2027-03-08',
      line_items: [
        { particulars: 'Room rent', amount: 15000 },
        { particulars: 'Pharmacy', amount: 25000 },
        { particulars: 'Toiletries', amount: 1000 },
      ],
      total_billed: 41000,
      computed_line_sum: 41000,
      printed_total: 41000,
    });
    const res = adjudicateClaim({
      extracted: claim,
      policy: makePolicy({ plan: 'FAMILY', sumInsured: 500000, age: 40 }),
      network: false,
    });

    // 41000 - 1000 toiletries = 40000; 15% non-network co-pay = 6000 -> 34000
    assert.equal(res.rule_version, 'v2_2027');
    assert.equal(res.breakdown.effective_copay_rate, 0.15);
    assert.equal(res.payable_amount, 34000);
    assert.equal(res.decision, 'partial');
    assert.ok(res.policy_clauses.includes('6.2'));
  });

  it('M7 Senior (20%) + non-network (15%) = 35%, capped at 30% total co-pay (brief example)', () => {
    const claim = makeClaim({
      admission_date: '2027-04-12',
      discharge_date: '2027-04-15',
      room_rate_per_day: 5000,
      room_days: 3,
      line_items: [
        { particulars: 'Room rent', amount: 15000 },
        { particulars: 'Pharmacy', amount: 35000 },
      ],
      total_billed: 50000,
      computed_line_sum: 50000,
      printed_total: 50000,
    });
    const res = adjudicateClaim({
      extracted: claim,
      policy: makePolicy({ plan: 'SENIOR', age: 68, sumInsured: 500000 }),
      network: false,
    });

    assert.equal(res.breakdown.age_copay_rate, 0.20);
    assert.equal(res.breakdown.non_network_copay_rate, 0.15);
    assert.equal(res.breakdown.effective_copay_rate, 0.30);
    assert.equal(res.breakdown.copay_capped, true);
    assert.equal(res.payable_amount, 35000);
    assert.equal(res.decision, 'partial');
  });

  it('M7 Smart age 61+ (10%) + non-network (15%) = 25% total co-pay (below 30% cap)', () => {
    const claim = makeClaim({
      admission_date: '2027-05-01',
      discharge_date: '2027-05-01', // day-care + non-network + age 61+
      diagnosis: 'Chemotherapy',
      mentions_daycare: true,
      line_items: [
        { particulars: 'Chemotherapy drugs', amount: 40000 },
        { particulars: 'Doctor visit charges', amount: 10000 },
      ],
      total_billed: 50000,
      computed_line_sum: 50000,
      printed_total: 50000,
    });
    const res = adjudicateClaim({
      extracted: claim,
      policy: makePolicy({ plan: 'SMART', age: 64, sumInsured: 500000 }),
      network: false,
    });

    assert.equal(res.claim_type, 'daycare');
    assert.equal(res.breakdown.effective_copay_rate, 0.25);
    assert.equal(res.breakdown.copay_capped, false);
    assert.equal(res.payable_amount, 37500);
  });

  it('Waiting periods: rejects 30-day initial illness (3.1) and 24-month cataract (3.2), allows accident', () => {
    const illness = adjudicateClaim({
      extracted: makeClaim({ admission_date: '2027-01-15', diagnosis: 'Dengue fever' }),
      policy: makePolicy({ firstPolicyStartDate: '2027-01-01' }),
      network: true,
    });
    assert.equal(illness.decision, 'reject');
    assert.equal(illness.payable_amount, 0);
    assert.ok(illness.policy_clauses.includes('3.1'));

    const accident = adjudicateClaim({
      extracted: makeClaim({ admission_date: '2027-01-15', diagnosis: 'Fracture of radius' }),
      policy: makePolicy({ firstPolicyStartDate: '2027-01-01' }),
      network: true,
    });
    assert.notEqual(accident.decision, 'reject');
    assert.ok(accident.payable_amount > 0);

    const cataractEarly = adjudicateClaim({
      extracted: makeClaim({ admission_date: '2027-01-15', discharge_date: '2027-01-15', diagnosis: 'Cataract' }),
      policy: makePolicy({ firstPolicyStartDate: '2025-06-01' }), // < 24 months
      network: true,
    });
    assert.equal(cataractEarly.decision, 'reject');
    assert.equal(cataractEarly.payable_amount, 0);
    assert.ok(cataractEarly.policy_clauses.includes('3.2'));
  });

  it('Fraud engine detects total_mismatch, impossible_dates, and name_age_mismatch', () => {
    const claim = makeClaim({
      printed_total: 97250,
      computed_line_sum: 57250,
      all_dates: {
        discharge_admission: '2026-10-16',
        discharge_discharge: '2026-10-14',
      },
      all_identities: [
        { docId: '1', filename: 'bill.pdf', docType: 'bill', patient_name: 'Ramesh Verma', age: 70 },
      ],
    });
    const fraud = detectFraudSignals({
      claimPk: 'test-pk',
      claimId: 'CLM-FRAUD',
      extracted: claim,
      policy: makePolicy({ memberName: 'Geeta Menon', age: 52 }),
      checkDatabaseDuplicates: false,
    });
    assert.ok(fraud.flags.includes('total_mismatch'));
    assert.ok(fraud.flags.includes('impossible_dates'));
    assert.ok(fraud.flags.includes('name_age_mismatch'));
  });

  it('Bonus: Hindi discharge summary with डे केयर is detected as day-care', () => {
    const parsed = parseDocumentText(
      'doc-hi',
      'hindi_discharge.jpg',
      'डिस्चार्ज समरी\nName: Ramesh Kumar\nDate of admission: 2027-02-01\nDate of discharge: 2027-02-01\nDiagnosis: Cataract\nडे केयर प्रक्रिया पूर्ण हुई।'
    );
    assert.equal(parsed.docType, 'discharge');
    assert.equal(parsed.fields.mentions_daycare, true);
  });
});
