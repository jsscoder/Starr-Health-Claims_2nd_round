import crypto from 'node:crypto';
import { db } from './db.js';
import { normalizePlanCode, type PlanCode } from './policyData.js';

export interface PolicyRecord {
  policyNumber: string;
  plan: PlanCode;
  rawPlan: string;
  memberName: string;
  age: number;
  gender: string;
  dateOfBirth: string;
  sumInsured: number;
  firstPolicyStartDate: string;
}

export interface SoapSubmitResult {
  referenceNumber: string;
  status: string;
  requestId: string;
}

export interface SoapStatusResult {
  status: string;
  referenceNumber: string;
  payableAmount: number;
}

const SOAP_NS = 'http://starrhealth.example/core/v1';

export class SoapCoreAdapter {
  private endpoint: string;
  private username: string;
  private password: string;
  private sessionToken: string | null = null;
  private sessionExpiresAt = 0;
  private sessionCalls = 0;
  private loginPromise: Promise<string> | null = null;

  constructor(opts?: { endpoint?: string; username?: string; password?: string }) {
    this.endpoint = opts?.endpoint || process.env.SOAP_ENDPOINT || 'https://d1zpa9eaxy19y4.cloudfront.net/core';
    this.username = opts?.username || process.env.SOAP_USERNAME || 'sandbox';
    this.password = opts?.password || process.env.SOAP_PASSWORD || 'starr-sandbox';
  }

