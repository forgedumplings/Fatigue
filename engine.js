// Fatigue rules engine and overtime planner. Pure functions, no DOM: used by the
// page and by test.mjs. The limits below are defaults and can be changed in the app.

export const H = 3600000;
const DAY = 24 * H;

export const DEFAULT_RULES = {
  max7: 60,            // hours in any rolling 7 days
  max28: 240,          // hours in any rolling 28 days
  minBreak: 10,        // hours between shifts
  maxShift: 15,        // longest single shift allowed
  maxNights: 3,        // consecutive night shifts
  maxConsec: 10,       // consecutive shifts of any kind
  nightRecovery: 48,   // break after 2 or more nights
  blockBreak: 48,      // unbroken rest kept somewhere in each break between blocks
  keepBlockBreak: true,
  otMin: 8,            // shortest overtime shift worth suggesting
  otMax: 14,           // longest overtime shift to suggest
  maxOtPerBreak: 0,    // 0 = no cap on overtime shifts in one break
  step: 1 / 60,        // duration granularity, hours (one minute)
  // The 28-day limit is rolling by default. Set a Monday (local date, yyyy-mm-dd)
  // to count it per roster cycle instead: fixed 28-day blocks from that date.
  cycleStart: '',
};

// Start and end of the roster cycle containing time t, or null when rolling.
export function cycleOf(t, rules) {
  if (!rules.cycleStart) return null;
  const [y, m, d] = rules.cycleStart.split('-').map(Number);
  const anchor = new Date(y, m - 1, d);
  if (Number.isNaN(anchor.getTime())) return null;
  let k = Math.floor((t - anchor.getTime()) / (28 * DAY));
  const at = n => new Date(y, m - 1, d + 28 * n).getTime();
  while (at(k) > t) k--;
  while (at(k + 1) <= t) k++;
  return { start: at(k), end: at(k + 1), index: k };
}

const EPS = 1e-6;

// Night shift: starts at or after 1600, or before 0600.
export function isNight(shift) {
  const d = new Date(shift.start);
  const h = d.getHours() + d.getMinutes() / 60;
  return h >= 16 || h < 6;
}

function overlap(s, a, b) {
  return Math.max(0, Math.min(s.end, b) - Math.max(s.start, a));
}

// Highest hours worked in any rolling window of W ms that includes part of `cand`.
// The windowed sum is piecewise linear; its maxima sit where the window starts
// on a shift start or ends on a shift end, so only those windows are tested.
export function windowPeak(all, cand, W) {
  const near = all.filter(s => s.end > cand.start - W && s.start < cand.end + W);
  let peak = 0;
  for (const s of near) {
    for (const a of [s.start, s.end - W]) {
      const b = a + W;
      if (b <= cand.start || a >= cand.end) continue;
      let sum = 0;
      for (const t of near) sum += overlap(t, a, b);
      if (sum > peak) peak = sum;
    }
  }
  return peak / H;
}

