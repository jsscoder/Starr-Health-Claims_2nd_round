import { PLANS, normalizePlanCode } from './policyData.js';
import type { AdjudicationResult } from './rulesEngine.js';
import type { ExtractedClaim } from './ocrService.js';
import type { PolicyRecord } from './soapClient.js';

export interface ClauseCitation {
  clause: string;
  title: string;
  quote: string;
  application: string;
}

export interface ClauseReasoningOutput {
  summary: string;
  citations: ClauseCitation[];
  engine: string;
  costInr: number;
}

function buildDeterministicCitations(
  adjudication: AdjudicationResult,
  policy: PolicyRecord,
  extracted: ExtractedClaim
): ClauseCitation[] {
  const plan = PLANS[normalizePlanCode(policy.plan || policy.rawPlan)];
  const citations: ClauseCitation[] = [];

  for (const clauseId of adjudication.policy_clauses) {
    const def = plan.clauses[clauseId];
    if (!def) continue;
    let application = 'Applied during deterministic adjudication.';
    if (clauseId === '2.2') {
      application = `Classified as day-care under Policy Year 2027 rules (${adjudication.rule_version}); room-rent capping & proportionate deduction waived.`;
    } else if (clauseId === '3.1' || clauseId === '3.2') {
      application = `First policy start date ${policy.firstPolicyStartDate} vs admission ${extracted.admission_date} did not satisfy waiting period.`;
    } else if (clauseId === '4.1' || clauseId === '4.2') {
      application = `Room rent INR ${adjudication.breakdown.actual_room_rate_per_day}/day exceeded limit INR ${adjudication.breakdown.room_rent_limit_per_day}/day (ratio ${(adjudication.breakdown.proportionate_ratio * 100).toFixed(1)}%), deducting INR ${Math.round(adjudication.breakdown.room_and_proportionate_deduction).toLocaleString('en-IN')}.`;
    } else if (clauseId === '4.3') {
      application = `Cataract claim capped at INR ${adjudication.breakdown.cataract_sublimit_applied?.toLocaleString('en-IN')} per eye.`;
    } else if (clauseId === '5.1') {
      application = `Deducted INR ${Math.round(adjudication.breakdown.non_payable_deduction).toLocaleString('en-IN')} in non-payable items.`;
    } else if (clauseId === '6.1') {
      application = `Applied ${Math.round(adjudication.breakdown.age_copay_rate * 100)}% plan/age co-pay (age ${policy.age}, plan ${plan.name}).`;
    } else if (clauseId === '6.2') {
      application = `Applied 15% non-network hospital co-pay${adjudication.breakdown.copay_capped ? ' (total co-pay capped at 30%)' : ''}.`;
    } else if (clauseId === '7.4') {
      application = `Document inconsistency/fraud signal detected; routed to officer queue for review.`;
    }
    citations.push({
      clause: clauseId,
      title: def.title,
      quote: def.text,
      application,
    });
  }
  return citations;
}

/**
 * Generates an officer-readable clause explanation with verbatim policy citations.
 * Note: Numeric adjudication is NEVER performed by the LLM — the LLM only explains
 * the deterministic engine's output and cites the policy wording.
 */
