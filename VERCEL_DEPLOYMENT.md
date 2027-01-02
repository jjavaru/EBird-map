# eBird Needs Map — Deployment & Development

## Layout

```
index.html                     # Page markup + CSS
js/app.js                      # UI: map, sidebar, loading species progressively
js/core.js                     # Pure client logic (targets, hotspots, retry, concurrency); unit tested
demo-data.js                   # Fake /api for demo mode (?demo, ?demo=ratelimit)
dev-server.mjs                 # Local server: static files + /api functions
sw.js, manifest.webmanifest    # Installable app + offline support
icons/                         # App icons (icon.svg is the source for the PNGs)
api/nearby.js                  # GET /api/nearby?lat&lng        every species reported within 50 km (1 eBird call)
                               #     /api/nearby?region=US-OH&back=30   ...or in a state
api/species.js                 # GET /api/species?code&lat&lng  where one species was reported (1 eBird call)
                               #     /api/species?code&region=US-OH&back=30   ...or state-wide
api/list.js                    # GET /api/list?type=life|year   species names on a list (no eBird call)
api/notable.js                 # GET /api/notable?region=US-OH    eBird rare bird alert; the page filters it (experiment)
api/regions.js                 # GET /api/regions?country=US    states for the dropdown (1 eBird call, cached a week)
lib/                           # Shared server code: eBird client, CSV parsing, request helpers
test/                          # node:test suites (npm test)
ebird_world_life_list.csv      # Life list export (read by /api/list, not served)
ebird_world_year_list.csv      # Year list export (read by /api/list, not served)
vercel.json                    # Routes: only the app files above and /api are public
```

## How a search works

1. `/api/nearby` and `/api/list` in parallel.
2. Targets = nearby species not on the list, reported within the days slider's window
   (matched in the browser).
3. `/api/species` for each target not checked off, 3 at a time, retrying 429s with
   backoff (honouring `Retry-After`). The map fills in as each one arrives.

Every request looks back 30 days (eBird's limit) and the slider (1-30, default 7)
filters in the browser. Widening it fetches only the targets it newly brings in, so the
default window costs no more eBird requests than before.

No response depends on the user's list or checked-off species, so the browser and
Vercel's CDN cache them (`max-age=600, s-maxage=900`; lat/lng are rounded to 0.01°
so nearby searches share entries). Switching life ↔ year or undoing a check-off only
fetches species that aren't loaded yet.

The species search shows any species, including ones already on your list. Its
dropdown chooses where: **Within 50 km** (the nearby list above) or **All of <state>**,
which offers every species reported in that state in the last 30 days and maps the
chosen one state-wide. If the slider's window leaves out every report of a searched
species, its row says when it was last reported. The chosen state is remembered. While any species is searched for, the
map shows only those; "Show them" (or removing the last one) brings the targets back.

**Experiment:** `/?notable=US-OH` maps eBird's rare bird alert for a state over the
days slider's window. **All** applies no other filtering: every distinct report (several checklists reporting
one bird each count), hybrids, unconfirmed reports and species you've seen. Badges
count distinct species, with a corner tag for total reports when some species were
reported more than once; popups list every report, grouped by species. Works with `?demo&notable=US-OH` too.
**Lifers** and **Year birds** keep only species missing from that list, and drop hybrids,
spuhs, slashes, domestics and species you've checked off; unconfirmed reports stay in.
The choice is remembered.
The sidebar's "Rarities in <state>" link opens it for the state chosen in the search
dropdown (Ohio if none is).
Once there, the **State** dropdown switches to another state, keeping the days window and
filter; the URL follows, so it can be reloaded or shared.

## Deploying to Vercel

1. Import the GitHub repo in Vercel (Framework preset: **Other**, no build command,
   output directory `.`).
2. Add the environment variable `EBIRD_API_KEY` (all environments).
3. Deploy. Every push to `main` redeploys automatically.

The API key stays server-side. `vercel.json` only serves the app files
(`index.html`, `js/`, `demo-data.js`, `sw.js`, the manifest, `icons/`) and `/api/*`;
everything else (including the CSVs) returns 404.

## Installing on a phone

Open the site, then **Add to Home Screen** (Safari share menu, or Chrome's menu /
install prompt). The installed app starts near your location (falling back to the
last search, then Columbus), caches map tiles you've viewed, and shows your last
results per list when there's no signal. App files are fetched network-first, so
deploys show up on the next open with signal.

## Updating the life/year lists

```bash
npm run download-lists   # uses ../life-list-download (Playwright)
git commit -am "Update lists" && git push
```

Species are matched by scientific name (falling back to common name), so eBird's
yearly common-name changes don't cause false "needs". Only `species` rows count;
spuh/slash/hybrid rows are ignored. The year list needs re-downloading after Jan 1.

## Local development

```bash
npm install
npm run dev         # http://localhost:3000/ — real eBird data (EBIRD_API_KEY in .env)
                    # http://localhost:3000/?demo — fake data, no eBird calls
                    # http://localhost:3000/?demo=ratelimit — fake 429s, to see retries
                    # (demo "All of Ohio" has a Great Kiskadee only a state search finds)
npm run check       # lint + tests (CI runs the same on every push/PR)
npm run test:coverage
```

The client uses ES modules, so open it through the dev server rather than from disk.

## Troubleshooting

- **"EBIRD_API_KEY not configured"**: set it in Vercel → Settings → Environment
  Variables, then redeploy.
- **"N species couldn't be loaded"**: eBird kept rate-limiting after retries; tap
  **Retry** to fetch just those species.
- **No birds showing**: check the CSVs are committed and the browser console for errors.
