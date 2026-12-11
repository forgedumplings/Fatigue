import {
  DEFAULT_RULES, H, evaluate, maxDuration, planDays, planOvertime, findBreaks,
  rollingSeries, hoursInWindow, windowPeak, sampleRoster, cycleOf,
} from './engine.js';
import { parseShifts } from './ics.js';
import ICAL from './vendor/ical.js';

const DAY = 24 * H;
const $ = id => document.getElementById(id);

const store = {
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem('otp.' + key)) ?? fallback; } catch { return fallback; }
  },
  set(key, value) { localStorage.setItem('otp.' + key, JSON.stringify(value)); },
};

const state = {
  source: null,                 // 'link' | 'file' | 'sample'
  link: store.get('link', ''),
  ics: null,                    // raw calendar text, re-read when the look-ahead changes
  label: '',
  shifts: [],
  planned: store.get('planned', []),     // overtime the user has confirmed
  ignored: store.get('ignored', []),
  rules: { ...DEFAULT_RULES, ...store.get('rules', {}) },
  weeks: store.get('weeks', 6),
  selected: null,               // start-of-day timestamp of the selected cell
};
let model = null;               // { now, until, fixed, mine, plan, days }

// ---------- small helpers ----------

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) node.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c);
  return node;
}
function svg(tag, attrs = {}, text) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text != null) node.textContent = text;
  return node;
}

const fmtH = h => {
  const m = Math.round(h * 60);
  return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} m` : `${m / 60} h`;
};
// Compact hours for tight spots: 11.75 -> "11h45", 12 -> "12 h".
const fmtShortH = h => { const m = Math.round(h * 60); return m % 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}` : `${m / 60} h`; };
const fmtTime = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
const fmtDay = t => new Date(t).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
const fmtShort = t => new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' });
const one = n => (Math.round(n * 100) / 100).toString();
const dayStartOf = t => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
const addDays = (t, n) => { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); };
const sum = (list, f) => list.reduce((n, x) => n + f(x), 0);

// replaceChildren that skips null and false, so conditional parts can be written inline.
const fill = (node, ...kids) => node.replaceChildren(...kids.flat().filter(k => k != null && k !== false));

function showMessage(text, isError = false) {
  const m = $('message');
  m.hidden = !text;
  m.textContent = text || '';
  m.classList.toggle('error', isError);
}

// ---------- loading shifts ----------

function readCalendar() {
  const now = Date.now();
  state.shifts = parseShifts(ICAL, state.ics, now - 36 * DAY, now + (state.weeks * 7 + 29) * DAY);
  const upcoming = state.shifts.filter(s => s.end > now).length;
  showMessage(upcoming ? '' : 'No upcoming shifts found in that calendar. Shifts are timed events between 3 and 16 hours long.');
}

// Calendar links are fetched by this app's small server, because browsers are not
// allowed to read them directly. On static hosting (such as GitHub Pages) there is
// no server, so try the link directly and otherwise say what to do instead.
async function fetchCalendar(link) {
  let res = null;
  try {
    res = await fetch('api/ics', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: link }),
    });
  } catch { /* no server reachable */ }
  if (res?.ok) return res.text();
  if (res && res.status === 400) throw new Error((await res.json().catch(() => ({}))).error || 'Could not load that calendar.');
  try {
    const direct = await fetch(link.replace(/^webcal:/i, 'https:'));
    const text = direct.ok ? await direct.text() : '';
    if (text.includes('BEGIN:VCALENDAR')) return text;
  } catch { /* blocked by the calendar provider */ }
  throw new Error('This copy of the app cannot read calendar links. Download your calendar as a file and use "choose a calendar file" below instead.');
}

async function loadLink(link) {
  link = link.trim();
  if (!link) { showMessage('Paste your calendar link first.', true); return; }
  if (/[?&]cid=/.test(link)) {
    showMessage('That is the "shareable link", which this app cannot read. In the calendar\'s settings, go to Integrate calendar and copy "Secret address in iCal format" instead.', true);
    return;
  }
  showMessage('Loading your shifts…');
  try {
    state.ics = await fetchCalendar(link);
    readCalendar();
  } catch (e) {
    showMessage(e.message, true);
    return;
  }
  state.link = link;
  store.set('link', link);
  state.source = 'link';
  state.label = `Calendar link · updated ${fmtTime(Date.now())}`;
  render();
}

