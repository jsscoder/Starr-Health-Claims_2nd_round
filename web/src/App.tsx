import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  FileText,
  MessageSquare,
  RefreshCw,
  Send,
  ShieldAlert,
  Upload,
} from 'lucide-react';

interface ClaimSummary {
  id: string;
  claim_id: string;
  policy_number: string;
  status: string;
  progress_step: string;
  progress_pct: number;
  claim_type: 'inpatient' | 'daycare';
  rule_version: string;
  network: boolean | null;
  network_source: string;
  patient_name: string | null;
  diagnosis: string | null;
  admission_date: string | null;
  discharge_date: string | null;
  total_billed: number | null;
  decision: string | null;
  payable_amount: number | null;
  is_overridden: boolean;
  fraud_flags: string[];
  soap_reference: string | null;
  soap_status: string | null;
  total_ms: number | null;
  cost_inr: number;
}

interface Metrics {
  total_claims: number;
  ready_count: number;
  processing_count: number;
  avg_processing_ms: number;
  override_rate_pct: number;
  fraud_flagged_count: number;
  daycare_count: number;
  total_payable_inr: number;
}

const fmtInr = (n?: number | null) =>
  n === null || n === undefined ? '—' : `₹${Math.round(n).toLocaleString('en-IN')}`;

export default function App() {
  const [claims, setClaims] = useState<ClaimSummary[]>([]);
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<any | null>(null);
  const [activeDocId, setActiveDocId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'adjudication' | 'audit' | 'chat'>('adjudication');
  const [showUpload, setShowUpload] = useState(false);
  const [loadingSample, setLoadingSample] = useState(false);

  // Upload form
  const [upClaimId, setUpClaimId] = useState('CLM-NEW-01');
  const [upPolicy, setUpPolicy] = useState('STH2400074');
  const [upNetwork, setUpNetwork] = useState<'unknown' | 'true' | 'false'>('unknown');
  const [upFiles, setUpFiles] = useState<FileList | null>(null);

  // Override form
  const [ovDecision, setOvDecision] = useState('partial');
  const [ovPayable, setOvPayable] = useState('');
  const [ovReason, setOvReason] = useState('');
  const [busyAction, setBusyAction] = useState(false);
  const [actionMsg, setActionMsg] = useState<string | null>(null);

  // Officer chat
  const [chatInput, setChatInput] = useState('');
  const [chatHistory, setChatHistory] = useState<Array<{ role: 'user' | 'bot'; text: string; sources?: string[] }>>([]);

  const fetchQueue = async () => {
    const res = await fetch('/api/claims');
    if (res.ok) {
      const data = await res.json();
      setClaims(data.claims || []);
      setMetrics(data.metrics || null);
    }
  };

  const fetchDetail = async (id: string) => {
    const res = await fetch(`/api/claims/${id}`);
    if (res.ok) {
      const data = await res.json();
      setDetail(data);
      if (data.documents?.length && !activeDocId) {
        setActiveDocId(data.documents[0].id);
      }
      setOvDecision(data.decision || 'partial');
      setOvPayable(String(data.payable_amount ?? 0));
    }
  };

  useEffect(() => {
    fetchQueue();
    const t = setInterval(fetchQueue, 4000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      setActiveDocId(null);
      setChatHistory([]);
      return;
    }
    fetchDetail(selectedId);
    const t = setInterval(() => fetchDetail(selectedId), 3000);
    return () => clearInterval(t);
  }, [selectedId]);

  const handleLoadSample = async () => {
    setLoadingSample(true);
    try {
      await fetch('/api/claims/load-sample', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count: 5 }),
      });
      await fetchQueue();
    } finally {
      setLoadingSample(false);
    }
  };

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!upFiles || upFiles.length === 0) return;
    const fd = new FormData();
    fd.append('claim_id', upClaimId);
    fd.append('policy_number', upPolicy);
    if (upNetwork !== 'unknown') fd.append('network', upNetwork);
    Array.from(upFiles).forEach((f) => fd.append('files', f));
    await fetch('/api/claims/upload', { method: 'POST', body: fd });
    setShowUpload(false);
    await fetchQueue();
  };

  const handleSetNetwork = async (val: boolean | null) => {
    if (!selectedId) return;
    setBusyAction(true);
    try {
      await fetch(`/api/claims/${selectedId}/network`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ network: val, officer: 'priya.sharma@starrhealth.in' }),
      });
      await fetchDetail(selectedId);
      setActionMsg('Network status updated & claim re-adjudicated.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleConfirmOrOverride = async (isOverride: boolean) => {
    if (!selectedId || !detail) return;
    setBusyAction(true);
    setActionMsg(null);
    try {
      const res = await fetch(`/api/claims/${selectedId}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          decision: isOverride ? ovDecision : detail.decision,
          payable_amount: isOverride ? Number(ovPayable) : detail.payable_amount,
          reason: isOverride ? ovReason : 'Officer confirmed copilot adjudication',
          officer: 'priya.sharma@starrhealth.in',
          is_override: isOverride,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed');
      setActionMsg(isOverride ? 'Override logged to audit trail.' : 'Decision confirmed.');
      setOvReason('');
      await fetchDetail(selectedId);
      await fetchQueue();
    } catch (err: any) {
      setActionMsg(`Error: ${err.message}`);
    } finally {
      setBusyAction(false);
    }
  };

  const handleSoapPush = async () => {
    if (!selectedId) return;
    setBusyAction(true);
    setActionMsg(null);
    try {
      const res = await fetch(`/api/claims/${selectedId}/push-soap`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ officer: 'priya.sharma@starrhealth.in' }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'SOAP push failed');
      setActionMsg(`Pushed to Starr Core SOAP: Ref ${data.referenceNumber} (${data.status})`);
      await fetchDetail(selectedId);
    } catch (err: any) {
      setActionMsg(`SOAP Error: ${err.message}`);
    } finally {
      setBusyAction(false);
    }
  };

  const handleSoapReconcile = async () => {
    if (!selectedId) return;
    setBusyAction(true);
    try {
      const res = await fetch(`/api/claims/${selectedId}/reconcile-soap`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Reconcile failed');
      setActionMsg(`Reconciled SOAP status: ${data.status} (Payable ₹${data.payableAmount})`);
      await fetchDetail(selectedId);
    } catch (err: any) {
      setActionMsg(`Reconcile Error: ${err.message}`);
    } finally {
      setBusyAction(false);
    }
  };

  const handleSendChat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedId || !chatInput.trim()) return;
    const q = chatInput.trim();
    setChatInput('');
    setChatHistory((h) => [...h, { role: 'user', text: q }]);
    const res = await fetch(`/api/claims/${selectedId}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: q }),
    });
    if (res.ok) {
      const data = await res.json();
      setChatHistory((h) => [...h, { role: 'bot', text: data.answer, sources: data.sources }]);
    }
  };

  const activeDoc = detail?.documents?.find((d: any) => d.id === activeDocId) || detail?.documents?.[0];

  return (
    <div>
      <header className="topbar">
        <div>
          <h1>
            <ShieldAlert size={20} color="#60a5fa" />
            Starr Health — Claims Copilot Workbench
          </h1>
          <div className="topbar-sub">
            Date-Versioned Rules Engine (v1_2026 / v2_2027 Cutoff 1 Jan 2027) • India Data Residency • SOAP Core Adapter
          </div>
        </div>
        <div className="topbar-actions">
          {selectedId && (
            <button className="btn" onClick={() => setSelectedId(null)}>
              <ArrowLeft size={14} /> Back to Queue
            </button>
          )}
          <button className="btn" onClick={() => setShowUpload((v) => !v)}>
            <Upload size={14} /> Upload Claim
          </button>
          <button className="btn btn-primary" onClick={handleLoadSample} disabled={loadingSample}>
            <RefreshCw size={14} /> {loadingSample ? 'Queueing...' : 'Load 5 Sample Claims'}
          </button>
        </div>
      </header>

      <main className="container">
        {showUpload && (
          <div className="card">
            <h2>Upload New Claim Documents (PDF / JPG / PNG)</h2>
            <form onSubmit={handleUpload} style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
              <input className="input" value={upClaimId} onChange={(e) => setUpClaimId(e.target.value)} placeholder="Claim ID" required />
              <input className="input" value={upPolicy} onChange={(e) => setUpPolicy(e.target.value)} placeholder="Policy Number" required />
              <select className="input" value={upNetwork} onChange={(e) => setUpNetwork(e.target.value as any)}>
                <option value="unknown">Hospital Network: Auto / Unknown</option>
                <option value="true">Network Hospital</option>
                <option value="false">Non-Network Hospital (15% co-pay 2027+)</option>
              </select>
              <input type="file" multiple accept=".pdf,.jpg,.jpeg,.png" onChange={(e) => setUpFiles(e.target.files)} required />
              <button className="btn btn-primary" type="submit">Queue Claim</button>
            </form>
          </div>
        )}

        {!selectedId ? (
          <>
            {metrics && (
              <div className="metrics-grid">
                <div className="metric-card">
                  <div className="metric-label">Queue Depth</div>
                  <div className="metric-value">{metrics.total_claims}</div>
                </div>
                <div className="metric-card">
                  <div className="metric-label">Avg Turnaround</div>
                  <div className="metric-value">{(metrics.avg_processing_ms / 1000).toFixed(1)}s</div>
                </div>
                <div className="metric-card">
                  <div className="metric-label">Day-Care Claims</div>
                  <div className="metric-value">{metrics.daycare_count}</div>
                </div>
                <div className="metric-card">
                  <div className="metric-label">Fraud Flagged</div>
                  <div className="metric-value" style={{ color: '#b91c1c' }}>{metrics.fraud_flagged_count}</div>
                </div>
                <div className="metric-card">
                  <div className="metric-label">Override Rate</div>
                  <div className="metric-value">{metrics.override_rate_pct}%</div>
                </div>
                <div className="metric-card">
                  <div className="metric-label">Total Payable</div>
                  <div className="metric-value">{fmtInr(metrics.total_payable_inr)}</div>
                </div>
              </div>
            )}

            <div className="card">
              <h2>Claims Adjudication Queue</h2>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Claim ID</th>
                      <th>Patient</th>
                      <th>Diagnosis</th>
                      <th>Admission</th>
                      <th>Claim Type</th>
                      <th>Network</th>
                      <th>Billed</th>
                      <th>Payable</th>
                      <th>Decision</th>
                      <th>Fraud Flags</th>
                      <th>Core SOAP</th>
                    </tr>
                  </thead>
                  <tbody>
                    {claims.length === 0 && (
                      <tr>
                        <td colSpan={11} style={{ textAlign: 'center', color: 'var(--muted)', padding: 28 }}>
                          No claims in queue yet. Click <strong>Load 5 Sample Claims</strong> or <strong>Upload Claim</strong> to begin.
                        </td>
                      </tr>
                    )}
                    {claims.map((c) => (
                      <tr key={c.id} className="clickable" onClick={() => setSelectedId(c.id)}>
                        <td>
                          <strong>{c.claim_id}</strong>
                          <div style={{ fontSize: 11, color: 'var(--muted)' }}>{c.policy_number} • {c.rule_version}</div>
                        </td>
                        <td>{c.patient_name || 'Processing...'}</td>
                        <td>{c.diagnosis || '—'}</td>
                        <td>{c.admission_date || '—'}</td>
                        <td>
                          <span className={`badge badge-${c.claim_type}`}>{c.claim_type}</span>
                        </td>
                        <td>
                          {c.network === true ? (
                            <span className="badge badge-net">Network</span>
                          ) : c.network === false ? (
                            <span className="badge badge-nonnet">Non-Network</span>
                          ) : (
                            <span className="badge badge-inpatient">Unknown</span>
                          )}
                        </td>
                        <td>{fmtInr(c.total_billed)}</td>
                        <td><strong>{fmtInr(c.payable_amount)}</strong></td>
                        <td>
                          {c.status !== 'ready' ? (
                            <span className="badge badge-inpatient">{c.progress_step} ({c.progress_pct}%)</span>
                          ) : (
                            <span className={`badge badge-${c.decision}`}>{c.decision}{c.is_overridden ? ' *' : ''}</span>
                          )}
                        </td>
                        <td>
                          {c.fraud_flags.length > 0 ? (
                            c.fraud_flags.map((f) => (
                              <span key={f} className="badge badge-fraud" style={{ marginRight: 4 }}>{f}</span>
                            ))
                          ) : (
                            <span style={{ color: 'var(--muted)' }}>Clean</span>
                          )}
                        </td>
                        <td>{c.soap_reference ? `${c.soap_reference} (${c.soap_status})` : 'Pending'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        ) : !detail ? (
          <div className="card">Loading claim details...</div>
        ) : (
          <div className="split-layout">
            {/* LEFT COLUMN: Extracted fields, adjudication, controls */}
            <div>
              <div className="card">
                <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
                  <div>
                    <h2 style={{ marginBottom: 4 }}>
                      {detail.claim_id} — {detail.extracted?.patient_name || 'Processing...'}
                    </h2>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                      <span className={`badge badge-${detail.claim_type}`}>Claim Type: {detail.claim_type}</span>
                      <span className="badge badge-inpatient">Rules: {detail.rule_version}</span>
                      {detail.decision && <span className={`badge badge-${detail.decision}`}>{detail.decision}</span>}
                      {detail.policy && (
                        <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                          {detail.policy.plan} • SI {fmtInr(detail.policy.sumInsured)} • Age {detail.policy.age}
                        </span>
                      )}
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ fontSize: 12, color: 'var(--muted)' }}>Payable Amount</div>
                    <div style={{ fontSize: 24, fontWeight: 700, color: 'var(--approve)' }}>{fmtInr(detail.payable_amount)}</div>
                    <div style={{ fontSize: 12, color: 'var(--muted)' }}>of {fmtInr(detail.extracted?.total_billed)} billed</div>
                  </div>
                </div>

                {/* M7 Network Status Control */}
                <div style={{ marginTop: 14, padding: 10, background: '#f8fafc', borderRadius: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                  <div>
                    <strong>Hospital Network Status (M7):</strong>{' '}
                    {detail.network === true ? (
                      <span className="badge badge-net">Network Hospital</span>
                    ) : detail.network === false ? (
                      <span className="badge badge-nonnet">Non-Network (15% co-pay for 2027+)</span>
                    ) : (
                      <span className="badge badge-inpatient">Unknown — Officer please confirm</span>
                    )}
                    <span style={{ fontSize: 11, color: 'var(--muted)', marginLeft: 8 }}>
                      (source: {detail.network_source})
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button className="btn" disabled={busyAction} onClick={() => handleSetNetwork(true)}>Set Network</button>
                    <button className="btn" disabled={busyAction} onClick={() => handleSetNetwork(false)}>Set Non-Network</button>
                  </div>
                </div>

                {detail.fraud_details?.length > 0 && (
                  <div style={{ marginTop: 12, padding: 12, background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 8 }}>
                    <div style={{ fontWeight: 700, color: '#991b1b', display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
                      <AlertTriangle size={15} /> Fraud & Quality Signals Detected
                    </div>
                    {detail.fraud_details.map((fd: any, i: number) => (
                      <div key={i} style={{ fontSize: 13, marginBottom: 4 }}>
                        <span className="badge badge-fraud" style={{ marginRight: 6 }}>{fd.flag}</span>
                        {fd.message}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Extracted Fields with Source Page Links */}
              {detail.extracted && (
                <div className="card">
                  <h3>Extracted Fields (click any field to jump to source page)</h3>
                  <div className="field-grid">
                    {[
                      ['patient_name', 'Patient Name', detail.extracted.patient_name],
                      ['admission_date', 'Admission Date', detail.extracted.admission_date],
                      ['discharge_date', 'Discharge Date', detail.extracted.discharge_date],
                      ['diagnosis', 'Diagnosis', detail.extracted.diagnosis],
                      ['hospital_name', 'Hospital', detail.extracted.hospital_name || '—'],
                      ['bill_number', 'Bill No', detail.extracted.bill_number || '—'],
                      ['total_billed', 'Total Billed', fmtInr(detail.extracted.total_billed)],
                    ].map(([key, label, val]) => {
                      const src = detail.extracted.field_sources?.[key as string];
                      return (
                        <div
                          key={key as string}
                          className="field-tile"
                          onClick={() => src?.docId && setActiveDocId(src.docId)}
                        >
                          <div className="field-label">
                            <span>{label}</span>
                            {src && <span className="source-link">{src.docType} ↗</span>}
                          </div>
                          <div className="field-val">{String(val)}</div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Tabs: Adjudication | Audit Trail | Grounded Chat */}
              <div className="card">
                <div className="tabs">
                  <button className={`tab ${activeTab === 'adjudication' ? 'active' : ''}`} onClick={() => setActiveTab('adjudication')}>
                    Adjudication & Citations
                  </button>
                  <button className={`tab ${activeTab === 'audit' ? 'active' : ''}`} onClick={() => setActiveTab('audit')}>
                    Audit Trail ({detail.audit_log?.length || 0})
                  </button>
                  <button className={`tab ${activeTab === 'chat' ? 'active' : ''}`} onClick={() => setActiveTab('chat')}>
                    <MessageSquare size={13} /> Officer Chat
                  </button>
                </div>

                {activeTab === 'adjudication' && detail.adjudication && (
                  <>
                    <div style={{ padding: 12, background: '#f8fafc', borderRadius: 8, marginBottom: 12 }}>
                      <div style={{ fontWeight: 600, marginBottom: 4 }}>Decision Reason</div>
                      <div>{detail.adjudication.reason}</div>
                      {detail.llm_explanation?.summary && (
                        <div style={{ marginTop: 8, fontSize: 13, color: '#334155' }}>
                          {detail.llm_explanation.summary}
                        </div>
                      )}
                    </div>

                    <div className="table-wrap" style={{ marginBottom: 14 }}>
                      <table>
                        <thead>
                          <tr>
                            <th>Line Item</th>
                            <th>Billed</th>
                            <th>Deducted</th>
                            <th>Payable</th>
                            <th>Clause & Reason</th>
                          </tr>
                        </thead>
                        <tbody>
                          {detail.adjudication.line_items.map((li: any, idx: number) => (
                            <tr key={idx}>
                              <td>{li.particulars}</td>
                              <td>{fmtInr(li.billed)}</td>
                              <td style={{ color: li.deducted > 0 ? '#b91c1c' : 'var(--muted)' }}>{fmtInr(li.deducted)}</td>
                              <td><strong>{fmtInr(li.payable)}</strong></td>
                              <td><span className="badge badge-inpatient">{li.clause}</span> {li.reason}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>

                    {detail.llm_explanation?.citations?.length > 0 && (
                      <div style={{ marginBottom: 16 }}>
                        <div style={{ fontWeight: 600, marginBottom: 6 }}>Policy Clause Citations</div>
                        {detail.llm_explanation.citations.map((c: any) => (
                          <div key={c.clause} style={{ fontSize: 12, padding: 8, borderLeft: '3px solid var(--primary)', background: '#f8fafc', marginBottom: 6 }}>
                            <strong>Clause {c.clause} — {c.title}:</strong> "{c.quote}"
                            <div style={{ color: 'var(--primary)', marginTop: 3 }}>{c.application}</div>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Officer Action & SOAP Core Controls */}
                    <div style={{ borderTop: '1px solid var(--border)', paddingTop: 14 }}>
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
                        <button className="btn btn-success" disabled={busyAction} onClick={() => handleConfirmOrOverride(false)}>
                          <CheckCircle2 size={14} /> Confirm Decision
                        </button>
                        <button className="btn btn-primary" disabled={busyAction} onClick={handleSoapPush}>
                          Push to SOAP Core
                        </button>
                        <button className="btn" disabled={busyAction} onClick={handleSoapReconcile}>
                          Reconcile SOAP Status
                        </button>
                      </div>

                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                        <select className="input" value={ovDecision} onChange={(e) => setOvDecision(e.target.value)}>
                          <option value="approve">approve</option>
                          <option value="partial">partial</option>
                          <option value="reject">reject</option>
                          <option value="query">query</option>
                        </select>
                        <input className="input" type="number" value={ovPayable} onChange={(e) => setOvPayable(e.target.value)} placeholder="Override Payable" style={{ width: 130 }} />
                        <input className="input" value={ovReason} onChange={(e) => setOvReason(e.target.value)} placeholder="Mandatory override reason..." style={{ flex: 1, minWidth: 200 }} />
                        <button className="btn btn-danger" disabled={busyAction} onClick={() => handleConfirmOrOverride(true)}>
                          Override
                        </button>
                      </div>

                      {actionMsg && (
                        <div style={{ marginTop: 10, fontSize: 13, fontWeight: 600, color: 'var(--primary)' }}>
                          {actionMsg}
                        </div>
                      )}
                    </div>
                  </>
                )}

                {activeTab === 'audit' && (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Timestamp</th>
                          <th>Actor</th>
                          <th>Action</th>
                          <th>Details</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(detail.audit_log || []).map((a: any) => (
                          <tr key={a.id}>
                            <td style={{ whiteSpace: 'nowrap', fontSize: 12 }}>{new Date(a.created_at).toLocaleString()}</td>
                            <td>{a.actor}</td>
                            <td><strong>{a.action}</strong></td>
                            <td style={{ fontSize: 12, color: 'var(--muted)' }}>{JSON.stringify(a.details)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {activeTab === 'chat' && (
                  <div className="chat-box">
                    <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                      Ask questions grounded strictly in this claim's documents and policy rules (e.g., "Why was room rent deducted?", "What medicines were prescribed?", "Show lab results").
                    </div>
                    {chatHistory.map((m, i) => (
                      <div key={i} className={`chat-msg ${m.role === 'user' ? 'chat-user' : 'chat-bot'}`}>
                        {m.text}
                        {m.sources && m.sources.length > 0 && (
                          <div style={{ fontSize: 11, color: 'var(--primary)', marginTop: 6 }}>
                            Sources: {m.sources.join(', ')}
                          </div>
                        )}
                      </div>
                    ))}
                    <form onSubmit={handleSendChat} style={{ display: 'flex', gap: 8 }}>
                      <input
                        className="input"
                        style={{ flex: 1 }}
                        value={chatInput}
                        onChange={(e) => setChatInput(e.target.value)}
                        placeholder="Ask about this claim..."
                      />
                      <button className="btn btn-primary" type="submit"><Send size={14} /> Ask</button>
                    </form>
                  </div>
                )}
              </div>
            </div>

            {/* RIGHT COLUMN: Split-pane Source Document Viewer */}
            <div className="card doc-viewer">
              <h3 style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <FileText size={15} /> Source Document Viewer ({detail.documents?.length || 0} pages)
              </h3>
              <div className="doc-tabs">
                {(detail.documents || []).map((d: any) => (
                  <button
                    key={d.id}
                    className={`doc-tab ${activeDoc?.id === d.id ? 'active' : ''}`}
                    onClick={() => setActiveDocId(d.id)}
                  >
                    {d.doc_type} ({d.filename}){d.is_duplicate_page ? ' [DUP]' : ''}
                  </button>
                ))}
              </div>
              {activeDoc ? (
                <>
                  <div className="doc-img-box">
                    <img src={activeDoc.image_url} alt={activeDoc.filename} />
                  </div>
                  <details style={{ marginTop: 10 }}>
                    <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--muted)' }}>
                      View OCR Text (confidence {(activeDoc.confidence * 100).toFixed(0)}%)
                    </summary>
                    <pre style={{ fontSize: 11, background: '#f8fafc', padding: 10, borderRadius: 6, overflowX: 'auto', maxHeight: 220 }}>
                      {activeDoc.ocr_text}
                    </pre>
                  </details>
                </>
              ) : (
                <div style={{ color: 'var(--muted)', padding: 20 }}>No documents available.</div>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
