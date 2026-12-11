// Run with: node test.mjs
import assert from 'node:assert/strict';
import { DEFAULT_RULES, H, evaluate, maxDuration, planDays, planOvertime, findBreaks, rollingSeries, sampleRoster, isNight } from './engine.js';

const at = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const now = at(2026, 12, 11, 8, 0);
const roster = sampleRoster(now).sort((a, b) => a.start - b.start);
const R = { ...DEFAULT_RULES, otMin: 10, otMax: 13, maxOtPerBreak: 2 };   // the checks below were written for 10 to 13 h shifts
const F = { ...R, fsat: true };
const ot = (start, end) => ({ start, end, ot: true });
const add = (list, ...s) => [...list, ...s].sort((a, b) => a.start - b.start);

// A full 12.5 h shift in the break lands at 60.75 h in 7 days: over the limit.
const full = evaluate(roster, ot(at(2026, 12, 13, 6), at(2026, 12, 13, 18, 30)), R);
assert.equal(full.peak7, 60.75);
assert.deepEqual(full.violations.map(v => v.rule), ['max7']);

// The longest shift that stays inside the 7-day limit is 11 h 45 m.
assert.equal(maxDuration(roster, at(2026, 12, 13, 6), R), 11.75);

// 10 h break: night finished 0630 on 11 Dec, so 1600 is too early and 1630 is fine.
assert.equal(maxDuration(roster, at(2026, 12, 11, 16), R), 0);
assert.ok(maxDuration(roster, at(2026, 12, 11, 16, 30), R) > 0);

// Day before a 0600 start: must finish by 2000, and under 10 h is not offered.
assert.equal(maxDuration(roster, at(2026, 12, 15, 9), R), 11);
assert.equal(maxDuration(roster, at(2026, 12, 15, 12), R), 0);

// Night classification.
assert.equal(isNight({ start: at(2026, 12, 10, 19, 45) }), true);
assert.equal(isNight({ start: at(2026, 12, 9, 12, 30) }), false);
assert.equal(isNight({ start: at(2026, 12, 9, 16, 0) }), true);

// Two nights then a shift 24 h later breaks the 48 h recovery rule.
const two = [
  { start: at(2027, 3, 1, 19), end: at(2027, 3, 2, 7) },
  { start: at(2027, 3, 2, 19), end: at(2027, 3, 3, 7) },
];
assert.ok(evaluate(two, { start: at(2027, 3, 4, 7), end: at(2027, 3, 4, 15) }, R).violations.some(v => v.rule === 'nightRecovery'));
assert.equal(evaluate(two, { start: at(2027, 3, 5, 7), end: at(2027, 3, 5, 15) }, R).ok, true);
const three = [...two, { start: at(2027, 3, 3, 19), end: at(2027, 3, 4, 7) }];
assert.ok(evaluate(three, { start: at(2027, 3, 4, 19), end: at(2027, 3, 5, 7) }, R).violations.some(v => v.rule === 'maxNights'));

// Per-day options: no-FSAT up to 11.75 h, FSAT up to 13 h, nothing on rostered days.
const days = planDays(roster, R, now, 14);
const byDate = Object.fromEntries(days.map(d => [new Date(d.date).getDate(), d]));
for (const d of [12, 13, 14]) assert.equal(byDate[d].plain.hours, 11.75, `Dec ${d}`);
assert.equal(byDate[13].fsat.hours, 13);
assert.equal(byDate[17].shifts.length, 1);
assert.equal(byDate[17].plain, undefined);

// First shift booked at 60 h: a second needs an FSAT and is allowed.
const first = ot(at(2026, 12, 13, 6), at(2026, 12, 13, 17, 45));
const one = add(roster, first);
assert.equal(maxDuration(one, at(2026, 12, 14, 8), R), 0);
assert.equal(maxDuration(one, at(2026, 12, 12, 6), F), 13);
assert.equal(evaluate(one, ot(at(2026, 12, 12, 6), at(2026, 12, 12, 19)), F).fsat, true);
assert.equal(evaluate(roster, first, F).fsat, false);

// A third in the same break is refused.
const both = add(one, ot(at(2026, 12, 12, 6), at(2026, 12, 12, 19)));
const third = evaluate(both, ot(at(2026, 12, 14, 20), at(2026, 12, 15, 6)), F).violations.map(v => v.rule);
assert.ok(third.includes('otCount') && third.includes('alreadyOver'));

// A full 12.5 h first shift (60.75 h) leaves you already over: no second shift even with an FSAT.
assert.equal(maxDuration(add(roster, ot(at(2026, 12, 13, 6), at(2026, 12, 13, 18, 30))), at(2026, 12, 12, 6), F), 0);

// The 48 h break is kept across the whole break, not just beside the new shift.
const ends = add(roster, ot(at(2026, 12, 12, 7), at(2026, 12, 12, 17)));
assert.ok(evaluate(ends, ot(at(2026, 12, 14, 7), at(2026, 12, 14, 17)), F).violations.some(v => v.rule === 'blockBreak'));
assert.ok(!evaluate(ends, ot(at(2026, 12, 13, 7), at(2026, 12, 13, 17)), F).violations.some(v => v.rule === 'blockBreak'));

// Breaks.
const breaks = findBreaks(roster, now, now + 14 * 24 * H);
assert.equal(new Date(breaks[0].gapEnd).getDate(), 16);
assert.equal(breaks.length, 2);