// Check one proposed shift against every rule. `shifts` must be sorted by start.
// rules.fsat: allow a shift that takes you over an hours limit (it then needs an FSAT).
// rules.exact: always work out the exact 28-day peak (slower; for display).
export function evaluate(shifts, cand, rules) {
  const v = [];
  const len = (cand.end - cand.start) / H;
  let prev = null, next = null;
  for (const s of shifts) {
    if (s.start < cand.start) prev = s;
    else { next = s; break; }
  }

  if (len > rules.maxShift + EPS) v.push({ rule: 'maxShift', text: `Longer than the ${rules.maxShift} h maximum shift` });
  if ((prev && prev.end > cand.start) || (next && next.start < cand.end)) {
    v.push({ rule: 'overlap', text: 'Overlaps another shift' });
  }
  if (prev && cand.start - prev.end < rules.minBreak * H - EPS) {
    v.push({ rule: 'breakBefore', text: `Less than ${rules.minBreak} h after your previous shift` });
  }
  if (next && next.start - cand.end < rules.minBreak * H - EPS) {
    v.push({ rule: 'breakAfter', text: `Less than ${rules.minBreak} h before your next shift` });
  }

  // Only shifts within 35 days either side can affect any rule for this shift.
  const from = cand.start - 35 * DAY, to = cand.end + 35 * DAY;
  shifts = shifts.filter(s => s.end > from && s.start < to);
  let i = shifts.findIndex(s => s.start > cand.start);
  if (i < 0) i = shifts.length;
  const all = [...shifts.slice(0, i), cand, ...shifts.slice(i)];

  // Hours limits: a shift that would take you over needs an FSAT;
  // if you are already over before it, no further overtime can be allocated.
  const W7 = 7 * DAY, W28 = 28 * DAY;
  const peak7 = windowPeak(all, cand, W7);
  const over7 = peak7 > rules.max7 + EPS;
  const already7 = over7 && windowPeak(shifts, cand, W7) > rules.max7 + EPS;
  // 28 days: per roster cycle when one is set, otherwise rolling.
  let peak28 = null, over28 = false, already28 = false;
  const cyc = cycleOf(cand.start, rules);
  if (cyc) {
    const cycles = [cyc];
    if (cand.end > cyc.end) cycles.push(cycleOf(cand.end - 1, rules));
    for (const c of cycles) {
      let withCand = 0;
      for (const s of all) withCand += overlap(s, c.start, c.end);
      const mine = overlap(cand, c.start, c.end);
      peak28 = Math.max(peak28 ?? 0, withCand / H);
      if (withCand / H > rules.max28 + EPS) {
        over28 = true;
        if ((withCand - mine) / H > rules.max28 + EPS) already28 = true;
      }
    }
  } else {
    // The total across the widest possible span is a cheap upper bound.
    let bound = 0;
    for (const s of all) bound += overlap(s, cand.start - W28, cand.end + W28);
    if (rules.exact || bound / H > rules.max28) {
      peak28 = windowPeak(all, cand, W28);
      over28 = peak28 > rules.max28 + EPS;
      already28 = over28 && windowPeak(shifts, cand, W28) > rules.max28 + EPS;
    }
  }
  let fsat = false;
  if (rules.fsat && (already7 || already28)) {
    v.push({ rule: 'alreadyOver', text: already7 ? `Already over ${rules.max7} h in 7 days` : `Already over ${rules.max28} h in this ${rules.cycleStart ? 'roster cycle' : '28 days'}` });
  } else if (rules.fsat) {
    fsat = over7 || over28;
  } else {
    if (over7) v.push({ rule: 'max7', text: `Would pass ${rules.max7} h in 7 days` });
    if (over28) v.push({ rule: 'max28', text: `Would pass ${rules.max28} h in ${rules.cycleStart ? 'this roster cycle' : '28 days'}` });
  }

  // Runs of shifts with less than 24 h between them.
  const joined = (a, b) => b.start - a.end < DAY;
  let lo = i, hi = i;
  while (lo > 0 && joined(all[lo - 1], all[lo])) lo--;
  while (hi < all.length - 1 && joined(all[hi], all[hi + 1])) hi++;
  if (hi - lo + 1 > rules.maxConsec) v.push({ rule: 'maxConsec', text: `More than ${rules.maxConsec} shifts in a row` });

  // Night runs: length limit, and recovery before the next shift.
  // The shift after a night run counts even when it is 24 h or more later.
  for (let a = Math.max(0, i - rules.maxNights - 2); a <= Math.min(all.length - 1, i + 1); a++) {
    if (!isNight(all[a])) continue;
    let b = a;
    while (b < all.length - 1 && isNight(all[b + 1]) && joined(all[b], all[b + 1])) b++;
    const count = b - a + 1;
    const involvesCand = (i >= a && i <= b) || i === b + 1;
    if (involvesCand && count > rules.maxNights) {
      v.push({ rule: 'maxNights', text: `More than ${rules.maxNights} night shifts in a row` });
    }
    const after = all[b + 1];
    if (involvesCand && count >= 2 && after && after.start - all[b].end < rules.nightRecovery * H - EPS) {
      v.push({ rule: 'nightRecovery', text: `Less than ${rules.nightRecovery} h off after 2 or more nights` });
    }
    a = b;
  }

  // The break this shift sits in: from the rostered shift before it to the one after.
  let a = i - 1, b = i + 1, others = 0;
  while (a >= 0 && all[a].ot) { a--; others++; }
  while (b < all.length && all[b].ot) { b++; others++; }
  if (cand.ot && rules.maxOtPerBreak && others >= rules.maxOtPerBreak) {
    v.push({ rule: 'otCount', text: `Already ${rules.maxOtPerBreak} overtime shifts in this break` });
  }
  let longestRest = Infinity;
  if (a >= 0 && b < all.length) {
    longestRest = 0;
    for (let k = a; k < b; k++) longestRest = Math.max(longestRest, all[k + 1].start - all[k].end);
    const had = all[b].start - all[a].end >= rules.blockBreak * H;
    if (rules.keepBlockBreak && had && longestRest < rules.blockBreak * H - EPS) {
      v.push({ rule: 'blockBreak', text: `Leaves no ${rules.blockBreak} h break before your next block` });
    }
    longestRest /= H;
  }

  return {
    ok: v.length === 0, violations: v, peak7, peak28, fsat, longestRest,
    restBefore: prev ? (cand.start - prev.end) / H : Infinity,
    restAfter: next ? (next.start - cand.end) / H : Infinity,
  };
}

