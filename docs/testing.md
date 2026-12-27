# Testing

What checks Amble, where a new test goes, and how to run one. The aim is for a pull request to fail when it would lose someone's data, make a reminder late or break a screen.

## Running them

| Command | What it does | Takes about |
|---|---|---|
| `pnpm test` | Every unit and API test | 25 seconds |
| `pnpm test:wasm` | The same tests on the WebAssembly SQLite the app uses on a device | 25 seconds |
| `pnpm test:browser` | Builds the app and clicks through it in Chrome | 2 minutes |
| `pnpm test:coverage` | `pnpm test`, with a report in `coverage/index.html` | 30 seconds |

`pnpm test server/sync` runs one folder, `pnpm test -t "keeps both of two changes"` runs tests by name, and `pnpm vitest` runs them again as you edit. `pnpm test:browser smoke` runs one of the two browser scripts. All of it runs on every pull request, with the type check and a build of the Android app.

## Where a test goes

| What changed | Where its test goes |
|---|---|
| A rule: dates, repeats, load, what fits a day | Beside the code, in `server/domain/` or `shared/` |
| An API route, a permission, the connector | `server/api.test.ts`, or the test beside that part of the server, through a real request |
| Sync: merging, joining, leaving, two devices at once | `server/sync/`, with devices from `server/testing/household.ts` |
| Something a person taps through | A step in `scripts/smoke.ts`, or in `scripts/everyday.ts` when it's about something going wrong |
| The app's own logic, apart from its screens | Beside the code, in `web/src/lib/` |

A bug fix comes with a test that fails without it. Run it once without the fix to be sure.

## How they're written

- **Real parts over fakes.** Tests use a real database in memory and send real requests. Only what's outside Amble is faked: Google Drive, the network, the AI model and the disk. Those stand-ins are in `server/testing/`.
- **Whole devices for sync.** `createDevice` and `createHomeServer` are put together the way the app and the server are, so a test can have a household of them in one process. `server/sync/sync.test.ts` goes a level lower, to the merge itself, with clocks it can move.
- **The name says what it protects**, for the person using Amble: "keeps both of two changes to different fields".
- **Check what was saved, too.** A message on screen isn't proof. Browser steps also ask the app what it has.
- **Nothing left to chance.** A test that depends on the time, the order two things happen in or an id sets it. People's days turn over at 4am, so "in a minute" can be tomorrow.
- **No quiet skips.** A browser step that can't run returns why, and the summary counts it.

## The browser checks

`scripts/smoke.ts` goes through the core of the app when everything goes right. `scripts/everyday.ts` covers an ordinary day going wrong, such as setup left half done, a mistake undone or a server that stops answering. Both run at phone size and fail on any broken step or console error. A failed step leaves a screenshot in `design/screens/`.

`pnpm test:browser` gives each script a new demo household and a server of its own. To run one against a server you already have, set `AMBLE_URL` and give it someone to sign in as: `node scripts/smoke.ts sam@example.com`. It changes that household's data.

Smart add's step needs an AI model, so it's skipped there. `scripts/eval-smart-add.ts` scores smart add against real household phrasing. It calls the model the environment sets, so it costs a little. Run it when you change smart add's prompt or schema.

## Coverage

`server/domain/`, `server/sync/` and `shared/` have floors in `vitest.config.ts`, because a mistake there costs someone their data or their plans. The other numbers are for finding what no test touches, and aren't a target. The screens show as 0% because the browser checks cover them, which the report can't see.

## What isn't tested yet

- The Android app's own code: reminders, the widget and the background check. CI builds it, and nothing runs it.
- Upgrading a database from an earlier version.
- A reminder's Done or Snooze tapped while Amble was closed, on its way to the app.
- Putting a saved copy back, in a real browser.
- Safari, which is how Amble runs on an iPhone.
