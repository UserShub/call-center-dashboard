// Dashboard client. The server pushes a full snapshot over SSE on every change, so
// recovering from a dropped connection needs no replay: EventSource reconnects and
// the server sends the current state immediately.
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const fmtS = (s) => (s === null || s === undefined ? '—' : `${s.toFixed(1)}s`);
const fmtTime = (iso) => (iso ? iso.slice(11, 19) : '—');

let source = null;
let selected = '';

function connect() {
  if (source) source.close();
  const qs = selected ? `?run_id=${encodeURIComponent(selected)}` : '';
  source = new EventSource(`/api/stream${qs}`);
  source.onopen = () => setConn(true);
  source.onerror = () => setConn(false); // EventSource retries automatically
  source.addEventListener('snapshot', (e) => {
    setConn(true);
    const { snapshot, runs } = JSON.parse(e.data);
    renderRuns(runs, snapshot?.run_id);
    render(snapshot);
  });
}

function setConn(on) {
  const c = $('conn');
  c.textContent = on ? 'live' : 'reconnecting…';
  c.className = `pill ${on ? 'on' : 'off'}`;
}

function renderRuns(runs, current) {
  const sel = $('run');
  const ids = runs.map((run) => run.run_id);
  if (selected && !ids.includes(selected)) ids.push(selected);
  const options = [...sel.options];
  if (options.length !== ids.length + 1 || ids.some((id, i) => options[i + 1]?.value !== id)) {
    sel.replaceChildren(options[0], ...ids.map((id) => new Option(id, id)));
  }
  sel.value = selected;
  sel.options[0].textContent = current && !selected ? `Latest (auto): ${current}` : 'Latest (auto)';
}

function render(s) {
  $('clock').textContent = s?.now ? `sim time ${fmtTime(s.now)}` : '—';
  const alert = $('alert');
  alert.hidden = !s?.sla_alert;
  if (s?.sla_alert) alert.textContent = `Service level is ${s.stats.sla_percent}% — below the ${s.sla_threshold}% threshold.`;

  const kpis = $('kpis');
  kpis.replaceChildren();
  if (s) {
    const st = s.stats;
    const items = [
      ['Waiting', st.waiting], ['In progress', st.in_progress], ['Answered', st.answered],
      ['Abandoned', st.abandoned], ['Total calls', st.total_calls],
      ['Avg wait', fmtS(st.avg_wait_seconds)],
      ['Service level (≤20s)', `${st.sla_percent}%`, s.sla_alert ? 'bad' : 'good'],
      ['Available agents', st.agents.available], ['On call', st.agents.on_call],
      ['Break', st.agents.break], ['Offline', st.agents.offline],
    ];
    for (const [l, v, cls] of items) {
      const k = el('div', `kpi ${cls ?? ''}`);
      k.append(el('div', 'v', String(v)), el('div', 'l', l));
      kpis.appendChild(k);
    }
  }

  const w = $('waiting');
  w.replaceChildren();
  $('waiting-count').textContent = s ? `(${s.waiting.length})` : '';
  if (!s?.waiting.length) w.appendChild(row([el('td', 'empty', 'Nobody waiting')], 3));
  else for (const c of s.waiting) {
    const over = c.waited_seconds !== null && c.waited_seconds > 20;
    w.appendChild(row([el('td', null, c.caller ?? c.call_id), el('td', null, c.queue ?? '—'), el('td', `num ${over ? 'over' : ''}`, fmtS(c.waited_seconds))]));
  }

  const a = $('agents');
  a.replaceChildren();
  if (!s?.agents.length) a.appendChild(el('div', 'empty', 'No agents yet'));
  else for (const g of s.agents) {
    const d = el('div', `agent ${g.status}`);
    d.append(el('div', 'n', g.name ?? g.agent_id), el('div', 's', g.status.replace('_', ' ') + (g.call_id ? ` · ${g.call_id}` : '')));
    a.appendChild(d);
  }

  const r = $('recent');
  r.replaceChildren();
  if (!s?.recent.length) r.appendChild(row([el('td', 'empty', 'No finished calls yet')], 6));
  else for (const c of s.recent) {
    const tag = el('td'); tag.appendChild(el('span', `tag ${c.outcome}`, c.outcome));
    r.appendChild(row([el('td', null, c.call_id), el('td', null, c.caller ?? '—'), tag, el('td', null, c.agent_id ?? '—'), el('td', 'num', fmtS(c.wait_seconds)), el('td', null, fmtTime(c.ended_at))]));
  }
}

function row(cells, span) {
  const tr = el('tr');
  if (span) cells[0].colSpan = span;
  tr.append(...cells);
  return tr;
}

$('run').addEventListener('change', (e) => { selected = e.target.value; connect(); });
connect();
