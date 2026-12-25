import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Phone, Upload, Play, Users, ListChecks, Activity, BarChart3, AlertTriangle,
  Search, Download, RefreshCw, CheckCircle2, XCircle, Clock3, ChevronDown, ChevronRight,
  X, ArrowUpRight, Loader2
} from 'lucide-react';

const API_BASE = (import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');
const DASHBOARD_TOKEN_KEY = 'telecalling-dashboard-token';

function currentDashboardToken() {
  return String(sessionStorage.getItem(DASHBOARD_TOKEN_KEY) || '').trim();
}

function dashboardHeaders(headers = {}, token = currentDashboardToken()) {
  return {
    ...headers,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

function requestFailed(res, data, tokenSent) {
  if (res.status === 401 && tokenSent === currentDashboardToken()) {
    window.dispatchEvent(new Event('dashboard-auth-required'));
  }
  return new Error([data.error, ...(Array.isArray(data.details) ? data.details : [])]
    .filter(Boolean)
    .join(': ') || `Request failed (${res.status})`);
}

async function dashboardFetch(url, options = {}) {
  let token = currentDashboardToken();
  const send = (requestToken) => fetch(url, {
    ...options,
    headers: dashboardHeaders(options.headers || {}, requestToken),
  });
  let response = await send(token);
  const refreshedToken = currentDashboardToken();
  if (response.status === 401 && refreshedToken && refreshedToken !== token) {
    await response.body?.cancel();
    token = refreshedToken;
    response = await send(token);
  }
  return { response, token };
}

function previewBulkNumbers(text) {
  const seen = new Set();
  let invalid = 0;
  let duplicates = 0;
  const tokens = String(text || '').split(/[\s,;]+/).filter(Boolean);

  for (const token of tokens) {
    const compact = token.replace(/[().-]/g, '');
    let digits = compact.replace(/\D/g, '');
    if (compact.startsWith('+91') && digits.length === 12) digits = digits.slice(2);
    else if (digits.startsWith('0091') && digits.length === 14) digits = digits.slice(4);
    else if (digits.startsWith('91') && digits.length === 12) digits = digits.slice(2);
    else if (digits.startsWith('0') && digits.length === 11) digits = digits.slice(1);
    if (!/^[6-9]\d{9}$/.test(digits)) {
      invalid += 1;
      continue;
    }
    if (seen.has(digits)) duplicates += 1;
    seen.add(digits);
  }
  return { valid: seen.size, invalid, duplicates };
}

const API = {
  async json(url, opts = {}) {
    const { response, token } = await dashboardFetch(`${API_BASE}${url}`, {
      ...opts,
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw requestFailed(response, data, token);
    return data;
  },
  async form(url, formData) {
    const { response, token } = await dashboardFetch(`${API_BASE}${url}`, {
      method: 'POST',
      body: formData,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw requestFailed(response, data, token);
    return data;
  },
  getCampaigns: () => API.json('/api/campaigns'),
  createCampaign: (payload, pitchFile) => {
    if (!pitchFile) return API.json('/api/campaigns', { method: 'POST', body: JSON.stringify(payload) });
    const fd = new FormData();
    fd.append('campaign', JSON.stringify(payload));
    fd.append('pitch_file', pitchFile);
    return API.form('/api/campaigns', fd);
  },
  uploadContacts: (id, file) => {
    const fd = new FormData();
    fd.append('file', file);
    return API.form(`/api/campaigns/${id}/contacts/upload`, fd);
  },
  addContact: (id, payload) => API.json(`/api/campaigns/${id}/contacts`, { method: 'POST', body: JSON.stringify(payload) }),
  bulkContacts: (id, numbers) => API.json(`/api/campaigns/${id}/contacts/bulk`, { method: 'POST', body: JSON.stringify({ numbers }) }),
  contacts: (id, filter, offset = 0) => API.json(`/api/campaigns/${id}/contacts?filter=${filter}&offset=${offset}&limit=100`),
  startCampaign: (id) => API.json(`/api/campaigns/${id}/start`, {
    method: 'POST',
    body: JSON.stringify({ consent_confirmed: true, recording_consent_confirmed: true }),
  }),
  summary: (id) => API.json(`/api/campaigns/${id}/summary`),
  runs: (id) => API.json(`/api/campaigns/${id}/runs`),
  leads: (params) => API.json(`/api/leads?${new URLSearchParams(params).toString()}`),
  orphans: () => API.json('/api/webhooks/orphans'),
  recording: async (contactId) => {
    const { response, token } = await dashboardFetch(`${API_BASE}/api/leads/${contactId}/recording`);
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw requestFailed(response, data, token);
    }
    return response.blob();
  },
};

const views = [
  { key: 'launcher', label: 'Contacts & Launcher', icon: Phone },
  { key: 'runs', label: 'Recent Runs', icon: ListChecks },
  { key: 'pipeline', label: 'Pipeline', icon: Activity },
  { key: 'leads', label: 'Leads & Reporting', icon: BarChart3 },
  { key: 'orphans', label: 'Orphan Webhooks', icon: AlertTriangle },
];

const METRIC_FILTERS = {
  total: { label: 'Total Contacts', description: 'All contacts in the selected campaign' },
  ready: { label: 'Ready', description: 'Contacts with call status "ready"', filter: (c) => c.call_status === 'ready', interestParam: 'all' },
  called: { label: 'Called', description: 'Contacts with one or more call attempts' },
  interested: { label: 'Interested', description: 'Contacts classified as interested' },
  not_interested: { label: 'Not Interested', description: 'Contacts classified as not interested' },
  uncertain: { label: 'Uncertain', description: 'Contacts classified as uncertain' },
};

function Badge({ tone = 'neutral', children }) {
  const tones = {
    neutral: 'bg-[#F4F4F5] text-[#3F3F46] border-[#EAEAEA]',
    green: 'bg-[#ECFDF5] text-[#065F46] border-[#D1FAE5]',
    red: 'bg-[#FEF2F2] text-[#991B1B] border-[#FECACA]',
    amber: 'bg-[#FFFBEB] text-[#92400E] border-[#FDE68A]',
    blue: 'bg-[#EFF6FF] text-[#1D4ED8] border-[#BFDBFE]',
  };
  return <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[12px] font-medium font-mono tabular-nums ${tones[tone] || tones.neutral}`}>{children}</span>;
}

function StatCard({ label, value, icon: Icon, active, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`group rounded-[8px] border bg-white p-4 text-left transition-all duration-150 ${active ? 'border-[#171717] ring-1 ring-[#171717]' : 'border-[#EAEAEA] hover:border-[#171717]'} cursor-pointer`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[11px] font-medium uppercase tracking-[0.08em] text-[#666666]">{label}</p>
          <p className="mt-2 text-[24px] font-semibold leading-none tracking-[-0.02em] text-[#171717] font-mono tabular-nums">{value ?? '-'}</p>
        </div>
        <div className="rounded-[6px] border border-[#EAEAEA] bg-[#FAFAFA] p-2 text-[#666666] group-hover:border-[#D4D4D4]">
          <Icon size={16} strokeWidth={1.8} />
        </div>
      </div>
      <div className="mt-3 flex items-center gap-1 text-[11px] font-medium text-[#888888]">
        <span className="opacity-0 transition-opacity group-hover:opacity-100">View</span>
        <ArrowUpRight size={12} className="opacity-0 transition-opacity group-hover:opacity-100" />
      </div>
    </button>
  );
}

function formatDate(v) {
  if (!v) return '-';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  return d.toLocaleString();
}

function callStatusTone(status) {
  if (status === 'completed') return 'green';
  if (status === 'failed') return 'red';
  if (status === 'dialing') return 'blue';
  if (status === 'ready') return 'neutral';
  return 'neutral';
}

function interestTone(status) {
  if (status === 'yes' || status === 'interested') return 'green';
  if (status === 'no' || status === 'not_interested') return 'red';
  if (status === 'uncertain') return 'amber';
  return 'neutral';
}

function interestLabel(status) {
  if (status === 'yes') return 'interested';
  if (status === 'no') return 'not interested';
  if (!status || status === 'unclassified') return 'unclassified';
  return status;
}
export default function App() {
  const [authRequired, setAuthRequired] = useState(false);
  const [dashboardToken, setDashboardToken] = useState('');
  const [authError, setAuthError] = useState('');
  const [active, setActive] = useState('launcher');
  const [campaigns, setCampaigns] = useState([]);
  const [selectedId, setSelectedId] = useState('');
  const [summary, setSummary] = useState(null);
  const [runs, setRuns] = useState([]);
  const [leads, setLeads] = useState([]);
  const [orphans, setOrphans] = useState([]);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdated, setLastUpdated] = useState(null);
  const [notice, setNotice] = useState(null);
  const [error, setError] = useState(null);
  const [newCampaign, setNewCampaign] = useState({ name: '', pitch_mode: 'tts', pitch_text: '', pitch_audio_url: '', max_retries: 1 });
  const [pitchFile, setPitchFile] = useState(null);
  const [pitchPreviewUrl, setPitchPreviewUrl] = useState(null);
  const [uploadFile, setUploadFile] = useState(null);
  const [singleContact, setSingleContact] = useState({ name: '', phone: '' });
  const [bulkNumbers, setBulkNumbers] = useState('');
  const [bulkPreview, setBulkPreview] = useState({ valid: 0, invalid: 0, duplicates: 0 });
  const [leadFilter, setLeadFilter] = useState('all');
  const [leadOutcome, setLeadOutcome] = useState('all');
  const [leadSearch, setLeadSearch] = useState('');
  const [expandedLead, setExpandedLead] = useState(null);
  const [metricFilter, setMetricFilter] = useState(null);
  const [filterContacts, setFilterContacts] = useState([]);
  const [filterCount, setFilterCount] = useState(0);
  const [filterOffset, setFilterOffset] = useState(0);
  const [filterLoading, setFilterLoading] = useState(false);
  const [filterError, setFilterError] = useState(null);
  const [recordingUrls, setRecordingUrls] = useState({});
  const recordingObjectUrls = useRef(new Map());

  const selectedCampaign = useMemo(() => campaigns.find((c) => String(c.id) === String(selectedId)) || null, [campaigns, selectedId]);

  async function refreshCampaigns(selectNewest = false) {
    const data = await API.getCampaigns();
    const list = data.campaigns || [];
    setCampaigns(list);
    if (selectNewest && list[0]) setSelectedId(String(list[0].id));
    else if (!selectedId && list[0]) setSelectedId(String(list[0].id));
    return list;
  }
  async function refreshSelected(campaignId = selectedId) {
    if (!campaignId) return;
    const [s, r] = await Promise.all([API.summary(campaignId), API.runs(campaignId)]);
    setSummary(s);
    setRuns(r.runs || []);
    if (s.campaign) {
      setCampaigns((previous) => previous.map((campaign) =>
        String(campaign.id) === String(campaignId) ? { ...campaign, ...s.campaign } : campaign
      ));
    }
  }
  async function refreshLeads(campaignId = selectedId, interest = leadFilter, search = leadSearch, outcome = leadOutcome) {
    const params = { interest, search, outcome };
    if (campaignId) params.campaign_id = campaignId;
    const data = await API.leads(params);
    setLeads(data.leads || []);
    return data.leads || [];
  }
  async function refreshOrphans() {
    const data = await API.orphans();
    setOrphans(data.orphans || []);
  }

  async function fetchContactsForFilter(key, campaignId = selectedId) {
    if (!campaignId) { setFilterContacts([]); setFilterCount(0); return; }
    const meta = METRIC_FILTERS[key];
    if (!meta) return;
    setFilterLoading(true);
    setFilterError(null);
    try {
      const result = await API.contacts(campaignId, key, filterOffset);
      setFilterContacts(result.contacts || []);
      setFilterCount(result.count || 0);
    } catch (e) {
      setFilterError(e.message);
      setFilterContacts([]);
      setFilterCount(0);
    } finally {
      setFilterLoading(false);
    }
  }


  useEffect(() => { refreshCampaigns().catch((e) => setError(e.message)); }, []);

  useEffect(() => {
    const requireAuth = () => setAuthRequired(true);
    window.addEventListener('dashboard-auth-required', requireAuth);
    return () => window.removeEventListener('dashboard-auth-required', requireAuth);
  }, []);

  useEffect(() => () => {
    for (const url of recordingObjectUrls.current.values()) URL.revokeObjectURL(url);
  }, []);

  useEffect(() => {
    if (!selectedId) return;
    refreshSelected(selectedId).catch((e) => setError(e.message));
    setMetricFilter(null);
    setFilterContacts([]);
    setFilterCount(0);
    setFilterOffset(0);
  }, [selectedId]);

  useEffect(() => { if (active === 'leads') refreshLeads().catch((e) => setError(e.message)); }, [active, leadFilter, leadOutcome, selectedId]);

  useEffect(() => { if (active === 'orphans') refreshOrphans().catch((e) => setError(e.message)); }, [active]);

  useEffect(() => {
    if (!selectedId) return;
    const t = setInterval(() => {
      refreshSelected(selectedId).catch(() => {});
      if (active === 'leads') refreshLeads(selectedId).catch(() => {});
      if (active === 'launcher' && metricFilter) fetchContactsForFilter(metricFilter, selectedId).catch(() => {});
    }, 5000);
    return () => clearInterval(t);
  }, [selectedId, active, metricFilter, filterOffset]);

  useEffect(() => {
    if (!metricFilter || !selectedId) return;
    fetchContactsForFilter(metricFilter, selectedId);
  }, [metricFilter, selectedId, filterOffset]);

  useEffect(() => {
    setBulkPreview(previewBulkNumbers(bulkNumbers));
  }, [bulkNumbers]);

  useEffect(() => {
    if (!pitchFile) {
      setPitchPreviewUrl(null);
      return undefined;
    }
    const url = URL.createObjectURL(pitchFile);
    setPitchPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [pitchFile]);

  async function onRefresh() {
    setRefreshing(true);
    setError(null);
    try {
      const list = await refreshCampaigns();
      const activeId = selectedId || (list[0] && String(list[0].id));
      const tasks = [];
      if (activeId) tasks.push(refreshSelected(activeId));
      if (active === 'leads' && activeId) tasks.push(refreshLeads(activeId));
      if (active === 'orphans') tasks.push(refreshOrphans());
      if (metricFilter && activeId) tasks.push(fetchContactsForFilter(metricFilter, activeId));
      await Promise.all(tasks);
      setLastUpdated(new Date());
    } catch (e) {
      setError(e.message);
    } finally {
      setRefreshing(false);
    }
  }

  async function onCreateCampaign(e) {
    e.preventDefault();
    setLoading(true); setError(null); setNotice(null);
    try {
      const payload = { ...newCampaign, max_retries: Number(newCampaign.max_retries || 0) };
      if (payload.pitch_mode === 'tts') {
        payload.pitch_audio_url = null;
        payload.pitch_audio_path = null;
      } else {
        payload.pitch_text = null;
      }
      if (payload.pitch_mode === 'audio_upload' && !pitchFile) {
        throw new Error('Choose an MP3 or WAV pitch file.');
      }
      const data = await API.createCampaign(payload, payload.pitch_mode === 'audio_upload' ? pitchFile : null);
      setNotice(`Campaign created (#${data.campaign.id}).`);
      setNewCampaign({ name: '', pitch_mode: 'tts', pitch_text: '', pitch_audio_url: '', max_retries: 1 });
      setPitchFile(null);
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
      if (metricFilter) await fetchContactsForFilter(metricFilter, selectedId);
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
      if (metricFilter) await fetchContactsForFilter(metricFilter, selectedId);
    } catch (err) { setError(err.message); } finally { setLoading(false); }
  }

  async function onBulkAdd(runAfterAdd = false) {
    if (!selectedId) return setError('Select a campaign first.');
    if (!bulkNumbers.trim()) return setError('Paste at least one phone number.');
    if (runAfterAdd && !window.confirm('I confirm these campaign contacts have consented to receive calls and call recording. Add valid contacts and start the campaign now?')) return;
    setLoading(true); setError(null); setNotice(null);
    try {
      const result = await API.bulkContacts(selectedId, bulkNumbers);
      setNotice(`Bulk contacts: ${result.inserted} added from ${result.valid} valid unique numbers, ${result.duplicates} duplicates, ${result.invalid} invalid.`);
      await refreshSelected();
      if (metricFilter) await fetchContactsForFilter(metricFilter, selectedId);
      if (runAfterAdd) {
        const runResult = await API.startCampaign(selectedId);
        setNotice(`${result.inserted} contacts added. ${runResult.message || 'Campaign accepted; provider outcomes are pending.'}`);
        await refreshSelected();
        setActive('pipeline');
      }
    } catch (err) { setError(err.message); } finally { setLoading(false); }
  }

  async function onStart() {
    if (!selectedId) return setError('Select a campaign first.');
    if (!window.confirm('I confirm the selected campaign contacts have consented to receive calls and call recording. Start calling now?')) return;
    setLoading(true); setError(null); setNotice(null);
    try {
      const data = await API.startCampaign(selectedId);
      setNotice(data.message || `Campaign #${selectedId} was accepted; provider outcomes are pending.`);
      await refreshSelected();
      setActive('pipeline');
    } catch (err) { setError(err.message); } finally { setLoading(false); }
  }

  async function onDashboardLogin(e) {
    e.preventDefault();
    setAuthError('');
    const token = dashboardToken.trim();
    sessionStorage.setItem(DASHBOARD_TOKEN_KEY, token);
    try {
      await refreshCampaigns(true);
      setAuthRequired(false);
      setDashboardToken('');
      setError(null);
    } catch (err) {
      sessionStorage.removeItem(DASHBOARD_TOKEN_KEY);
      setAuthRequired(true);
      setAuthError(err.message);
    }
  }

  function onDashboardTokenReset() {
    sessionStorage.removeItem(DASHBOARD_TOKEN_KEY);
    setDashboardToken('');
    setAuthError('');
  }

  async function loadRecording(contactId) {
    try {
      const blob = await API.recording(contactId);
      const url = URL.createObjectURL(blob);
      const previousUrl = recordingObjectUrls.current.get(contactId);
      if (previousUrl) URL.revokeObjectURL(previousUrl);
      recordingObjectUrls.current.set(contactId, url);
      setRecordingUrls((current) => ({ ...current, [contactId]: url }));
    } catch (err) {
      setError(err.message);
    }
  }

  function exportLeadsCsv() {
    const header = ['Name', 'Phone', 'Campaign', 'Interest', 'Call Status', 'Duration (sec)', 'Recording Available', 'Transcript', 'Reason', 'Last Call At'];
    const rows = leads.map((l) => [l.name || '', l.phone_e164 || '', l.campaign_name || '', l.interest_status || '', l.call_status || '', l.duration_sec ?? '', l.recording_available ? 'yes' : 'no', (l.transcript || '').replace(/\n/g, ' '), (l.classification_reason || '').replace(/\n/g, ' '), l.last_call_at || '']);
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
  const metricCount = (key) => {
    if (key === 'total') return s.total ?? 0;
    if (key === 'ready') return s.ready ?? 0;
    if (key === 'called') return s.called ?? 0;
    if (key === 'interested') return s.interested ?? 0;
    if (key === 'not_interested') return s.not_interested ?? 0;
    if (key === 'uncertain') return s.uncertain ?? 0;
    return 0;
  };

  const inputCls = "w-full h-9 rounded-[6px] border border-[#EAEAEA] bg-white px-3 text-sm text-[#171717] placeholder:text-[#888888] outline-none transition-colors focus:border-[#171717]";
  const labelCls = "mb-1.5 block text-[13px] font-medium text-[#171717]";
  const primaryBtn = "inline-flex h-9 items-center justify-center gap-2 rounded-[6px] bg-[#171717] px-4 text-sm font-medium text-white transition-colors hover:bg-[#333333] disabled:opacity-50 disabled:cursor-not-allowed";
  const secondaryBtn = "inline-flex h-9 items-center justify-center gap-2 rounded-[6px] border border-[#EAEAEA] bg-white px-3 text-sm font-medium text-[#171717] transition-colors hover:bg-[#F5F5F5] disabled:opacity-50 disabled:cursor-not-allowed";
  const reportFilters = [
    { type: 'interest', value: 'yes', label: 'Interested', count: s.interested },
    { type: 'interest', value: 'no', label: 'Not Interested', count: s.not_interested },
    { type: 'interest', value: 'uncertain', label: 'Uncertain', count: s.uncertain },
    { type: 'outcome', value: 'answered', label: 'Answered', count: s.answered },
    { type: 'outcome', value: 'no-answer', label: 'No Answer', count: s.no_answer },
    { type: 'outcome', value: 'failed', label: 'Failed', count: s.call_failed },
    { type: 'outcome', value: 'pending_follow_up', label: 'Pending Follow-up', count: s.pending_follow_up },
    { type: 'interest', value: 'all', label: 'All Leads', count: s.total },
  ];

  if (authRequired) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#FAFAFA] px-6 text-[#171717]">
        <form onSubmit={onDashboardLogin} className="w-full max-w-[420px] rounded-[8px] border border-[#EAEAEA] bg-white p-6">
          <h1 className="text-[17px] font-semibold">Call Console access</h1>
          <p className="mt-2 text-[13px] text-[#666666]">Enter the dashboard API token configured by your administrator.</p>
          <input
            type="password"
            autoComplete="current-password"
            className="mt-4 h-10 w-full rounded-[6px] border border-[#EAEAEA] px-3 text-sm outline-none focus:border-[#171717]"
            value={dashboardToken}
            onChange={(e) => setDashboardToken(e.target.value)}
            required
          />
          {authError && <p className="mt-3 text-[13px] text-[#991B1B]">{authError}</p>}
          <div className="mt-4 flex gap-2">
            <button type="submit" className="h-9 rounded-[6px] bg-[#171717] px-4 text-sm font-medium text-white">Continue</button>
            <button type="button" onClick={onDashboardTokenReset} className="h-9 rounded-[6px] border border-[#EAEAEA] bg-white px-3 text-sm font-medium text-[#171717] hover:bg-[#F5F5F5]">Reset token</button>
          </div>
        </form>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#FAFAFA] text-[#171717]">
      <header className="sticky top-0 z-30 border-b border-[#EAEAEA] bg-white/95 backdrop-blur supports-[backdrop-filter]:bg-white/90">
        <div className="mx-auto flex h-[56px] max-w-[1400px] items-center justify-between gap-4 px-6">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-8 w-8 items-center justify-center rounded-[8px] border border-[#EAEAEA] bg-[#FAFAFA] text-[#171717]">
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <rect x="2" y="2" width="5" height="5" rx="1.2" fill="#171717"/>
                <rect x="9" y="2" width="5" height="5" rx="1.2" fill="#D4D4D4"/>
                <rect x="2" y="9" width="5" height="5" rx="1.2" fill="#D4D4D4"/>
                <rect x="9" y="9" width="5" height="5" rx="1.2" fill="#171717"/>
              </svg>
            </div>
            <div className="flex items-center gap-2 min-w-0">
              <h1 className="text-[15px] font-semibold tracking-[-0.01em] text-[#171717]">Call Console</h1>
              <span className="hidden sm:inline-flex items-center rounded-full border border-[#EAEAEA] bg-[#FAFAFA] px-2 py-0.5 text-[11px] font-medium font-mono text-[#666666]">Phase 1</span>
            </div>
          </div>
          <div className="flex items-center gap-3">
            {lastUpdated && <span className="hidden md:inline text-[12px] font-mono text-[#888888] tabular-nums">Updated {lastUpdated.toLocaleTimeString()}</span>}
            <select className="h-9 max-w-[280px] rounded-[6px] border border-[#EAEAEA] bg-white px-3 text-sm text-[#171717] outline-none transition-colors focus:border-[#171717]" value={selectedId} onChange={(e) => setSelectedId(e.target.value)}>
              <option value="">Select campaign</option>
              {campaigns.map((c) => <option key={c.id} value={c.id}>#{c.id} · {c.name} ({c.status})</option>)}
            </select>
            <button onClick={onRefresh} disabled={refreshing} className={secondaryBtn}>
              {refreshing ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
              <span className="hidden sm:inline">{refreshing ? 'Refreshing...' : 'Refresh'}</span>
            </button>
          </div>
        </div>
        <div className="mx-auto max-w-[1400px] px-6">
          <div className="flex gap-1 overflow-x-auto">
            {views.map((v) => {
              const Icon = v.icon;
              const activeView = active === v.key;
              return (
                <button key={v.key} onClick={() => setActive(v.key)}
                  className={`inline-flex items-center gap-2 whitespace-nowrap border-b-2 px-3 py-3 text-[13px] font-medium transition-colors ${activeView ? 'border-[#171717] text-[#171717]' : 'border-transparent text-[#666666] hover:text-[#171717]'}`}>
                  <Icon size={14} strokeWidth={1.8} /> {v.label}
                </button>
              );
            })}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1400px] space-y-6 px-6 py-6">
        {notice && <div className="flex items-start justify-between gap-3 rounded-[8px] border border-[#D1FAE5] bg-[#ECFDF5] px-4 py-3 text-[13px] text-[#065F46]"><span>{notice}</span><button onClick={() => setNotice(null)} className="text-[#065F46]/70 hover:text-[#065F46]"><X size={14} /></button></div>}
        {error && <div className="flex items-start justify-between gap-3 rounded-[8px] border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-[13px] text-[#991B1B]"><span>{error}</span><button onClick={() => setError(null)} className="text-[#991B1B]/70 hover:text-[#991B1B]"><X size={14} /></button></div>}

        {active === 'launcher' && (
          <>
            <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
              <StatCard label="Total Contacts" value={s.total ?? 0} icon={Users} active={metricFilter === 'total'} onClick={() => { setFilterOffset(0); setMetricFilter((v) => v === 'total' ? null : 'total'); }} />
              <StatCard label="Ready" value={s.ready ?? 0} icon={Clock3} active={metricFilter === 'ready'} onClick={() => { setFilterOffset(0); setMetricFilter((v) => v === 'ready' ? null : 'ready'); }} />
              <StatCard label="Called" value={s.called ?? 0} icon={Phone} active={metricFilter === 'called'} onClick={() => { setFilterOffset(0); setMetricFilter((v) => v === 'called' ? null : 'called'); }} />
              <StatCard label="Interested" value={s.interested ?? 0} icon={CheckCircle2} active={metricFilter === 'interested'} onClick={() => { setFilterOffset(0); setMetricFilter((v) => v === 'interested' ? null : 'interested'); }} />
              <StatCard label="Not Interested" value={s.not_interested ?? 0} icon={XCircle} active={metricFilter === 'not_interested'} onClick={() => { setFilterOffset(0); setMetricFilter((v) => v === 'not_interested' ? null : 'not_interested'); }} />
              <StatCard label="Uncertain" value={s.uncertain ?? 0} icon={AlertTriangle} active={metricFilter === 'uncertain'} onClick={() => { setFilterOffset(0); setMetricFilter((v) => v === 'uncertain' ? null : 'uncertain'); }} />
            </div>

            {metricFilter && (
              <div className="rounded-[8px] border border-[#EAEAEA] bg-white">
                <div className="flex items-start justify-between gap-4 border-b border-[#EAEAEA] px-5 py-4">
                  <div>
                    <div className="flex items-center gap-2">
                      <h2 className="text-[14px] font-semibold text-[#171717]">{METRIC_FILTERS[metricFilter].label}</h2>
                      <span className="rounded-full border border-[#EAEAEA] bg-[#FAFAFA] px-2 py-0.5 text-[11px] font-mono text-[#666666] tabular-nums">{filterCount}</span>
                    </div>
                    <p className="mt-1 text-[13px] text-[#666666]">{METRIC_FILTERS[metricFilter].description}{selectedCampaign ? ` · ${selectedCampaign.name}` : ''}</p>
                  </div>
                  <button onClick={() => { setMetricFilter(null); setFilterOffset(0); }} className={secondaryBtn}><X size={14} /> Close</button>
                </div>
                <div className="overflow-x-auto">
                  {filterLoading ? (
                    <div className="flex items-center gap-2 px-5 py-10 text-[13px] text-[#666666]"><Loader2 size={14} className="animate-spin" /> Loading contacts...</div>
                  ) : filterError ? (
                    <div className="px-5 py-10 text-[13px] text-[#991B1B]">{filterError}</div>
                  ) : filterContacts.length === 0 ? (
                    <div className="px-5 py-10 text-center text-[13px] text-[#666666]">No contacts in this category.</div>
                  ) : (
                    <table className="min-w-full text-[13px]">
                      <thead>
                        <tr className="border-b border-[#EAEAEA] text-left text-[#666666]">
                          <th className="px-5 py-3 font-medium">Name</th>
                          <th className="px-5 py-3 font-medium">Phone</th>
                          <th className="px-5 py-3 font-medium">Campaign</th>
                          <th className="px-5 py-3 font-medium">Call Status</th>
                          <th className="px-5 py-3 font-medium">Interest</th>
                          <th className="px-5 py-3 font-medium">Call Date</th>
                          <th className="px-5 py-3 font-medium">Duration</th>
                          <th className="px-5 py-3 font-medium">Attempts</th>
                          <th className="px-5 py-3 font-medium">Recording</th>
                          <th className="px-5 py-3 font-medium">Transcript</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filterContacts.map((c) => (
                          <tr key={c.contact_id} className="border-b border-[#F0F0F0] last:border-0 hover:bg-[#FAFAFA]">
                            <td className="px-5 py-3 text-[#171717]">{c.name || <span className="text-[#888888]">-</span>}</td>
                            <td className="px-5 py-3 font-mono text-[12px] text-[#171717] tabular-nums">{c.phone_e164 || '-'}</td>
                            <td className="px-5 py-3">{c.campaign_name}</td>
                            <td className="px-5 py-3"><Badge tone={callStatusTone(c.call_status)}>{c.call_status || 'unknown'}</Badge></td>
                            <td className="px-5 py-3"><Badge tone={interestTone(c.interest_status)}>{interestLabel(c.interest_status)}</Badge></td>
                            <td className="px-5 py-3 whitespace-nowrap">{formatDate(c.call_date)}</td>
                            <td className="px-5 py-3">{c.duration_sec ?? 0}s</td>
                            <td className="px-5 py-3">{c.attempts ?? 0}</td>
                            <td className="px-5 py-3">{c.recording_available ? 'Available' : 'Unavailable'}</td>
                            <td className="px-5 py-3">{c.transcript ? 'Available' : 'Unavailable'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
                {!filterLoading && filterCount > 100 && (
                  <div className="flex items-center justify-between border-t border-[#EAEAEA] px-5 py-3 text-[12px] text-[#666666]">
                    <span>{filterOffset + 1}-{Math.min(filterOffset + 100, filterCount)} of {filterCount}</span>
                    <div className="flex gap-2">
                      <button disabled={filterOffset === 0} onClick={() => setFilterOffset(Math.max(0, filterOffset - 100))} className={secondaryBtn}>Previous</button>
                      <button disabled={filterOffset + 100 >= filterCount} onClick={() => setFilterOffset(filterOffset + 100)} className={secondaryBtn}>Next</button>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
              <div className="rounded-[8px] border border-[#EAEAEA] bg-white p-5">
                <div className="mb-5">
                  <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-[#171717]">Campaign Setup</h2>
                  <p className="mt-1 text-[13px] text-[#666666]">Create a campaign and choose its pitch source.</p>
                </div>
                <form onSubmit={onCreateCampaign} className="space-y-4">
                  <div>
                    <label className={labelCls}>Campaign name</label>
                    <input className={inputCls} value={newCampaign.name} onChange={(e) => setNewCampaign((v) => ({ ...v, name: e.target.value }))} placeholder="e.g. Pune real-estate outreach" required />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className={labelCls}>Pitch mode</label>
                      <select className={inputCls} value={newCampaign.pitch_mode} onChange={(e) => setNewCampaign((v) => ({ ...v, pitch_mode: e.target.value }))}>
                        <option value="tts">TTS (text)</option>
                        <option value="audio_upload">Audio file upload</option>
                        <option value="audio_url">Audio URL</option>
                      </select>
                    </div>
                    <div>
                      <label className={labelCls}>Max retries</label>
                      <input type="number" min="0" max="5" className={inputCls} value={newCampaign.max_retries} onChange={(e) => setNewCampaign((v) => ({ ...v, max_retries: e.target.value }))} />
                    </div>
                  </div>
                  {newCampaign.pitch_mode === 'tts' ? (
                    <div>
                      <label className={labelCls}>Pitch text</label>
                      <textarea rows={4} className="w-full rounded-[6px] border border-[#EAEAEA] bg-white px-3 py-2 text-sm text-[#171717] placeholder:text-[#888888] outline-none transition-colors focus:border-[#171717]" value={newCampaign.pitch_text} onChange={(e) => setNewCampaign((v) => ({ ...v, pitch_text: e.target.value }))} placeholder="Hello, this is..." required />
                      <p className="mt-2 text-[12px] text-[#888888]">Text is saved, but this project does not currently generate TTS audio. Exotel flow playback must be configured separately.</p>
                    </div>
                  ) : newCampaign.pitch_mode === 'audio_upload' ? (
                    <div>
                      <label className={labelCls}>MP3 or WAV pitch</label>
                      <input type="file" accept=".mp3,.wav,audio/mpeg,audio/wav" className="block w-full text-[13px] text-[#666666] file:mr-3 file:h-9 file:rounded-[6px] file:border file:border-[#EAEAEA] file:bg-white file:px-3 file:text-[13px] file:font-medium file:text-[#171717] hover:file:bg-[#F5F5F5]" onChange={(e) => setPitchFile(e.target.files?.[0] || null)} />
                      {pitchPreviewUrl && <audio controls className="mt-3 w-full" src={pitchPreviewUrl} />}
                    </div>
                  ) : (
                    <div>
                      <label className={labelCls}>Pitch audio URL</label>
                      <input className={inputCls} value={newCampaign.pitch_audio_url} onChange={(e) => setNewCampaign((v) => ({ ...v, pitch_audio_url: e.target.value }))} placeholder="https://..." required />
                    </div>
                  )}
                  <button disabled={loading} className={primaryBtn}>Create campaign</button>
                </form>
              </div>

              <div className="space-y-6">
                <div className="rounded-[8px] border border-[#EAEAEA] bg-white p-5">
                  <div className="mb-5">
                    <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-[#171717]">Contacts Upload</h2>
                    <p className="mt-1 text-[13px] text-[#666666]">Upload CSV/XLSX with Name and Phone columns.</p>
                  </div>
                  <form onSubmit={onUpload} className="flex flex-col gap-3 sm:flex-row sm:items-end">
                    <div className="flex-1">
                      <input type="file" accept=".csv,.xlsx" className="block w-full text-[13px] text-[#666666] file:mr-3 file:h-9 file:rounded-[6px] file:border file:border-[#EAEAEA] file:bg-white file:px-3 file:text-[13px] file:font-medium file:text-[#171717] hover:file:bg-[#F5F5F5]" onChange={(e) => setUploadFile(e.target.files?.[0] || null)} />
                    </div>
                    <button disabled={loading || !selectedId} className={secondaryBtn}><Upload size={14} /> Upload</button>
                  </form>
                  <div className="mt-5 border-t border-[#EAEAEA] pt-5">
                    <p className="text-[13px] font-medium text-[#171717]">Add single contact</p>
                    <form onSubmit={onAddContact} className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <input className={inputCls} placeholder="Name (optional)" value={singleContact.name} onChange={(e) => setSingleContact((v) => ({ ...v, name: e.target.value }))} />
                      <input className={inputCls} placeholder="Phone number" value={singleContact.phone} onChange={(e) => setSingleContact((v) => ({ ...v, phone: e.target.value }))} required />
                      <button disabled={loading || !selectedId} className={secondaryBtn}>Add contact</button>
                    </form>
                  </div>
                  <div className="mt-5 border-t border-[#EAEAEA] pt-5">
                    <p className="text-[13px] font-medium text-[#171717]">Bulk paste numbers</p>
                    <textarea rows={4} className="mt-3 w-full rounded-[6px] border border-[#EAEAEA] bg-white px-3 py-2 text-sm text-[#171717] placeholder:text-[#888888] outline-none transition-colors focus:border-[#171717]" placeholder="Paste numbers separated by lines, commas, or semicolons" value={bulkNumbers} onChange={(e) => setBulkNumbers(e.target.value)} />
                    <p className="mt-2 text-[12px] text-[#666666]">Valid: {bulkPreview.valid} · Invalid: {bulkPreview.invalid} · Duplicates: {bulkPreview.duplicates}</p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button type="button" disabled={loading || !selectedId || bulkPreview.valid === 0} onClick={() => onBulkAdd(false)} className={secondaryBtn}>Add contacts</button>
                      <button type="button" disabled={loading || !selectedId || bulkPreview.valid === 0} onClick={() => onBulkAdd(true)} className={primaryBtn}><Play size={14} /> Add &amp; Run Caller</button>
                    </div>
                  </div>
                </div>

                <div className="rounded-[8px] border border-[#EAEAEA] bg-white p-5">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-[#171717]">Run Caller</h2>
                      <p className="mt-1 text-[13px] text-[#666666]">Starts the existing campaign runner for eligible contacts.</p>
                      {selectedCampaign && <p className="mt-3 text-[12px] text-[#666666]">Selected: <span className="font-medium text-[#171717]">#{selectedCampaign.id} {selectedCampaign.name}</span> <span className="text-[#888888]">·</span> status <span className="font-mono text-[12px] text-[#171717]">{selectedCampaign.status}</span></p>}
                    </div>
                    <button onClick={onStart} disabled={loading || !selectedId} className={primaryBtn}>
                      <Play size={14} /> Run Caller
                    </button>
                  </div>
                  <div className="mt-4 rounded-[6px] border border-[#FDE68A] bg-[#FFFBEB] px-3 py-2.5 text-[12px] text-[#92400E]">
                    Real calls require complete Exotel configuration and consent for calls and recording. Upload pitches as mono 8 kHz MP3 or 16-bit PCM WAV. Simulation requires EXOTEL_DEV_MODE=true and NODE_ENV=development.
                  </div>
                </div>
              </div>
            </div>
          </>
        )}

        {active === 'runs' && (
          <div className="rounded-[8px] border border-[#EAEAEA] bg-white">
            <div className="flex items-center justify-between gap-4 border-b border-[#EAEAEA] px-5 py-4">
              <div>
                <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-[#171717]">Recent Runs</h2>
                <p className="mt-1 text-[13px] text-[#666666]">Batch/run history for the selected campaign.</p>
              </div>
              <button onClick={() => refreshSelected().catch((e) => setError(e.message))} className={secondaryBtn}><RefreshCw size={14} /> Refresh</button>
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full text-[13px]">
                <thead>
                  <tr className="border-b border-[#EAEAEA] text-left text-[#666666]">
                    <th className="px-5 py-3 font-medium">Run</th>
                    <th className="px-5 py-3 font-medium">Status</th>
                    <th className="px-5 py-3 font-medium">Started</th>
                    <th className="px-5 py-3 font-medium">Last activity</th>
                    <th className="px-5 py-3 font-medium">Progress</th>
                    <th className="px-5 py-3 font-medium">Completion</th>
                  </tr>
                </thead>
                <tbody>
                  {runs.length === 0 && <tr><td colSpan={6} className="px-5 py-10 text-center text-[13px] text-[#666666]">No runs yet. Select a campaign and click Run Caller.</td></tr>}
                  {runs.map((r) => (
                    <tr key={r.run_id} className="border-b border-[#F0F0F0] last:border-0 hover:bg-[#FAFAFA]">
                      <td className="px-5 py-3 font-mono text-[12px] text-[#171717]">{r.run_id}</td>
                      <td className="px-5 py-3"><Badge tone={r.status === 'completed' ? 'green' : r.status === 'running' ? 'blue' : r.status === 'paused' ? 'amber' : 'neutral'}>{r.status}</Badge></td>
                      <td className="px-5 py-3 font-mono text-[12px] text-[#666666] tabular-nums">{formatDate(r.started_at)}</td>
                      <td className="px-5 py-3 font-mono text-[12px] text-[#666666] tabular-nums">{formatDate(r.last_activity_at)}</td>
                      <td className="px-5 py-3 font-mono text-[12px] text-[#171717] tabular-nums">{r.completed + r.failed}/{r.total_contacts} done <span className="text-[#888888]">({r.initiated || 0} initiated, {r.dialing} active, {r.queued ?? r.ready} queued)</span></td>
                      <td className="px-5 py-3">
                        <div className="flex items-center gap-3">
                          <div className="h-1.5 w-28 rounded-full bg-[#F0F0F0]"><div className="h-1.5 rounded-full bg-[#171717]" style={{ width: `${Math.round((r.completion_ratio || 0) * 100)}%` }} /></div>
                          <span className="font-mono text-[12px] text-[#666666] tabular-nums">{Math.round((r.completion_ratio || 0) * 100)}%</span>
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
              <div className="rounded-[8px] border border-[#EAEAEA] bg-white p-4">
                <p className="text-[11px] font-medium uppercase tracking-[0.08em] text-[#666666]">Dialing</p>
                <p className="mt-2 text-[24px] font-semibold font-mono tabular-nums text-[#171717]">{run?.dialing ?? 0}</p>
              </div>
              <div className="rounded-[8px] border border-[#EAEAEA] bg-white p-4">
                <p className="text-[11px] font-medium uppercase tracking-[0.08em] text-[#666666]">Pitch playback</p>
                <p className="mt-2 text-[18px] font-semibold text-[#888888]">Unavailable</p>
              </div>
              <div className="rounded-[8px] border border-[#EAEAEA] bg-white p-4">
                <p className="text-[11px] font-medium uppercase tracking-[0.08em] text-[#666666]">Response capture</p>
                <p className="mt-2 text-[18px] font-semibold text-[#888888]">Not reported</p>
              </div>
              <div className="rounded-[8px] border border-[#EAEAEA] bg-white p-4">
                <p className="text-[11px] font-medium uppercase tracking-[0.08em] text-[#666666]">Ready queue</p>
                <p className="mt-2 text-[24px] font-semibold font-mono tabular-nums text-[#171717]">{run?.ready ?? s.ready ?? 0}</p>
              </div>
            </div>
            <div className="rounded-[8px] border border-[#EAEAEA] bg-white">
              <div className="flex items-center justify-between gap-4 border-b border-[#EAEAEA] px-5 py-4">
                <div>
                  <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-[#171717]">Live Pipeline Monitor</h2>
                  <p className="mt-1 text-[13px] text-[#666666]">Phase 1 view derived from contact states (auto-refreshes every 5s while open).</p>
                </div>
                <Badge tone={selectedCampaign?.status === 'running' ? 'blue' : 'neutral'}>{selectedCampaign?.status || 'no campaign'}</Badge>
              </div>
              <div className="grid grid-cols-1 gap-4 p-5 md:grid-cols-3">
                {[
                  { title: 'Dialing', desc: 'Contacts currently being dialed / awaiting provider callback.', count: run?.dialing ?? 0 },
                  { title: 'Pitch Playback', desc: 'The current flow does not report media playback state.', count: 'Unavailable' },
                  { title: 'Response Capture', desc: 'DTMF callback state is not exposed as a live pipeline stage.', count: 'Not reported' },
                ].map((col) => (
                  <div key={col.title} className="rounded-[8px] border border-[#EAEAEA] bg-[#FAFAFA] p-4">
                    <div className="flex items-center justify-between">
                      <h3 className="text-[13px] font-medium text-[#171717]">{col.title}</h3>
                      <span className="font-mono text-[18px] font-semibold text-[#171717] tabular-nums">{col.count}</span>
                    </div>
                    <p className="mt-2 text-[13px] leading-relaxed text-[#666666]">{col.desc}</p>
                  </div>
                ))}
              </div>
              <div className="border-t border-[#EAEAEA] px-5 py-4 text-[13px] text-[#666666]">
                <span className="font-medium text-[#171717]">Concurrency note:</span> The in-process runner uses a small concurrency cap (default 2) and respects <code className="rounded bg-[#F5F5F5] px-1.5 py-0.5 font-mono text-[12px] text-[#171717]">max_retries</code>. Move to Redis/BullMQ for production-grade worker concurrency.
              </div>
            </div>
          </div>
        )}

        {active === 'leads' && (
          <div className="rounded-[8px] border border-[#EAEAEA] bg-white">
            <div className="flex flex-col gap-3 border-b border-[#EAEAEA] px-5 py-4 md:flex-row md:items-center md:justify-between">
              <div>
                <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-[#171717]">Leads & Reporting</h2>
                <p className="mt-1 text-[13px] text-[#666666]">Campaign contacts with actual call outcomes, interest, recording, and transcript data.</p>
              </div>
              <div className="flex items-center gap-2">
                <button onClick={exportLeadsCsv} className={secondaryBtn}><Download size={14} /> Export CSV</button>
                <button onClick={() => refreshLeads().catch((e) => setError(e.message))} className={secondaryBtn}><RefreshCw size={14} /> Refresh</button>
              </div>
            </div>
            <div className="flex flex-col gap-3 border-b border-[#EAEAEA] px-5 py-4 md:flex-row md:items-center md:justify-between">
              <div className="flex flex-wrap gap-2">
                {reportFilters.map((filter) => {
                  const selected = filter.type === 'interest'
                    ? leadFilter === filter.value && leadOutcome === 'all'
                    : leadOutcome === filter.value;
                  return (
                  <button key={`${filter.type}-${filter.value}`} onClick={() => {
                    if (filter.type === 'interest') {
                      setLeadFilter(filter.value);
                      setLeadOutcome('all');
                    } else {
                      setLeadFilter('all');
                      setLeadOutcome(filter.value);
                    }
                  }} className={`h-8 rounded-[6px] px-3 text-[13px] font-medium transition-colors ${selected ? 'bg-[#171717] text-white' : 'border border-[#EAEAEA] bg-white text-[#666666] hover:bg-[#F5F5F5] hover:text-[#171717]'}`}>{filter.label} <span className="ml-1 font-mono tabular-nums">{filter.count ?? 0}</span></button>
                  );
                })}
              </div>
              <div className="relative w-full md:w-80">
                <Search size={14} className="absolute left-3 top-2.5 text-[#888888]" />
                <input className="h-9 w-full rounded-[6px] border border-[#EAEAEA] bg-white py-2 pl-9 pr-3 text-sm text-[#171717] placeholder:text-[#888888] outline-none transition-colors focus:border-[#171717]" placeholder="Search name / phone / transcript" value={leadSearch} onChange={(e) => setLeadSearch(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && refreshLeads().catch((err) => setError(err.message))} />
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full text-[13px]">
                <thead>
                  <tr className="border-b border-[#EAEAEA] text-left text-[#666666]">
                    <th className="px-4 py-3 font-medium w-10"></th>
                    <th className="px-4 py-3 font-medium">Name</th>
                    <th className="px-4 py-3 font-medium">Phone</th>
                    <th className="px-4 py-3 font-medium">Campaign</th>
                    <th className="px-4 py-3 font-medium">Interest</th>
                    <th className="px-4 py-3 font-medium">Call</th>
                    <th className="px-4 py-3 font-medium">Duration</th>
                    <th className="px-4 py-3 font-medium">Last call</th>
                  </tr>
                </thead>
                <tbody>
                  {leads.length === 0 && <tr><td colSpan={8} className="px-5 py-10 text-center text-[13px] text-[#666666]">No leads found for this filter.</td></tr>}
                  {leads.map((l) => {
                    const open = expandedLead === l.contact_id;
                    return (
                      <React.Fragment key={`${l.contact_id}-${l.call_log_id || 'none'}`}>
                        <tr className="border-b border-[#F0F0F0] hover:bg-[#FAFAFA]">
                          <td className="px-4 py-3">
                            <button onClick={() => setExpandedLead(open ? null : l.contact_id)} className="rounded-[4px] p-1 text-[#666666] hover:bg-[#F5F5F5] hover:text-[#171717]">{open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</button>
                          </td>
                          <td className="px-4 py-3 font-medium text-[#171717]">{l.name || '-'}</td>
                          <td className="px-4 py-3 font-mono text-[12px] text-[#171717] tabular-nums">{l.phone_e164}</td>
                          <td className="px-4 py-3">{l.campaign_name}</td>
                          <td className="px-4 py-3"><Badge tone={interestTone(l.interest_status)}>{interestLabel(l.interest_status)}</Badge></td>
                          <td className="px-4 py-3"><Badge tone={callStatusTone(l.call_status)}>{l.call_status}</Badge></td>
                          <td className="px-4 py-3 font-mono text-[12px] text-[#666666] tabular-nums">{l.duration_sec ?? 0}s</td>
                          <td className="px-4 py-3 font-mono text-[12px] text-[#666666] tabular-nums">{formatDate(l.last_call_at || l.updated_at)}</td>
                        </tr>
                        {open && (
                          <tr className="border-b border-[#F0F0F0] bg-[#FAFAFA]">
                            <td></td>
                            <td colSpan={7} className="px-4 py-4">
                              <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
                                <div>
                                  <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#666666]">Recording</p>
                                  {l.recording_available ? (
                                    recordingUrls[l.contact_id] ? (
                                      <audio controls className="mt-2 w-full" src={recordingUrls[l.contact_id]} />
                                    ) : (
                                      <button onClick={() => loadRecording(l.contact_id)} className="mt-2 rounded-[6px] border border-[#EAEAEA] bg-white px-3 py-2 text-[13px] font-medium hover:bg-[#F5F5F5]">Load secure recording</button>
                                    )
                                  ) : <p className="mt-2 text-[13px] text-[#888888]">No consented completed recording is available.</p>}
                                  <p className="mt-2 break-all font-mono text-[11px] text-[#888888]">Provider SID: <span className="text-[#666666]">{l.provider_call_sid || '-'}</span></p>
                                  <p className="mt-1 text-[12px] text-[#666666]">DTMF response: <span className="font-mono text-[#171717]">{l.dtmf_input || 'Unavailable'}</span> · Follow-up: <span className="text-[#171717]">{l.pending_follow_up ? 'Pending' : 'No'}</span></p>
                                </div>
                                <div>
                                  <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#666666]">Transcript</p>
                                  <p className="mt-2 whitespace-pre-wrap rounded-[6px] border border-[#EAEAEA] bg-white p-3 text-[13px] leading-relaxed text-[#171717]">{l.transcript || 'No transcript available.'}</p>
                                  <p className="mt-2 text-[12px] text-[#666666]"><span className="font-medium text-[#171717]">Source:</span> {l.interest_source || 'Unavailable'} · <span className="font-medium text-[#171717]">Reason:</span> {l.classification_reason || '-'}</p>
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
          <div className="rounded-[8px] border border-[#EAEAEA] bg-white">
            <div className="flex items-center justify-between gap-4 border-b border-[#EAEAEA] px-5 py-4">
              <div>
                <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-[#171717]">Orphan Webhooks</h2>
                <p className="mt-1 text-[13px] text-[#666666]">Unmatched provider_call_sid events for diagnosis (auto-captured by webhook handlers).</p>
              </div>
              <button onClick={() => refreshOrphans().catch((e) => setError(e.message))} className={secondaryBtn}><RefreshCw size={14} /> Refresh</button>
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full text-[13px]">
                <thead>
                  <tr className="border-b border-[#EAEAEA] text-left text-[#666666]">
                    <th className="px-5 py-3 font-medium">Received</th>
                    <th className="px-5 py-3 font-medium">Event</th>
                    <th className="px-5 py-3 font-medium">Provider Call SID</th>
                    <th className="px-5 py-3 font-medium">Payload</th>
                  </tr>
                </thead>
                <tbody>
                  {orphans.length === 0 && <tr><td colSpan={4} className="px-5 py-10 text-center text-[13px] text-[#666666]">No orphan webhooks logged.</td></tr>}
                  {orphans.map((o) => (
                    <tr key={o.id} className="border-b border-[#F0F0F0] align-top last:border-0">
                      <td className="whitespace-nowrap px-5 py-3 font-mono text-[12px] text-[#666666] tabular-nums">{formatDate(o.received_at)}</td>
                      <td className="px-5 py-3"><Badge tone="amber">{o.event_type || 'unknown'}</Badge></td>
                      <td className="px-5 py-3 font-mono text-[12px] text-[#171717]">{o.provider_call_sid || '-'}</td>
                      <td className="px-5 py-3"><pre className="max-w-2xl overflow-auto rounded-[6px] border border-[#EAEAEA] bg-[#FAFAFA] p-3 font-mono text-[11px] leading-relaxed text-[#666666]">{JSON.stringify(o.payload, null, 2)}</pre></td>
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
