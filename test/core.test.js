import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildLocations, computeTargets, createPacer, distanceMiles, filterLocations, groupReports, HttpError,
  isWithinDays, makeListMatcher, neededRarities, paced, roundPoint, runLimited, withRetry,
} from "../js/core.js";

test("roundPoint rounds to ~1 km so searches share cache entries", () => {
  assert.deepEqual(roundPoint({ lat: "39.96123", lng: -82.99881 }), { lat: 39.96, lng: -83 });
});

test("makeListMatcher matches scientific name, falling back to common name", () => {
  const onList = makeListMatcher({ sciNames: ["Pitangus sulphuratus"], comNames: ["Blue Jay"] });
  assert.equal(onList({ sciName: "Pitangus sulphuratus", comName: "Renamed Kiskadee" }), true);
  assert.equal(onList({ sciName: "Cyanocitta cristata (new)", comName: "Blue Jay" }), true);
  assert.equal(onList({ sciName: "Xema sabini", comName: "Sabine's Gull" }), false);
});

test("computeTargets drops listed species and sorts by spread then name", () => {
  const nearby = [
    { speciesCode: "a", comName: "Alpha", sciName: "A a", locCount: 1 },
    { speciesCode: "b", comName: "Bravo", sciName: "B b", locCount: 5 },
    { speciesCode: "c", comName: "Charlie", sciName: "C c", locCount: 1 },
    { speciesCode: "d", comName: "Delta", sciName: "D d", locCount: 9 },
  ];
  const targets = computeTargets(nearby, { sciNames: ["D d"], comNames: [] });
  assert.deepEqual(targets.map((s) => s.speciesCode), ["b", "a", "c"]);
});

test("neededRarities keeps only countable species missing from the list", () => {
  const list = { sciNames: ["Pitangus sulphuratus", "Larus glaucoides"], comNames: ["Great Kiskadee", "Iceland Gull"] };
  const rarities = [
    { comName: "Great Kiskadee", sciName: "Pitangus sulphuratus" },
    { comName: "Iceland Gull (Thayer's)", sciName: "Larus glaucoides thayeri" },
    { comName: "Brant (Black)", sciName: "Branta bernicla nigricans" },
    { comName: "Sabine's Gull", sciName: "Xema sabini" },
    { comName: "Mallard x American Black Duck (hybrid)", sciName: "Anas platyrhynchos x rubripes" },
    { comName: "jaeger sp.", sciName: "Stercorarius sp. (jaeger sp.)" },
    { comName: "Eastern/Western Meadowlark", sciName: "Sturnella magna/neglecta" },
  ];
  assert.deepEqual(neededRarities(rarities, list).map((r) => r.comName), ["Brant (Black)", "Sabine's Gull"]);
});

test("distanceMiles is roughly right", () => {
  // Columbus to Cleveland is ~126 miles as the crow flies
  const d = distanceMiles(39.96, -83.0, 41.5, -81.69);
  assert.ok(d > 120 && d < 135, String(d));
});

test("buildLocations groups species by hotspot and sorts by richness then distance", () => {
  const home = { lat: 40, lng: -83 };
  const near = { locId: "Lnear", locName: "Near", lat: 40.01, lng: -83 };
  const far = { locId: "Lfar", locName: "", lat: 40.3, lng: -83 };
  const rich = { locId: "Lrich", locName: "Rich", lat: 40.5, lng: -83 };
  const locations = buildLocations(home, [
    { speciesCode: "a", comName: "Alpha", sightings: [{ ...rich, date: "d", count: 2, subId: "S1" }, { ...far, date: "d" }] },
    { speciesCode: "b", comName: "Bravo", sightings: [{ ...rich, date: "d" }, { ...near, date: "d" }] },
  ]);
  assert.deepEqual(locations.map((l) => [l.locId, l.speciesCount]), [["Lrich", 2], ["Lnear", 1], ["Lfar", 1]]);
  assert.equal(locations[2].name, "Lfar", "falls back to locId when unnamed");
  assert.equal(locations[0].species[0].count, 2);
  assert.equal(locations[0].species[1].count, "?");
  assert.equal(locations[1].distance, 0.7);
});

test("filterLocations applies the days window and keep(), dropping empty hotspots", () => {
  const now = new Date("2026-12-27T12:00:00");
  const locations = [
    { locId: "L1", species: [
      { speciesCode: "a", date: "2026-12-26 08:00" },
      { speciesCode: "b", date: "2026-12-21 08:00" },
    ], speciesCount: 2 },
    { locId: "L2", species: [{ speciesCode: "a", date: "2026-12-26 09:00" }], speciesCount: 1 },
  ];
  const recent = filterLocations(locations, { days: 3, now });
  assert.deepEqual(recent.map((l) => [l.locId, l.speciesCount]), [["L1", 1], ["L2", 1]]);

  const notA = filterLocations(locations, { days: 7, now, keep: (s) => s.speciesCode !== "a" });
  assert.deepEqual(notA.map((l) => [l.locId, l.speciesCount]), [["L1", 1]]);
});

