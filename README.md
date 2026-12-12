# grind_grid

Four friends compare daily study hours: https://castawaypirate.github.io/grind_grid/

A static GitHub Pages site with no build step and no npm dependencies.

- `fetch-data.js` rebuilds `data.json` from lifeofdiscipline.com, run nightly by `.github/workflows/fetch.yml`.
- `worker/` is a Cloudflare worker that saves notes, meetings and goals by committing `notes.json`, `meetings.json`
  and `goals.json` through the GitHub API, behind a shared passcode. It also starts the nightly fetch.
- `common.js` is shared by the pages, `fetch-data.js` and the worker. Time zone: Europe/Athens.

## Tests

```
node --test
```

Node 24, nothing to install. `tests/` covers the date helpers, the goals page's sums, `fetch-data.js`'s checks
(`pickHabit`, `historyDrops`) and the worker against a fake GitHub. Nothing leaves the machine.

## Worker secrets

Set once from `worker/` with `npx wrangler secret put <NAME>`:

- `GITHUB_TOKEN`: a fine-grained token for this repo only, with Contents and Actions read/write and no expiry.
- `NOTES_PASSCODE`: the passcode the site asks for before saving.

## Deploying the worker

Push to main. When `worker/` or `common.js` changed, `.github/workflows/deploy-worker.yml` runs the tests and, if they
pass, deploys the worker. There is no review step, so a push goes live. "Run workflow" on the Actions tab deploys main
as it is. Push a worker change, and wait for its deploy, before pushing a page change that needs it.

Collaborators need no Cloudflare login to deploy. Worker secrets, KV namespaces and the worker's logs still need the
owner of the Cloudflare account.

The workflow uses one repo secret, `CLOUDFLARE_API_TOKEN`: a token made from Cloudflare's "Edit Cloudflare Workers"
template, limited to that account.

The owner can also deploy by hand, from a folder that has main's code:

```
cd worker
npx wrangler deploy
```

## Nightly fetch

- The worker's cron starts `fetch.yml` at 22:07 UTC. The run waits a random 0-4 hours, then fetches.
- `fetch.yml`'s own schedule at 04:17 UTC is a backup: it fetches only if `data.json` is still behind.
- "Run workflow" on the Actions tab fetches right away. Tick `allow_history_drop` only when someone's saved
  minutes went down on purpose (old entries were deleted or cut on the site).
- To chart another of someone's habits, change their `habit` in `USERS` in `fetch-data.js`. The next fetch switches
  to it. A habit renamed on the site is followed without a change.
- If someone changes their username on lifeofdiscipline.com, add `site: 'theirNewName'` to their entry in `USERS`
  and change nothing else: `username` is their ID in Grind Grid, and their goals and notes are kept under it. You can
  change `displayName` too. The next fetch uses the new account only if one of its habits has their saved history.

## Issues the workflow opens

- **Nightly data fetch failed**: the fetch failed and `data.json` was kept. The issue says why. It closes on the
  next run that works.
- **Nightly start failed**: the backup had to fetch because the worker didn't start the run at 22:07. Check the
  worker's logs in the Cloudflare dashboard and its `GITHUB_TOKEN`. It closes on the next run the worker starts.

## Adding a person

1. Add them to `USERS` in `fetch-data.js` (username, display name, the habit's title on lifeofdiscipline.com). The
   username becomes their ID in Grind Grid and never changes, even if they change it on the site.
2. Add the same username to `USERNAMES` in `worker/worker.js`. Pushing it to main deploys the worker.
3. Give them a colour in `USER_COLORS` at the top of `calendar.js` (it has 4).