// Longest overtime shift from `start` that breaks no rule, in hours (0 if none),
// between rules.otMin and rules.otMax. Every rule only gets harder as the shift
// gets longer, so binary search is safe.
export function maxDuration(shifts, start, rules) {
  const mk = n => ({ start, end: start + Math.round(n * rules.step * H), ot: true });
  let lo = Math.ceil(rules.otMin / rules.step - 1e-9);
  let hi = Math.floor(Math.min(rules.otMax, rules.maxShift) / rules.step + 1e-9);
  if (hi < lo || !evaluate(shifts, mk(lo), rules).ok) return 0;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (evaluate(shifts, mk(mid), rules).ok) lo = mid; else hi = mid - 1;
  }
  return lo * rules.step;
}

const dayStartOf = t => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };

// Best option on one day under one rule set: the longest shift, when it can
// start, and what stops it being longer.
function bestOption(near, date, now, rules) {
  const options = [];
  const blockers = {};
  for (let m = 0; m < 24 * 60; m += 30) {
    const t = new Date(date); t.setHours(0, m, 0, 0);
    const start = t.getTime();
    if (start < now) continue;
    const hours = maxDuration(near, start, rules);
    if (hours > 0) { options.push({ start, hours }); continue; }
    const r = evaluate(near, { start, end: start + rules.otMin * H, ot: true }, rules);
    for (const x of r.violations) blockers[x.text] = (blockers[x.text] || 0) + 1;
  }
  if (!options.length) {
    return { hours: 0, blocker: Object.entries(blockers).sort((a, b) => b[1] - a[1])[0]?.[0] || null };
  }
  const best = Math.max(...options.map(o => o.hours));
  const starts = options.filter(o => o.hours === best).map(o => o.start);
  let last = starts[0];
  for (const s of starts.slice(1)) { if (s - last > 30 * 60000) break; last = s; }
  // Describe the day by a 0700 start when that is one of the best, else the earliest.
  const seven = new Date(date); seven.setHours(7, 0, 0, 0);
  const rep = starts[0] <= seven.getTime() && seven.getTime() <= last ? seven.getTime() : starts[0];
  const res = evaluate(near, { start: rep, end: rep + best * H, ot: true }, rules);
  const longer = evaluate(near, { start: rep, end: rep + Math.round((best + rules.step) * H), ot: true }, rules);
  return {
    hours: best, startFrom: starts[0], startTo: last, suggested: rep,
    peak7: res.peak7, needsFsat: res.fsat,
    limit: best >= rules.otMax ? null : longer.violations[0]?.text || null,
  };
}

// Rate one real shift (fixed start and finish) against the rules.
export function rateShift(base, c, rules, now) {
  const hours = (c.end - c.start) / H;
  if (c.start < now) return { ...c, hours, status: 'bad', reason: 'This start time has passed' };
  const res = evaluate(base, { ...c, ot: true }, { ...rules, fsat: true });
  return { ...c, hours, status: res.ok ? (res.fsat ? 'fsat' : 'plain') : 'bad', reason: res.violations[0]?.text || null, peak7: res.peak7 };
}