test("repeat reports of a species count once, and groupReports keeps them all", () => {
  const now = new Date("2026-12-27T12:00:00");
  const at = { locId: "L1", locName: "Pond", lat: 40, lng: -83 };
  const [loc] = buildLocations({ lat: 40, lng: -83 }, [
    { speciesCode: "a", comName: "Alpha", sightings: [{ ...at, date: "2026-12-26 08:00", subId: "S1" }] },
    { speciesCode: "b", comName: "Bravo", sightings: [
      { ...at, date: "2026-12-10 08:00", subId: "S2" },
      { ...at, date: "2026-12-25 08:00", subId: "S3" },
      { ...at, date: "2026-12-26 09:00", subId: "S4" },
    ] },
  ]);
  assert.equal(loc.speciesCount, 2);
  assert.deepEqual(groupReports(loc.species).map((g) => [g.commonName, g.reports.map((r) => r.subId)]),
    [["Bravo", ["S4", "S3", "S2"]], ["Alpha", ["S1"]]]);

  const [recent] = filterLocations([loc], { days: 7, now });
  assert.deepEqual([recent.speciesCount, recent.species.length], [2, 3]);
});

test("withRetry retries 429s with backoff and honours Retry-After", async () => {
  const waits = [];
  let calls = 0;
  const result = await withRetry(async () => {
    calls++;
    if (calls === 1) throw new HttpError(429, "slow down");
    if (calls === 2) throw new HttpError(429, "slow down", 7);
    return "ok";
  }, { wait: async (ms) => waits.push(ms), baseDelayMs: 100 });
  assert.equal(result, "ok");
  assert.deepEqual(waits, [100, 7000]);
});

test("withRetry gives up after `retries` and does not retry 4xx", async () => {
  let calls = 0;
  await assert.rejects(withRetry(async () => { calls++; throw new HttpError(429, "x"); },
    { retries: 2, wait: async () => {} }), HttpError);
  assert.equal(calls, 3);

  calls = 0;
  await assert.rejects(withRetry(async () => { calls++; throw new HttpError(400, "bad"); },
    { wait: async () => {} }), /bad/);
  assert.equal(calls, 1);
});

test("runLimited never exceeds the limit and reports every item", async () => {
  let inFlight = 0, peak = 0;
  const settled = [];
  await runLimited([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    if (n === 4) throw new Error("boom");
    return n * 10;
  }, { onSettled: (item, error, result) => settled.push([item, error?.message ?? result]) });
  assert.equal(peak, 3);
  assert.deepEqual(settled.sort((a, b) => a[0] - b[0]),
    [[1, 10], [2, 20], [3, 30], [4, "boom"], [5, 50], [6, 60], [7, 70]]);
});

test("runLimited stops starting work and drops results once aborted", async () => {
  const controller = new AbortController();
  const started = [];
  const settled = [];
  await runLimited([1, 2, 3, 4], 1, async (n) => {
    started.push(n);
    if (n === 2) controller.abort();
    return n;
  }, { signal: controller.signal, onSettled: (item) => settled.push(item) });
  assert.deepEqual(started, [1, 2]);
  assert.deepEqual(settled, [1]);
});

test("isWithinDays covers the slider's range, across a month boundary", () => {
  const now = new Date("2026-12-27T12:00:00");
  assert.equal(isWithinDays("2026-12-20 12:00", 7, now), true);
  assert.equal(isWithinDays("2026-12-20 11:59", 7, now), false);
  assert.equal(isWithinDays("2026-11-28 08:00", 30, now), true);
  assert.equal(isWithinDays("2026-11-26 08:00", 30, now), false);
});

// A fake clock: wait() advances time instead of sleeping
function fakeClock() {
  const clock = { t: 0, now: () => clock.t, wait: async (ms) => { clock.t += ms; } };
  return clock;
}

test("createPacer spaces request starts by the interval", async () => {
  const clock = fakeClock();
  const pacer = createPacer({ minIntervalMs: 100, now: clock.now, wait: clock.wait });
  const starts = [];
  for (let i = 0; i < 3; i++) {
    await pacer.acquire();
    starts.push(clock.t);
  }
  assert.deepEqual(starts, [0, 100, 200]);
});

test("createPacer backs off on 429, pauses everyone, then eases back", async () => {
  const clock = fakeClock();
  const pacer = createPacer({ minIntervalMs: 100, maxIntervalMs: 1000, easeFactor: 0.5, now: clock.now, wait: clock.wait });
  await pacer.acquire(); // t=0
  pacer.rateLimited();
  assert.equal(pacer.intervalMs, 200);
  await pacer.acquire();
  assert.equal(clock.t, 200, "paused for the new interval");
  pacer.rateLimited(3); // Retry-After: 3
  await pacer.acquire();
  assert.equal(clock.t, 3200);
  pacer.rateLimited(); pacer.rateLimited(); pacer.rateLimited();
  assert.equal(pacer.intervalMs, 1000, "capped");
  pacer.success(); pacer.success();
  assert.equal(pacer.intervalMs, 250);
  for (let i = 0; i < 10; i++) pacer.success();
  assert.equal(pacer.intervalMs, 100, "floored");
});

test("createPacer default recovers from the cap within ~30 successes", () => {
  const pacer = createPacer({ minIntervalMs: 150 });
  for (let i = 0; i < 10; i++) pacer.rateLimited();
  let n = 0;
  while (pacer.intervalMs > 150) { pacer.success(); n++; }
  assert.ok(n <= 30, String(n));
});

test("paced reports 429s and successes to the pacer", async () => {
  const clock = fakeClock();
  const pacer = createPacer({ minIntervalMs: 100, now: clock.now, wait: clock.wait });
  await assert.rejects(paced(pacer, async () => { throw new HttpError(429, "x"); })(), HttpError);
  assert.equal(pacer.intervalMs, 200);
  await assert.rejects(paced(pacer, async () => { throw new HttpError(400, "x"); })(), HttpError);
  assert.equal(pacer.intervalMs, 200, "other errors don't change pace");
  assert.equal(await paced(pacer, async () => "ok")(), "ok");
  assert.equal(pacer.intervalMs, 180);
});