// The planner: each break gets a no-FSAT shift booked first, then an FSAT shift.
let t0 = Date.now();
const plan = planOvertime(roster, R, now, now + 42 * 24 * H);
const ms = Date.now() - t0;
const b0 = plan.filter(p => p.breakIndex === 0);
assert.equal(b0.length, 2);
assert.deepEqual(b0.map(p => [p.order, p.fsat, p.hours]), [[1, false, 11.75], [2, true, 13]]);
// Every pick is valid when booked in order on top of what came before.
let fixed = roster;
for (const p of plan) {
  const r = evaluate(fixed, p, { ...R, fsat: p.fsat });
  assert.equal(r.ok, true, `${new Date(p.start)} ${r.violations.map(v => v.text)}`);
  assert.equal(r.fsat, p.fsat);
  fixed = add(fixed, p);
}
// With the first shift already booked, the break's plan is just the FSAT shift.
const rest = planOvertime(one, R, now, now + 14 * 24 * H).filter(p => p.breakIndex === 0);
assert.deepEqual(rest.map(p => [p.fsat, p.hours]), [[true, 13]]);

// Rolling series agrees with the exact peak.
const series = rollingSeries(one, at(2026, 12, 5), at(2026, 12, 22));
assert.equal(Math.max(...series.map(p => p.hours)), 60);

// Real shift lists: overtime must be one of the day's listed shifts.
{
  const { rateShift } = await import('./engine.js');
  const N = { ...DEFAULT_RULES };                                  // no cap on shifts per break
  const list = d => [[6, 0, 12.5], [19, 45, 10.75]].map(([h, m, len]) => {
    const t = new Date(d); t.setHours(h, m, 0, 0);
    return { start: t.getTime(), end: t.getTime() + len * H, label: `${h}` };
  });
  const dd = planDays(roster, N, now, 14, list);
  const by = Object.fromEntries(dd.map(d => [new Date(d.date).getDate(), d]));
  assert.deepEqual(by[13].options.map(o => o.status), ['fsat', 'plain']);   // 12.5 h day needs an FSAT, 10.75 h night does not
  assert.deepEqual([by[13].kind, by[13].min, by[13].max, by[13].plainMax], ['can', 10.75, 12.5, 10.75]);
  assert.equal(by[11].options[0].status, 'bad');                            // 0600 on the 11th has passed
  assert.equal(rateShift(roster, list(at(2026, 12, 15))[1], N, now).reason, 'Overlaps another shift');   // night runs into the 0600 start
  const picks = planOvertime(roster, N, now, now + 14 * 24 * H, list);
  assert.ok(picks.length >= 2);
  for (const p of picks) assert.ok([12.5, 10.75].includes(p.hours));
  // With no cap, a third shift is refused only by the hours rule.
  const third2 = evaluate(both, ot(at(2026, 12, 14, 20), at(2026, 12, 15, 6)), { ...N, fsat: true }).violations.map(v => v.rule);
  assert.ok(!third2.includes('otCount') && third2.includes('alreadyOver'));
}

// 28-day limit counted per roster cycle (Mondays, 28 days apart).
{
  const { cycleOf } = await import('./engine.js');
  const C = { ...R, cycleStart: '2026-12-07' };
  const c = cycleOf(at(2026, 12, 20, 9), C);
  assert.equal(cycleOf(at(2026, 12, 20, 9), R), null);          // rolling by default
  assert.deepEqual([c.start, c.end], [at(2026, 12, 7), at(2027, 1, 4)]);
  assert.equal(cycleOf(at(2026, 12, 6, 23), C).end, at(2026, 12, 7));
  assert.equal(new Date(cycleOf(at(2027, 6, 1), C).start).getDay(), 1);
  // 19 x 12 h = 228 h inside one cycle; a 13 h shift would pass 240 h, a 12 h shift lands on it.
  const heavy = [];
  for (let d = 7; d <= 25; d++) heavy.push({ start: at(2026, 12, d, 7), end: at(2026, 12, d, 19) });
  const loose = { ...C, max7: 999, maxConsec: 99, keepBlockBreak: false, maxOtPerBreak: 0 };
  const big = evaluate(heavy, ot(at(2026, 12, 27, 7), at(2026, 12, 27, 20)), loose);
  assert.deepEqual(big.violations.map(v => v.rule), ['max28']);
  assert.equal(big.peak28, 241);
  assert.equal(evaluate(heavy, ot(at(2026, 12, 27, 7), at(2026, 12, 27, 19)), loose).ok, true);
  // The same 13 h in the next cycle starts from zero.
  assert.equal(evaluate(heavy, ot(at(2027, 1, 4, 7), at(2027, 1, 4, 20)), loose).peak28, 13);
  // Rolling mode still sees the 28 days ending at the shift.
  assert.equal(evaluate(heavy, ot(at(2027, 1, 4, 7), at(2027, 1, 4, 20)), { ...loose, cycleStart: '', exact: true }).peak28, 229);
}

console.log(`All engine checks passed. Planner: ${plan.length} shifts over 6 weeks in ${ms} ms.`);
const f = t => new Date(t).toString().slice(0, 21);
for (const p of plan) console.log(` break ${p.breakIndex} #${p.order} ${f(p.start)} -> ${f(p.end).slice(16)}  ${p.hours} h ${p.fsat ? 'FSAT' : ''}`);