async function loadFile(file) {
  try {
    state.ics = await file.text();
    readCalendar();
  } catch {
    showMessage('That file could not be read as a calendar.', true);
    return;
  }
  state.source = 'file';
  state.label = file.name;
  render();
}

function useSample() {
  state.source = 'sample';
  state.label = 'Sample roster';
  state.shifts = sampleRoster(Date.now());
  showMessage('');
  render();
}

function changeCalendar() {
  state.source = null; state.ics = null; state.shifts = []; state.link = '';
  store.set('link', '');
  $('link').value = '';
  showMessage('');
  render();
}

// ---------- the model ----------

const DEFAULT_HOURS = 12.5;
const bySt = (a, b) => a.start - b.start;

// Calendar shifts. Events with "OT" in the title count as overtime already taken.
function rosteredShifts() {
  return state.shifts
    .filter(s => !state.ignored.includes(s.id))
    .map(s => ({ ...s, ot: /\bot\b/i.test(s.title) }))
    .sort(bySt);
}

// The start time of an extra shift is assumed, since it rarely changes the answer:
// 0700 if that works without an FSAT, else any start that does, else one that
// works with an FSAT, else 0700.
function pickStart(base, day, hours) {
  const r = state.rules, now = Date.now();
  const starts = [day + 7 * H];
  for (let m = 0; m < 48; m++) starts.push(day + m * H / 2);
  let withFsat = null;
  for (const start of starts) {
    if (start < now) continue;
    const res = evaluate(base, { start, end: start + hours * H, ot: true }, { ...r, fsat: true });
    if (res.ok && !res.fsat) return start;
    if (res.ok && withFsat == null) withFsat = start;
  }
  return withFsat ?? starts.find(s => s >= now) ?? starts[0];
}

// Longest no-FSAT shift on a day, over every start time.
function dayMaxPlain(base, day) {
  let best = 0;
  const now = Date.now();
  for (let m = 0; m < 48; m++) {
    const start = day + m * H / 2;
    if (start >= now) best = Math.max(best, maxDuration(base, start, { ...state.rules, fsat: false }));
  }
  return best;
}

// Your overtime is checked in the order you added it (booking order): each one
// against the roster plus the ones before it. One that breaks a rule is shown
// but not counted.
function compute() {
  const now = Date.now();
  const until = addDays(dayStartOf(now), state.weeks * 7);
  const r = state.rules;
  let fixed = rosteredShifts();
  const mine = [];
  for (const p of state.planned) {
    const cand = { ...p, ot: true, mine: true };
    const res = evaluate(fixed, cand, { ...r, fsat: true });
    const entry = { ...cand, status: res.ok ? (res.fsat ? 'fsat' : 'plain') : 'bad', reasons: res.violations.map(v => v.text) };
    mine.push(entry);
    if (res.ok) fixed = [...fixed, entry].sort(bySt);
  }
  const plan = planOvertime(fixed, r, now, until);
  const days = new Map(planDays(fixed, r, now, state.weeks * 7).map(d => [d.date, d]));
  model = { now, until, fixed, mine, plan, days };
}

const savePlanned = () => store.set('planned', state.planned);
const clampHours = h => Math.min(state.rules.otMax, Math.max(state.rules.otMin, h));

function addTrial(day) {
  const hours = clampHours(DEFAULT_HOURS);
  const start = pickStart(model.fixed, day, hours);
  state.planned.push({ id: `mine-${day}`, start, end: start + hours * H });
  savePlanned();
  render();
}
function setHours(id, hours) {
  const p = state.planned.find(x => x.id === id);
  if (!p) return;
  const day = dayStartOf(p.start);
  const start = p.startFixed ? p.start : pickStart(model.fixed.filter(s => s.id !== id), day, hours);
  p.start = start; p.end = start + hours * H;
  savePlanned();
  render();
}
function setStart(id, start) {
  const p = state.planned.find(x => x.id === id);
  if (!p) return;
  const hours = (p.end - p.start) / H;
  p.start = start; p.end = start + hours * H; p.startFixed = true;
  savePlanned();
  render();
}
function removeMine(id) {
  state.planned = state.planned.filter(p => p.id !== id);
  savePlanned();
  render();
}
function toggleIgnored(id) {
  state.ignored = state.ignored.includes(id) ? state.ignored.filter(x => x !== id) : [...state.ignored, id];
  store.set('ignored', state.ignored);
  render();
}