export async function generateClauseReasoning(
  extracted: ExtractedClaim,
  policy: PolicyRecord,
  adjudication: AdjudicationResult
): Promise<ClauseReasoningOutput> {
  const citations = buildDeterministicCitations(adjudication, policy, extracted);
  const plan = PLANS[normalizePlanCode(policy.plan || policy.rawPlan)];

  const fallbackSummary =
    `Claim for ${extracted.patient_name} (${plan.name}, Sum Insured INR ${policy.sumInsured.toLocaleString('en-IN')}) ` +
    `admitted ${extracted.admission_date} (${adjudication.claim_type}, rules ${adjudication.rule_version}) ` +
    `for ${extracted.diagnosis}: Decision is ${adjudication.decision.toUpperCase()} for INR ${adjudication.payable_amount.toLocaleString('en-IN')} ` +
    `out of INR ${adjudication.total_billed.toLocaleString('en-IN')} billed. ${adjudication.reason}.`;

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || process.env.USE_LOCAL_OCR_ONLY === 'true') {
    return {
      summary: fallbackSummary,
      citations,
      engine: 'deterministic-grounded',
      costInr: 0,
    };
  }

  try {
    const model = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
    const prompt = `You are a Starr Health claims copilot assisting a claims officer.
Explain the deterministic adjudication below in 2-3 concise sentences, citing exact clause numbers.
Do NOT alter any numbers or decision.
Policy: ${plan.name} (UIN ${plan.uin}), Sum Insured INR ${policy.sumInsured}, Age ${policy.age}.
Claim: ${extracted.patient_name}, Diagnosis: ${extracted.diagnosis}, Admission: ${extracted.admission_date}, Discharge: ${extracted.discharge_date}, Claim Type: ${adjudication.claim_type}, Network: ${adjudication.network}.
Deterministic Result: Decision=${adjudication.decision}, Payable=INR ${adjudication.payable_amount}, Billed=INR ${adjudication.total_billed}, Reason=${adjudication.reason}.
Cited Clauses: ${JSON.stringify(citations)}`;

    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.1, maxOutputTokens: 250 },
        }),
      }
    );
    if (res.ok) {
      const data = (await res.json()) as any;
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (text) {
        return {
          summary: text,
          citations,
          engine: `gemini:${model}`,
          costInr: 0.03,
        };
      }
    }
  } catch {
    // fallback
  }

  return {
    summary: fallbackSummary,
    citations,
    engine: 'deterministic-grounded',
    costInr: 0,
  };
}

/**
 * Bonus: Officer chat grounded strictly on a single claim's documents, policy, and adjudication.
 */
