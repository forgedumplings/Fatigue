# Overtime planner

A small web app that reads your roster from a calendar link and shows which days
you could pick up an overtime shift, and how long it can be, without breaking
fatigue work-hour limits.

It is an unofficial planning aid. The rostering system decides what is actually
allocated and may count hours differently, and you remain responsible for your
own fitness for work.

## What it does

- Reads shifts from a private iCal link (Google Calendar "secret address", or an
  Apple Calendar public link) or an uploaded `.ics` file.
- Shows a month grid: rostered shifts, days where overtime fits, days that need a
  fatigue self-assessment (FSAT), and days where no overtime is allowed.
- Click a day to add a trial shift. The days around it update straight away.
- Hover a day to see which 7 days make up its rolling total.
- A chart shows your rolling 7-day hours with and without a shift.

## Rules it applies

The defaults below can be changed under **Limits** in the app.

| Rule | Default |
|---|---|
| Hours in any rolling 7 days | 60 |
| Hours in a 28-day roster cycle | 240 |
| Break between shifts | 10 h |
| Consecutive night shifts | 3 |
| Break after 2 or more nights | 48 h |
| Unbroken rest kept in each break between blocks | 48 h |
| Overtime shifts per break | 2 (first without an FSAT, second with) |

A shift that would take you over an hours limit is allowed with an FSAT. If you
are already over, no further overtime is offered.

## Run it

Needs Node.js 20 or later. There are no dependencies to install.

```
node server.js
```

Then open http://localhost:5173. Set `PORT` and `HOST` to change where it listens.

## Tests

```
npm test
```

## Privacy

- The calendar link is saved only in the browser that entered it.
- The server fetches the calendar when asked and passes it straight back. It
  stores and logs nothing.
- The server only fetches public `https` addresses.

## Files

| File | Purpose |
|---|---|
| `server.js` | Serves the page and fetches calendar links |
| `engine.js` | The rules and the overtime planner |
| `ics.js` | Turns calendar text into shifts |
| `app.js`, `index.html`, `styles.css` | The page |
| `vendor/ical.js` | iCal parsing library (ical.js, MPL-2.0) |
| `test.mjs`, `test-ics.mjs` | Checks for the rules and the calendar reader |