  private escapeXml(v: string | number): string {
    return String(v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  private extractTag(xml: string, tag: string): string | null {
    const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tag}[^>]*>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${tag}>`, 'i');
    const m = xml.match(re);
    return m ? m[1].trim() : null;
  }

  private parseFault(xml: string): { code: string; message: string } | null {
    if (!/<(?:[a-zA-Z0-9_-]+:)?Fault[\s>]/i.test(xml)) return null;
    const faultstring = this.extractTag(xml, 'faultstring') || this.extractTag(xml, 'Reason') || 'SOAP_FAULT';
    const faultcode = this.extractTag(xml, 'faultcode') || 'Server';
    return { code: faultcode, message: faultstring };
  }

  private async postSoap(action: string, innerBody: string): Promise<string> {
    const envelope = `<?xml version="1.0" encoding="utf-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:v1="${SOAP_NS}">
  <soapenv:Header/>
  <soapenv:Body>
    ${innerBody}
  </soapenv:Body>
</soapenv:Envelope>`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/xml; charset=utf-8',
          SOAPAction: action,
        },
        body: envelope,
        signal: controller.signal,
      });
      const text = await res.text();
      return text;
    } finally {
      clearTimeout(timeout);
    }
  }

  async login(force = false): Promise<string> {
    const now = Date.now();
    // Refresh proactively before 5-min expiry or 25-call limit
    if (!force && this.sessionToken && now < this.sessionExpiresAt - 15000 && this.sessionCalls < 22) {
      return this.sessionToken;
    }
    if (this.loginPromise && !force) {
      return this.loginPromise;
    }
    this.loginPromise = (async () => {
      let lastErr: unknown;
      for (let attempt = 1; attempt <= 4; attempt++) {
        try {
          const xml = await this.postSoap(
            'Login',
            `<v1:Login><v1:Username>${this.escapeXml(this.username)}</v1:Username><v1:Password>${this.escapeXml(this.password)}</v1:Password></v1:Login>`
          );
          const fault = this.parseFault(xml);
          if (fault) {
            if (fault.message.includes('SYSTEM_BUSY') && attempt < 4) {
              await this.sleep(400 * Math.pow(2, attempt));
              continue;
            }
            throw new Error(`SOAP Login failed: ${fault.message}`);
          }
          const token = this.extractTag(xml, 'SessionToken');
          const expires = Number(this.extractTag(xml, 'ExpiresInSeconds') || '300');
          if (!token) throw new Error('SOAP Login response missing SessionToken');
          this.sessionToken = token;
          this.sessionExpiresAt = Date.now() + expires * 1000;
          this.sessionCalls = 0;
          return token;
        } catch (err) {
          lastErr = err;
          if (attempt < 4) await this.sleep(400 * Math.pow(2, attempt));
        }
      }
      throw lastErr;
    })();
    try {
      return await this.loginPromise;
    } finally {
      this.loginPromise = null;
    }
  }

  private async callWithSession(action: string, buildBody: (token: string) => string): Promise<string> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        const token = await this.login(attempt > 1 && this.sessionToken === null);
        this.sessionCalls++;
        const xml = await this.postSoap(action, buildBody(token));
        const fault = this.parseFault(xml);
        if (fault) {
          if (fault.message.includes('SESSION_EXPIRED')) {
            this.sessionToken = null;
            await this.login(true);
            continue;
          }
          if (fault.message.includes('SYSTEM_BUSY')) {
            await this.sleep(500 * Math.pow(2, attempt - 1));
            continue;
          }
          throw new Error(`SOAP ${action} fault: ${fault.message}`);
        }
        return xml;
      } catch (err: any) {
        lastErr = err;
        const msg = String(err?.message || '');
        if (msg.includes('POLICY_NOT_FOUND') || msg.includes('INVALID_REQUEST')) {
          throw err;
        }
        if (attempt < 5) {
          await this.sleep(500 * Math.pow(2, attempt - 1));
        }
      }
    }
    throw lastErr;
  }

  async getPolicy(policyNumber: string, bypassCache = false): Promise<PolicyRecord> {
    if (!bypassCache) {
      const cached = db
        .prepare('SELECT policy_json FROM policy_cache WHERE policy_number = ?')
        .get(policyNumber) as { policy_json: string } | undefined;
      if (cached) {
        return JSON.parse(cached.policy_json) as PolicyRecord;
      }
    }

    const xml = await this.callWithSession(
      'GetPolicy',
      (token) =>
        `<v1:GetPolicy><v1:SessionToken>${this.escapeXml(token)}</v1:SessionToken><v1:PolicyNumber>${this.escapeXml(policyNumber)}</v1:PolicyNumber></v1:GetPolicy>`
    );

    const rawPlan = this.extractTag(xml, 'Plan') || 'SMART';
    const record: PolicyRecord = {
      policyNumber: this.extractTag(xml, 'PolicyNumber') || policyNumber,
      plan: normalizePlanCode(rawPlan),
      rawPlan,
      memberName: this.extractTag(xml, 'MemberName') || '',
      age: Number(this.extractTag(xml, 'Age') || '0'),
      gender: this.extractTag(xml, 'Gender') || '',
      dateOfBirth: this.extractTag(xml, 'DateOfBirth') || '',
      sumInsured: Number(this.extractTag(xml, 'SumInsured') || '500000'),
      firstPolicyStartDate: this.extractTag(xml, 'FirstPolicyStartDate') || '2023-01-01',
    };

    db.prepare(
      `INSERT INTO policy_cache (policy_number, policy_json, fetched_at)
       VALUES (?, ?, ?)
       ON CONFLICT(policy_number) DO UPDATE SET policy_json = excluded.policy_json, fetched_at = excluded.fetched_at`
    ).run(policyNumber, JSON.stringify(record), new Date().toISOString());

    return record;
  }

  buildIdempotentRequestId(claimId: string, decision: string, payableAmount: number, revision = 1): string {
    const hash = crypto
      .createHash('sha256')
      .update(`${claimId}|${decision.toUpperCase()}|${payableAmount}|${revision}`)
      .digest('hex')
      .slice(0, 16);
    return `REQ-${claimId}-${hash}`;
  }

  async submitClaimDecision(params: {
    claimId: string;
    decision: 'approve' | 'partial' | 'reject' | 'query';
    payableAmount: number;
    remarks: string;
    requestId?: string;
  }): Promise<SoapSubmitResult> {
    const requestId =
      params.requestId || this.buildIdempotentRequestId(params.claimId, params.decision, params.payableAmount);
    const soapDecision = params.decision.toUpperCase();

    const xml = await this.callWithSession(
      'SubmitClaimDecision',
      (token) => `<v1:SubmitClaimDecision>
        <v1:SessionToken>${this.escapeXml(token)}</v1:SessionToken>
        <v1:ClaimId>${this.escapeXml(params.claimId)}</v1:ClaimId>
        <v1:Decision>${this.escapeXml(soapDecision)}</v1:Decision>
        <v1:PayableAmount>${Math.round(params.payableAmount)}</v1:PayableAmount>
        <v1:Remarks>${this.escapeXml(params.remarks.slice(0, 500))}</v1:Remarks>
        <v1:RequestId>${this.escapeXml(requestId)}</v1:RequestId>
      </v1:SubmitClaimDecision>`
    );

    return {
      referenceNumber: this.extractTag(xml, 'ReferenceNumber') || '',
      status: this.extractTag(xml, 'Status') || 'SUBMITTED',
      requestId,
    };
  }

  async getClaimStatus(claimId: string): Promise<SoapStatusResult> {
    const xml = await this.callWithSession(
      'GetClaimStatus',
      (token) =>
        `<v1:GetClaimStatus><v1:SessionToken>${this.escapeXml(token)}</v1:SessionToken><v1:ClaimId>${this.escapeXml(claimId)}</v1:ClaimId></v1:GetClaimStatus>`
    );

    return {
      status: this.extractTag(xml, 'Status') || 'UNKNOWN',
      referenceNumber: this.extractTag(xml, 'ReferenceNumber') || '',
      payableAmount: Number(this.extractTag(xml, 'PayableAmount') || '0'),
    };
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }
}

export const soapClient = new SoapCoreAdapter();