export async function answerOfficerQuestion(params: {
  question: string;
  extracted: ExtractedClaim;
  policy: PolicyRecord | null;
  adjudication: AdjudicationResult | null;
  documents: Array<{ filename: string; doc_type: string; ocr_text: string }>;
}): Promise<{ answer: string; sources: string[]; engine: string }> {
  const { question, extracted, policy, adjudication, documents } = params;
  const apiKey = process.env.GEMINI_API_KEY?.trim();

  if (apiKey && process.env.USE_LOCAL_OCR_ONLY !== 'true') {
    try {
      const model = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
      const context = documents
        .map((d) => `[Document: ${d.filename} (${d.doc_type})]\n${d.ocr_text.slice(0, 1500)}`)
        .join('\n\n');
      const prompt = `Answer the claims officer's question strictly using ONLY the claim documents, policy details, and adjudication below. Cite the document filename or clause number for every fact. If the answer is not in the documents, say so.

Policy: ${JSON.stringify(policy)}
Adjudication: ${JSON.stringify(adjudication)}
Documents:
${context}

Officer Question: ${question}`;

      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.1, maxOutputTokens: 400 },
          }),
        }
      );
      if (res.ok) {
        const data = (await res.json()) as any;
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        if (text) {
          return {
            answer: text,
            sources: documents.map((d) => `${d.filename} (${d.doc_type})`),
            engine: `gemini:${model}`,
          };
        }
      }
    } catch {
      // fall through to grounded local Q&A
    }
  }

  // Deterministic grounded Q&A when running 100% offline/on-prem
  const q = question.toLowerCase();
  const sources: string[] = [];

  if (/room|rent|proportionate|deduct/i.test(q) && adjudication) {
    sources.push('rulesEngine (clauses 4.1, 4.2)');
    if (adjudication.claim_type === 'daycare') {
      return {
        answer: `This is a day-care claim under ${adjudication.rule_version} (clause 2.2), so room-rent capping (4.1) and proportionate deduction (4.2) do not apply.`,
        sources,
        engine: 'grounded-local',
      };
    }
    return {
      answer: `Room rent limit is INR ${adjudication.breakdown.room_rent_limit_per_day}/day vs billed INR ${adjudication.breakdown.actual_room_rate_per_day}/day. Proportionate ratio: ${(adjudication.breakdown.proportionate_ratio * 100).toFixed(1)}%. Total room + proportionate deduction: INR ${adjudication.breakdown.room_and_proportionate_deduction.toLocaleString('en-IN')}.`,
      sources,
      engine: 'grounded-local',
    };
  }

  if (/co-?pay|network/i.test(q) && adjudication) {
    sources.push('rulesEngine (clauses 6.1, 6.2)');
    return {
      answer: `Network status: ${adjudication.network === true ? 'Network' : adjudication.network === false ? 'Non-Network' : 'Unknown'}. Age/plan co-pay: ${Math.round(adjudication.breakdown.age_copay_rate * 100)}%, Non-network co-pay: ${Math.round(adjudication.breakdown.non_network_copay_rate * 100)}%, Effective co-pay: ${Math.round(adjudication.breakdown.effective_copay_rate * 100)}%${adjudication.breakdown.copay_capped ? ' (capped at 30%)' : ''} = INR ${Math.round(adjudication.breakdown.copay_deduction).toLocaleString('en-IN')}.`,
      sources,
      engine: 'grounded-local',
    };
  }

  if (/medicine|rx|prescri|drug|tablet|tab/i.test(q)) {
    const rx = documents.find((d) => d.doc_type === 'prescription');
    if (rx) {
      sources.push(`${rx.filename} (prescription)`);
      return {
        answer: `From ${rx.filename}:\n${rx.ocr_text.trim()}`,
        sources,
        engine: 'grounded-local',
      };
    }
  }

  if (/lab|haemoglobin|platelet|wbc|creatinine|blood/i.test(q)) {
    const lab = documents.find((d) => d.doc_type === 'lab_report');
    if (lab) {
      sources.push(`${lab.filename} (lab_report)`);
      return {
        answer: `From ${lab.filename}:\n${lab.ocr_text.trim()}`,
        sources,
        engine: 'grounded-local',
      };
    }
  }

  if (/bill|item|total|non-?payable/i.test(q) && adjudication) {
    const billDoc = documents.find((d) => d.doc_type === 'bill');
    if (billDoc) sources.push(`${billDoc.filename} (bill)`);
    const lines = adjudication.line_items
      .map((l) => `- ${l.particulars}: billed INR ${l.billed}, payable INR ${l.payable} (${l.reason})`)
      .join('\n');
    return {
      answer: `Bill breakdown (Total billed INR ${adjudication.total_billed}, Payable INR ${adjudication.payable_amount}):\n${lines}`,
      sources,
      engine: 'grounded-local',
    };
  }

  // Keyword search across document OCR text
  const terms = q.split(/\W+/).filter((w) => w.length > 3);
  const hits: string[] = [];
  for (const doc of documents) {
    const matchedLines = doc.ocr_text
      .split(/\r?\n/)
      .filter((line) => terms.some((t) => line.toLowerCase().includes(t)));
    if (matchedLines.length > 0) {
      sources.push(`${doc.filename} (${doc.doc_type})`);
      hits.push(`[${doc.filename}]: ${matchedLines.slice(0, 4).join(' | ')}`);
    }
  }

  if (hits.length > 0) {
    return {
      answer: hits.join('\n'),
      sources,
      engine: 'grounded-local',
    };
  }

  return {
    answer: `Summary for ${extracted.patient_name} (${extracted.diagnosis}, ${extracted.admission_date} to ${extracted.discharge_date}): Decision ${adjudication?.decision?.toUpperCase() || 'PENDING'}, Payable INR ${adjudication?.payable_amount?.toLocaleString('en-IN') ?? 0} of INR ${extracted.total_billed.toLocaleString('en-IN')}. ${adjudication?.reason || ''}`,
    sources: documents.map((d) => `${d.filename} (${d.doc_type})`),
    engine: 'grounded-local',
  };
}
