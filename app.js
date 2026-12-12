import {
  DEFAULT_RULES, H, isNight, evaluate, maxDuration, planDays, planOvertime, findBreaks,
  hoursInWindow, cycleOf, rateShift,
} from './engine.js';
import { parseShifts } from './ics.js';
import { SHIFT_GROUPS } from './shift-list.js';
import ICAL from './vendor/ical.js';

const DAY = 24 * H;
const $ = id => document.getElementById(id);

const store = {
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem('otp.' + key)) ?? fallback; } catch { return fallback; }
  },
  set(key, value) { localStorage.setItem('otp.' + key, JSON.stringify(value)); },
};

// Adds an "All" list per site: every role's shifts together. They go last, so a
// single role still wins when a roster matches it just as well.
function withAllRoles(groups) {
  const out = [...groups];
  for (const site of new Set(groups.map(g => g.site))) {
    const mine = groups.filter(g => g.site === site);
    if (mine.length < 2) continue;
    out.push({ id: `${site}-ALL`, site, role: 'All', days: [0, 1, 2, 3, 4, 5, 6].map(d => [...new Set(mine.flatMap(g => g.days[d]))].sort()) });
  }
  return out;
}

const state = {
  source: null,                 // 'link' | 'file' | 'sample'
  link: store.get('link', ''),
  ics: null,                    // raw calendar text, re-read when the look-ahead changes
  label: '',
  shifts: [],
  planned: store.get('planned', []),     // overtime the user has confirmed
  ignored: store.get('ignored', []),
  otMarks: store.get('otMarks', {}),         // per-event override: true = overtime, false = rostered
  rules: DEFAULT_RULES,                      // fixed: not editable in the app
  catalogue: SHIFT_GROUPS.length ? { groups: withAllRoles(SHIFT_GROUPS) } : null,   // shifts by category and weekday
  group: store.get('group', null),
  weeks: 20,                                 // always the next 20 weeks
  selected: null,               // start-of-day timestamp of the selected cell
  pending: null,                // { day, start, end }: a shift chosen but not yet confirmed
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
  for (const c of children.flat(Infinity)) if (c != null && c !== false) node.append(c);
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
// Hours and minutes with a colon, so 12 h 30 m cannot be read as 12.3 hours: 12.5 -> "12:30", 12 -> "12".
const fmtDot = h => { const m = Math.round(h * 60); return m % 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}` : `${m / 60}`; };
const fmtHM = h => { const m = Math.round(h * 60); return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`; };
const hhmm = t => { const d = new Date(t); return String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0'); };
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

// ---------- landing page: how to find the link ----------

// Each step has a line of instructions (**bold** marks what to click) and a small
// drawing of the screen: `shot` is a list of parts, and `hit` marks the one to click.
const GUIDES = [
  { id: 'google', name: 'Google Calendar', where: 'On a computer, at calendar.google.com', steps: [
    { text: 'Click the **cog** at the top right, then **Settings**.',
      shot: [{ bar: 'Calendar', icon: 'cog', hit: true }, { menu: ['Settings', 'Bin', 'Density and colour'], hit: 0 }] },
    { text: 'On the left, under **Settings for my calendars**, click the calendar that holds your shifts.',
      shot: [{ head: 'Settings for my calendars' }, { row: 'Personal', dot: '#8d6e63' }, { row: 'Family', dot: '#7986cb' }, { row: 'My roster', dot: '#039be5', hit: true }] },
    { text: 'In the list that opens beneath it, click **Integrate calendar**.',
      shot: [{ row: 'Calendar settings', sub: true }, { row: 'Shared with', sub: true }, { row: 'Integrate calendar', sub: true, hit: true }, { row: 'Delete calendar', sub: true }] },
    { text: 'Beside **Secret address in iCal format**, click the copy icon.',
      shot: [{ field: 'Public address in iCal format', value: 'https://calendar.google.com/…', no: 'Not this one' }, { field: 'Secret address in iCal format', value: '••••••••••', icon: 'copy', hit: true, yes: 'Copy this one' }] },
  ] },
  { id: 'apple', name: 'Apple Calendar', where: 'On an iPhone or iPad, with an iCloud calendar', steps: [
    { text: 'Open the **Calendar** app and tap **Calendars** at the bottom.',
      shot: [{ bar: 'December' }, { space: true }, { tabs: ['Today', 'Calendars', 'Inbox'], hit: 1 }] },
    { text: 'Tap the **ⓘ** beside the calendar that holds your shifts.',
      shot: [{ head: 'iCloud' }, { row: 'Home', dot: '#ff9500', tail: 'ⓘ' }, { row: 'My roster', dot: '#007aff', tail: 'ⓘ', hit: true }] },
    { text: 'Turn on **Public Calendar**.',
      shot: [{ head: 'Edit calendar' }, { row: 'My roster' }, { toggle: 'Public Calendar', hit: true }] },
    { text: 'Tap **Share Link**, then **Copy**. The link starts with webcal://',
      shot: [{ toggle: 'Public Calendar' }, { row: 'Share Link…', hit: true, yes: 'Then tap Copy' }] },
  ] },
  { id: 'outlook', name: 'Outlook', where: 'On a computer, at outlook.com or Outlook on the web', steps: [
    { text: 'Click the **cog** at the top right, then **Calendar**.',
      shot: [{ bar: 'Outlook', icon: 'cog', hit: true }, { menu: ['Mail', 'Calendar', 'People'], hit: 1 }] },
    { text: 'Click **Shared calendars**.',
      shot: [{ head: 'Calendar' }, { row: 'View', sub: true }, { row: 'Events and invitations', sub: true }, { row: 'Shared calendars', sub: true, hit: true }] },
    { text: 'Under **Publish a calendar**, choose your shift calendar and **Can view all details**, then click **Publish**.',
      shot: [{ head: 'Publish a calendar' }, { field: 'Calendar', value: 'My roster ▾' }, { field: 'Permissions', value: 'Can view all details ▾' }, { button: 'Publish', hit: true }] },
    { text: 'Copy the **ICS** link, not the HTML one.',
      shot: [{ field: 'HTML', value: 'https://outlook.live.com/…/calendar.html', no: 'Not this one' }, { field: 'ICS', value: 'https://outlook.live.com/…/calendar.ics', icon: 'copy', hit: true, yes: 'Copy this one' }] },
  ] },
];

const ICONS = {
  cog: 'M19.4 13a7.6 7.6 0 0 0 0-2l2-1.6-2-3.4-2.4 1a7.6 7.6 0 0 0-1.7-1L15 3.5h-4l-.4 2.5a7.6 7.6 0 0 0-1.7 1l-2.4-1-2 3.4 2 1.6a7.6 7.6 0 0 0 0 2l-2 1.6 2 3.4 2.4-1a7.6 7.6 0 0 0 1.7 1l.4 2.5h4l.4-2.5a7.6 7.6 0 0 0 1.7-1l2.4 1 2-3.4zM13 15a3 3 0 1 1 0-6 3 3 0 0 1 0 6z',
  copy: 'M16 1H4a2 2 0 0 0-2 2v14h2V3h12V1zm3 4H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2zm0 16H8V7h11v14z',
};
function icon(name, hit) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', 16); svg.setAttribute('height', 16); svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('fill', 'currentColor'); p.setAttribute('d', ICONS[name]);
  svg.append(p);
  return el('span', { class: `ico${hit ? ' hit' : ''}` }, svg);
}
// "**bold** text" -> text nodes and <strong> elements.
const rich = text => text.split('**').map((part, i) => (i % 2 ? el('strong', {}, part) : part));

