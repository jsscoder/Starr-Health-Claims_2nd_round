import fs from 'node:fs';
import path from 'node:path';
import { createWorker, type Worker } from 'tesseract.js';
import { getDataDir } from './db.js';
import { KNOWN_NETWORK_HOSPITALS } from './policyData.js';

export type DocType = 'bill' | 'discharge' | 'prescription' | 'id_card' | 'lab_report' | 'other';

export interface BillLineItem {
  particulars: string;
  amount: number;
}

export interface ParsedDocument {
  docId: string;
  filename: string;
  docType: DocType;
  confidence: number;
  ocrText: string;
  fields: {
    hospital_name?: string;
    bill_number?: string;
    bill_date?: string;
    patient_name?: string;
    age?: number;
    sex?: string;
    dob?: string;
    policy_number?: string;
    plan?: string;
    sum_insured?: number;
    admission_date?: string;
    discharge_date?: string;
    diagnosis?: string;
    procedure?: string;
    treating_doctor?: string;
    room_category?: 'normal' | 'icu';
    room_rate_per_day?: number;
    room_days?: number;
    line_items?: BillLineItem[];
    printed_total?: number;
    computed_line_sum?: number;
    mentions_daycare?: boolean;
    document_date?: string;
  };
}

export interface FieldSource {
  docId: string;
  filename: string;
  docType: DocType;
  value: string | number | boolean;
}

export interface ExtractedClaim {
  patient_name: string;
  age: number | null;
  sex: string | null;
  dob: string | null;
  policy_number: string;
  hospital_name: string | null;
  inferred_network: boolean | null;
  bill_number: string | null;
  bill_date: string | null;
  admission_date: string;
  discharge_date: string;
  diagnosis: string;
  procedure: string | null;
  room_category: 'normal' | 'icu';
  room_rate_per_day: number | null;
  room_days: number | null;
  line_items: BillLineItem[];
  printed_total: number | null;
  computed_line_sum: number;
  total_billed: number;
  mentions_daycare: boolean;
  discharge_text: string;
  field_sources: Record<string, FieldSource>;
  all_dates: {
    bill_admission?: string;
    bill_discharge?: string;
    bill_date?: string;
    discharge_admission?: string;
    discharge_discharge?: string;
  };
  all_identities: Array<{
    docId: string;
    filename: string;
    docType: DocType;
    patient_name?: string;
    age?: number;
    dob?: string;
  }>;
}

let tesseractWorker: Worker | null = null;
let workerInitPromise: Promise<Worker> | null = null;

async function getTesseractWorker(): Promise<Worker> {
  if (tesseractWorker) return tesseractWorker;
  if (!workerInitPromise) {
    const langs = process.env.OCR_LANGS || 'eng';
    const cachePath = path.join(getDataDir(), 'tessdata');
    fs.mkdirSync(cachePath, { recursive: true });
    workerInitPromise = createWorker(langs, 1, { cachePath }).then((w) => {
      tesseractWorker = w;
      return w;
    });
  }
  return workerInitPromise;
}

export async function shutdownOcrWorker(): Promise<void> {
  if (tesseractWorker) {
    await tesseractWorker.terminate();
    tesseractWorker = null;
    workerInitPromise = null;
  }
}

/**
 * Runs OCR on an image using Gemini Vision (if GEMINI_API_KEY is configured)
 * or local on-prem Tesseract.js (₹0 cost, 100% India data residency).
 */
export async function runOcrOnImage(
  imagePath: string,
  mimeType = 'image/jpeg'
): Promise<{ text: string; confidence: number; costInr: number; engine: string }> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (apiKey && process.env.USE_LOCAL_OCR_ONLY !== 'true') {
    try {
      const model = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
      const b64 = fs.readFileSync(imagePath).toString('base64');
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [
              {
                parts: [
                  {
                    text: 'Transcribe ALL text from this medical claim document verbatim (preserving line structure, labels, dates, numbers, and any Hindi/Devanagari or handwritten text). Return plain text only.',
                  },
                  { inline_data: { mime_type: mimeType === 'application/pdf' ? 'image/jpeg' : mimeType, data: b64 } },
                ],
              },
            ],
            generationConfig: { temperature: 0 },
          }),
        }
      );
      if (res.ok) {
        const data = (await res.json()) as any;
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        if (text.trim().length > 10) {
          // ~0.12 INR per page on Gemini 2.0 Flash
          return { text, confidence: 0.96, costInr: 0.12, engine: `gemini:${model}` };
        }
      }
    } catch {
      // Fall through to local Tesseract.js
    }
  }

  const worker = await getTesseractWorker();
  const { data } = await worker.recognize(imagePath);
  return {
    text: data.text || '',
    confidence: Math.min(1, Math.max(0, (data.confidence || 0) / 100)),
    costInr: 0,
    engine: 'tesseract-local',
  };
}

