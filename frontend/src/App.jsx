import React, { useEffect, useMemo, useState } from 'react';
import {
  Phone, Upload, Play, Users, ListChecks, Activity, BarChart3, AlertTriangle,
  Search, Download, RefreshCw, CheckCircle2, XCircle, Clock3, ChevronDown, ChevronRight
} from 'lucide-react';

const API_BASE = (import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');

const API = {
  async json(url, opts = {}) {
    const res = await fetch(`${API_BASE}${url}`, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  },
  async form(url, formData) {
    const res = await fetch(`${API_BASE}${url}`, { method: 'POST', body: formData });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  },
  getCampaigns: () => API.json('/api/campaigns'),
  createCampaign: (payload) => API.json('/api/campaigns', { method: 'POST', body: JSON.stringify(payload) }),
  uploadContacts: (id, file) => {
    const fd = new FormData();
    fd.append('file', file);
    return API.form(`/api/campaigns/${id}/contacts/upload`, fd);
  },
  addContact: (id, payload) => API.json(`/api/campaigns/${id}/contacts`, { method: 'POST', body: JSON.stringify(payload) }),
  startCampaign: (id) => API.json(`/api/campaigns/${id}/start`, { method: 'POST', body: JSON.stringify({}) }),
  summary: (id) => API.json(`/api/campaigns/${id}/summary`),
  runs: (id) => API.json(`/api/campaigns/${id}/runs`),
  leads: (params) => API.json(`/api/leads?${new URLSearchParams(params).toString()}`),
  orphans: () => API.json('/api/webhooks/orphans'),
};

const views = [
  { key: 'launcher', label: 'Contacts & Launcher', icon: Phone },
  { key: 'runs', label: 'Recent Runs', icon: ListChecks },
  { key: 'pipeline', label: 'Pipeline', icon: Activity },
  { key: 'leads', label: 'Leads & Reporting', icon: BarChart3 },
  { key: 'orphans', label: 'Orphan Webhooks', icon: AlertTriangle },
];

function Badge({ tone = 'slate', children }) {
  const tones = {
    slate: 'bg-slate-100 text-slate-700',
    green: 'bg-emerald-50 text-emerald-700',
    amber: 'bg-amber-50 text-amber-700',
    red: 'bg-rose-50 text-rose-700',
    blue: 'bg-blue-50 text-blue-700',
  };
  return <span className={`inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium ${tones[tone] || tones.slate}`}>{children}</span>;
}

function StatCard({ label, value, icon: Icon, tone = 'blue' }) {
  const toneMap = {
    blue: 'text-blue-600 bg-blue-50',
    green: 'text-emerald-600 bg-emerald-50',
    amber: 'text-amber-600 bg-amber-50',
    rose: 'text-rose-600 bg-rose-50',
    slate: 'text-slate-600 bg-slate-100',
  };
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-soft">
      <div className="flex items-center justify-between">
        <div>
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</p>
          <p className="mt-2 text-2xl font-semibold text-slate-900">{value ?? '-'}</p>
        </div>
        <div className={`rounded-lg p-2 ${toneMap[tone] || toneMap.blue}`}><Icon size={18} /></div>
      </div>
    </div>
  );
}

function formatDate(v) {
  if (!v) return '-';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  return d.toLocaleString();
}

export default function App() {
  const [active, setActive] = useState('launcher');
  const [campaigns, setCampaigns] = useState([]);
  const [selectedId, setSelectedId] = useState('');
  const [summary, setSummary] = useState(null);
  const [runs, setRuns] = useState([]);
  const [leads, setLeads] = useState([]);
  const [orphans, setOrphans] = useState([]);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState(null);
  const [error, setError] = useState(null);
  const [newCampaign, setNewCampaign] = useState({ name: '', pitch_mode: 'tts', pitch_text: '', pitch_audio_url: '', max_retries: 1 });
  const [uploadFile, setUploadFile] = useState(null);
  const [singleContact, setSingleContact] = useState({ name: '', phone: '' });
  const [leadFilter, setLeadFilter] = useState('yes');
  const [leadSearch, setLeadSearch] = useState('');
  const [expandedLead, setExpandedLead] = useState(null);

  const selectedCampaign = useMemo(() => campaigns.find((c) => String(c.id) === String(selectedId)) || null, [campaigns, selectedId]);

  async function refreshCampaigns(selectNewest = false) {
    const data = await API.getCampaigns();
    const list = data.campaigns || [];
    setCampaigns(list);
    if (selectNewest && list[0]) setSelectedId(String(list[0].id));
    else if (!selectedId && list[0]) setSelectedId(String(list[0].id));
  }
  async function refreshSelected() {
    if (!selectedId) return;
    const [s, r] = await Promise.all([API.summary(selectedId), API.runs(selectedId)]);
    setSummary(s);
    setRuns(r.runs || []);
  }
  async function refreshLeads() {
    const data = await API.leads({ interest: leadFilter, search: leadSearch, ...(selectedId ? { campaign_id: selectedId } : {}) });
    setLeads(data.leads || []);
  }
  async function refreshOrphans() {
    const data = await API.orphans();
    setOrphans(data.orphans || []);
  }

  useEffect(() => { refreshCampaigns().catch((e) => setError(e.message)); }, []);
  useEffect(() => { if (selectedId) refreshSelected().catch((e) => setError(e.message)); }, [selectedId]);
  useEffect(() => { if (active === 'leads') refreshLeads().catch((e) => setError(e.message)); }, [active, leadFilter, selectedId]);
  useEffect(() => { if (active === 'orphans') refreshOrphans().catch((e) => setError(e.message)); }, [active]);
  useEffect(() => {
    if (!selectedId || !['pipeline', 'runs', 'launcher'].includes(active)) return;
    const t = setInterval(() => { refreshSelected().catch(() => {}); }, 5000);
    return () => clearInterval(t);
  }, [selectedId, active]);

  async function onCreateCampaign(e) {
    e.preventDefault();
    setLoading(true); setError(null); setNotice(null);
    try {
      const payload = { ...newCampaign, max_retries: Number(newCampaign.max_retries || 0) };
      if (payload.pitch_mode === 'tts') payload.pitch_audio_url = null;
      if (payload.pitch_mode === 'audio') payload.pitch_text = null;
      const data = await API.createCampaign(payload);
      setNotice(`Campaign created (#${data.campaign.id}).`);
      setNewCampaign({ name: '', pitch_mode: 'tts', pitch_text: '', pitch_audio_url: '', max_retries: 1 });
      await refreshCampaigns(true);
    } catch (err) { setError(err.message); } finally { setLoading(false); }
  }

  async function onUpload(e) {
    e.preventDefault();
    if (!selectedId) return setError('Select a campaign first.');
    if (!uploadFile) return setError('Choose a .csv or .xlsx file.');
    setLoading(true); setError(null); setNotice(null);
    try {
      const data = await API.uploadContacts(selectedId, uploadFile);
      setNotice(`Upload complete: ${data.inserted} inserted, ${data.duplicates} duplicates, ${data.invalid} invalid.`);
      setUploadFile(null);
      e.target.reset();
      await refreshSelected();
    } catch (err) { setError(err.message); } finally { setLoading(false); }
  }

  async function onAddContact(e) {
    e.preventDefault();
    if (!selectedId) return setError('Select a campaign first.');
    setLoading(true); setError(null); setNotice(null);
    try {
      const data = await API.addContact(selectedId, singleContact);
      setNotice(data.inserted ? `Contact added (${data.contact.phone_e164}).` : 'Contact already exists for this campaign.');
      setSingleContact({ name: '', phone: '' });
      await refreshSelected();
    } catch (err) { setError(err.message); } finally { setLoading(false); }
  }

  async function onStart() {
    if (!selectedId) return setError('Select a campaign first.');
    setLoading(true); setError(null); setNotice(null);
    try {
      const data = await API.startCampaign(selectedId);
      setNotice(`Run started for campaign #${selectedId}. ${data.note || ''}`);
      await refreshSelected();
      setActive('pipeline');
    } catch (err) { setError(err.message); } finally { setLoading(false); }
  }

  function exportLeadsCsv() {
    const header = ['Name', 'Phone', 'Campaign', 'Interest', 'Call Status', 'Duration (sec)', 'Recording URL', 'Transcript', 'Reason', 'Last Call At'];
    const rows = leads.map((l) => [l.name || '', l.phone_e164 || '', l.campaign_name || '', l.interest_status || '', l.call_status || '', l.duration_sec ?? '', l.recording_url || '', (l.transcript || '').replace(/\n/g, ' '), (l.classification_reason || '').replace(/\n/g, ' '), l.last_call_at || '']);
    const esc = (v) => `"${String(v).replace(/"/g, '""')}"`;
    const csv = [header, ...rows].map((r) => r.map(esc).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `leads-${leadFilter}-${new Date().toISOString().slice(0, 10)}.csv`; a.click();
    URL.revokeObjectURL(url);
  }

  const s = summary?.summary || {};
  const run = runs[0];

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <div className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="rounded-lg bg-blue-600 p-2 text-white"><Phone size={18} /></div>
            <div>
              <h1 className="text-lg font-semibold">Call Console</h1>
              <p className="text-xs text-slate-500">Outbound Voice AI Agent · Phase 1</p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <select className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm" value={selectedId} onChange={(e) => setSelectedId(e.target.value)}>
              <option value="">Select campaign</option>
              {campaigns.map((c) => <option key={c.id} value={c.id}>#{c.id} · {c.name} ({c.status})</option>)}
            </select>
            <button onClick={() => { refreshCampaigns(); if (selectedId) refreshSelected(); if (active === 'leads') refreshLeads(); if (active === 'orphans') refreshOrphans(); }}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm hover:bg-slate-50">
              <RefreshCw size={14} /> Refresh
            </button>
          </div>
        </div>
        <div className="mx-auto flex max-w-7xl gap-1 px-6">
          {views.map((v) => {
            const Icon = v.icon;
            const activeView = active === v.key;
            return (
              <button key={v.key} onClick={() => setActive(v.key)}
                className={`inline-flex items-center gap-2 border-b-2 px-3 py-3 text-sm ${activeView ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-600 hover:text-slate-900'}`}>
                <Icon size={15} /> {v.label}
              </button>
            );
          })}
        </div>
      </div>

      <main className="mx-auto max-w-7xl space-y-6 px-6 py-6">
        {notice && <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{notice}</div>}
        {error && <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">{error}</div>}

        {active === 'launcher' && (
          <>
            <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
              <StatCard label="Total contacts" value={s.total ?? 0} icon={Users} tone="slate" />
              <StatCard label="Ready" value={s.ready ?? 0} icon={Clock3} tone="blue" />
              <StatCard label="Called" value={s.called ?? 0} icon={Phone} tone="amber" />
              <StatCard label="Interested" value={s.interested ?? 0} icon={CheckCircle2} tone="green" />
              <StatCard label="Not interested" value={s.not_interested ?? 0} icon={XCircle} tone="rose" />
              <StatCard label="Uncertain" value={s.uncertain ?? 0} icon={AlertTriangle} tone="amber" />
            </div>

            <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
              <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-soft">
                <h2 className="text-base font-semibold">Campaign Setup</h2>
                <p className="mt-1 text-sm text-slate-500">Create a campaign and choose TTS or audio pitch.</p>
                <form onSubmit={onCreateCampaign} className="mt-4 space-y-3">
                  <div>
                    <label className="mb-1 block text-sm font-medium text-slate-700">Campaign name</label>
                    <input className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" value={newCampaign.name} onChange={(e) => setNewCampaign((v) => ({ ...v, name: e.target.value }))} placeholder="e.g. Pune real-estate outreach" required />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="mb-1 block text-sm font-medium text-slate-700">Pitch mode</label>
                      <select className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" value={newCampaign.pitch_mode} onChange={(e) => setNewCampaign((v) => ({ ...v, pitch_mode: e.target.value }))}>
                        <option value="tts">TTS (text)</option>
                        <option value="audio">Audio URL</option>
                      </select>
                    </div>
                    <div>
                      <label className="mb-1 block text-sm font-medium text-slate-700">Max retries</label>
                      <input type="number" min="0" max="5" className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" value={newCampaign.max_retries} onChange={(e) => setNewCampaign((v) => ({ ...v, max_retries: e.target.value }))} />
                    </div>
                  </div>
                  {newCampaign.pitch_mode === 'tts' ? (
                    <div>
                      <label className="mb-1 block text-sm font-medium text-slate-700">Pitch text</label>
                      <textarea rows={4} className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" value={newCampaign.pitch_text} onChange={(e) => setNewCampaign((v) => ({ ...v, pitch_text: e.target.value }))} placeholder="Hello, this is..." required />
                    </div>
                  ) : (
                    <div>
                      <label className="mb-1 block text-sm font-medium text-slate-700">Pitch audio URL</label>
                      <input className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" value={newCampaign.pitch_audio_url} onChange={(e) => setNewCampaign((v) => ({ ...v, pitch_audio_url: e.target.value }))} placeholder="https://..." required />
                    </div>
                  )}
                  <button disabled={loading} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60">Create campaign</button>
                </form>
              </div>

              <div className="space-y-6">
                <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-soft">
                  <h2 className="text-base font-semibold">Contacts Upload</h2>
                  <p className="mt-1 text-sm text-slate-500">Upload CSV/XLSX with Name and Phone columns. Numbers are normalized to +91 E.164 and deduped.</p>
                  <form onSubmit={onUpload} className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end">
                    <div className="flex-1">
                      <label className="mb-1 block text-sm font-medium text-slate-700">File (.csv / .xlsx)</label>
                      <input type="file" accept=".csv,.xlsx" className="block w-full text-sm text-slate-700 file:mr-3 file:rounded-lg file:border-0 file:bg-slate-100 file:px-3 file:py-2 file:text-sm file:font-medium hover:file:bg-slate-200" onChange={(e) => setUploadFile(e.target.files?.[0] || null)} />
                    </div>
                    <button disabled={loading || !selectedId} className="inline-flex items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium hover:bg-slate-50 disabled:opacity-60"><Upload size={15} /> Upload</button>
                  </form>
                  <div className="mt-4 border-t border-slate-100 pt-4">
                    <p className="text-sm font-medium text-slate-700">Add single contact</p>
                    <form onSubmit={onAddContact} className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <input className="rounded-lg border border-slate-300 px-3 py-2 text-sm" placeholder="Name (optional)" value={singleContact.name} onChange={(e) => setSingleContact((v) => ({ ...v, name: e.target.value }))} />
                      <input className="rounded-lg border border-slate-300 px-3 py-2 text-sm" placeholder="Phone (+91...)" value={singleContact.phone} onChange={(e) => setSingleContact((v) => ({ ...v, phone: e.target.value }))} required />
                      <button disabled={loading || !selectedId} className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium hover:bg-slate-50 disabled:opacity-60">Add contact</button>
                    </form>
                  </div>
                </div>

                <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-soft">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <h2 className="text-base font-semibold">Run Caller</h2>
                      <p className="mt-1 text-sm text-slate-500">Marks campaign running and queues ready contacts (concurrency-controlled, retry cap respected).</p>
                      {selectedCampaign && <p className="mt-2 text-xs text-slate-500">Selected: <span className="font-medium text-slate-700">#{selectedCampaign.id} {selectedCampaign.name}</span> · status <span className="font-medium">{selectedCampaign.status}</span></p>}
                    </div>
                    <button onClick={onStart} disabled={loading || !selectedId} className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-60">
                      <Play size={15} /> Run Caller
                    </button>
                  </div>
                  <p className="mt-3 rounded-lg border border-amber-100 bg-amber-50 px-3 py-2 text-xs text-amber-700">No EXOTEL key? The backend runs in safe stub mode and simulates call completion for demo/testing.</p>
                </div>
              </div>
            </div>
          </>
        )}

        {active === 'runs' && (
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-soft">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-base font-semibold">Recent Runs</h2>
                <p className="mt-1 text-sm text-slate-500">Batch/run history for the selected campaign.</p>
              </div>
              <button onClick={() => refreshSelected()} className="text-sm text-blue-700 hover:underline">Refresh</button>
            </div>
            <div className="mt-4 overflow-x-auto">
              <table className="min-w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-left text-slate-500">
                    <th className="py-2 pr-4 font-medium">Run</th>
                    <th className="py-2 pr-4 font-medium">Status</th>
                    <th className="py-2 pr-4 font-medium">Started</th>
                    <th className="py-2 pr-4 font-medium">Last activity</th>
                    <th className="py-2 pr-4 font-medium">Progress</th>
                    <th className="py-2 pr-4 font-medium">Completion</th>
                  </tr>
                </thead>
                <tbody>
                  {runs.length === 0 && <tr><td colSpan={6} className="py-6 text-center text-slate-500">No runs yet. Select a campaign and click Run Caller.</td></tr>}
                  {runs.map((r) => (
                    <tr key={r.run_id} className="border-b border-slate-100">
                      <td className="py-3 pr-4 font-medium text-slate-800">{r.run_id}</td>
                      <td className="py-3 pr-4"><Badge tone={r.status === 'completed' ? 'green' : r.status === 'running' ? 'blue' : r.status === 'paused' ? 'amber' : 'slate'}>{r.status}</Badge></td>
                      <td className="py-3 pr-4 text-slate-600">{formatDate(r.started_at)}</td>
                      <td className="py-3 pr-4 text-slate-600">{formatDate(r.last_activity_at)}</td>
                      <td className="py-3 pr-4 text-slate-700">{r.completed + r.failed}/{r.total_contacts} done ({r.dialing} dialing, {r.ready} ready)</td>
                      <td className="py-3 pr-4">
                        <div className="flex items-center gap-2">
                          <div className="h-2 w-28 rounded-full bg-slate-100"><div className="h-2 rounded-full bg-blue-600" style={{ width: `${Math.round((r.completion_ratio || 0) * 100)}%` }} /></div>
                          <span className="text-slate-700">{Math.round((r.completion_ratio || 0) * 100)}%</span>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {active === 'pipeline' && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
              <StatCard label="Dialing" value={run?.dialing ?? 0} icon={Phone} tone="blue" />
              <StatCard label="Playing pitch" value={run?.dialing ?? 0} icon={Play} tone="amber" />
              <StatCard label="Listening" value={0} icon={Activity} tone="green" />
              <StatCard label="Ready queue" value={run?.ready ?? s.ready ?? 0} icon={Clock3} tone="slate" />
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-soft">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-base font-semibold">Live Pipeline Monitor</h2>
                  <p className="mt-1 text-sm text-slate-500">Phase 1 view derived from contact states (auto-refreshes every 5s while open).</p>
                </div>
                <Badge tone={selectedCampaign?.status === 'running' ? 'blue' : 'slate'}>{selectedCampaign?.status || 'no campaign'}</Badge>
              </div>
              <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-3">
                {[
                  { title: 'Dialing', desc: 'Contacts currently being dialed / awaiting provider callback.', count: run?.dialing ?? 0, color: 'border-blue-200 bg-blue-50/50' },
                  { title: 'Playing Pitch', desc: 'Placeholder stage (real-time state requires telephony media events).', count: run?.dialing ?? 0, color: 'border-amber-200 bg-amber-50/50' },
                  { title: 'Listening', desc: 'Placeholder stage (STT stream hook to be wired in next phase).', count: 0, color: 'border-emerald-200 bg-emerald-50/50' },
                ].map((col) => (
                  <div key={col.title} className={`rounded-lg border p-4 ${col.color}`}>
                    <div className="flex items-center justify-between">
                      <h3 className="font-medium text-slate-800">{col.title}</h3>
                      <span className="text-lg font-semibold text-slate-900">{col.count}</span>
                    </div>
                    <p className="mt-2 text-sm text-slate-600">{col.desc}</p>
                  </div>
                ))}
              </div>
              <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-700">
                <span className="font-medium">Concurrency note:</span> The in-process runner uses a small concurrency cap (default 2) and respects <code>max_retries</code>. Move to Redis/BullMQ for production-grade worker concurrency.
              </div>
            </div>
          </div>
        )}

        {active === 'leads' && (
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-soft">
            <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
              <div>
                <h2 className="text-base font-semibold">Leads & Reporting</h2>
                <p className="mt-1 text-sm text-slate-500">Classified contacts with recording, transcript, and export.</p>
              </div>
              <div className="flex items-center gap-2">
                <button onClick={exportLeadsCsv} className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm hover:bg-slate-50"><Download size={14} /> Export CSV</button>
                <button onClick={() => refreshLeads()} className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm hover:bg-slate-50"><RefreshCw size={14} /> Refresh</button>
              </div>
            </div>
            <div className="mt-4 flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
              <div className="flex flex-wrap gap-2">
                {[{ key: 'yes', label: 'Interested (Yes)' }, { key: 'uncertain', label: 'Uncertain' }, { key: 'no', label: 'Not interested' }, { key: 'all', label: 'All classified' }].map((t) => (
                  <button key={t.key} onClick={() => setLeadFilter(t.key)} className={`rounded-lg px-3 py-2 text-sm font-medium ${leadFilter === t.key ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}>{t.label}</button>
                ))}
              </div>
              <div className="relative w-full md:w-80">
                <Search size={15} className="absolute left-3 top-2.5 text-slate-400" />
                <input className="w-full rounded-lg border border-slate-300 py-2 pl-9 pr-3 text-sm" placeholder="Search name / phone / transcript" value={leadSearch} onChange={(e) => setLeadSearch(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && refreshLeads()} />
              </div>
            </div>
            <div className="mt-4 overflow-x-auto">
              <table className="min-w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-left text-slate-500">
                    <th className="py-2 pr-3 font-medium"></th>
                    <th className="py-2 pr-4 font-medium">Name</th>
                    <th className="py-2 pr-4 font-medium">Phone</th>
                    <th className="py-2 pr-4 font-medium">Interest</th>
                    <th className="py-2 pr-4 font-medium">Call</th>
                    <th className="py-2 pr-4 font-medium">Duration</th>
                    <th className="py-2 pr-4 font-medium">Last call</th>
                  </tr>
                </thead>
                <tbody>
                  {leads.length === 0 && <tr><td colSpan={7} className="py-8 text-center text-slate-500">No leads found for this filter.</td></tr>}
                  {leads.map((l) => {
                    const open = expandedLead === l.contact_id;
                    return (
                      <React.Fragment key={`${l.contact_id}-${l.call_log_id || 'none'}`}>
                        <tr className="border-b border-slate-100 hover:bg-slate-50/60">
                          <td className="py-3 pr-2">
                            <button onClick={() => setExpandedLead(open ? null : l.contact_id)} className="rounded p-1 hover:bg-slate-100">{open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}</button>
                          </td>
                          <td className="py-3 pr-4 font-medium text-slate-800">{l.name || '-'}</td>
                          <td className="py-3 pr-4 text-slate-700">{l.phone_e164}</td>
                          <td className="py-3 pr-4"><Badge tone={l.interest_status === 'yes' ? 'green' : l.interest_status === 'no' ? 'red' : 'amber'}>{l.interest_status}</Badge></td>
                          <td className="py-3 pr-4 text-slate-600">{l.call_status}</td>
                          <td className="py-3 pr-4 text-slate-600">{l.duration_sec ?? 0}s</td>
                          <td className="py-3 pr-4 text-slate-600">{formatDate(l.last_call_at || l.updated_at)}</td>
                        </tr>
                        {open && (
                          <tr className="border-b border-slate-100 bg-slate-50/50">
                            <td></td>
                            <td colSpan={6} className="py-3 pr-4">
                              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                                <div>
                                  <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Recording</p>
                                  {l.recording_url ? <audio controls className="mt-2 w-full" src={l.recording_url} /> : <p className="mt-2 text-sm text-slate-500">No recording URL.</p>}
                                  <p className="mt-2 break-all text-xs text-slate-500">Provider SID: {l.provider_call_sid || '-'}</p>
                                </div>
                                <div>
                                  <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Transcript</p>
                                  <p className="mt-2 whitespace-pre-wrap rounded-lg border border-slate-200 bg-white p-3 text-sm text-slate-700">{l.transcript || 'No transcript available.'}</p>
                                  <p className="mt-2 text-xs text-slate-500"><span className="font-medium">Reason:</span> {l.classification_reason || '-'}</p>
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {active === 'orphans' && (
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-soft">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-base font-semibold">Orphan Webhooks</h2>
                <p className="mt-1 text-sm text-slate-500">Unmatched provider_call_sid events for diagnosis (auto-captured by webhook handlers).</p>
              </div>
              <button onClick={() => refreshOrphans()} className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm hover:bg-slate-50"><RefreshCw size={14} /> Refresh</button>
            </div>
            <div className="mt-4 overflow-x-auto">
              <table className="min-w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-left text-slate-500">
                    <th className="py-2 pr-4 font-medium">Received</th>
                    <th className="py-2 pr-4 font-medium">Event</th>
                    <th className="py-2 pr-4 font-medium">Provider Call SID</th>
                    <th className="py-2 pr-4 font-medium">Payload</th>
                  </tr>
                </thead>
                <tbody>
                  {orphans.length === 0 && <tr><td colSpan={4} className="py-8 text-center text-slate-500">No orphan webhooks logged.</td></tr>}
                  {orphans.map((o) => (
                    <tr key={o.id} className="border-b border-slate-100 align-top">
                      <td className="whitespace-nowrap py-3 pr-4 text-slate-600">{formatDate(o.received_at)}</td>
                      <td className="py-3 pr-4"><Badge tone="amber">{o.event_type || 'unknown'}</Badge></td>
                      <td className="py-3 pr-4 font-mono text-xs text-slate-700">{o.provider_call_sid || '-'}</td>
                      <td className="py-3 pr-4"><pre className="max-w-2xl overflow-auto rounded bg-slate-50 p-2 text-xs text-slate-700">{JSON.stringify(o.payload, null, 2)}</pre></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