function shotPart(p) {
  const tip = p.yes ? el('em', { class: 'yes' }, p.yes) : p.no ? el('em', { class: 'no' }, p.no) : null;
  if (p.bar) return el('div', { class: 's-bar' }, p.bar, p.icon && icon(p.icon, p.hit));
  if (p.head) return el('div', { class: 's-head' }, p.head);
  if (p.space) return el('div', { class: 's-space' });
  if (p.menu) return el('div', { class: 's-menu' }, p.menu.map((m, i) => el('div', { class: i === p.hit ? 'hit' : '' }, m)));
  if (p.tabs) return el('div', { class: 's-tabs' }, p.tabs.map((m, i) => el('div', { class: i === p.hit ? 'hit' : '' }, m)));
  if (p.toggle) return el('div', { class: `s-row${p.hit ? ' hit' : ''}` }, p.toggle, el('span', { class: 's-toggle' }));
  if (p.button) return el('div', { class: 's-btn hit' }, p.button);
  if (p.field) return el('div', { class: 's-fieldwrap' },
    el('div', { class: `s-field${p.no ? ' dim' : ''}${p.hit ? ' want' : ''}` }, el('small', {}, p.field), el('span', {}, p.value), p.icon && icon(p.icon, p.hit)), tip);
  return el('div', { class: 's-rowwrap' },
    el('div', { class: `s-row${p.sub ? ' sub' : ''}${p.hit ? ' hit' : ''}` }, p.dot && el('i', { style: `background:${p.dot}` }), p.row, p.tail && el('span', { class: 's-tail' }, p.tail)), tip);
}

function renderGuide() {
  const current = GUIDES.find(g => g.id === store.get('guide', 'google')) || GUIDES[0];
  fill($('guideTabs'), GUIDES.map(g => el('button', {
    role: 'tab', 'aria-selected': g === current, class: g === current ? 'on' : '',
    onclick: () => { store.set('guide', g.id); renderGuide(); },
  }, g.name)));
  fill($('guide'),
    el('p', { class: 'where' }, current.where),
    el('ol', { class: 'steps' }, current.steps.map((st, i) => el('li', {},
      el('div', { class: 'shot', 'aria-hidden': 'true' }, st.shot.map(shotPart)),
      el('p', {}, el('b', { class: 'num' }, String(i + 1)), el('span', {}, rich(st.text)))))));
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
  for (const endpoint of ['api/ics']) {
    let res = null;
    try {
      res = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: link }) });
    } catch { /* not reachable */ }
    if (res?.ok) return res.text();
    if (res && res.status === 400) throw new Error((await res.json().catch(() => ({}))).error || 'Could not load that calendar.');
  }
  try {
    const direct = await fetch(link.replace(/^webcal:/i, 'https:'));
    const text = direct.ok ? await direct.text() : '';
    if (text.includes('BEGIN:VCALENDAR')) return text;
  } catch { /* blocked by the calendar provider */ }
  throw new Error('This copy cannot read calendar links. Open ot-planner.pages.dev instead, or use a calendar file below.');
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