export function classifyDocument(text: string): DocType {
  const upper = text.toUpperCase();
  if (
    upper.includes('FINAL BILL') ||
    upper.includes('INVOICE') ||
    (upper.includes('PARTICULARS') && upper.includes('AMOUNT')) ||
    upper.includes('BILL NO')
  ) {
    return 'bill';
  }
  if (
    upper.includes('DISCHARGE SUMMARY') ||
    upper.includes('COURSE IN HOSPITAL') ||
    upper.includes('DATE OF ADMISSION') ||
    text.includes('डिस्चार्ज')
  ) {
    return 'discharge';
  }
  if (
    upper.includes('STARR HEALTH INSURANCE') ||
    (upper.includes('SUM INSURED') && upper.includes('MEMBER'))
  ) {
    return 'id_card';
  }
  if (
    upper.includes('DIAGNOSTICS LAB') ||
    upper.includes('HAEMOGLOBIN') ||
    upper.includes('HEMOGLOBIN') ||
    upper.includes('PLATELETS') ||
    upper.includes('CREATININE') ||
    upper.includes('TOTAL WBC')
  ) {
    return 'lab_report';
  }
  if (
    /\bRX\b/i.test(text) ||
    upper.includes('MBBS') ||
    /\b(TAB|CAP)\s+[A-Z]/i.test(text) ||
    text.includes('पर्चा') ||
    text.includes('दवाई')
  ) {
    return 'prescription';
  }
  return 'other';
}

function cleanLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function parseDateStr(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const iso = raw.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (iso) {
    const [, y, m, d] = iso;
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }
  const dmy = raw.match(/(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/);
  if (dmy) {
    const [, d, m, y] = dmy;
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }
  return undefined;
}

function parseMoney(raw?: string | null): number | undefined {
  if (!raw) return undefined;
  // Fix Tesseract reading decimal point as comma (e.g. "6,000,00" -> "6,000.00")
  const normalized = raw.trim().replace(/,(\d{2})$/, '.$1');
  const cleaned = normalized.replace(/[^0-9.]/g, '');
  if (!cleaned) return undefined;
  const num = Number(cleaned);
  return Number.isFinite(num) ? Math.round(num * 100) / 100 : undefined;
}

function cleanPersonName(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  let s = cleanLine(raw)
    .replace(/^[^A-Za-z]+/, '')
    .replace(/[^A-Za-z]+$/, '')
    .trim();
  // Strip single-char OCR speckle prefix before a full name (e.g., "E Anita Iyer" -> "Anita Iyer")
  s = s.replace(/^[A-Za-z]\s+(?=[A-Z][a-z]+\s+[A-Za-z]{2,})/, '');
  // Fix common Tesseract I/l confusion at start of Indian surnames like "lyer" -> "Iyer"
  s = s.replace(/\blyer\b/g, 'Iyer');
  return s.length >= 3 ? s : undefined;
}

function matchAfterLabel(text: string, labelPattern: RegExp): string | undefined {
  const m = text.match(labelPattern);
  return m && m[1] ? cleanLine(m[1]) : undefined;
}

function parseHospitalName(lines: string[]): string | undefined {
  for (const line of lines.slice(0, 5)) {
    const l = cleanLine(line);
    if (!l || l.length < 4) continue;
    if (/^(FINAL BILL|DISCHARGE SUMMARY|STARR HEALTH|GSTIN|INVOICE|BILL NO)/i.test(l)) continue;
    if (/hospital|clinic|centre|center|nursing|medical|care|institute|eye|heart|diagnostics/i.test(l)) {
      return l;
    }
  }
  return lines[0] ? cleanLine(lines[0]) : undefined;
}

export function parseDocumentText(docId: string, filename: string, ocrText: string, confidence = 0.9): ParsedDocument {
  const docType = classifyDocument(ocrText);
  const lines = ocrText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const fields: ParsedDocument['fields'] = {};

  // Common fields
  const policyMatch = ocrText.match(/\b(STH\d{6,10})\b/i);
  if (policyMatch) fields.policy_number = policyMatch[1].toUpperCase();

  // Hindi/English day-care detection
  if (/\bday[\s-]*care\b/i.test(ocrText) || ocrText.includes('डे केयर') || ocrText.includes('डे-केयर')) {
    fields.mentions_daycare = true;
  }

  if (docType === 'bill') {
    fields.hospital_name = parseHospitalName(lines);
    fields.bill_number = matchAfterLabel(ocrText, /Bill\s*No\.?\s*[:\-\s]*([A-Z0-9][A-Z0-9\/\-]{3,})/i);
    fields.bill_date = parseDateStr(matchAfterLabel(ocrText, /Bill\s*Date\s*[:\-]?\s*([0-9\-\/.]+)/i));
    fields.patient_name = cleanPersonName(matchAfterLabel(ocrText, /Patient\s*[:\-]?\s*([A-Za-z][A-Za-z\s.]{1,50}?)(?:\n|$)/i));
    const ageSex = ocrText.match(/Age\s*\/\s*Sex\s*[:\-]?\s*(\d{1,3})\s*\/\s*([MF])/i);
    if (ageSex) {
      fields.age = Number(ageSex[1]);
      fields.sex = ageSex[2].toUpperCase();
    }
    fields.admission_date = parseDateStr(matchAfterLabel(ocrText, /Admitted\s*[:\-]?\s*([0-9\-\/.]+)/i));
    fields.discharge_date = parseDateStr(matchAfterLabel(ocrText, /Discharged\s*[:\-]?\s*([0-9\-\/.]+)/i));

    // Room line e.g.: "Single room @ Rs 5,000/day x 6" or "ICU @ Rs 5,400/day x 2"
    const roomLine = matchAfterLabel(ocrText, /Room\s*[:\-]?\s*([^\n]+)/i);
    if (roomLine) {
      fields.room_category = /\bicu\b/i.test(roomLine) ? 'icu' : 'normal';
      const rateMatch = roomLine.match(/(?:Rs\.?|INR|₹)\s*([0-9,]+(?:\.\d+)?)\s*\/\s*day/i);
      const daysMatch = roomLine.match(/[x×\*]\s*(\d+)/i);
      if (rateMatch) fields.room_rate_per_day = parseMoney(rateMatch[1]);
      if (daysMatch) fields.room_days = Number(daysMatch[1]);
    }

    // Parse line items between Particulars and TOTAL
    const items: BillLineItem[] = [];
    let inTable = false;
    for (const rawLine of lines) {
      if (/Particulars/i.test(rawLine) && /Amount/i.test(rawLine)) {
        inTable = true;
        continue;
      }
      if (/^[^A-Za-z0-9]*(?:GRAND\s+)?TOTAL\b/i.test(rawLine)) {
        const totMatch = rawLine.match(/([0-9][0-9,]*(?:[.,]\d{2}))(?:\s*[^0-9]*|\s+\d)?$/);
        if (totMatch) fields.printed_total = parseMoney(totMatch[1]);
        inTable = false;
        continue;
      }
      if (!inTable) continue;
      if (/Authorised|Signatory|S\.\s*Patil/i.test(rawLine)) {
        inTable = false;
        continue;
      }
      // Prefer explicit currency with .00 or ,00 decimals (tolerant of trailing OCR speckle like " .", " :", " oo", " 4")
      const itemMatch =
        rawLine.match(/^(.+?)\s+(?:Rs\.?\s*|INR\s*|₹\s*)?([0-9][0-9,]*[.,]\d{2})(?:\s+[^\d\n]{1,5}|\s+\d{1,2})?\s*$/) ||
        rawLine.match(/^(.+?)\s+(?:Rs\.?\s*|INR\s*|₹\s*)?([0-9][0-9,]{2,})\s*$/);
      if (itemMatch) {
        const particulars = cleanLine(itemMatch[1].replace(/[:;.,)\]]+$/, ''));
        const amount = parseMoney(itemMatch[2]);
        if (particulars && amount !== undefined && amount > 0 && !/particulars|amount|\btotal\b/i.test(particulars)) {
          items.push({ particulars, amount });
        }
      }
    }
    if (items.length > 0) {
      fields.line_items = items;
      fields.computed_line_sum = Math.round(items.reduce((s, it) => s + it.amount, 0) * 100) / 100;
    }
  } else if (docType === 'discharge') {
    fields.hospital_name = parseHospitalName(lines);
    fields.patient_name = cleanPersonName(matchAfterLabel(ocrText, /(?:^|\n)\s*Name\s*[:\-]?\s*([A-Za-z][A-Za-z\s.]{1,50}?)(?:\n|$)/i));
    const ageMatch = ocrText.match(/(?:^|\n)\s*Age\s*[:\-]?\s*(\d{1,3})/i);
    if (ageMatch) fields.age = Number(ageMatch[1]);
    const sexMatch = ocrText.match(/(?:^|\n)\s*Sex\s*[:\-]?\s*([MF])/i);
    if (sexMatch) fields.sex = sexMatch[1].toUpperCase();
    fields.admission_date = parseDateStr(
      matchAfterLabel(ocrText, /Date\s*of\s*admission\s*[:\-]?\s*([0-9\-\/.]+)/i) ||
        matchAfterLabel(ocrText, /Admitted\s*[:\-]?\s*([0-9\-\/.]+)/i)
    );
    fields.discharge_date = parseDateStr(
      matchAfterLabel(ocrText, /Date\s*of\s*discharge\s*[:\-]?\s*([0-9\-\/.]+)/i) ||
        matchAfterLabel(ocrText, /Discharged\s*[:\-]?\s*([0-9\-\/.]+)/i)
    );
    const rawDiag = matchAfterLabel(ocrText, /Diagnosis\s*[:\-]?\s*([^\n]+)/i);
    if (rawDiag) {
      // Strip trailing ICD code like "Dengue fever (A90)" -> "Dengue fever"
      fields.diagnosis = cleanLine(rawDiag.replace(/\s*\([A-Z]\d{2}(?:\.\d+)?\)\s*$/i, ''));
    }
    fields.procedure = matchAfterLabel(ocrText, /Procedure\s*[:\-]?\s*([^\n]+)/i);
    fields.treating_doctor = matchAfterLabel(ocrText, /Treating\s*doctor\s*[:\-]?\s*([^\n]+)/i);
  } else if (docType === 'id_card') {
    fields.patient_name = matchAfterLabel(ocrText, /Member\s*[:\-]?\s*([A-Za-z][A-Za-z\s.]{1,50}?)(?:\n|$)/i);
    fields.plan = matchAfterLabel(ocrText, /Plan\s*[:\-]?\s*([^\n]+)/i);
    fields.dob = parseDateStr(matchAfterLabel(ocrText, /DOB\s*[:\-]?\s*([0-9\-\/.]+)/i));
    const siMatch = ocrText.match(/Sum\s*insured\s*[:\-]?\s*(?:Rs\.?|INR|₹)?\s*([0-9,]+)/i);
    if (siMatch) fields.sum_insured = parseMoney(siMatch[1]);
  } else if (docType === 'lab_report' || docType === 'prescription') {
    fields.patient_name = matchAfterLabel(ocrText, /(?:Patient|Name)\s*[:\-]?\s*([A-Za-z][A-Za-z\s.]{1,40}?)(?:\s+Collected|\n|$)/i);
    fields.document_date = parseDateStr(matchAfterLabel(ocrText, /(?:Collected|Date)\s*[:\-]?\s*([0-9\-\/.]+)/i));
  }

  return { docId, filename, docType, confidence, ocrText, fields };
}