// For each day in the horizon: what one more overtime shift could be, given the
// shifts already fixed. With `shiftsFor(day)` the choices are that day's real
// shifts; without it, any start time and any length from otMin to otMax.
// Each free day gets kind ('can' | 'canf' | 'no'), min/max allowed hours and
// plainMax, the longest that needs no FSAT.
export function planDays(shifts, rules, now, days, shiftsFor = null) {
  const sorted = [...shifts].sort((a, b) => a.start - b.start);
  const day0 = dayStartOf(now);
  const out = [];
  for (let d = 0; d < days; d++) {
    const date = new Date(day0); date.setDate(date.getDate() + d);
    const t = date.getTime();
    const near = sorted.filter(s => s.end > t - 29 * DAY && s.start < t + 30 * DAY);
    const day = { date: t, shifts: sorted.filter(s => dayStartOf(s.start) === t) };
    if (!day.shifts.length && shiftsFor) {
      const opts = (shiftsFor(t) || []).map(c => rateShift(near, c, rules, now));
      const ok = opts.filter(o => o.status !== 'bad'), plain = ok.filter(o => o.status === 'plain'), withF = ok.filter(o => o.status === 'fsat');
      const why = {};
      for (const o of opts) if (o.status === 'bad') why[o.reason] = (why[o.reason] || 0) + 1;
      // The suggestion for the day: the longest shift inside the limits, else the longest needing an FSAT.
      const longest = list => [...list].sort((a, b) => b.hours - a.hours || offDay(a.start) - offDay(b.start))[0] || null;
      Object.assign(day, {
        best: longest(plain) || longest(withF),
        options: opts,
        kind: plain.length ? 'can' : ok.length ? 'canf' : 'no',
        min: ok.length ? Math.min(...ok.map(o => o.hours)) : 0,
        max: ok.length ? Math.max(...ok.map(o => o.hours)) : 0,
        plainMax: plain.length ? Math.max(...plain.map(o => o.hours)) : 0,
        plainMin: plain.length ? Math.min(...plain.map(o => o.hours)) : 0,
        fsatMin: withF.length ? Math.min(...withF.map(o => o.hours)) : 0,
        fsatMax: withF.length ? Math.max(...withF.map(o => o.hours)) : 0,
        blocker: Object.entries(why).sort((a, b) => b[1] - a[1])[0]?.[0] || null,
      });
    } else if (!day.shifts.length) {
      const plain = bestOption(near, date, now, { ...rules, fsat: false });
      const fsat = bestOption(near, date, now, { ...rules, fsat: true });
      day.plain = plain.hours ? plain : null;
      day.fsat = fsat.hours && fsat.needsFsat ? fsat : null;
      day.blocker = fsat.blocker || plain.blocker || null;
      const max = Math.max(plain.hours || 0, day.fsat ? fsat.hours : 0);
      Object.assign(day, { kind: plain.hours ? 'can' : day.fsat ? 'canf' : 'no', min: max ? rules.otMin : 0, max, plainMax: plain.hours || 0,
        plainMin: plain.hours ? rules.otMin : 0, fsatMin: day.fsat ? (plain.hours || rules.otMin) : 0, fsatMax: day.fsat ? fsat.hours : 0 });
    }
    out.push(day);
  }
  return out;
}

// Breaks between rostered (non-overtime) shifts that are still open after `now`.
export function findBreaks(shifts, now, until) {
  const regs = shifts.filter(s => !s.ot).sort((a, b) => a.start - b.start);
  const out = [];
  for (let i = -1; i < regs.length; i++) {
    const gapStart = i < 0 ? -Infinity : regs[i].end;
    const gapEnd = i + 1 < regs.length ? regs[i + 1].start : Infinity;
    const from = Math.max(gapStart, now);
    if (from >= until) break;
    if (gapEnd - from < 30 * H) continue;   // too short to hold a shift with 10 h either side
    out.push({ gapStart, gapEnd, from, to: Math.min(gapEnd, until) });
  }
  return out;
}

// Candidate start times in a break, on the hour.
function startsIn(br) {
  const out = [];
  for (let t = Math.ceil(br.from / H) * H; t < br.to; t += H) out.push(t);
  return out;
}

const insert = (sorted, s) => [...sorted, s].sort((a, b) => a.start - b.start);

// Longest shift at `start`: without an FSAT if one fits, and with one.
function optionsAt(fixed, start, rules) {
  const out = [];
  const plain = maxDuration(fixed, start, { ...rules, fsat: false });
  if (plain) out.push({ start, end: start + plain * H, hours: plain, fsat: false });
  if (plain < Math.min(rules.otMax, rules.maxShift)) {
    const withF = maxDuration(fixed, start, { ...rules, fsat: true });
    if (withF > plain) out.push({ start, end: start + withF * H, hours: withF, fsat: true });
  }
  return out;
}

