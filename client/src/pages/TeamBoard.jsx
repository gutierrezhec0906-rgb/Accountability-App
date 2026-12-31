import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { collection, getDocs, query, where, doc, getDoc, setDoc } from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { db } from '../firebase';
import { useAuth } from '../context/AuthContext';
import { RecommitBadge } from '../components/DateStatus';
import { exportTeamActionsToExcel, exportTeamAllActionsToExcel } from '../utils/excelExport';

const REFRESH_INTERVAL = 60;

function computeStatus(dueDate, recommitmentDate) {
  const active = recommitmentDate || dueDate;
  if (!active) return { label: 'Green', color: '#22c55e', bg: '#dcfce7', text: '#15803d', overdue: false, daysLeft: null };
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const due   = new Date(active + 'T00:00:00');
  const days  = Math.round((due - today) / 86400000);
  if (days < 0)  return { label: 'Red',    color: '#ef4444', bg: '#fee2e2', text: '#dc2626', overdue: true,  daysLeft: days };
  if (days <= 5) return { label: 'Yellow', color: '#eab308', bg: '#fef9c3', text: '#b45309', overdue: false, daysLeft: days };
  return           { label: 'Green',  color: '#22c55e', bg: '#dcfce7', text: '#15803d', overdue: false, daysLeft: days };
}

// Tiered color for the % Closed On Time metric: ≤40 red, 41–75 orange,
// 76–90 yellow, 91–100 green.
function pctClosedOnTimeColor(pct) {
  if (pct <= 40) return '#f87171';
  if (pct <= 75) return '#fb923c';
  if (pct <= 90) return '#fbbf24';
  return '#4ade80';
}

const SELECT_STYLE = {
  padding: '5px 10px', borderRadius: 8, fontSize: '0.78rem', fontWeight: 700,
  border: '1.5px solid rgba(255,255,255,0.12)', background: 'rgba(255,255,255,0.06)',
  color: 'rgba(255,255,255,0.75)', cursor: 'pointer', outline: 'none',
};

// Seasonal touch (Dec) — a handful of snowflakes that only fall around the
// company logo, not the whole header. Generated once at module load so every
// render uses the same positions/timings instead of restarting the animation.
const SNOWFLAKES = Array.from({ length: 10 }, () => ({
  left: Math.round(Math.random() * 100),
  duration: (3 + Math.random() * 2.5).toFixed(2),
  delay: (Math.random() * 4).toFixed(2),
  size: Math.round(7 + Math.random() * 6),
}));

// Generic Pareto chart (bars sorted high→low + cumulative % line + 80%
// reference line), dark-themed to match this page. Mirrors the pattern used
// for the Waste Pareto Chart in Lean.jsx, generalized to any {label, count}[]
// data instead of a fixed waste-type enum.
function ParetoChart({ data, barColor = '#60a5fa' }) {
  const rows = (data || []).filter(d => d.count > 0).sort((a, b) => b.count - a.count);
  const total = rows.reduce((s, d) => s + d.count, 0);
  if (total === 0) return null;

  const W = 640, H = 230, padL = 36, padR = 40, padT = 16, padB = 52;
  const chartW = W - padL - padR, chartH = H - padT - padB;
  const maxCount = Math.max(...rows.map(d => d.count));
  const bw = chartW / rows.length;

  let cum = 0;
  const pts = rows.map((d) => {
    cum += d.count;
    const cumPct = (cum / total) * 100;
    return { ...d, cumPct };
  }).map((d, i) => ({ ...d, x: padL + bw * i + bw / 2, cy: padT + chartH - (d.cumPct / 100) * chartH }));
  const y80 = padT + chartH - 0.8 * chartH;

  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', height: 'auto', overflow: 'visible' }}>
      {[0, 25, 50, 75, 100].map(p => {
        const gy = padT + chartH - (p / 100) * chartH;
        return <g key={p}>
          <line x1={padL} y1={gy} x2={padL + chartW} y2={gy} stroke="rgba(255,255,255,0.08)" strokeWidth="1" />
          <text x={padL + chartW + 5} y={gy + 3} fontSize="8" fill="rgba(255,255,255,0.3)">{p}%</text>
        </g>;
      })}
      <line x1={padL} y1={y80} x2={padL + chartW} y2={y80} stroke="#f87171" strokeWidth="1.3" strokeDasharray="5 4" />
      <text x={padL + 2} y={y80 - 4} fontSize="8" fontWeight="700" fill="#f87171">80% — focus here ↑</text>
      {pts.map((d, i) => {
        const bh = (d.count / maxCount) * chartH;
        const withinVital = d.cumPct <= 80 || i === 0;
        return <g key={d.label}>
          <rect x={d.x - bw * 0.35} y={padT + chartH - bh} width={bw * 0.7} height={bh}
            fill={withinVital ? barColor : 'rgba(255,255,255,0.25)'} rx="2" />
          <text x={d.x} y={padT + chartH - bh - 4} fontSize="9" fontWeight="700" fill="white" textAnchor="middle">{d.count}</text>
          <text x={d.x} y={padT + chartH + 16} fontSize="8" fill="rgba(255,255,255,0.55)" textAnchor="middle">
            {d.label.length > 14 ? d.label.slice(0, 13) + '…' : d.label}
          </text>
        </g>;
      })}
      <polyline points={pts.map(d => `${d.x},${d.cy}`).join(' ')} fill="none" stroke="#2dd4bf" strokeWidth="2" />
      {pts.map(d => <circle key={d.label} cx={d.x} cy={d.cy} r="3" fill="#2dd4bf" />)}
    </svg>
  );
}

