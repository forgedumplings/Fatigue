// Turns iCal text into shifts. ICAL (ical.js) is passed in so the same code runs
// in the browser and in node tests.

const H = 3600000;

// A shift is a timed event 3 to 16 hours long that overlaps [from, to].
// Repeating events are expanded, with moved or deleted occurrences respected.
export function parseShifts(ICAL, text, from, to) {
  const root = new ICAL.Component(ICAL.parse(text));
  for (const tz of root.getAllSubcomponents('vtimezone')) ICAL.TimezoneService.register(tz);

  const masters = [];
  const exceptions = new Map();
  for (const ve of root.getAllSubcomponents('vevent')) {
    const ev = new ICAL.Event(ve);
    if (ev.isRecurrenceException()) {
      if (!exceptions.has(ev.uid)) exceptions.set(ev.uid, []);
      exceptions.get(ev.uid).push(ev);
    } else {
      masters.push(ev);
    }
  }

  const seen = new Set();
  const out = [];
  const add = (item, startDate, endDate) => {
    if (startDate.isDate) return;                                   // all-day
    if (item.component.getFirstPropertyValue('status') === 'CANCELLED') return;
    const start = startDate.toJSDate().getTime(), end = endDate.toJSDate().getTime();
    if (end < from || start > to) return;
    const hours = (end - start) / H;
    if (hours < 3 || hours > 16) return;
    const key = `${start}-${end}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ id: `${item.uid}@${start}`, title: item.summary || 'Shift', start, end });
  };

  const masterUids = new Set();
  for (const ev of masters) {
    masterUids.add(ev.uid);
    if (!ev.isRecurring()) { add(ev, ev.startDate, ev.endDate); continue; }
    for (const ex of exceptions.get(ev.uid) || []) ev.relateException(ex);
    // An event repeating by a list of extra dates can be expanded without its own
    // first date, so add that explicitly unless it was deleted. Duplicates are dropped.
    const deleted = ev.component.getAllProperties('exdate').flatMap(p => p.getValues()).map(t => t.toJSDate().getTime());
    if (!deleted.includes(ev.startDate.toJSDate().getTime())) {
      const occ = ev.getOccurrenceDetails(ev.startDate);
      add(occ.item, occ.startDate, occ.endDate);
    }
    const it = ev.iterator();
    for (let n = 0, next; n < 20000 && (next = it.next()); n++) {
      if (next.toJSDate().getTime() > to) break;
      const occ = ev.getOccurrenceDetails(next);
      add(occ.item, occ.startDate, occ.endDate);
    }
  }
  // Changed occurrences whose repeating parent is not in the file.
  for (const [uid, list] of exceptions) {
    if (!masterUids.has(uid)) for (const ev of list) add(ev, ev.startDate, ev.endDate);
  }

  return out.sort((a, b) => a.start - b.start);
}