// Sample rosters. Each starts four weeks before this week, so the rolling totals are
// filled from the first day shown, and runs to the end of the calendar.
// Rotating rosters are written one line per week; each week moves on to the next line.
// Repeating rosters are written as one block of days, '-' for a day off.
const SAMPLES = [
  { key: 'ro1014', name: 'RO 10/14', note: '2 days, 2 nights, 4 off', every: [
    'RO DS 0700-1700', 'RO DS 0700-1700', 'RO NS 1700-0700', 'RO NS 1700-0700', '-', '-', '-', '-'] },
  { key: 'roblend', name: 'RO blended', note: '2 days, afternoon, night, 4 off', every: [
    'RO DS 0700-1700', 'RO DS 0700-1700', 'RO AS 1300-0100', 'RO NS 1800-0800', '-', '-', '-', '-'] },
  { key: 'thodm', name: 'THO DM', note: 'rotating lines', title: 'THO DM', weeks: [
    '0600-1830 1030-2300 1230-0100 1945-0630 - - -', '- - 0600-1830 0600-1830 1230-0100 1945-0630 -', '- - - - 0630-1900 0600-1830 1230-0100',
    '1945-0630 - - - - - 0600-1830', '0630-1900 1230-0100 2000-0630 - - - -', '0600-1830 0630-1900 0630-1900 1030-2300 - - -',
    '- 0600-1830 1030-2300 1230-0100 1945-0630 - -', '- - - 0600-1830 0630-1900 1230-0100 1945-0630', '- - - - 0600-1830 0600-1830 1030-2300',
    '1230-0100 1945-0630 - - - - -', '0630-1900 0600-1830 1230-0100 1945-0630 - - -', '- - 0600-1830 0630-1900 1230-0100 1945-0630 -',
    '- - - - 0600-1830 1030-2300 1230-0100', '1945-0630 - - - - - 0600-1830', '1030-2300 1230-0100 2000-0630 - - - -',
    '0600-1830 0630-1900 0600-1830 0630-1900 - - -', '- 0600-1830 0630-1900 1230-0100 1945-0630 - -', '- - - 0600-1830 1030-2300 1230-0100 1945-0630',
    '- - - - 0600-1830 0600-1830 0600-1830', '1230-0100 1945-0630 - - - - -'] },
  { key: 'thocsp', name: 'THO CSP', note: 'rotating lines', title: 'THO CSP', weeks: [
    '0600-1830 1030-2300 1200-0030 1830-0630 - - -', '- - 0600-1830 0600-1830 1330-0200 1830-0630 -', '- - - 0600-1830 1030-2300 1330-0200 1830-0630',
    '- - - - - 0600-1830 1030-2300', '1200-0030 1830-0630 - - - - -', '0600-1830 0600-1830 1330-0200 1830-0630 - - -',
    '- 0600-1830 1030-2300 1200-0030 1830-0630 - -', '- - - 0600-1830 1030-2300 1330-0200 1830-0630', '- - - - - 0600-1830 0600-1830',
    '1330-0200 1830-0630 - - - - 0600-1830', '1030-2300 1200-0030 1830-0630 - - - -', '- 0600-1830 1030-2300 1200-0030 1830-0630 - -',
    '- - - 0600-1830 0600-1830 1330-0200 1830-0630', '- - - - 0600-1830 1030-2300 1330-0200', '1830-0630 - - - - - 0600-1830',
    '1030-2300 1200-0030 1830-0630 - - - -', '- 0600-1830 0600-1830 1330-0200 1830-0630 - -', '- - 0600-1830 1030-2300 1330-0200 1830-0630 -',
    '- - - - 0600-1830 1030-2300 1330-0200', '1830-0630 - - - - - 0600-1900', '0600-1830 1330-0200 1830-0630 - - - -',
    '0600-1830 1030-2300 1200-0030 1830-0630 - - -', '- - 0600-1830 1030-2300 1330-0200 1830-0630 -', '- - - - 0600-1830 0600-1830 1330-0200',
    '1830-0630 - - - - 0600-1830 1030-2300', '1200-0030 1830-0630 - - - - -'] },
  { key: 'baldm', name: 'BAL DM', note: '4 on, 4 off', title: 'BAL DM', weeks: [
    '0630-1700 0800-1800 0900-2200 1800-0630 - - -', '- 0630-1700 0800-1800 0900-2200 1800-0630 - -', '- - 0630-1700 0800-1800 0900-2200 1800-0630 -',
    '- - - 0630-1700 0800-1800 0900-2100 1800-0630', '- - - - 0630-1700 0800-1800 0900-2100', '1800-0630 - - - - 0630-1700 0800-1800',
    '0900-2200 1800-0630 - - - - 0630-1700', '0800-1800 0900-2200 1800-0630 - - - -'] },
  { key: 'balcsp', name: 'BAL CSP', note: 'rotating lines', title: 'BAL CSP', weeks: [
    '- - - - 0630-1730 0630-1730 0900-2200', '1100-0000 1800-0645 - - - - -', '0630-1730 0700-1830 1100-0000 1800-0645 - - -',
    '- - 0630-1730 0700-1830 1100-0000 1800-0645 -', '- - - - 0700-1830 0900-2200 1100-0000', '1800-0645 - - - - - 0630-1730',
    '0900-2200 1100-0000 1800-0700 - - - -', '0700-1830 0700-1830 0700-1830 0700-1830 - - -', '- 0630-1730 0700-1830 1100-0000 1800-0645 - -',
    '- - - 0630-1730 0900-2200 1100-0000 1800-0645', '- - - - 0630-1730 0630-1730 0700-1830', '1100-0000 1800-0645 - - - - -',
    '0630-1730 0900-2200 1100-0000 1800-0645 - - -', '- - 0630-1730 0700-1830 1100-0000 1800-0645 -', '- - - - 0700-1830 0700-1830 1100-0000',
    '1800-0645 - - - - - 0630-1730', '0700-1830 1100-0000 1800-0700 - - - -', '0700-1830 0700-1830 0700-1830 0900-2200 - - -',
    '- 0630-1730 0900-2200 1100-0000 1800-0645 - -', '- - - 0630-1730 0700-1830 1100-0000 1800-0645'] },
];

const SAMPLE_WEEKS = 24;

function sampleShifts(sample, now) {
  const dow = (new Date(now).getDay() + 6) % 7;
  const first = addDays(dayStartOf(now), -dow - 28);       // Monday, four weeks back
  const days = [];
  if (sample.weeks) {
    for (let w = 0; w < SAMPLE_WEEKS; w++) days.push(...sample.weeks[w % sample.weeks.length].split(' ').map(x => x === '-' ? '-' : `${sample.title} ${x}`));
  } else {
    for (let i = 0; i < SAMPLE_WEEKS * 7; i++) days.push(sample.every[i % sample.every.length]);
  }
  const out = [];
  days.forEach((entry, i) => {
    const m = entry.match(/^(.*?)\s*(\d\d)(\d\d)-(\d\d)(\d\d)$/);
    if (!m) return;
    const d = new Date(addDays(first, i));
    const start = d.setHours(+m[2], +m[3], 0, 0);
    let end = new Date(addDays(first, i)).setHours(+m[4], +m[5], 0, 0);
    if (end <= start) end = new Date(addDays(first, i + 1)).setHours(+m[4], +m[5], 0, 0);
    out.push({ id: `sample-${sample.key}-${i}`, title: m[1], start, end });
  });
  return out;
}