// ---------- calendar grid ----------

const ordinal = n => (n === 1 ? '1st' : n === 2 ? '2nd' : `${n}th`);
const onDay = (list, t) => list.filter(s => dayStartOf(s.start) === t);
const lenOf = s => (s.end - s.start) / H;

function renderSummary() {
  const { plan, mine, now } = model;
  const ahead = mine.filter(m => m.end > now && m.status !== 'bad');
  const ignored = state.shifts.filter(s => state.ignored.includes(s.id)).length;
  const cyc = cycleOf(now, state.rules);
  fill($('summaryText'),
    ahead.length
      ? el('span', {}, 'Your overtime: ', el('strong', {}, `${ahead.length} shift${ahead.length > 1 ? 's' : ''}, ${fmtH(sum(ahead, lenOf))}`), '. ')
      : el('span', {}, 'Click a day to add an overtime shift and see what it does to the days around it. '),
    plan.length ? `${plan.length} more could fit in the next ${state.weeks} weeks. ` : 'Nothing more fits. ',
    cyc && el('span', {}, `This roster cycle (${fmtShort(cyc.start)} to ${fmtShort(cyc.end - 1)}): `,
      el('strong', {}, `${one(hoursInWindow(model.fixed, cyc.start, cyc.end))} of ${state.rules.max28} h`), '. '),
    state.planned.length ? el('button', { class: 'link', onclick: () => { state.planned = []; savePlanned(); render(); } }, 'Clear my overtime') : null,
    ignored ? ` ${ignored} event${ignored > 1 ? 's' : ''} ignored. ` : null,
    ignored ? el('button', { class: 'link', onclick: () => { state.ignored = []; store.set('ignored', []); render(); } }, 'Count them again') : null);
}