// Same, but tries the longest shift first: one check settles most start times.
function quickOptionsAt(fixed, start, rules) {
  const top = Math.min(rules.otMax, rules.maxShift);
  const r = evaluate(fixed, { start, end: start + top * H, ot: true }, { ...rules, fsat: true });
  if (r.ok) return [{ start, end: start + top * H, hours: top, fsat: r.fsat }];
  return optionsAt(fixed, start, rules);
}

// How far a start is from 0700, in hours: day shifts are preferred on ties.
const offDay = t => { const d = new Date(t); return Math.abs(d.getHours() + d.getMinutes() / 60 - 7); };

// Best overtime for one break given everything already fixed: up to the free
// slots, most hours first, then fewest FSATs, then starts nearest 0700, then the
// longest unbroken rest left, then the earliest. Returned in booking order:
// the no-FSAT shift is booked first.
function planBreak(fixed, br, rules, shiftsFor) {
  const taken = fixed.filter(s => s.ot && s.start >= br.gapStart && s.start < br.gapEnd).length;
  const slots = rules.maxOtPerBreak ? rules.maxOtPerBreak - taken : 2;   // no cap: suggest the next two
  if (slots <= 0) return [];
  if (shiftsFor) return planBreakFromList(fixed, br, rules, shiftsFor, slots);
  const starts = startsIn(br);

  const firsts = [];
  for (const t of starts) firsts.push(...optionsAt(fixed, t, rules));
  if (!firsts.length) return [];

  const score = picks => {
    const last = picks[picks.length - 1];
    const others = picks.slice(0, -1).reduce((list, p) => insert(list, { ...p, ot: true }), fixed);
    const rest = evaluate(others, { ...last, ot: true }, { ...rules, fsat: true }).longestRest;
    return {
      picks,
      hours: picks.reduce((n, p) => n + p.hours, 0),
      fsats: picks.filter(p => p.fsat).length,
      off: picks.reduce((n, p) => n + offDay(p.start), 0),
      rest: Number.isFinite(rest) ? rest : 1e6,
      first: Math.min(...picks.map(p => p.start)),
    };
  };
  const better = (x, y) => y.hours - x.hours || x.fsats - y.fsats || x.off - y.off || y.rest - x.rest || x.first - y.first;

  let best = firsts.map(f => score([f])).sort(better)[0];
  if (slots >= 2) {
    // Lead candidates per day: the longest no-FSAT shift at its earliest and latest
    // starts, plus the day's earliest, latest and nearest-to-0700 starts whatever
    // their length (a shorter first shift can leave room for a second).
    const leads = [];
    const byDay = new Map();
    for (const f of firsts.filter(f => !f.fsat)) {
      const k = dayStartOf(f.start);
      if (!byDay.has(k)) byDay.set(k, []);
      byDay.get(k).push(f);
    }
    for (const list of byDay.values()) {
      const top = Math.max(...list.map(f => f.hours));
      const tops = list.filter(f => f.hours === top);
      const nearSeven = [...list].sort((a, b) => offDay(a.start) - offDay(b.start))[0];
      for (const f of new Set([tops[0], tops[tops.length - 1], list[0], list[list.length - 1], nearSeven])) leads.push(f);
    }
    for (const lead of leads) {
      const withLead = insert(fixed, { ...lead, ot: true });
      for (const t of starts) {
        if (t < lead.end + rules.minBreak * H && t + rules.otMin * H > lead.start - rules.minBreak * H) continue;
        for (const second of quickOptionsAt(withLead, t, rules)) {
          const s = score([lead, second]);
          if (better(s, best) < 0) best = s;
        }
      }
    }
  }
  // Booking order: no-FSAT first, then by date.
  return [...best.picks].sort((a, b) => a.fsat - b.fsat || a.start - b.start);
}