function useSample(key) {
  const sample = SAMPLES.find(x => x.key === key) || SAMPLES[0];
  state.source = 'sample';
  state.label = `Sample: ${sample.name}`;
  state.shifts = sampleShifts(sample, Date.now());
  state.pending = null;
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

// How a calendar title is read:
//  - SDO, SICK, FAMILY, CARERS, LEAVE, TB OUT or SWAP OUT: a shift you are not working, left out of your hours
//  - OT, SWAP, SWAP IN or TB CREDIT: an additional shift, counted as overtime
//  - anything else: a normal rostered shift
const DROPPED = /\b(SDO|SICK|FAMILY|CARER'?S?|LEAVE|TB\s*OUT|SWAP\s*OUT)\b/i;
const EXTRA = /\b(OT|SWAP(\s*IN)?|TB\s*CREDIT)\b/i;

function rosteredShifts() {
  return state.shifts
    .filter(s => !state.ignored.includes(s.id) && !DROPPED.test(s.title))
    .map(s => ({ ...s, ot: state.otMarks[s.id] ?? EXTRA.test(s.title) }))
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

// ---------- real shift lists ----------

// "0630/10.5" on a given day -> { start, end }.
function shiftOn(day, entry) {
  const [time, hours] = entry.split('/');
  const t = new Date(day); t.setHours(Number(time.slice(0, 2)), Number(time.slice(2)), 0, 0);
  return { start: t.getTime(), end: t.getTime() + Number(hours) * H };
}

const groupShifts = (g, day) => (g.days[(new Date(day).getDay() + 6) % 7] || []).map(x => shiftOn(day, x));
const groupName = g => `${g.site}${g.role && g.role !== 'All' ? ` ${g.role}` : ''}`;

// Which category the rostered shifts around a day look like: the one whose listed
// start times and lengths match most of the rostered shifts within two weeks either
// side. Null unless at least three shifts, and half of them, match.
const homeCache = new Map();
let homeRoster = [];             // the rostered shifts the matching is based on
function homeGroup(day) {
  if (!state.catalogue) return null;
  if (homeCache.has(day)) return homeCache.get(day);
  const key = s => { const d = new Date(s.start); return `${d.getHours() * 60 + d.getMinutes()}/${(s.end - s.start) / H}`; };
  const nearby = homeRoster.filter(s => !s.ot && Math.abs(s.start - day) <= 14 * DAY);
  const mine = nearby.map(key);
  // A site named in most of the titles (THO, BAL, RO) narrows the choice to that site.
  const sites = [...new Set(state.catalogue.groups.map(g => g.site))];
  // The same goes for a role. WES means THO; HIC, HICA or EOS means CSP; HUB means DM;
  // Day, Arvo and Night (or DS, AS and NS) pick the matching RO list.
  const SITE_WORDS = { THO: 'THO|WES' }, ROLE_WORDS = { CSP: 'CSP|HICA?|EOS', DM: 'DM|DTM|HUB', DS: 'DS|DAYS?', AS: 'AS|ARVOS?|AFTERNOONS?', NS: 'NS|NIGHTS?' };
  const mostly = words => nearby.filter(s => new RegExp(String.raw`\b(${words})\b`, 'i').test(s.title)).length * 2 > nearby.length;
  const named = sites.find(site => mostly(SITE_WORDS[site] || site));
  const role = Object.keys(ROLE_WORDS).find(r => mostly(ROLE_WORDS[r]));
  let best = null, bestHits = 0;
  for (const g of state.catalogue.groups) {
    if (named && g.site !== named) continue;
    if (role && state.catalogue.groups.some(x => x.site === g.site && x.role === role) && g.role !== role) continue;
    const listed = new Set(g.days.flat().map(x => { const [t, h] = x.split('/'); return `${Number(t.slice(0, 2)) * 60 + Number(t.slice(2))}/${Number(h)}`; }));
    const hits = mine.filter(k => listed.has(k)).length;
    if (hits > bestHits) { best = g; bestHits = hits; }
  }
  const home = bestHits >= 3 && bestHits * 2 >= mine.length ? best : null;
  homeCache.set(day, home);
  return home;
}

// The shifts a day is judged on: those of the category your roster matches, or
// every category when it matches none.
const dayShifts = day => { const home = homeGroup(day); return home ? groupShifts(home, day).sort(bySt) : allShiftsFor(day); };

// Two suggestions for a day, from those shifts only: one that is not a night shift
// and one that is. Each is the longest that stays inside the limits, else the
// longest that needs an FSAT.
function suggest(day) {
  const ok = (day.options || []).filter(o => o.status !== 'bad');
  if (!ok.length) return null;
  const longest = list => [...list].sort((a, b) => b.hours - a.hours || a.start - b.start)[0] || null;
  const best = list => longest(list.filter(o => o.status === 'plain')) || longest(list.filter(o => o.status === 'fsat'));
  const picks = [best(ok.filter(o => !isNight(o))), best(ok.filter(o => isNight(o)))].filter(Boolean);
  const from = homeGroup(day.date) || state.catalogue.groups.find(g => groupShifts(g, day.date).some(c => c.start === picks[0].start && c.end === picks[0].end));
  return { picks, group: from ? groupName(from) : '' };
}

// The category shown in the side panel: the one you chose, else the one your roster matches.
const currentGroup = () => state.catalogue?.groups.find(g => g.id === state.group)
  || (state.selected != null && homeGroup(state.selected)) || state.catalogue?.groups[0] || null;

// The real shifts on a given day for the chosen group, in start-time order; null without a list.
function shiftsFor(day) {
  const g = currentGroup();
  if (!g) return null;
  const dow = (new Date(day).getDay() + 6) % 7;             // Monday = 0
  return (g.days[dow] || []).map(x => shiftOn(day, x)).sort(bySt);
}

// Every real shift on a day across all sites and roles, for the calendar's summary of what is possible.
function allShiftsFor(day) {
  if (!state.catalogue) return null;
  const dow = (new Date(day).getDay() + 6) % 7;
  const seen = new Map();
  for (const g of state.catalogue.groups) {
    for (const x of g.days[dow] || []) {
      const c = shiftOn(day, x);
      seen.set(`${c.start}-${c.end}`, c);
    }
  }
  return [...seen.values()].sort(bySt);
}

function groupPicker() {
  const cat = state.catalogue, cur = currentGroup();
  if (!cat || !cur) return null;
  const pick = id => { state.group = id; store.set('group', id); render(); };
  const order = ['RO', 'THO', 'BAL'];
  const sites = [...new Set(cat.groups.map(g => g.site))].sort((x, y) => order.indexOf(x) - order.indexOf(y));
  const roles = cat.groups.filter(g => g.site === cur.site && g.role);
  return el('div', { class: 'picker' },
    el('div', { class: 'quick' }, sites.map(site => el('button', { class: `small${site === cur.site ? ' on' : ''}`,
      onclick: () => pick((cat.groups.find(g => g.site === site && g.role === cur.role) || cat.groups.find(g => g.site === site)).id) }, site))),
    roles.length > 1 && el('div', { class: 'quick' }, roles.map(g => el('button', { class: `small${g.id === cur.id ? ' on' : ''}`, onclick: () => pick(g.id) }, g.role))));
}

// The day's real shifts as buttons, each marked with what it would need.
function shiftButtons(day, base, ownStart) {
  const opts = (shiftsFor(day) || []).map(c => rateShift(base, c, state.rules, Date.now()));
  if (!opts.length) return el('p', { class: 'hint' }, 'No shifts listed for this day.');
  return el('div', { class: 'shiftlist' }, opts.map(o => {
    const tag = o.status === 'plain' ? 'no FSAT' : o.status === 'fsat' ? 'FSAT' : o.reason;
    const b = el('button', { class: `opt ${o.status}${o.start === ownStart ? ' on' : ''}`, onclick: () => chooseShift(day, o.start, o.end) },
      el('b', {}, `${fmtTime(o.start)}–${fmtTime(o.end)}`), el('span', {}, `${fmtShortH(o.hours)} · ${tag}`));
    b.disabled = o.status === 'bad';
    return b;
  }));
}

// What each day could take, given a set of fixed shifts. The two hours lines come
// from the rules alone (any start, any length); the options and suggestions come
// from the listed shifts.
// The calendar shows 20 weeks from the Monday of last week; these are the days from today to its end.
const daysAhead = now => state.weeks * 7 - ((new Date(now).getDay() + 6) % 7) - 7;

function buildDays(fixed, now) {
  const r = state.rules, n = daysAhead(now);
  const days = new Map(planDays(fixed, r, now, n, state.catalogue ? dayShifts : null).map(d => [d.date, d]));
  if (state.catalogue) {
    const general = new Map(planDays(fixed, r, now, n, null).map(d => [d.date, d]));
    for (const d of days.values()) {
      if (!d.options) continue;
      d.best = suggest(d);
      const g = general.get(d.date);
      if (g && g.kind) Object.assign(d, { kind: g.kind, min: g.min, max: g.max, plainMax: g.plainMax, plainMin: g.plainMin, fsatMin: g.fsatMin, fsatMax: g.fsatMax, blocker: g.blocker });
    }
  }
  return days;
}

// Your overtime is checked in the order you added it (booking order): each one
// against the roster plus the ones before it. One that breaks a rule is shown
// but not counted.
function compute() {
  const now = Date.now();
  const until = addDays(dayStartOf(now), daysAhead(now));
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
  homeCache.clear();
  previewCache.clear();
  homeRoster = fixed.filter(x => !x.mine);
  const plan = planOvertime(fixed, r, now, until, state.catalogue ? dayShifts : null);
  const days = buildDays(fixed, now);
  const dropped = state.shifts.filter(x => !state.ignored.includes(x.id) && DROPPED.test(x.title));
  model = { now, until, fixed, mine, plan, days, dropped };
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
// Put one of the day's real shifts on that day, replacing any trial already there.
const isList = () => window.matchMedia('(max-width: 699px), (max-height: 499px)').matches;   // one day per row
const isTouch = () => window.matchMedia('(pointer: coarse)').matches;

// Choosing a shift only marks it. It shows what the shift would rule out and
// raises the confirm bar; nothing is added until "Add shift" is pressed.
// Choosing the same shift again lets go of it.
function chooseShift(day, start, end) {
  const same = state.pending && state.pending.start === start && state.pending.end === end;
  state.pending = same ? null : { day, start, end };
  if (!same) {
    const g = homeGroup(day);
    const inCurrent = currentGroup() && groupShifts(currentGroup(), day).some(c => c.start === start && c.end === end);
    if (!inCurrent && g && groupShifts(g, day).some(c => c.start === start && c.end === end)) { state.group = g.id; store.set('group', g.id); }
  }
  state.selected = null;
  closePop();
  renderGrid();
  renderConfirm();
}

function renderConfirm() {
  const bar = $('confirmBar'), p = state.pending;
  document.body.classList.toggle('confirming', !!p);
  bar.hidden = !p;
  clearPreview();
  if (!p || !model) return;
  const rated = rateShift(model.fixed.filter(s => dayStartOf(s.start) !== p.day || !s.mine), p, state.rules, Date.now());
  const what = rated.status === 'bad' ? `not allowed: ${rated.reason}` : rated.status === 'fsat' ? 'FSAT' : 'no FSAT';
  const add = el('button', { class: 'primary', onclick: () => { const q = state.pending; state.pending = null; setShift(q.day, q.start, q.end); } }, 'Add');
  add.disabled = rated.status === 'bad';
  fill(bar,
    el('div', { class: `cb-text ${rated.status}` }, el('b', {}, `${fmtDay(p.start)} ${hhmm(p.start)}–${hhmm(p.end)}`), el('span', {}, `${fmtDot(rated.hours)}hr · ${what}`)),
    el('div', { class: 'cb-btns' }, el('button', { onclick: () => { state.pending = null; renderGrid(); renderConfirm(); } }, 'Cancel'), add));
  applyPreview(p.start, p.end);
  const line = [...$('grid').querySelectorAll('.pickline')].find(l => Number(l.dataset.s) === p.start && Number(l.dataset.e) === p.end);
  line?.classList.add('previewing');
}

// A short message with an Undo button after a shift is added or removed.
let toastTimer = null;
function toast(text, undo) {
  const t = $('toast');
  fill(t, el('span', {}, text), undo && el('button', { class: 'link', onclick: () => { t.hidden = true; undo(); } }, 'Undo'));
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3000);
}

function setShift(day, start, end) {
  const own = state.planned.find(p => dayStartOf(p.start) === day);
  const g = currentGroup();
  const label = g && groupShifts(g, day).some(c => c.start === start && c.end === end) ? groupName(g) : '';
  if (own) Object.assign(own, { start, end, startFixed: true, label });
  else state.planned.push({ id: `mine-${day}`, start, end, startFixed: true, label });
  state.selected = null;
  state.pending = null;
  closePop();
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
function removeMine(id, quiet = false) {
  const gone = state.planned.find(p => p.id === id);
  state.selected = null;
  closePop();
  state.planned = state.planned.filter(p => p.id !== id);
  savePlanned();
  render();
  if (gone && !quiet) toast('Shift removed', () => { state.planned.push(gone); savePlanned(); render(); });
}
// A calendar shift counts as overtime when its title has the tag "OT"; this flips it by hand.
function toggleOt(shift) {
  state.selected = null;
  closePop();
  state.otMarks = { ...state.otMarks, [shift.id]: !shift.ot };
  store.set('otMarks', state.otMarks);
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
      : null,

    cyc && el('span', {}, `This roster cycle (${fmtShort(cyc.start)} to ${fmtShort(cyc.end - 1)}): `,
      el('strong', {}, `${one(hoursInWindow(model.fixed, cyc.start, cyc.end))} of ${state.rules.max28} h`), '. '),
    state.planned.length ? el('button', { class: 'link', onclick: () => { state.planned = []; savePlanned(); render(); } }, 'Clear my overtime') : null,
    ignored ? ` ${ignored} event${ignored > 1 ? 's' : ''} ignored. ` : null,
    ignored ? el('button', { class: 'link', onclick: () => { state.ignored = []; store.set('ignored', []); render(); } }, 'Count them again') : null);
}

// What matters over the next day: hours so far against the limits, the next
// rostered shift, and whether an extra shift fits today or tomorrow.
function renderNow() {
  const { now, fixed, days } = model;
  const r = state.rules;
  const h7 = hoursInWindow(fixed, now - 7 * DAY, now), h28 = hoursInWindow(fixed, now - 28 * DAY, now);
  const meter = (label, value, max) => el('div', { class: `meter${value > max + 1e-6 ? ' over' : ''}` },
    el('small', {}, label), el('b', {}, `${fmtDot(Math.round(value * 4) / 4)}`), el('span', {}, ` / ${max} hr`),
    el('i', {}, el('u', { style: `width:${Math.min(100, value / max * 100)}%` })));
  const current = fixed.find(s => s.start <= now && s.end > now);
  const next = fixed.find(s => s.start > now);
  const when = t => (dayStartOf(t) === dayStartOf(now) ? 'today' : dayStartOf(t) === addDays(dayStartOf(now), 1) ? 'tomorrow' : fmtDay(t));
  const shiftLine = current
    ? `On shift until ${hhmm(current.end)}`
    : next ? `Next shift ${when(next.start)} ${hhmm(next.start)}–${hhmm(next.end)}` : 'No shifts ahead';
  const extra = t => {
    const d = days.get(t);
    const name = t === dayStartOf(now) ? 'Today' : 'Tomorrow';
    if (!d || d.shifts.length) return null;
    if (!d.kind || d.kind === 'no') return `${name}: no extra shift`;
    const p = d.best?.picks[0];
    return `${name}: extra shift fits${p ? `, ${hhmm(p.start)}–${hhmm(p.end)} ${fmtDot(p.hours)}hr${p.status === 'fsat' ? ' FSAT' : ''}` : ''}`;
  };
  fill($('now'),
    el('div', { class: 'meters' }, meter('Last 7 days', h7, r.max7), meter('Last 28 days', h28, r.max28)),
    el('div', { class: 'nowlines' }, el('div', {}, shiftLine), extra(dayStartOf(now)) && el('div', {}, extra(dayStartOf(now))), extra(addDays(dayStartOf(now), 1)) && el('div', {}, extra(addDays(dayStartOf(now), 1)))));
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
    if (n % 7 === 0) {
      // Left gutter: the month name on the first row and on the row where a new month starts.
      let name = n === 0 ? new Date(t).toLocaleDateString([], { month: 'short' }) : '';
      for (let k = 0; k < 7; k++) { const d = new Date(addDays(t, k)); if (d.getDate() === 1) name = d.toLocaleDateString([], { month: 'short' }); }
      cells.push(el('div', { class: 'month' }, name));
    }
    const shifts = onDay(fixed, t);
    const bad = onDay(mine.filter(m => m.status === 'bad'), t);
    const day = days.get(t);
    const end = addDays(t, 1);
    const roll = hoursInWindow(fixed, end - 7 * DAY, end);
    const date = new Date(t);
    const label = String(date.getDate());
    const cyc = cycleOf(t, r);
    const cycleStart = cyc && cyc.start === t;

    const chips = [];
    for (const s of shifts) {
      if (s.mine) chips.push(el('div', { class: 'chip mine' },
        el('b', {}, `OT ${hhmm(s.start)}–${hhmm(s.end)}`),
        el('span', {}, `${fmtDot(lenOf(s))}hr · ${s.status === 'fsat' ? 'FSAT' : 'no FSAT'}`),
        s.label && el('span', {}, s.label)));
      else if (s.ot) chips.push(el('div', { class: 'chip mine' }, el('b', {}, `OT ${fmtH(lenOf(s))}`), el('span', {}, s.title)));
      else chips.push(el('div', { class: 'chip shift' }, el('b', {}, `${fmtTime(s.start)}–${fmtTime(s.end)}`), el('span', {}, s.title)));
    }
    // Leave and other shifts not worked stay visible, marked as not counted.
    for (const s of onDay(model.dropped, t)) chips.push(el('div', { class: 'chip dropped', title: 'Not worked: its hours are not counted' },
      el('b', {}, `${hhmm(s.start)}–${hhmm(s.end)}`), el('span', {}, `${s.title} · not counted`)));
    for (const s of bad) chips.push(el('div', { class: 'chip bad' }, el('b', {}, `OT ${hhmm(s.start)}–${hhmm(s.end)}`), el('span', {}, `${fmtDot(lenOf(s))}hr · not allowed`)));

    let kind = '', free = null;
    const best = !shifts.length && !bad.length && t >= today ? day?.best : null;
    // The 1st and 2nd picks of the plan sit against the matching suggestion line.
    const lines = best ? best.picks.map(p => ({ ...p })) : [];
    const pick = best ? onDay(plan, t)[0] : null;
    if (pick) {
      let k = lines.findIndex(l => l.start === pick.start && l.end === pick.end);
      if (k < 0) k = lines.findIndex(l => isNight(l) === isNight(pick));
      const line = { ...pick, order: pick.order };
      if (k < 0) lines.push(line); else lines[k] = line;
    }
    if (!shifts.length && !bad.length && day && t >= today) {
      kind = day.kind;
      // Two lines: the hours that stay under the limit, then the longer hours that need an FSAT.
      if (kind === 'no') {
        free = el('div', { class: 'free', title: day.blocker || '' }, el('b', {}, 'No OT'));
      } else {
        const lo = Number.isInteger(day.min) ? String(day.min) : fmtDot(day.min);
        free = el('div', { class: 'free' }, el('i', {}, 'OT possible'),
          day.plainMax > 0 && el('b', {}, `${day.plainMax > day.min ? `${lo}–` : ''}${fmtDot(day.plainMax)}hr <${r.max7}`),
          day.fsatMax > day.plainMax && el('b', { class: 'f' }, day.plainMax > 0
            ? `>${fmtDot(day.plainMax)}–${fmtHM(day.fsatMax)} FSAT`
            : `${lo}–${fmtHM(day.fsatMax)} FSAT`));
      }
    }
    // The whole tile takes the colour of what is on it.
    if (shifts.some(x => !x.ot)) kind = 'work';
    else if (shifts.length) kind = 'ot';
    else if (bad.length) kind = 'no';
    // Rostered and overtime tiles carry a heading, like the OT possible ones.
    const head = kind === 'work' ? 'Rostered' : kind === 'ot' ? 'Overtime' : null;
    if (head) chips.unshift(el('div', { class: 'kindhead' }, head));
    const cls = ['cell', kind, t < today && 'past', t === today && 'today', t === state.selected && 'sel', cycleStart && 'cycle'].filter(Boolean).join(' ');
    const list = isList();
    const mineHere = shifts.find(x => x.mine) || bad[0];
    const future = t >= today;
    const rowBtn = (text, fn, extra = '') => el('button', { class: `rowbtn${extra}`, type: 'button', onclick: e => { e.stopPropagation(); fn(); } }, text);
    cells.push(el(list ? 'div' : 'button', { class: cls, type: list ? null : 'button', 'aria-label': fmtDay(t), 'data-i': n, 'data-roll': roll, 'data-t': t, onclick: list ? null : () => select(t) },
      el('div', { class: 'top' },
        el('span', { class: 'wd' }, t === today ? 'Today' : date.toLocaleDateString([], { weekday: 'short' })),
        el('span', { class: 'num' }, label),
        roll > 0 && el('span', { class: `roll${roll > r.max7 + 1e-6 ? ' over' : ''}`, title: 'Hours in the 7 days to the end of this day' }, `${one(Math.round(roll * 4) / 4)} h`)),
      cycleStart && el('div', { class: 'cyc' }, 'Cycle starts'),
      chips, free,
      best && el('div', { class: 'sughead' }, best.group ? `Suggest ${best.group}` : 'Suggestion'),
      // Each suggestion is tagged D (day or afternoon) or N (night). Separately, the
      // tile's 1st / 2nd badge sits by the date and its shift is highlighted.
      lines.map(p => el('div', { class: `pickline${p.status === 'fsat' || p.fsat ? ' f' : ''}${p.order ? ' picked' : ''}`, 'data-s': p.start, 'data-e': p.end,
        onclick: e => { e.stopPropagation(); chooseShift(t, p.start, p.end); } },
        el('span', { class: `dn${isNight(p) ? ' ns' : ''}`, title: isNight(p) ? 'Night shift' : 'Day or afternoon shift' }, isNight(p) ? 'N' : 'D'),
        `${hhmm(p.start)}–${hhmm(p.end)}`, el('span', { class: 'hrs' }, ` ${fmtDot(p.hours)}hr`))),
      pick && el('div', { class: 'badge', title: 'Best order to book shifts in this break, for the most hours' }, `${ordinal(pick.order)} pick`),
      // List layout: explicit buttons, so a touch while scrolling never opens or changes anything.
      list && mineHere && rowBtn('Remove', () => removeMine(mineHere.id), ' rm'),
      list && !mineHere && future && day && day.kind && day.kind !== 'no' && !shifts.length && rowBtn('Other shifts', () => select(t)),
      list && !mineHere && shifts.length > 0 && future && rowBtn('Details', () => select(t))));
  }
  $('grid').replaceChildren(...cells);
  renderConfirm();
}

// Hover guide: a line over the 7 days that make up a rolling total, with the total.
// On a free day the 7 days end on that day. On a rostered shift they snap to end
// with its block, so the whole run of shifts is counted together.
function showGuide(cell) {
  clearGuide();
  if (!cell || !model) return;
  const cells = [...$('grid').querySelectorAll('.cell')];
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
  const start28 = addDays(end, -28);
  const total28 = hoursInWindow(model.fixed, start28, end);
  const over = total > state.rules.max7 + 1e-6, over28 = total28 > state.rules.max28 + 1e-6;
  for (let n = Math.max(0, i - 6); n <= Math.min(cells.length - 1, i); n++) cells[n].classList.add('in7', ...(over ? ['over7'] : []));
  const leftSide = Number(cell.dataset.i) % 7 < 4;    // keep the label inside the grid
  const q = h => one(Math.round(h * 4) / 4);
  cell.append(el('div', { class: `tip7${over || over28 ? ' over7' : ''}${leftSide ? ' left' : ''}` },
    el('div', {}, `${q(total)} h in the 7 days ${fmtShort(start)} to ${fmtShort(lastDay)}${block ? ' (whole block)' : ''}${over ? ` · over ${state.rules.max7}` : ''}`),
    el('div', { class: 'tip28' }, `${q(total28)} h in the 28 days ${fmtShort(start28)} to ${fmtShort(lastDay)}${over28 ? ` · over ${state.rules.max28}` : ''}`)));
}
// Hover preview: pointing at a suggested shift crosses out what would no longer be
// possible on the other days if that shift were taken.
const previewCache = new Map();
function showPreview(line) {
  clearPreview();
  if (!line || !model) return;
  applyPreview(Number(line.dataset.s), Number(line.dataset.e));
  line.classList.add('previewing');
}
function applyPreview(start, end) {
  const key = `${start}-${end}`;
  if (!previewCache.has(key)) {
    const withShift = [...model.fixed, { id: 'preview', start, end, ot: true }].sort(bySt);
    previewCache.set(key, buildDays(withShift, model.now));
  }
  const after = previewCache.get(key);
  const own = dayStartOf(start);
  // Only what the shift changes is marked: a day or a line that was possible and no longer is.
  for (const cell of $('grid').querySelectorAll('.cell.can, .cell.canf')) {
    const t = Number(cell.dataset.t);
    const was = model.days.get(t), now = after.get(t);
    if (t === own || !was || !now) continue;
    if (now.kind === 'no' || !now.kind) { cell.classList.add('xout'); continue; }
    if (was.plainMax > 0 && !(now.plainMax > 0)) cell.querySelector('.free b:not(.f)')?.classList.add('x');
    if (was.fsatMax > 0 && !(now.fsatMax > 0)) cell.querySelector('.free b.f')?.classList.add('x');
    for (const p of cell.querySelectorAll('.pickline')) {
      const same = x => x.start === Number(p.dataset.s) && x.end === Number(p.dataset.e);
      const before = (was.options || []).find(same), o = (now.options || []).find(same);
      if (!before || !o || before.status === 'bad') continue;
      if (o.status === 'bad') p.classList.add('x');
      else if (o.status === 'fsat' && before.status === 'plain') p.classList.add('pf');
    }
  }
}
function clearPreview() {
  for (const n of $('grid').querySelectorAll('.xout, .x, .pf, .previewing')) n.classList.remove('xout', 'x', 'pf', 'previewing');
}

function clearGuide() {
  for (const c of $('grid').querySelectorAll('.in7')) c.classList.remove('in7', 'over7');
  $('grid').querySelector('.tip7')?.remove();
}

// Selecting a free, eligible day adds a trial shift there straight away.
// Clicking a day opens its popup. Clicking a day that has your own shift takes the shift off again.
function select(t) {
  const own = onDay(model.mine, t)[0];
  if (own) { removeMine(own.id); return; }
  state.selected = t;
  renderGrid();
  renderPanel();
  openPop();
}

// ---------- day popup ----------

function openPop() { const d = $('pop'); if (!d.open) d.showModal(); }
function closePop() { const d = $('pop'); if (d.open) d.close(); }

// A link that opens Google Calendar with this shift filled in, for the user to save.
function googleLink(s) {
  const z = t => new Date(t).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  return `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent('OT')}&dates=${z(s.start)}/${z(s.end)}`;
}

// What the popup shows for the selected day: the site and role buttons and that
// day's shifts, with the chosen one marked.
function renderPanel() {
  const panel = $('panel');
  const t = state.selected;
  if (t == null || !model) { closePop(); return; }
  const { now, fixed, mine } = model;
  const head = el('h2', {}, fmtDay(t));
  const own = onDay(mine, t)[0];
  if (own) {
    const base = fixed.filter(s => s.id !== own.id);
    const what = own.status === 'bad' ? 'not allowed' : own.status === 'fsat' ? 'needs an FSAT' : 'no FSAT needed';
    fill(panel, head,
      el('p', { class: `chosen ${own.status}` }, `OT ${hhmm(own.start)}–${hhmm(own.end)} · ${fmtDot(lenOf(own))}hr · ${what}`),
      own.status === 'bad' && el('ul', { class: 'hint' }, own.reasons.map(x => el('li', {}, x))),
      groupPicker(), shiftButtons(t, base, own.start),
      el('div', { class: 'links' },
        own.status !== 'bad' && el('a', { href: googleLink(own), target: '_blank', rel: 'noopener' }, 'Add to Google Calendar'),
        el('button', { class: 'link', onclick: () => removeMine(own.id) }, 'Remove this shift')));
    return;
  }
  const shifts = onDay(fixed, t);
  if (shifts.length) {
    fill(panel, head,
      shifts.map(x => el('p', { class: 'chosen' }, `${x.ot ? 'OT ' : ''}${hhmm(x.start)}–${hhmm(x.end)} · ${fmtDot(lenOf(x))}hr · ${x.title}`)),
      el('div', { class: 'links' }, shifts.map(x => [
        el('button', { class: 'link', onclick: () => toggleOt(x) }, x.ot ? 'Mark as rostered' : 'Mark as overtime'),
        el('button', { class: 'link', onclick: () => toggleIgnored(x.id) }, 'Not a shift')])));
    return;
  }
  if (addDays(t, 1) <= now) { fill(panel, head, el('p', { class: 'hint' }, 'This day has passed.')); return; }
  fill(panel, head, groupPicker(), shiftButtons(t, fixed, null));
}

// ---------- page ----------

function render() {
  const has = state.source !== null;
  $('connectPanel').hidden = has;
  $('results').hidden = !has;
  $('refresh').hidden = state.source !== 'link';
  $('guideBtn').hidden = !has;
  $('change').hidden = !has;
  // A sample goes back to the start page; a real calendar is changed from the same page.
  $('change').textContent = state.source === 'sample' ? '← Back' : 'Change calendar';
  $('change').classList.toggle('primary', state.source === 'sample');
  $('status').textContent = has ? state.label : '';
  if (!has) return;

  compute();
  if (state.selected != null && (state.selected < addDays(dayStartOf(model.now), -7) || state.selected >= addDays(model.until, 7))) state.selected = null;
  renderSummary();
  renderNow();
  renderGrid();
  renderPanel();
}

$('grid').addEventListener('pointerover', e => { if (e.pointerType === 'mouse') showGuide(e.target.closest('.cell')); });
$('grid').addEventListener('pointerleave', e => { if (e.pointerType !== 'mouse') return; clearGuide(); clearPreview(); if (state.pending) renderConfirm(); });
$('grid').addEventListener('pointerover', e => { if (e.pointerType !== 'mouse' || state.pending) return; const line = e.target.closest('.pickline'); if (line) showPreview(line); else clearPreview(); });

// Touch: a long press on a day shows the 7 days behind its total, and the next
// touch clears it. Long presses never add, remove or open anything.
{
  let timer = null, startX = 0, startY = 0, held = false;
  const cancel = () => { clearTimeout(timer); timer = null; };
  $('grid').addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse') return;
    clearGuide();
    held = false; startX = e.clientX; startY = e.clientY;
    const cell = e.target.closest('.cell');
    cancel();
    if (!cell || e.target.closest('button, .pickline')) return;
    timer = setTimeout(() => { held = true; showGuide(cell); navigator.vibrate?.(12); }, 500);
  });
  $('grid').addEventListener('pointermove', e => { if (timer && Math.hypot(e.clientX - startX, e.clientY - startY) > 8) cancel(); });
  for (const type of ['pointerup', 'pointercancel']) $('grid').addEventListener(type, cancel);
  window.addEventListener('scroll', cancel, { passive: true });
  $('grid').addEventListener('click', e => { if (held) { held = false; e.stopPropagation(); e.preventDefault(); } }, true);
  $('grid').addEventListener('contextmenu', e => { if (held || timer) e.preventDefault(); });
}
renderGuide();
// Redraw when the screen crosses between the list layout and the grid.
{
  let wasList = isList();
  window.addEventListener('resize', () => { if (isList() !== wasList) { wasList = isList(); if (model) renderGrid(); } });
}
// The set-up guide lives on the connect page; the Guide button shows the same
// content in a dialog once a calendar is connected, and puts it back on close.
$('guideBtn').addEventListener('click', () => { $('guideSlot').append($('guideBody')); $('guideDlg').showModal(); });
$('guideClose').addEventListener('click', () => $('guideDlg').close());
$('guideDlg').addEventListener('click', e => { if (e.target === $('guideDlg')) $('guideDlg').close(); });
$('guideDlg').addEventListener('close', () => { $('connectPanel').insertBefore($('guideBody'), $('pasteHead')); });
$('load').addEventListener('click', () => loadLink($('link').value));
$('link').addEventListener('keydown', e => { if (e.key === 'Enter') loadLink($('link').value); });
$('file').addEventListener('change', e => { if (e.target.files[0]) loadFile(e.target.files[0]); e.target.value = ''; });
$('sample').replaceChildren(...SAMPLES.map(x => el('button', { type: 'button', onclick: () => useSample(x.key) }, el('b', {}, x.name), x.note && el('small', {}, x.note))));
$('refresh').addEventListener('click', () => loadLink(state.link));
$('change').addEventListener('click', () => { changeCalendar(); window.scrollTo(0, 0); });
$('pop').addEventListener('close', () => { if (state.selected != null) { state.selected = null; if (model) renderGrid(); } });
$('pop').addEventListener('click', e => { if (e.target === $('pop')) closePop(); });   // click outside the box
$('popClose').addEventListener('click', closePop);
render();
if (state.link) { $('link').value = state.link; loadLink(state.link); }

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