function renderGrid() {
  const { now, until, fixed, mine, plan, days } = model;
  const r = state.rules;
  const today = dayStartOf(now);
  const dow = (new Date(today).getDay() + 6) % 7;           // Monday = 0
  const first = addDays(today, -dow - 7);                   // one earlier week, so the 7 days behind today are visible
  const lastDow = (new Date(until - 1).getDay() + 6) % 7;
  const last = addDays(dayStartOf(until - 1), 6 - lastDow);
  const cells = [];

  for (let t = first, n = 0; t <= last; t = addDays(t, 1), n++) {
    const shifts = onDay(fixed, t);
    const bad = onDay(mine.filter(m => m.status === 'bad'), t);
    const pick = onDay(plan, t)[0];
    const day = days.get(t);
    const end = addDays(t, 1);
    const roll = hoursInWindow(fixed, end - 7 * DAY, end);
    const date = new Date(t);
    const label = n === 0 || date.getDate() === 1 ? fmtShort(t) : String(date.getDate());
    const cyc = cycleOf(t, r);
    const cycleStart = cyc && cyc.start === t;

    const chips = [];
    for (const s of shifts) {
      if (s.mine) chips.push(el('div', { class: 'chip mine' }, el('b', {}, `OT ${fmtH(lenOf(s))}`), el('span', {}, s.status === 'fsat' ? 'FSAT shift' : `No FSAT`)));
      else if (s.ot) chips.push(el('div', { class: 'chip mine' }, el('b', {}, `OT ${fmtH(lenOf(s))}`), el('span', {}, s.title)));
      else chips.push(el('div', { class: 'chip shift' }, el('b', {}, `${fmtTime(s.start)}–${fmtTime(s.end)}`), el('span', {}, s.title)));
    }
    for (const s of bad) chips.push(el('div', { class: 'chip bad' }, el('b', {}, `OT ${fmtH(lenOf(s))}`), el('span', {}, 'Not allowed')));

    let kind = '', free = null;
    if (!shifts.length && !bad.length && day && t >= today) {
      // Title: the shift lengths possible that day. Subtitle: what keeps it inside the limit.
      const top = Math.max(day.plain?.hours || 0, day.fsat?.hours || 0);
      const range = top > r.otMin ? `${Number.isInteger(r.otMin) ? r.otMin : fmtH(r.otMin)}–${fmtH(top)} shift` : `${fmtH(top)} shift`;
      if (day.plain) {
        kind = 'can';
        const sub = day.plain.hours >= top ? 'no FSAT needed' : `≤ ${fmtShortH(day.plain.hours)} stays within ${r.max7} h`;
        free = el('div', { class: 'free' }, el('b', {}, range), el('span', {}, sub));
      } else if (day.fsat) { kind = 'canf'; free = el('div', { class: 'free' }, el('b', {}, range), el('span', {}, 'FSAT needed')); }
      else { kind = 'no'; free = el('div', { class: 'free', title: day.blocker || '' }, el('b', {}, 'No OT')); }
    }
    const cls = ['cell', kind, t < today && 'past', t === today && 'today', t === state.selected && 'sel', cycleStart && 'cycle'].filter(Boolean).join(' ');
    cells.push(el('button', { class: cls, type: 'button', 'aria-label': fmtDay(t), 'data-i': n, 'data-roll': roll, 'data-t': t, onclick: () => select(t) },
      el('div', { class: 'top' },
        el('span', { class: 'num' }, label),
        roll > 0 && el('span', { class: `roll${roll > r.max7 + 1e-6 ? ' over' : ''}`, title: 'Hours in the 7 days to the end of this day' }, `${one(Math.round(roll * 4) / 4)} h`)),
      cycleStart && el('div', { class: 'cyc' }, 'Cycle starts'),
      chips, free,
      pick && el('div', { class: 'badge' }, `${ordinal(pick.order)} pick`)));
  }
  $('grid').replaceChildren(...cells);
}

// Hover guide: a line over the 7 days that make up a rolling total, with the total.
// On a free day the 7 days end on that day. On a rostered shift they snap to end
// with its block, so the whole run of shifts is counted together.
function showGuide(cell) {
  clearGuide();
  if (!cell || !model) return;
  const cells = [...$('grid').children];
  const t = Number(cell.dataset.t);
  let i = Number(cell.dataset.i), lastDay = t, block = false;

  const regs = model.fixed.filter(s => !s.ot);
  let k = regs.findIndex(s => dayStartOf(s.start) === t);
  if (k >= 0) {
    while (k + 1 < regs.length && regs[k + 1].start - regs[k].end < DAY) k++;
    lastDay = dayStartOf(regs[k].end - 1);          // the day the block's last shift finishes
    block = true;
    for (let d = t; d < lastDay; d = addDays(d, 1)) i++;
  }
  const end = addDays(lastDay, 1), start = addDays(end, -7);
  const total = hoursInWindow(model.fixed, start, end);
  const over = total > state.rules.max7 + 1e-6;
  for (let n = Math.max(0, i - 6); n <= Math.min(cells.length - 1, i); n++) cells[n].classList.add('in7', ...(over ? ['over7'] : []));
  const leftSide = Number(cell.dataset.i) % 7 < 4;    // keep the label inside the grid
  cell.append(el('div', { class: `tip7${over ? ' over7' : ''}${leftSide ? ' left' : ''}` },
    `${one(Math.round(total * 4) / 4)} h in the 7 days ${fmtShort(start)} to ${fmtShort(lastDay)}${block ? ' (whole block)' : ''}${over ? ` · over ${state.rules.max7}` : ''}`));
}
function clearGuide() {
  for (const c of $('grid').querySelectorAll('.in7')) c.classList.remove('in7', 'over7');
  $('grid').querySelector('.tip7')?.remove();
}