// Tally a list of items into [{label, count}] by a key function, sorted
// high→low. Used for the deterministic (no-AI) breakdowns in the AI report.
function tallyBy(items, keyFn) {
  const counts = new Map();
  items.forEach(it => {
    const key = (keyFn(it) || '').trim() || 'Unassigned';
    counts.set(key, (counts.get(key) || 0) + 1);
  });
  return Array.from(counts.entries()).map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count);
}

export default function TeamBoard() {
  const { i18n } = useTranslation();
  const { userProfile } = useAuth();
  const navigate = useNavigate();

  useEffect(() => {
    function onKeyDown(e) { if (e.key === 'Escape') navigate(-1); }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [navigate]);
  const [actions, setActions]       = useState([]);
  const [allActions, setAllActions] = useState([]); // open + closed, every team member — export only, not shown on screen
  const [loading, setLoading]       = useState(true);
  const [lastRefresh, setLastRefresh] = useState(null);
  const [countdown, setCountdown]   = useState(REFRESH_INTERVAL);
  const [companyLogoUrl, setCompanyLogoUrl] = useState('');

  // AI Report — on-demand, run-when-asked analysis of the currently open actions
  const [aiReport, setAiReport] = useState(null); // { categories: [{label,count}], byResponsible, byCreator, insights, analyzedCount, totalCount }
  const [aiReportLoading, setAiReportLoading] = useState(false);
  const [aiReportRunningScope, setAiReportRunningScope] = useState(null); // 'open' | 'closed' while a report is in flight
  const [aiReportError, setAiReportError] = useState('');

  // Filters
  const [filterStatus,  setFilterStatus]  = useState('All');
  const [sortBy,        setSortBy]        = useState('status');   // status | date-asc | date-desc | alpha | creator | responsible
  const [creatorFilter, setCreatorFilter] = useState('All');
  const [respFilter,    setRespFilter]    = useState('All');

  const fetchAll = useCallback(async () => {
    const companyId = userProfile?.companyId;
    if (!companyId) return;
    try {
      const snap = await getDocs(query(collection(db, 'users'), where('companyId', '==', companyId)));
      const open = [];
      const all = [];
      snap.forEach(docSnap => {
        const data = docSnap.data();
        const name = data.displayName || data.email || 'Unknown';
        (data.visualBoard || []).forEach(item => {
          const enriched = { ...item, ownerName: name, ownerUid: docSnap.id };
          all.push(enriched);
          if (!item.closed) open.push(enriched);
        });
      });
      setActions(open);
      setAllActions(all);
      setLastRefresh(new Date());
      setCountdown(REFRESH_INTERVAL);
    } catch (e) {
      console.error('Team board fetch error', e);
    }
    setLoading(false);
  }, [userProfile?.companyId]);

  useEffect(() => {
    fetchAll();
    const interval = setInterval(fetchAll, REFRESH_INTERVAL * 1000);
    return () => clearInterval(interval);
  }, [fetchAll]);

  useEffect(() => {
    const companyId = userProfile?.companyId;
    if (!companyId) { setCompanyLogoUrl(''); return; }
    getDoc(doc(db, 'companies', companyId))
      .then(snap => setCompanyLogoUrl(snap.exists() ? (snap.data().logoUrl || '') : ''))
      .catch(() => setCompanyLogoUrl(''));
  }, [userProfile?.companyId]);

  // Leaders/managers/admins can remove any team action from the monitor. Actions
  // live in their CREATOR's user doc, so we delete from the owner's document —
  // this fixes the case where an action created by another teammate lingers here.
  const canManage = userProfile?.isAdmin || userProfile?.role === 'Leader' || userProfile?.role === 'Manager';
  async function deleteAction(item) {
    if (!window.confirm(`Delete "${item.title}" from ${item.ownerName}'s board? This removes it for everyone and cannot be undone.`)) return;
    try {
      const ref = doc(db, 'users', item.ownerUid);
      const snap = await getDoc(ref);
      const board = snap.exists() ? (snap.data().visualBoard || []) : [];
      await setDoc(ref, { visualBoard: board.filter(i => i.id !== item.id) }, { merge: true });
      setActions(prev => prev.filter(a => !(a.ownerUid === item.ownerUid && a.id === item.id)));
    } catch (e) {
      console.error('Delete failed', e);
      alert('Could not delete this action (check permissions): ' + (e?.message || e));
    }
  }

  useEffect(() => {
    const tick = setInterval(() => setCountdown(c => (c <= 1 ? REFRESH_INTERVAL : c - 1)), 1000);
    return () => clearInterval(tick);
  }, [lastRefresh]);

  const enriched = actions.map(a => ({ ...a, st: computeStatus(a.dueDate, a.recommitmentDate) }));

  // "Run AI Report" — the AI only supplies a theme/category per action (the
  // one thing genuinely not computable from existing fields); the
  // by-Responsible and by-Creator breakdowns below are plain deterministic
  // tallies over the source list, same data the AI is given as grounding
  // context for its narrative. scope 'open' analyzes the currently open
  // actions shown on screen; scope 'closed' analyzes every closed action
  // across the whole team (from allActions, fetched for the Export All
  // button) so the narrative can speak to how work actually gets finished.
  async function runAiReport(scope = 'open') {
    const isClosed = scope === 'closed';
    const source = isClosed ? allActions.filter(a => a.closed) : enriched;
    if (!source.length) { setAiReportError(isClosed ? 'No closed actions to analyze.' : 'No open actions to analyze.'); return; }
    setAiReportLoading(true);
    setAiReportRunningScope(scope);
    setAiReportError('');
    try {
      const sample = source.slice(0, 150);
      const payload = sample.map(a => ({
        title: a.title || '',
        owner: a.owner || '',
        ownerName: a.ownerName || '',
        dueDate: a.recommitmentDate || a.dueDate || '',
        recommitmentCount: a.recommitmentCount || 0,
        ...(isClosed ? { closedOnTime: !!a.closedOnTime } : { overdue: !!a.st?.overdue }),
      }));
      const byResponsible = tallyBy(source, a => a.owner);
      const byResponsibleSummary = byResponsible.slice(0, 15).map(r => ({ name: r.label, count: r.count }));
      const fn = httpsCallable(getFunctions(), 'teamActionsAiReport');
      const res = await fn({ actions: payload, byResponsibleSummary, companyName: userProfile?.companyName, language: i18n.language, scope });

      const categoriesRaw = Array.isArray(res.data?.categories) ? res.data.categories : [];
      const catCounts = new Map();
      categoriesRaw.forEach(c => { const key = c || 'Uncategorized'; catCounts.set(key, (catCounts.get(key) || 0) + 1); });
      const categories = Array.from(catCounts.entries()).map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count);

      setAiReport({
        scope,
        categories,
        byResponsible,
        byCreator: tallyBy(source, a => a.ownerName),
        insights: res.data?.insights || '',
        analyzedCount: res.data?.analyzedCount || payload.length,
        totalCount: res.data?.totalCount || source.length,
      });
    } catch (e) {
      setAiReportError(e?.message || 'AI report failed — try again.');
    }
    setAiReportLoading(false);
    setAiReportRunningScope(null);
  }

  const counts = { Green: 0, Yellow: 0, Red: 0 };
  enriched.forEach(a => { if (counts[a.st.label] !== undefined) counts[a.st.label]++; });

  // Build dropdown options
  const creators     = ['All', ...Array.from(new Set(enriched.map(a => a.ownerName).filter(Boolean))).sort()];
  const responsibles = ['All', ...Array.from(new Set(enriched.map(a => (a.owner || '').trim()).filter(Boolean))).sort()];

  // Apply filters
  const statusOrder = { Red: 0, Yellow: 1, Green: 2 };
  const filtered = enriched
    .filter(a => filterStatus === 'All' || a.st.label === filterStatus)
    .filter(a => creatorFilter === 'All' || a.ownerName === creatorFilter)
    .filter(a => respFilter === 'All' || (a.owner || '').trim() === respFilter)
    .sort((a, b) => {
      if (sortBy === 'status')    return statusOrder[a.st.label] - statusOrder[b.st.label] || ((a.dueDate || '') < (b.dueDate || '') ? -1 : 1);
      if (sortBy === 'date-asc')  return (a.dueDate || '') < (b.dueDate || '') ? -1 : 1;
      if (sortBy === 'date-desc') return (a.dueDate || '') > (b.dueDate || '') ? -1 : 1;
      if (sortBy === 'alpha')     return (a.title || '').localeCompare(b.title || '');
      if (sortBy === 'creator')   return (a.ownerName || '').localeCompare(b.ownerName || '');
      if (sortBy === 'responsible') return (a.owner || '').localeCompare(b.owner || '');
      return 0;
    });

  const statusBar = [
    { label: 'All',    count: enriched.length, color: '#93c5fd', bg: 'rgba(147,197,253,0.15)' },
    { label: 'Red',    count: counts.Red,       color: '#f87171', bg: 'rgba(248,113,113,0.15)' },
    { label: 'Yellow', count: counts.Yellow,    color: '#fbbf24', bg: 'rgba(251,191,36,0.15)'  },
    { label: 'Green',  count: counts.Green,     color: '#4ade80', bg: 'rgba(74,222,128,0.15)'  },
  ];

  // Closed-action metrics across the whole team (allActions includes closed
  // items; the on-screen list above is open-only). % on time = closed on
  // time ÷ total closed. Avg recommitments = total recommitments logged on
  // closed actions ÷ total closed — how much back-and-forth it typically
  // took before an action actually got closed.
  const closedActions = allActions.filter(a => a.closed);
  const closedOnTimeCount = closedActions.filter(a => a.closedOnTime).length;
  const pctClosedOnTime = closedActions.length ? Math.round((closedOnTimeCount / closedActions.length) * 100) : null;
  const totalRecommitsOnClosed = closedActions.reduce((sum, a) => sum + (a.recommitmentCount || 0), 0);
  const avgRecommitsPerClosed = closedActions.length ? (totalRecommitsOnClosed / closedActions.length).toFixed(1) : null;

  const hasActiveFilter = filterStatus !== 'All' || creatorFilter !== 'All' || respFilter !== 'All' || sortBy !== 'status';

  function clearFilters() {
    setFilterStatus('All');
    setCreatorFilter('All');
    setRespFilter('All');
    setSortBy('status');
  }

  return (
    <div style={{ height: '100vh', overflow: 'hidden', background: '#0b1120', fontFamily: 'Inter, system-ui, sans-serif', display: 'flex', flexDirection: 'column' }}>

      {/* ── Header ── */}
      <div style={{ background: '#0f2044', borderBottom: '1px solid #1e3a6e', padding: '12px 32px', display: 'flex', alignItems: 'center', gap: 20, flexShrink: 0 }}>
        <button onClick={() => navigate(-1)} title="Exit (Esc)"
          style={{ padding: '6px 14px', borderRadius: 8, background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.12)', color: 'rgba(255,255,255,0.7)', fontSize: '0.78rem', cursor: 'pointer', fontWeight: 700, flexShrink: 0 }}>
          ← Exit
        </button>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flex: 1 }}>
          <div style={{ width: 38, height: 38, borderRadius: 10, background: 'linear-gradient(135deg,#ef4444,#b91c1c)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1.2rem', flexShrink: 0 }}>📋</div>
          <div>
            <h1 style={{ margin: 0, color: 'white', fontSize: '1.25rem', fontWeight: 900, letterSpacing: '-0.02em', lineHeight: 1 }}>Team Action Tracker</h1>
            {userProfile?.companyName && <p style={{ margin: '2px 0 0', color: 'rgba(255,255,255,0.45)', fontSize: '0.78rem', fontWeight: 500 }}>{userProfile.companyName}</p>}
          </div>
          {companyLogoUrl && (
            <>
              <div style={{ width: 1, height: 36, background: 'rgba(255,255,255,0.12)', flexShrink: 0 }} />
              <div style={{ position: 'relative', flexShrink: 0 }}>
                <img src={companyLogoUrl} alt={`${userProfile?.companyName || 'Company'} logo`}
                  style={{ height: 52, maxWidth: 180, width: 'auto', borderRadius: 8, objectFit: 'contain', background: 'white', padding: '4px 8px', display: 'block' }} />

                {/* New Year banner — remove entirely by 2027-01-08 (one-off, not recurring like the hat) */}
                <div style={{
                  position: 'absolute', top: -20, left: '50%', transform: 'translateX(-50%)',
                  whiteSpace: 'nowrap', fontSize: '0.64rem', fontWeight: 900, color: '#fbbf24',
                  textShadow: '0 1px 3px rgba(0,0,0,0.6)', letterSpacing: '0.02em',
                  pointerEvents: 'none', zIndex: 3,
                }}>
                  🎉 Happy New Year 2027 🎉
                </div>

                {/* Santa hat removed for the season — re-add around Dec 2027.
                    Was an SVG here, perched top-left, rotate(-20deg):
                      <path d="M2 27 Q1 9 19 3 Q28 0 31 10 L31 21 L3 21 Q2 21 2 27 Z" fill="#dc2626" stroke="#991b1b" strokeWidth="0.6" />
                      <rect x="0" y="19" width="33" height="7" rx="3.5" fill="white" />
                      <circle cx="31" cy="8" r="4.5" fill="white" />
                    See commit b9a846d for the full original snippet. */}

                {/* Snow, confined to the logo's footprint */}
                <div style={{ position: 'absolute', inset: 0, overflow: 'visible', pointerEvents: 'none', zIndex: 1 }}>
                  {SNOWFLAKES.map((s, i) => (
                    <span key={i} className="logo-snowflake" style={{
                      left: `${s.left}%`, fontSize: s.size,
                      animationDuration: `${s.duration}s`, animationDelay: `${s.delay}s`,
                    }}>❄</span>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>

        {/* Status filter pills */}
        <div style={{ display: 'flex', gap: 8 }}>
          {statusBar.map(s => (
            <button key={s.label} onClick={() => setFilterStatus(s.label)} style={{
              padding: '6px 18px', borderRadius: 9999, fontSize: '0.78rem', fontWeight: 800,
              border: `1.5px solid ${filterStatus === s.label ? s.color : 'rgba(255,255,255,0.1)'}`,
              background: filterStatus === s.label ? s.bg : 'transparent',
              color: filterStatus === s.label ? s.color : 'rgba(255,255,255,0.5)',
              cursor: 'pointer', transition: 'all 0.15s',
            }}>
              {s.label}&nbsp;<span style={{ fontWeight: 900 }}>{s.count}</span>
            </button>
          ))}
        </div>

        {/* Live indicator */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <div style={{ width: 8, height: 8, borderRadius: '50%', background: '#22c55e', boxShadow: '0 0 8px #22c55e', animation: 'pulse 2s infinite' }} />
            <span style={{ color: 'rgba(255,255,255,0.45)', fontSize: '0.72rem' }}>Live · {countdown}s</span>
          </div>
          <button onClick={fetchAll} style={{ padding: '5px 14px', borderRadius: 8, background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.12)', color: 'rgba(255,255,255,0.6)', fontSize: '0.72rem', cursor: 'pointer', fontWeight: 700 }}>
            ↻ Refresh
          </button>
          <button
            onClick={() => exportTeamActionsToExcel(filtered, `team-action-tracker-${new Date().toISOString().split('T')[0]}.xlsx`, userProfile?.companyName)}
            title="Download the actions currently shown as an Excel file you can share"
            style={{ padding: '5px 14px', borderRadius: 8, background: 'rgba(34,197,94,0.12)', border: '1px solid rgba(34,197,94,0.3)', color: '#4ade80', fontSize: '0.72rem', cursor: 'pointer', fontWeight: 700, whiteSpace: 'nowrap' }}>
            📥 Export to Excel
          </button>
          <button
            onClick={() => exportTeamAllActionsToExcel(allActions, `all-team-actions-${new Date().toISOString().split('T')[0]}.xlsx`, userProfile?.companyName)}
            title="Download every action for every team member — open and closed, not just what's filtered here"
            style={{ padding: '5px 14px', borderRadius: 8, background: 'rgba(147,197,253,0.12)', border: '1px solid rgba(147,197,253,0.3)', color: '#93c5fd', fontSize: '0.72rem', cursor: 'pointer', fontWeight: 700, whiteSpace: 'nowrap' }}>
            📦 Export All (Open + Closed)
          </button>
          {lastRefresh && <span style={{ color: 'rgba(255,255,255,0.3)', fontSize: '0.68rem' }}>{lastRefresh.toLocaleTimeString()}</span>}
        </div>
      </div>

      {/* ── Closed-action metrics, whole team ── */}
      <div style={{ background: '#0d1829', borderBottom: '1px solid #1e3a6e', padding: '8px 32px', display: 'flex', alignItems: 'center', gap: 28, flexShrink: 0, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: '1.1rem', fontWeight: 900, color: pctClosedOnTime === null ? 'rgba(255,255,255,0.3)' : pctClosedOnTimeColor(pctClosedOnTime) }}>
            {pctClosedOnTime === null ? '—' : `${pctClosedOnTime}%`}
          </span>
          <span style={{ fontSize: '0.72rem', color: 'rgba(255,255,255,0.45)', fontWeight: 600 }}>
            Closed On Time <span style={{ color: 'rgba(255,255,255,0.25)' }}>({closedOnTimeCount}/{closedActions.length} closed)</span>
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: '1.1rem', fontWeight: 900, color: avgRecommitsPerClosed === null ? 'rgba(255,255,255,0.3)' : '#fbbf24' }}>
            {avgRecommitsPerClosed === null ? '—' : avgRecommitsPerClosed}
          </span>
          <span style={{ fontSize: '0.72rem', color: 'rgba(255,255,255,0.45)', fontWeight: 600 }}>
            Avg Recommitments / Closed Action <span style={{ color: 'rgba(255,255,255,0.25)' }}>({totalRecommitsOnClosed} total)</span>
          </span>
        </div>
      </div>

      {/* ── Filter / Sort toolbar ── */}
      <div style={{ background: '#0d1829', borderBottom: '1px solid #1e3a6e', padding: '8px 32px', display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0, flexWrap: 'wrap' }}>

        {/* Sort label */}
        <span style={{ fontSize: '0.68rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.07em', color: 'rgba(255,255,255,0.35)', marginRight: 2 }}>Sort</span>

        {/* Sort pills */}
        {[
          { key: 'status',      label: '🚦 Status' },
          { key: 'date-asc',    label: '📅 Date ↑' },
          { key: 'date-desc',   label: '📅 Date ↓' },
          { key: 'alpha',       label: '🔤 A → Z' },
          { key: 'creator',     label: '👤 Creator' },
          { key: 'responsible', label: '🎯 Responsible' },
        ].map(({ key, label }) => (
          <button key={key} onClick={() => setSortBy(key)} style={{
            padding: '4px 12px', borderRadius: 9999, fontSize: '0.74rem', fontWeight: 700,
            border: `1.5px solid ${sortBy === key ? '#93c5fd' : 'rgba(255,255,255,0.1)'}`,
            background: sortBy === key ? 'rgba(147,197,253,0.15)' : 'transparent',
            color: sortBy === key ? '#93c5fd' : 'rgba(255,255,255,0.45)',
            cursor: 'pointer', transition: 'all 0.15s', whiteSpace: 'nowrap',
          }}>
            {label}
          </button>
        ))}

        <div style={{ width: 1, height: 20, background: 'rgba(255,255,255,0.1)', margin: '0 4px' }} />

        {/* Creator dropdown */}
        <span style={{ fontSize: '0.68rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.07em', color: 'rgba(255,255,255,0.35)' }}>Creator</span>
        <select value={creatorFilter} onChange={e => setCreatorFilter(e.target.value)} style={{
          ...SELECT_STYLE,
          borderColor: creatorFilter !== 'All' ? '#a5b4fc' : 'rgba(255,255,255,0.12)',
          color: creatorFilter !== 'All' ? '#a5b4fc' : 'rgba(255,255,255,0.75)',
        }}>
          {creators.map(c => <option key={c} value={c} style={{ background: '#1a2640' }}>{c === 'All' ? 'All Creators' : c}</option>)}
        </select>

        {/* Responsible dropdown */}
        <span style={{ fontSize: '0.68rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.07em', color: 'rgba(255,255,255,0.35)' }}>Responsible</span>
        <select value={respFilter} onChange={e => setRespFilter(e.target.value)} style={{
          ...SELECT_STYLE,
          borderColor: respFilter !== 'All' ? '#67e8f9' : 'rgba(255,255,255,0.12)',
          color: respFilter !== 'All' ? '#67e8f9' : 'rgba(255,255,255,0.75)',
        }}>
          {responsibles.map(r => <option key={r} value={r} style={{ background: '#1a2640' }}>{r === 'All' ? 'All Responsible' : r}</option>)}
        </select>

        {/* Clear filters */}
        {hasActiveFilter && (
          <button onClick={clearFilters} style={{
            padding: '4px 12px', borderRadius: 9999, fontSize: '0.74rem', fontWeight: 700,
            border: '1.5px solid #fca5a5', background: 'rgba(239,68,68,0.1)',
            color: '#f87171', cursor: 'pointer', whiteSpace: 'nowrap', marginLeft: 4,
          }}>
            ✕ Clear · {filtered.length} shown
          </button>
        )}

        <span style={{ marginLeft: 'auto', fontSize: '0.68rem', color: 'rgba(255,255,255,0.25)' }}>
          {filtered.length} of {enriched.length} actions
        </span>
      </div>

      {/* ── Row list — the only scrolling region; header and footer stay pinned ── */}
      <style>{`
        .tb-scroll::-webkit-scrollbar { width: 10px; -webkit-appearance: none; }
        .tb-scroll::-webkit-scrollbar-track { background: #0f2044; border-radius: 8px; }
        .tb-scroll::-webkit-scrollbar-thumb { background: #3b5b9a; border-radius: 8px; border: 1px solid #0f2044; }
      `}</style>
      <div className="tb-scroll" style={{ flex: 1, minHeight: 0, padding: '16px 24px', overflowY: 'scroll', scrollbarWidth: 'thin', scrollbarColor: '#3b5b9a #0f2044' }}>
        {loading ? (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: 200 }}>
            <p style={{ color: 'rgba(255,255,255,0.4)', fontSize: '1rem' }}>Loading team actions…</p>
          </div>
        ) : filtered.length === 0 ? (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: 200 }}>
            <p style={{ color: 'rgba(255,255,255,0.4)', fontSize: '1rem' }}>No actions match this filter.</p>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {filtered.map((item, idx) => {
              const { st } = item;
              const activeDue = item.recommitmentDate || item.dueDate;
              const recommitCount = item.recommitmentCount || 0;
              const dueLabel = activeDue
                ? new Date(activeDue + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
                : '—';
              const daysLabel = st.daysLeft === null ? '' : st.daysLeft < 0
                ? `${Math.abs(st.daysLeft)}d overdue`
                : `${st.daysLeft}d left`;

              return (
                <div key={item.id + item.ownerName + idx} style={{
                  background: '#1a2640',
                  border: `1px solid ${st.color}30`,
                  borderLeft: `5px solid ${st.color}`,
                  borderRadius: 10,
                  padding: '9px 16px',
                  display: 'grid',
                  gridTemplateColumns: '1fr auto',
                  gap: '6px 16px',
                  alignItems: 'start',
                }}>
                  {/* Left */}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
                    <p style={{ margin: 0, fontWeight: 800, fontSize: '0.84rem', color: 'white', lineHeight: 1.3, wordBreak: 'break-word' }}>
                      <span style={{ color: st.color, marginRight: 6 }}>{idx + 1}.</span>
                      {item.title}
                    </p>

                    {/* Meta — fixed columns */}
                    <div style={{ display: 'grid', gridTemplateColumns: '200px 220px 160px auto', alignItems: 'center' }}>
                      {/* Creator */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                        <span style={{ fontSize: '0.58rem', color: 'rgba(255,255,255,0.3)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em', width: 64, flexShrink: 0 }}>Creator</span>
                        <div style={{ width: 17, height: 17, borderRadius: '50%', background: 'linear-gradient(135deg,#6366f1,#4338ca)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.56rem', fontWeight: 900, color: 'white', flexShrink: 0 }}>
                          {item.ownerName.charAt(0).toUpperCase()}
                        </div>
                        <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#a5b4fc', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.ownerName}</span>
                      </div>

                      {/* Responsible */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                        <span style={{ fontSize: '0.58rem', color: 'rgba(255,255,255,0.3)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em', width: 70, flexShrink: 0 }}>Responsible</span>
                        {item.owner ? (
                          <>
                            <div style={{ width: 17, height: 17, borderRadius: '50%', background: 'linear-gradient(135deg,#0891b2,#0e7490)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.56rem', fontWeight: 900, color: 'white', flexShrink: 0 }}>
                              {item.owner.charAt(0).toUpperCase()}
                            </div>
                            <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#67e8f9', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.owner}</span>
                          </>
                        ) : (
                          <span style={{ fontSize: '0.68rem', color: 'rgba(255,255,255,0.2)' }}>—</span>
                        )}
                      </div>

                      {/* Due date */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                        <span style={{ fontSize: '0.58rem', color: 'rgba(255,255,255,0.3)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em', width: 24, flexShrink: 0 }}>Due</span>
                        {activeDue ? (
                          <span style={{ fontSize: '0.72rem', fontWeight: 600, color: st.overdue ? '#fca5a5' : 'rgba(255,255,255,0.6)', whiteSpace: 'nowrap' }}>📅 {dueLabel}</span>
                        ) : (
                          <span style={{ fontSize: '0.68rem', color: 'rgba(255,255,255,0.2)' }}>—</span>
                        )}
                      </div>

                      {/* Recommitments */}
                      <RecommitBadge count={recommitCount} dark style={{ fontSize: '0.64rem', padding: '1px 8px', justifySelf: 'start' }} />
                    </div>

                    {/* Notes */}
                    {item.notes && (
                      <p style={{ margin: 0, fontSize: '0.68rem', color: 'rgba(255,255,255,0.4)', lineHeight: 1.4, wordBreak: 'break-word', overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' }}>
                        {item.notes}
                      </p>
                    )}
                  </div>

                  {/* Right: status badge + (admin) delete */}
                  <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '4px 11px', borderRadius: 9999, fontSize: '0.7rem', fontWeight: 900, background: st.bg, color: st.text, whiteSpace: 'nowrap' }}>
                      {st.label === 'Red' ? '🔴' : st.label === 'Yellow' ? '🟡' : '🟢'}
                      {daysLabel && <span>{daysLabel}</span>}
                    </span>
                    {canManage && (
                      <button onClick={() => deleteAction(item)} title={`Delete this action (from ${item.ownerName}'s board)`}
                        style={{ background: 'rgba(239,68,68,0.15)', border: '1px solid rgba(239,68,68,0.3)', color: '#f87171', borderRadius: 7, width: 22, height: 22, cursor: 'pointer', fontSize: '0.78rem', lineHeight: 1, flexShrink: 0 }}>
                        ✕
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* ── Footer ── */}
      <div style={{ background: '#0f2044', borderTop: '2px solid #1e3a6e', padding: '10px 32px', display: 'flex', gap: 32, alignItems: 'center', flexShrink: 0 }}>
        {[
          { label: 'Total Open', value: enriched.length, color: 'white' },
          { label: 'Past Due',   value: counts.Red,     color: '#f87171', icon: '🔴' },
          { label: 'Due Soon',   value: counts.Yellow,  color: '#fbbf24', icon: '🟡' },
          { label: 'On Track',   value: counts.Green,   color: '#4ade80', icon: '🟢' },
        ].map(s => (
          <div key={s.label} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {s.icon && <span style={{ fontSize: '0.9rem' }}>{s.icon}</span>}
            <span style={{ fontSize: '1.4rem', fontWeight: 900, color: s.color, lineHeight: 1 }}>{s.value}</span>
            <span style={{ fontSize: '0.68rem', color: 'rgba(255,255,255,0.4)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.07em' }}>{s.label}</span>
          </div>
        ))}
        <button
          onClick={() => runAiReport('open')}
          disabled={aiReportLoading || !enriched.length}
          title="AI-analyzed breakdown of currently open actions — by theme, by Responsible, by Creator"
          style={{
            display: 'flex', alignItems: 'center', gap: 6, padding: '7px 16px', borderRadius: 8,
            background: 'rgba(167,139,250,0.15)', border: '1px solid rgba(167,139,250,0.35)', color: '#c4b5fd',
            fontSize: '0.78rem', fontWeight: 800, cursor: aiReportLoading || !enriched.length ? 'default' : 'pointer',
            opacity: aiReportLoading || !enriched.length ? 0.6 : 1, whiteSpace: 'nowrap',
          }}>
          🤖 {aiReportLoading && aiReportRunningScope === 'open' ? 'Analyzing…' : 'Run AI Report (Open)'}
        </button>
        <button
          onClick={() => runAiReport('closed')}
          disabled={aiReportLoading || !closedActions.length}
          title="AI-analyzed breakdown of closed actions — by theme, by Responsible, by Creator"
          style={{
            display: 'flex', alignItems: 'center', gap: 6, padding: '7px 16px', borderRadius: 8,
            background: 'rgba(74,222,128,0.12)', border: '1px solid rgba(74,222,128,0.3)', color: '#86efac',
            fontSize: '0.78rem', fontWeight: 800, cursor: aiReportLoading || !closedActions.length ? 'default' : 'pointer',
            opacity: aiReportLoading || !closedActions.length ? 0.6 : 1, whiteSpace: 'nowrap',
          }}>
          🤖 {aiReportLoading && aiReportRunningScope === 'closed' ? 'Analyzing…' : 'Run AI Report (Closed)'}
        </button>
        <div style={{ marginLeft: 'auto', fontSize: '0.68rem', color: 'rgba(255,255,255,0.25)', letterSpacing: '0.04em' }}>
          {userProfile?.companyName} · Auto-refresh every {REFRESH_INTERVAL}s
        </div>
      </div>

      {/* ── AI Report modal ── */}
      {(aiReport || aiReportLoading || aiReportError) && (
        <div style={{ position: 'fixed', inset: 0, zIndex: 2000, background: 'rgba(0,0,0,0.7)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1.5rem' }}>
          <div style={{ background: '#111d3d', borderRadius: 16, width: '100%', maxWidth: 820, maxHeight: '90vh', overflowY: 'auto', border: '1px solid #1e3a6e', boxShadow: '0 24px 70px rgba(0,0,0,0.5)' }}>
            <div style={{ padding: '1.1rem 1.5rem', borderBottom: '1px solid #1e3a6e', display: 'flex', alignItems: 'center', justifyContent: 'space-between', position: 'sticky', top: 0, background: '#111d3d', zIndex: 1 }}>
              <div>
                <h3 style={{ margin: 0, color: 'white', fontSize: '1.1rem', fontWeight: 900 }}>
                  🤖 AI Report — {(aiReport?.scope || aiReportRunningScope) === 'closed' ? 'Closed Actions' : 'Open Actions'}
                </h3>
                {aiReport && <p style={{ margin: '2px 0 0', color: 'rgba(255,255,255,0.4)', fontSize: '0.75rem' }}>
                  Analyzed {aiReport.analyzedCount} of {aiReport.totalCount} {aiReport.scope === 'closed' ? 'closed' : 'currently open'} actions
                </p>}
              </div>
              <button onClick={() => { setAiReport(null); setAiReportError(''); }}
                style={{ background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.15)', color: 'white', borderRadius: 8, width: 30, height: 30, cursor: 'pointer', fontSize: '0.9rem', flexShrink: 0 }}>✕</button>
            </div>

            <div style={{ padding: '1.5rem' }}>
              {aiReportLoading && (
                <p style={{ color: 'rgba(255,255,255,0.5)', textAlign: 'center', padding: '2rem 0' }}>
                  Analyzing {aiReportRunningScope === 'closed' ? 'closed' : 'open'} actions…
                </p>
              )}
              {aiReportError && (
                <p style={{ color: '#fca5a5', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', borderRadius: 8, padding: '0.75rem 1rem', fontSize: '0.85rem' }}>{aiReportError}</p>
              )}
              {aiReport && !aiReportLoading && (() => {
                const label = aiReport.scope === 'closed' ? 'Closed' : 'Open';
                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
                    {aiReport.insights && (
                      <div style={{ background: 'rgba(167,139,250,0.1)', border: '1px solid rgba(167,139,250,0.3)', borderRadius: 10, padding: '1rem 1.25rem' }}>
                        <p style={{ margin: '0 0 6px', fontSize: '0.7rem', fontWeight: 800, color: '#c4b5fd', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                          {aiReport.scope === 'closed' ? 'How work actually gets finished' : 'Where the team is focusing'}
                        </p>
                        <p style={{ margin: 0, color: 'rgba(255,255,255,0.85)', fontSize: '0.88rem', lineHeight: 1.6 }}>{aiReport.insights}</p>
                      </div>
                    )}

                    <div>
                      <h4 style={{ margin: '0 0 4px', color: 'white', fontSize: '0.9rem', fontWeight: 800 }}>📊 {label} Actions by Category (Pareto)</h4>
                      <p style={{ margin: '0 0 8px', color: 'rgba(255,255,255,0.4)', fontSize: '0.74rem' }}>AI-inferred theme per action, from the title and notes.</p>
                      <ParetoChart data={aiReport.categories} barColor="#a78bfa" />
                    </div>

                    <div>
                      <h4 style={{ margin: '0 0 4px', color: 'white', fontSize: '0.9rem', fontWeight: 800 }}>🎯 {label} Actions by Responsible</h4>
                      <p style={{ margin: '0 0 8px', color: 'rgba(255,255,255,0.4)', fontSize: '0.74rem' }}>
                        {aiReport.scope === 'closed' ? "Who's closed the most work." : "Who's carrying the most open work right now."}
                      </p>
                      <ParetoChart data={aiReport.byResponsible} barColor="#67e8f9" />
                    </div>

                    <div>
                      <h4 style={{ margin: '0 0 4px', color: 'white', fontSize: '0.9rem', fontWeight: 800 }}>👤 {label} Actions by Creator</h4>
                      <p style={{ margin: '0 0 8px', color: 'rgba(255,255,255,0.4)', fontSize: '0.74rem' }}>Who's opening the most actions.</p>
                      <ParetoChart data={aiReport.byCreator} barColor="#a5b4fc" />
                    </div>
                  </div>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      <style>{`
        @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:0.35} }
        @keyframes logo-snowfall {
          0%   { transform: translateY(-10px) translateX(0); opacity: 0; }
          10%  { opacity: 0.9; }
          100% { transform: translateY(70px) translateX(6px); opacity: 0; }
        }
        .logo-snowflake {
          position: absolute;
          top: -10px;
          color: white;
          line-height: 1;
          animation-name: logo-snowfall;
          animation-timing-function: linear;
          animation-iteration-count: infinite;
        }
      `}</style>
    </div>
  );
}
