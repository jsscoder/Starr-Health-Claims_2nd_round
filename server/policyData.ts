export type PlanCode = 'SMART' | 'FAMILY' | 'SENIOR';

export interface PolicyClause {
  id: string;
  title: string;
  text: string;
  effectiveFrom?: string; // YYYY-MM-DD (undefined = all dates)
}

export interface PlanDefinition {
  code: PlanCode;
  name: string;
  uin: string;
  roomLimitType: 'percent' | 'fixed';
  normalRoomLimit: number; // 0.01 for 1% SI, or INR amount
  icuRoomLimit: number;    // 0.02 for 2% SI, or INR amount
  cataractSubLimit: number;
  baseCopayRate: number;   // 0, 0.10, 0.20
  copayMinAge: number;     // 61 for SMART, 0 for SENIOR, 999 for FAMILY
  clauses: Record<string, PolicyClause>;
}

const SHARED_CLAUSES: Record<string, PolicyClause> = {
  '1.1': {
    id: '1.1',
    title: 'Hospitalisation',
    text: 'Hospitalisation means admission for at least 24 consecutive hours, except day care procedures listed in Annexure II.',
  },
  '1.2': {
    id: '1.2',
    title: 'Network hospital',
    text: 'Network hospital means a hospital empanelled with Starr Health.',
  },
  '1.3': {
    id: '1.3',
    title: 'Sum insured',
    text: 'Sum insured is the maximum amount payable in a policy year.',
  },
  '2.1': {
    id: '2.1',
    title: 'In-patient treatment',
    text: 'In-patient treatment: room rent, nursing, doctor and surgeon fees, OT charges, medicines, implants, consumables and diagnostics incurred during hospitalisation, subject to the limits in Section 4.',
  },
  '2.2': {
    id: '2.2',
    title: 'Day-care procedures (Policy Year 2027+)',
    text: 'Day-care procedures completed in under 24 hours (cataract surgery, dialysis, chemotherapy, lithotripsy / kidney stones, tonsillectomy, endoscopic procedures) are payable without the 24-hour hospitalisation rule. Room-rent capping (4.1) and proportionate deduction (4.2) do not apply; non-payables (5.1), waiting periods (3.1, 3.2), cataract sub-limit (4.3), and co-pay (6.1, 6.2) still apply.',
    effectiveFrom: '2027-01-01',
  },
  '3.1': {
    id: '3.1',
    title: 'Initial waiting period',
    text: 'Expenses for any illness contracted within 30 days of the first policy start date are not payable. This does not apply to accidents.',
  },
  '3.2': {
    id: '3.2',
    title: 'Specific waiting period',
    text: 'Treatment of cataract, inguinal hernia, knee replacement, hysterectomy and kidney stones is payable only after 24 months of continuous coverage from the first policy start date.',
  },
  '4.2': {
    id: '4.2',
    title: 'Proportionate deduction',
    text: 'If the insured stays in a room with rent above the limit in 4.1, room rent is paid up to the limit, and nursing charges, doctor visit charges, surgeon fees, anaesthetist fees and OT charges are paid in the same proportion as the room rent limit bears to the room rent actually charged. Pharmacy, implants, consumables and diagnostics are not reduced.',
  },
  '5.1': {
    id: '5.1',
    title: 'Non-payable items',
    text: 'The following are not payable: admission kit, toiletries, attendant charges, documentation charges, gloves, diet charges for attendant, telephone charges, cosmetic charges.',
  },
  '5.2': {
    id: '5.2',
    title: 'Exclusions',
    text: 'Cosmetic treatment, self-inflicted injury and treatment outside India are excluded.',
  },
  '6.2': {
    id: '6.2',
    title: 'Non-network hospital co-pay (Policy Year 2027+)',
    text: 'Treatment at a hospital outside Starr Health\'s network carries a 15% co-pay applied after all other deductions and sub-limits, on top of any age or plan co-pay (6.1), capped at 30% total co-pay.',
    effectiveFrom: '2027-01-01',
  },
  '7.1': {
    id: '7.1',
    title: 'Claim submission',
    text: 'Submit the final bill, discharge summary, prescriptions, investigation reports and the member ID within 30 days of discharge.',
  },
  '7.4': {
    id: '7.4',
    title: 'Fraud and misrepresentation',
    text: 'Claims supported by duplicate, altered or inconsistent documents will be investigated and may be denied.',
  },
};

