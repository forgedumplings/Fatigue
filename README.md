# Overtime planner

A small web app that reads your roster from a calendar link and shows which days
you could pick up an overtime shift, and how long it can be, without breaking
fatigue work-hour limits.

It is an unofficial planning aid. The rostering system decides what is actually
allocated and may count hours differently, and you remain responsible for your
own fitness for work.

## What it does

- Reads shifts from a private calendar link (Google, Apple or Outlook) or an
  uploaded `.ics` file.
- Shows the next 12 weeks: rostered shifts, days where an extra shift fits, days
  that need a fatigue self-assessment (FSAT), and days where none is allowed.
- Suggests a day shift and a night shift for each possible day, and the best
  first and second shift to take in each break.
- Click a day to choose a shift; the days around it update straight away.
- Works on phones and tablets as a day-by-day list, and can be installed as an app.

## Calendar titles

| Title contains | Read as |
|---|---|
| `OT`, `SWAP`, `SWAP IN` or `TB CREDIT` | An extra shift |
| `SDO`, `SICK`, `FAMILY`, `CARERS`, `LEAVE`, `TB OUT` or `SWAP OUT` | Not worked; its hours are not counted |
| Anything else, including a callsign, branch name, `FWA`, `Day`, `Arvo`, `Night`, `DS`, `AS`, `NS` or no title | A normal rostered shift |

## Rules

| Rule | Limit |
|---|---|
| Hours in any rolling 7 days | 60 |
| Hours in any rolling 28 days | 240 |
| Break between shifts | 10 h |
| Consecutive night shifts | 3 |
| Break after 2 or more nights | 48 h |
| Unbroken rest kept in each break between blocks | 48 h |

A shift that would take you over an hours limit is allowed with an FSAT. If you
are already over, no further shift is offered.

## Run it

Needs Node.js 20 or later. There are no dependencies to install.

```
node server.js
```

Then open http://localhost:5173. Set `PORT` and `HOST` to change where it listens.

## Hosting

The public copy is at https://ot-planner.pages.dev, on Cloudflare Pages.
`functions/api/ics.js` does the calendar fetch there in place of `server.js`.

To publish a new version, copy the page files into `dist/` and run:

```
npx wrangler pages deploy dist --project-name ot-planner --branch main
```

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
| `server.js` | Serves the page and fetches calendar links when run locally |
| `functions/api/ics.js` | Fetches calendar links on the hosted copy |
| `engine.js` | The rules and the overtime planner |
| `ics.js` | Turns calendar text into shifts |
| `shift-list.js` | Shift start times and lengths by category |
| `sw.js`, `manifest.webmanifest`, `icons/` | Install and offline support |
| `app.js`, `index.html`, `styles.css` | The page |
| `vendor/ical.js` | iCal parsing library (ical.js, MPL-2.0) |
| `test.mjs`, `test-ics.mjs` | Checks for the rules and the calendar reader |
