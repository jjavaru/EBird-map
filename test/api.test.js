import { test } from "node:test";
import assert from "node:assert/strict";
import nearby, { summarizeNearby } from "../api/nearby.js";
import species from "../api/species.js";
import list from "../api/list.js";
import { ebirdResponse, fakeReq, fakeRes, obs, stubFetch, withApiKey } from "./helpers.js";

const point = { lat: "39.9612", lng: "-82.9988" };

test("summarizeNearby counts locations per species, keeps the latest date, skips non-species", () => {
  const result = summarizeNearby([
    obs({ locId: "L1", obsDt: "2026-12-20 08:00" }),
    obs({ locId: "L2", obsDt: "2026-12-22 07:30" }),
    obs({ speciesCode: "blujay", comName: "Blue Jay", sciName: "Cyanocitta cristata" }),
    obs({ speciesCode: "duck1", comName: "duck sp.", sciName: "Anatidae sp." }),
  ]);
  assert.deepEqual(result.map((s) => [s.speciesCode, s.locCount, s.lastSeen]), [
    ["blujay", 1, "2026-12-20 08:00"],
    ["grekis", 2, "2026-12-22 07:30"],
  ]);
});

test("/api/nearby makes one eBird call, rounds the point, and is cacheable", async (t) => {
  withApiKey(t);
  const fetch = stubFetch(t, ebirdResponse(200, [obs()]));
  const res = fakeRes();
  await nearby(fakeReq(point), res);
  assert.equal(res.statusCode, 200);
  assert.equal(fetch.mock.callCount(), 1);
  assert.match(fetch.mock.calls[0].arguments[0], /lat=39.96&lng=-83&dist=50/);
  assert.deepEqual(res.body.home, { lat: 39.96, lng: -83 });
  assert.equal(res.body.species.length, 1);
  assert.match(res.headers["cache-control"], /s-maxage=/);
});

test("/api/nearby rejects bad coordinates without calling eBird", async (t) => {
  withApiKey(t);
  const fetch = stubFetch(t);
  for (const query of [{}, { lat: "abc", lng: "1" }, { lat: "91", lng: "0" }, { lat: "0", lng: "0", dist: "-1" }]) {
    const res = fakeRes();
    await nearby(fakeReq(query), res);
    assert.equal(res.statusCode, 400, JSON.stringify(query));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("/api/species returns trimmed sightings for any species", async (t) => {
  withApiKey(t);
  stubFetch(t, ebirdResponse(200, [obs({ howMany: undefined })]));
  const res = fakeRes();
  await species(fakeReq({ code: "grekis", ...point }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, {
    speciesCode: "grekis",
    comName: "Great Kiskadee",
    sightings: [{
      locId: "L1", locName: "Some Park", lat: 40, lng: -83,
      date: "2026-12-20 08:00", count: null, subId: "S1",
    }],
  });
});

test("/api/species validates the species code", async (t) => {
  withApiKey(t);
  const fetch = stubFetch(t);
  for (const code of [undefined, "", "a/b", "../x", "x".repeat(20)]) {
    const res = fakeRes();
    await species(fakeReq({ code, ...point }), res);
    assert.equal(res.statusCode, 400, String(code));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("eBird 429 becomes a 429 with Retry-After and no caching", async (t) => {
  withApiKey(t);
  stubFetch(t, ebirdResponse(429, null, { "retry-after": "12" }));
  const res = fakeRes();
  await species(fakeReq({ code: "grekis", ...point }), res);
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.code, "rate_limited");
  assert.equal(res.headers["retry-after"], "12");
  assert.equal(res.headers["cache-control"], "no-store");
});

test("other eBird failures become 502", async (t) => {
  withApiKey(t);
  t.mock.method(console, "warn", () => {});
  stubFetch(t, ebirdResponse(500, null));
  const res = fakeRes();
  await nearby(fakeReq(point), res);
  assert.equal(res.statusCode, 502);
});

test("missing API key is a 500", async (t) => {
  withApiKey(t, "");
  t.mock.method(console, "error", () => {});
  const res = fakeRes();
  await nearby(fakeReq(point), res);
  assert.equal(res.statusCode, 500);
  assert.match(res.body.error, /EBIRD_API_KEY/);
});

test("OPTIONS and non-GET methods", async () => {
  const opt = fakeRes();
  await nearby(fakeReq({}, "OPTIONS"), opt);
  assert.equal(opt.statusCode, 204);
  const post = fakeRes();
  await nearby(fakeReq({}, "POST"), post);
  assert.equal(post.statusCode, 405);
});

test("/api/list serves names for each list type and rejects others", async () => {
  const life = fakeRes();
  await list(fakeReq({ type: "life" }), life);
  assert.equal(life.statusCode, 200);
  assert.ok(life.body.sciNames.includes(life.body.sciNames[0]));
  assert.deepEqual(Object.keys(life.body), ["type", "sciNames", "comNames"]);

  const bad = fakeRes();
  await list(fakeReq({ type: "../../etc/passwd" }), bad);
  assert.equal(bad.statusCode, 400);
});