export const PLANS: Record<PlanCode, PlanDefinition> = {
  SMART: {
    code: 'SMART',
    name: 'Starr Smart Health',
    uin: 'STHHLIP26001V05',
    roomLimitType: 'percent',
    normalRoomLimit: 0.01,
    icuRoomLimit: 0.02,
    cataractSubLimit: 40000,
    baseCopayRate: 0.10,
    copayMinAge: 61,
    clauses: {
      ...SHARED_CLAUSES,
      '4.1': {
        id: '4.1',
        title: 'Room rent limit',
        text: 'Room rent is payable up to 1% of the sum insured per day for a normal room and 2% of the sum insured per day for ICU.',
      },
      '4.3': {
        id: '4.3',
        title: 'Cataract sub-limit',
        text: 'Cataract surgery is paid up to INR 40,000 per eye, inclusive of all charges, after other deductions.',
      },
      '6.1': {
        id: '6.1',
        title: 'Age co-payment',
        text: 'A co-payment of 10% applies when the insured person is aged 61 or above at admission, after all other deductions and sub-limits.',
      },
    },
  },
  FAMILY: {
    code: 'FAMILY',
    name: 'Starr Family Floater',
    uin: 'STHHLIP26001V06',
    roomLimitType: 'fixed',
    normalRoomLimit: 6000,
    icuRoomLimit: 12000,
    cataractSubLimit: 35000,
    baseCopayRate: 0,
    copayMinAge: 999,
    clauses: {
      ...SHARED_CLAUSES,
      '4.1': {
        id: '4.1',
        title: 'Room rent limit',
        text: 'Room rent is payable up to INR 6,000 per day for a normal room and INR 12,000 per day for ICU.',
      },
      '4.3': {
        id: '4.3',
        title: 'Cataract sub-limit',
        text: 'Cataract surgery is paid up to INR 35,000 per eye, inclusive of all charges, after other deductions.',
      },
      '6.1': {
        id: '6.1',
        title: 'Co-payment',
        text: 'No co-payment applies.',
      },
    },
  },
  SENIOR: {
    code: 'SENIOR',
    name: 'Starr Senior Care',
    uin: 'STHHLIP26001V06',
    roomLimitType: 'fixed',
    normalRoomLimit: 5000,
    icuRoomLimit: 10000,
    cataractSubLimit: 30000,
    baseCopayRate: 0.20,
    copayMinAge: 0,
    clauses: {
      ...SHARED_CLAUSES,
      '4.1': {
        id: '4.1',
        title: 'Room rent limit',
        text: 'Room rent is payable up to INR 5,000 per day for a normal room and INR 10,000 per day for ICU.',
      },
      '4.3': {
        id: '4.3',
        title: 'Cataract sub-limit',
        text: 'Cataract surgery is paid up to INR 30,000 per eye, inclusive of all charges, after other deductions.',
      },
      '6.1': {
        id: '6.1',
        title: 'Co-payment',
        text: 'A co-payment of 20% applies to every admissible claim, after all other deductions and sub-limits.',
      },
    },
  },
};

export function normalizePlanCode(raw?: string | null): PlanCode {
  const s = (raw || '').toUpperCase();
  if (s.includes('SENIOR')) return 'SENIOR';
  if (s.includes('FAMILY') || s.includes('FLOATER')) return 'FAMILY';
  return 'SMART';
}

export const NON_PAYABLE_KEYWORDS = [
  'admission kit',
  'toiletries',
  'toiletry',
  'attendant charges',
  'attendant charge',
  'documentation charges',
  'documentation charge',
  'gloves',
  'diet charges for attendant',
  'attendant diet',
  'telephone charges',
  'telephone charge',
  'cosmetic charges',
  'cosmetic charge',
];

export const PROPORTIONATE_KEYWORDS = [
  'nursing',
  'doctor visit',
  'doctor fee',
  'consultation',
  'surgeon',
  'anaesthetist',
  'anesthetist',
  'anesthesia',
  'anaesthesia',
  'ot charges',
  'ot charge',
  'operation theatre',
  'operation theater',
];

export const EXEMPT_FROM_PROPORTIONATE_KEYWORDS = [
  'pharmacy',
  'medicine',
  'implant',
  'consumable',
  'diagnostic',
  'investigation',
  'lab',
  'pathology',
  'radiology',
  'iol',
  'lens',
];

export const SPECIFIC_WAITING_CONDITIONS = [
  'cataract',
  'inguinal hernia',
  'hernia',
  'knee replacement',
  'hysterectomy',
  'kidney stone',
  'renal calcul',
  'nephrolithiasis',
  'lithotripsy',
];

export const ACCIDENT_KEYWORDS = [
  'accident',
  'fracture',
  'trauma',
  'injury',
  'rta',
  'road traffic',
  'fall',
  'laceration',
  'burn',
];

export const DAYCARE_PROCEDURES = [
  'cataract',
  'phacoemulsification',
  'dialysis',
  'hemodialysis',
  'haemodialysis',
  'chemotherapy',
  'lithotripsy',
  'kidney stone',
  'tonsillectomy',
  'endoscop',
  'colonoscop',
  'gastroscop',
  'bronchoscop',
  'arthroscop',
];

export const KNOWN_NETWORK_HOSPITALS: Record<string, boolean> = {
  'apollo lite clinic': true,
  'sunrise multispeciality hospital': true,
  'lotus eye centre': true,
  'lotus eye center': true,
  'st. jude care hospital': true,
  'city heart & trauma centre': true,
  'metro health hospital': true,
  'greenview hospital': false,
  'shanti nursing home': false,
};