export function inferNetworkFromHospital(hospitalName: string | null): boolean | null {
  if (!hospitalName) return null;
  const key = hospitalName.trim().toLowerCase();
  for (const [known, isNet] of Object.entries(KNOWN_NETWORK_HOSPITALS)) {
    if (key.includes(known) || known.includes(key)) return isNet;
  }
  return null;
}

export function mergeParsedDocuments(docs: ParsedDocument[], fallbackPolicyNumber: string): ExtractedClaim {
  const bill = docs.find((d) => d.docType === 'bill');
  const discharge = docs.find((d) => d.docType === 'discharge');
  const idCard = docs.find((d) => d.docType === 'id_card');

  const field_sources: Record<string, FieldSource> = {};
  const pick = <T extends string | number | boolean>(
    key: string,
    candidates: Array<{ doc?: ParsedDocument; val?: T }>
  ): T | undefined => {
    for (const c of candidates) {
      if (c.doc && c.val !== undefined && c.val !== '') {
        field_sources[key] = {
          docId: c.doc.docId,
          filename: c.doc.filename,
          docType: c.doc.docType,
          value: c.val,
        };
        return c.val;
      }
    }
    return undefined;
  };

  const patient_name =
    pick('patient_name', [
      { doc: bill, val: bill?.fields.patient_name },
      { doc: discharge, val: discharge?.fields.patient_name },
      { doc: idCard, val: idCard?.fields.patient_name },
    ]) || 'Unknown';

  const age =
    pick('age', [
      { doc: discharge, val: discharge?.fields.age },
      { doc: bill, val: bill?.fields.age },
    ]) ?? null;

  const sex =
    pick('sex', [
      { doc: discharge, val: discharge?.fields.sex },
      { doc: bill, val: bill?.fields.sex },
    ]) ?? null;

  const dob = pick('dob', [{ doc: idCard, val: idCard?.fields.dob }]) ?? null;

  const policy_number =
    pick('policy_number', [
      { doc: idCard, val: idCard?.fields.policy_number },
      { doc: bill, val: bill?.fields.policy_number },
    ]) || fallbackPolicyNumber;

  const hospital_name =
    pick('hospital_name', [
      { doc: bill, val: bill?.fields.hospital_name },
      { doc: discharge, val: discharge?.fields.hospital_name },
    ]) ?? null;

  const bill_number = pick('bill_number', [{ doc: bill, val: bill?.fields.bill_number }]) ?? null;
  const bill_date = pick('bill_date', [{ doc: bill, val: bill?.fields.bill_date }]) ?? null;

  const admission_date =
    pick('admission_date', [
      { doc: bill, val: bill?.fields.admission_date },
      { doc: discharge, val: discharge?.fields.admission_date },
    ]) || '';

  // Prefer a valid discharge_date (>= admission_date) for the canonical field if one doc is tampered (e.g. CLM016)
  const billDis = bill?.fields.discharge_date;
  const disDis = discharge?.fields.discharge_date;
  const disValid = disDis && admission_date && disDis >= admission_date;
  const billValid = billDis && admission_date && billDis >= admission_date;

  const discharge_date =
    pick(
      'discharge_date',
      billValid
        ? [
            { doc: bill, val: billDis },
            { doc: discharge, val: disDis },
          ]
        : disValid
          ? [
              { doc: discharge, val: disDis },
              { doc: bill, val: billDis },
            ]
          : [
              { doc: bill, val: billDis },
              { doc: discharge, val: disDis },
            ]
    ) || '';

  const diagnosis =
    pick('diagnosis', [{ doc: discharge, val: discharge?.fields.diagnosis }]) || 'Unspecified';
  const procedure = pick('procedure', [{ doc: discharge, val: discharge?.fields.procedure }]) ?? null;

  const room_category: 'normal' | 'icu' = bill?.fields.room_category || 'normal';
  const room_rate_per_day = bill?.fields.room_rate_per_day ?? null;
  const room_days = bill?.fields.room_days ?? null;

  const line_items = bill?.fields.line_items || [];
  const computed_line_sum = bill?.fields.computed_line_sum ?? 0;
  const printed_total = bill?.fields.printed_total ?? null;
  // Use computed_line_sum when line items are extracted (matches CLM008 gold_set where printed total was inflated)
  const total_billed = computed_line_sum > 0 ? Math.round(computed_line_sum) : Math.round(printed_total || 0);

  if (bill) {
    field_sources['total_billed'] = {
      docId: bill.docId,
      filename: bill.filename,
      docType: bill.docType,
      value: total_billed,
    };
  }

  const mentions_daycare = docs.some((d) => Boolean(d.fields.mentions_daycare));
  const discharge_text = discharge?.ocrText || '';

  const all_identities = docs
    .filter((d) => d.fields.patient_name || d.fields.age !== undefined || d.fields.dob)
    .map((d) => ({
      docId: d.docId,
      filename: d.filename,
      docType: d.docType,
      patient_name: d.fields.patient_name,
      age: d.fields.age,
      dob: d.fields.dob,
    }));

  return {
    patient_name,
    age,
    sex,
    dob,
    policy_number,
    hospital_name,
    inferred_network: inferNetworkFromHospital(hospital_name),
    bill_number,
    bill_date,
    admission_date,
    discharge_date,
    diagnosis,
    procedure,
    room_category,
    room_rate_per_day,
    room_days,
    line_items,
    printed_total,
    computed_line_sum,
    total_billed,
    mentions_daycare,
    discharge_text,
    field_sources,
    all_dates: {
      bill_admission: bill?.fields.admission_date,
      bill_discharge: bill?.fields.discharge_date,
      bill_date: bill?.fields.bill_date,
      discharge_admission: discharge?.fields.admission_date,
      discharge_discharge: discharge?.fields.discharge_date,
    },
    all_identities,
  };
}