// The same search when overtime must be one of the day's real shifts.
function planBreakFromList(fixed, br, rules, shiftsFor, slots) {
  const cands = [];
  for (let d = new Date(dayStartOf(br.from)); d.getTime() < br.to; d.setDate(d.getDate() + 1)) {
    for (const c of shiftsFor(d.getTime()) || []) if (c.start >= br.from && c.start < br.gapEnd) cands.push(c);
  }
  const rate = (list, c) => {
    const r = evaluate(list, { ...c, ot: true }, { ...rules, fsat: true });
    return r.ok ? { start: c.start, end: c.end, hours: (c.end - c.start) / H, fsat: r.fsat, rest: r.longestRest } : null;
  };
  const score = picks => ({
    picks,
    hours: picks.reduce((n, p) => n + p.hours, 0),
    fsats: picks.filter(p => p.fsat).length,
    off: picks.reduce((n, p) => n + offDay(p.start), 0),
    rest: Number.isFinite(picks[picks.length - 1].rest) ? picks[picks.length - 1].rest : 1e6,
    first: Math.min(...picks.map(p => p.start)),
  });
  const better = (x, y) => y.hours - x.hours || x.fsats - y.fsats || x.off - y.off || y.rest - x.rest || x.first - y.first;

  const firsts = cands.map(c => rate(fixed, c)).filter(Boolean);
  if (!firsts.length) return [];
  let best = firsts.map(f => score([f])).sort(better)[0];
  if (slots >= 2) {
    // A second shift only fits if it fits on its own, so only those are paired.
    // Pairs that cannot beat the best on hours, or sit inside the minimum break
    // either side of the first, are skipped without checking.
    const gap = rules.minBreak * H;
    const topHours = Math.max(...firsts.map(f => f.hours));
    for (const lead of firsts.filter(f => !f.fsat)) {
      if (lead.hours + topHours < best.hours) continue;
      let withLead = null;
      for (const c of firsts) {
        if (c.start === lead.start) continue;
        if (c.start < lead.end + gap && c.end > lead.start - gap) continue;
        if (lead.hours + c.hours < best.hours) continue;
        withLead ??= insert(fixed, { ...lead, ot: true });
        const second = rate(withLead, c);
        if (!second) continue;
        const sc = score([lead, second]);
        if (better(sc, best) < 0) best = sc;
      }
    }
  }
  return [...best.picks].sort((a, b) => a.fsat - b.fsat || a.start - b.start);
}

// Recommended overtime across the horizon. Breaks are planned in date order,
// each one given the shifts fixed before it and the picks made so far.
export function planOvertime(shifts, rules, now, until, shiftsFor = null) {
  let fixed = [...shifts].sort((a, b) => a.start - b.start);
  const out = [];
  findBreaks(fixed, now, until).forEach((br, bi) => {
    const taken = fixed.filter(s => s.ot && s.start >= br.gapStart && s.start < br.gapEnd).length;
    const picks = planBreak(fixed, br, rules, shiftsFor);
    picks.forEach((p, k) => {
      const s = { ...p, ot: true, suggested: true, order: taken + k + 1, breakIndex: bi, id: `sug-${p.start}` };
      out.push(s);
      fixed = insert(fixed, s);
    });
  });
  return out;
}

// Hours worked in the 7 days up to each sample time, for charting.
export function rollingSeries(shifts, from, to, stepMs = H / 2, W = 7 * DAY) {
  const near = shifts.filter(s => s.end > from - W && s.start < to);
  const out = [];
  for (let t = from; t <= to; t += stepMs) {
    let sum = 0;
    for (const s of near) sum += overlap(s, t - W, t);
    out.push({ t, hours: sum / H });
  }
  return out;
}

export function hoursInWindow(shifts, a, b) {
  let sum = 0;
  for (const s of shifts) sum += overlap(s, a, b);
  return sum / H;
}

// Sample roster: 4 on, 5 off.
export function sampleRoster(now) {
  const anchor = new Date(2026, 11, 7).getTime();
  const pattern = [[6, 0, 12.5], [10, 30, 12.5], [12, 30, 12.5], [19, 45, 10.75]];
  const out = [];
  const first = Math.floor((now - 40 * DAY - anchor) / (9 * DAY));
  for (let c = first; c < first + 20; c++) {
    pattern.forEach(([h, m, len], i) => {
      const d = new Date(anchor); d.setDate(d.getDate() + c * 9 + i); d.setHours(h, m, 0, 0);
      out.push({ id: `sample-${c}-${i}`, title: 'Rostered shift', start: d.getTime(), end: d.getTime() + len * H });
    });
  }
  return out;
}