// Selecting a free, eligible day adds a trial shift there straight away.
// Clicking your own shift while it is selected takes it off again.
function select(t) {
  const own = onDay(model.mine, t)[0];
  if (own && state.selected === t) { state.selected = null; removeMine(own.id); return; }
  state.selected = t;
  const taken = onDay(model.fixed, t).length || onDay(model.mine, t).length;
  const day = model.days.get(t);
  if (!taken && day && (day.plain || day.fsat)) { addTrial(t); return; }
  renderGrid();
  renderPanel();
}

// ---------- rolling 7-day chart ----------

function drawChart(without, withShift, focus, labels) {
  const from = addDays(dayStartOf(focus.start), -7), to = addDays(dayStartOf(focus.start), 9);
  const a = rollingSeries(withShift, from, to), b = rollingSeries(without, from, to);
  const limit = state.rules.max7;
  const peak = Math.max(...a.map(p => p.hours), limit);
  const yMax = Math.max(70, Math.ceil((peak + 5) / 10) * 10);
  const X0 = 30, X1 = 372, Y0 = 12, Y1 = 178;
  const x = t => X0 + (t - from) / (to - from) * (X1 - X0);
  const y = h => Y1 - h / yMax * (Y1 - Y0);
  const path = pts => pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.hours).toFixed(1)}`).join('');

  const root = svg('svg', { viewBox: '0 0 380 200', role: 'img', 'aria-label': `Hours worked in the previous 7 days, ${fmtShort(from)} to ${fmtShort(to)}, ${labels[0].toLowerCase()} and ${labels[1].toLowerCase()}` });
  for (let h = 0; h <= yMax; h += 20) {
    root.append(svg('line', { x1: X0, x2: X1, y1: y(h), y2: y(h), stroke: 'var(--grid)', 'stroke-width': 1 }));
    root.append(svg('text', { x: X0 - 5, y: y(h) + 3, 'text-anchor': 'end' }, h));
  }
  for (let t = from, n = 0; t <= to; t = addDays(t, 1), n++) {
    if (n % 2 === 0) {
      root.append(svg('line', { x1: x(t), x2: x(t), y1: Y1, y2: Y1 + 4, stroke: 'var(--axis)', 'stroke-width': 1 }));
      if (n < 16) root.append(svg('text', { x: x(t), y: Y1 + 15, 'text-anchor': n ? 'middle' : 'start' }, fmtShort(t)));
    }
  }
  // The shift itself, as a wash behind the lines.
  root.append(svg('rect', { x: x(focus.start), y: Y0, width: Math.max(1.5, x(focus.end) - x(focus.start)), height: Y1 - Y0, fill: 'var(--series-1)', opacity: 0.12 }));
  root.append(svg('line', { x1: X0, x2: X1, y1: y(limit), y2: y(limit), stroke: 'var(--danger)', 'stroke-width': 1 }));
  root.append(svg('text', { x: X1, y: y(limit) - 4, 'text-anchor': 'end' }, `${limit} h limit`));
  root.append(svg('path', { d: path(b), fill: 'none', stroke: 'var(--series-2)', 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
  root.append(svg('path', { d: path(a), fill: 'none', stroke: 'var(--series-1)', 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));

  // Crosshair and tooltip.
  const hair = svg('line', { y1: Y0, y2: Y1, stroke: 'var(--axis)', 'stroke-width': 1, visibility: 'hidden' });
  const dotA = svg('circle', { r: 4, fill: 'var(--series-1)', stroke: 'var(--panel)', 'stroke-width': 2, visibility: 'hidden' });
  const dotB = svg('circle', { r: 4, fill: 'var(--series-2)', stroke: 'var(--panel)', 'stroke-width': 2, visibility: 'hidden' });
  const hit = svg('rect', { x: X0, y: Y0, width: X1 - X0, height: Y1 - Y0, fill: 'transparent' });
  root.append(hair, dotB, dotA, hit);
  const key = c => el('i', { class: 'lk', style: `background: var(${c})` });
  const tip = el('div', { class: 'tip', hidden: true });
  const wrap = el('div', { class: 'viz' },
    el('div', { class: 'legend' }, el('span', {}, key('--series-1'), labels[0]), el('span', {}, key('--series-2'), labels[1])),
    root, tip);
  const move = e => {
    const box = root.getBoundingClientRect();
    const px = (e.clientX - box.left) / box.width * 380;
    const i = Math.max(0, Math.min(a.length - 1, Math.round((px - X0) / (X1 - X0) * (a.length - 1))));
    const cx = x(a[i].t);
    for (const n of [hair, dotA, dotB]) n.setAttribute('visibility', 'visible');
    hair.setAttribute('x1', cx); hair.setAttribute('x2', cx);
    dotA.setAttribute('cx', cx); dotA.setAttribute('cy', y(a[i].hours));
    dotB.setAttribute('cx', cx); dotB.setAttribute('cy', y(b[i].hours));
    tip.replaceChildren(
      el('strong', {}, `${fmtDay(a[i].t)} ${fmtTime(a[i].t)}`),
      el('div', {}, key('--series-1'), `${labels[0]}: ${one(a[i].hours)} h`),
      el('div', {}, key('--series-2'), `${labels[1]}: ${one(b[i].hours)} h`));
    tip.hidden = false;
    const left = cx / 380 * box.width;
    tip.style.top = '24px';
    tip.style.left = left > box.width / 2 ? '' : `${left + 10}px`;
    tip.style.right = left > box.width / 2 ? `${box.width - left + 10}px` : '';
  };
  const leave = () => { tip.hidden = true; for (const n of [hair, dotA, dotB]) n.setAttribute('visibility', 'hidden'); };
  hit.addEventListener('pointermove', move);
  hit.addEventListener('pointerleave', leave);

  // Table view: the value at the end of each day.
  const rows = [];
  for (let t = addDays(from, 1); t <= to; t = addDays(t, 1)) {
    const i = a.findIndex(p => p.t >= t);
    if (i >= 0) rows.push(el('tr', {}, el('td', {}, fmtDay(t - 1)), el('td', {}, one(a[i].hours)), el('td', {}, one(b[i].hours))));
  }
  wrap.append(el('details', {}, el('summary', {}, 'Show as a table'),
    el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, 'End of day'), el('th', {}, labels[0]), el('th', {}, labels[1]))), el('tbody', {}, rows))));
  return { node: wrap, series: a };
}

// When the rolling total is next at or under the limit after its last time over.
function backUnder(series, limit) {
  let last = -1;
  series.forEach((p, i) => { if (p.hours > limit + 1e-6) last = i; });
  return last >= 0 && last + 1 < series.length ? series[last + 1].t : null;
}

// ---------- side panel ----------

function fact(label, value, note) {
  return el('div', { class: 'fact' }, el('small', {}, label), el('b', {}, value), note && el('span', {}, ` ${note}`));
}

function renderPanel() {
  const panel = $('panel');
  const t = state.selected;
  const { now, fixed, mine, days } = model;
  if (t == null) {
    fill(panel, el('h2', {}, 'Try a shift'),
      el('p', {}, 'Click a day on the calendar to add an overtime shift there.'),
      el('p', { class: 'hint' }, `It starts at ${fmtH(clampHours(DEFAULT_HOURS))} and you can change the length. The days around it update to show what is still possible, and days that can no longer take overtime turn red.`));
    return;
  }
  const own = onDay(mine, t)[0];
  if (own) { fill(panel, trialPanel(t, own)); return; }
  const shifts = onDay(fixed, t);
  if (shifts.length) { fill(panel, shiftPanel(t, shifts)); return; }
  if (addDays(t, 1) <= now) { fill(panel, el('h2', {}, fmtDay(t)), el('p', { class: 'hint' }, 'This day has passed.')); return; }
  const day = days.get(t);
  if (day?.plain || day?.fsat) {
    fill(panel, el('h2', {}, fmtDay(t)),
      day.plain
        ? el('div', { class: 'verdict good' }, `Up to ${fmtH(day.plain.hours)} without an FSAT`, el('small', {}, `Longer than that needs an FSAT.`))
        : el('div', { class: 'verdict warn' }, 'FSAT shift only', el('small', {}, `Any overtime here takes you over the limit.`)),
      el('div', { class: 'actions' }, el('button', { class: 'primary', onclick: () => addTrial(t) }, 'Add a shift here')));
    return;
  }
  fill(panel, el('h2', {}, fmtDay(t)),
    el('div', { class: 'verdict bad' }, 'No overtime possible', day?.blocker && el('small', {}, day.blocker)));
}

function shiftPanel(t, shifts) {
  const { fixed } = model;
  const s = shifts[0];
  const peak = windowPeak(fixed, s, 7 * DAY);
  const chart = drawChart(fixed.filter(x => x !== s), fixed, s, ['With this shift', 'Without it']);
  return [
    el('h2', {}, fmtDay(t)),
    ...shifts.map(x => el('div', { class: `chip ${x.ot ? 'mine' : 'shift'}` },
      el('b', {}, `${x.ot ? 'Overtime ' : ''}${fmtTime(x.start)}–${fmtTime(x.end)} · ${fmtH(lenOf(x))}`),
      el('span', {}, x.title))),
    el('div', { class: 'facts' },
      fact('7-day rolling peak', `${one(peak)} h`, `of ${state.rules.max7}`),
      fact('Type', s.ot ? 'Overtime' : 'Rostered')),
    el('div', {}, el('h3', {}, 'Your rolling 7 days'), chart.node),
    el('div', { class: 'actions' }, shifts.map(x => el('button', { title: 'Stop counting this calendar event as a shift', onclick: () => toggleIgnored(x.id) }, 'Not a shift'))),
  ];
}

// One of your own overtime shifts: change its length with the buttons and the
// whole calendar is worked out again around it.
function trialPanel(t, own) {
  const { fixed, plan, now, until } = model;
  const r = state.rules;
  const base = fixed.filter(s => s.id !== own.id);
  const hours = lenOf(own);
  const res = evaluate(base, own, { ...r, fsat: true, exact: true });
  const before = windowPeak(base, own, 7 * DAY);
  const plainMax = dayMaxPlain(base, t);

  const verdict = own.status === 'bad'
    ? el('div', { class: 'verdict bad' }, 'Not allowed', el('ul', {}, own.reasons.map(x => el('li', {}, x))))
    : own.status === 'fsat'
      ? el('div', { class: 'verdict warn' }, 'FSAT shift',
        el('small', {}, `Takes you over ${res.peak7 > r.max7 + 1e-6 ? `${r.max7} h in 7 days` : `${r.max28} h in the cycle`}. Needs an FSAT before the shift, and approval where your workplace requires it.`))
      : el('div', { class: 'verdict good' }, 'No FSAT needed', el('small', {}, `Stays within ${r.max7} h in 7 days.`));

  const btns = [];
  for (let h = Math.ceil(r.otMin * 2) / 2; h <= r.otMax + 1e-9; h += 0.5) {
    btns.push(el('button', { class: `small${Math.abs(h - hours) < 1e-9 ? ' on' : ''}`, onclick: () => setHours(own.id, h) }, String(h)));
  }
  if (plainMax && Math.round(plainMax * 2) !== plainMax * 2) {
    btns.push(el('button', { class: `small${Math.abs(plainMax - hours) < 1e-9 ? ' on' : ''}`, onclick: () => setHours(own.id, plainMax) }, `${fmtH(plainMax)} (most without FSAT)`));
  }

  const withAll = own.status === 'bad' ? [...base, own].sort(bySt) : fixed;
  const chart = drawChart(base, withAll, own, ['With this shift', 'Without it']);
  const under = res.peak7 > r.max7 + 1e-6 ? backUnder(chart.series, r.max7) : null;
  const cyc = cycleOf(own.start, r);

  const br = findBreaks(base, now, until).find(b => own.start >= b.gapStart && own.start < b.gapEnd);
  const here = br ? plan.filter(p => p.start >= br.gapStart && p.start < br.gapEnd) : [];
  const dayOpt = p => { const d = model.days.get(dayStartOf(p.start)); return d?.plain ? `up to ${fmtH(d.plain.hours)}, no FSAT` : 'FSAT shift'; };
  const next = own.status === 'bad' ? null : el('div', { class: 'next' },
    el('h3', {}, 'After this shift'),
    here.length
      ? el('div', {}, 'Next best in this break:', el('ul', {}, here.map(p => el('li', {},
        el('button', { class: 'link', onclick: () => select(dayStartOf(p.start)) }, fmtDay(p.start)), `: ${dayOpt(p)}`))))
      : el('p', {}, 'No more overtime fits in this break.'));

  const startSel = el('select', { 'aria-label': 'Assumed start time', onchange: e => setStart(own.id, t + Number(e.target.value) * H) });
  for (let m = 0; m < 48; m++) startSel.append(el('option', { value: m / 2 }, fmtTime(t + m * H / 2)));
  startSel.value = String((own.start - t) / H);

  return [
    el('h2', {}, fmtDay(t)),
    verdict,
    el('div', {}, el('h3', {}, 'Shift length, hours'), el('div', { class: 'quick' }, btns)),
    el('div', { class: 'facts' },
      fact('7-day rolling peak', `${one(res.peak7)} h`, `was ${one(before)} · limit ${r.max7}`),
      fact(cyc ? 'This roster cycle' : '28-day rolling peak', `${one(res.peak28 ?? 0)} h`, `limit ${r.max28}`),
      under && fact(`Back to ${r.max7} h or under`, `${fmtDay(under)} ${fmtTime(under)}`)),
    el('div', {}, el('h3', {}, 'What it does to your rolling 7 days'), chart.node),
    next,
    el('label', { class: 'assumed' }, 'Assumed start ', startSel, ` to ${fmtTime(own.end)}`),
    el('div', { class: 'actions' }, el('button', { onclick: () => removeMine(own.id) }, 'Remove this shift')),
  ];
}

// ---------- page ----------

function render() {
  const has = state.source !== null;
  $('connectPanel').hidden = has;
  $('controls').hidden = !has;
  $('results').hidden = !has;
  $('refresh').hidden = state.source !== 'link';
  $('change').hidden = !has;
  $('status').textContent = has ? state.label : '';
  if (!has) return;

  compute();
  if (state.selected != null && (state.selected < addDays(dayStartOf(model.now), -7) || state.selected >= addDays(model.until, 7))) state.selected = null;
  renderSummary();
  renderGrid();
  renderPanel();
}

function syncRuleInputs() {
  for (const input of document.querySelectorAll('[data-rule]')) {
    const v = state.rules[input.dataset.rule];
    if (input.type === 'checkbox') input.checked = v; else input.value = v;
  }
}

$('grid').addEventListener('pointerover', e => showGuide(e.target.closest('.cell')));
$('grid').addEventListener('pointerleave', clearGuide);
$('grid').addEventListener('focusin', e => showGuide(e.target.closest('.cell')));
$('grid').addEventListener('focusout', clearGuide);
$('load').addEventListener('click', () => loadLink($('link').value));
$('link').addEventListener('keydown', e => { if (e.key === 'Enter') loadLink($('link').value); });
$('file').addEventListener('change', e => { if (e.target.files[0]) loadFile(e.target.files[0]); e.target.value = ''; });
$('sample').addEventListener('click', useSample);
$('refresh').addEventListener('click', () => loadLink(state.link));
$('change').addEventListener('click', changeCalendar);
$('weeks').addEventListener('change', e => {
  state.weeks = Number(e.target.value);
  store.set('weeks', state.weeks);
  if (state.ics) { try { readCalendar(); } catch (err) { showMessage(err.message, true); } }
  render();
});
for (const input of document.querySelectorAll('[data-rule]')) {
  input.addEventListener('change', () => {
    const key = input.dataset.rule;
    const value = input.type === 'checkbox' ? input.checked : input.type === 'date' ? input.value : Number(input.value);
    const valid = input.type !== 'number' || value > 0 || (key === 'minBreak' && value === 0);
    const r = { ...state.rules, [key]: value };
    if (!valid || r.otMin > r.otMax) { syncRuleInputs(); return; }
    state.rules = r;
    store.set('rules', state.rules);
    render();
  });
}
$('resetRules').addEventListener('click', () => {
  state.rules = { ...DEFAULT_RULES };
  store.set('rules', state.rules);
  syncRuleInputs();
  render();
});

$('weeks').value = String(state.weeks);
syncRuleInputs();
render();
if (state.link) { $('link').value = state.link; loadLink(state.link); }
