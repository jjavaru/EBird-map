import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EbirdClientError, EbirdServerError, isSpecies, RateLimitError,
  recentObservationsNearby, recentSpeciesObservations,
} from "../lib/ebird.js";
import { ebirdResponse, stubFetch } from "./helpers.js";

test("isSpecies rejects spuhs, slashes, hybrids, and domestics", () => {
  const yes = ["Great Kiskadee", "Le Conte's Sparrow", "Black-and-white Warbler"];
  const no = ["duck sp.", "Downy/Hairy Woodpecker", "Mallard x American Black Duck (hybrid)",
    "Mallard (Domestic type)", "Greater x Lesser Scaup"];
  yes.forEach((comName) => assert.equal(isSpecies({ comName }), true, comName));
  no.forEach((comName) => assert.equal(isSpecies({ comName }), false, comName));
});

test("requests send the API key and expected query", async (t) => {
  const fetch = stubFetch(t, ebirdResponse(200, []));
  await recentSpeciesObservations("grekis", { lat: 40, lng: -83, dist: 50 }, "KEY");
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.match(url, /\/data\/obs\/geo\/recent\/grekis\?lat=40&lng=-83&dist=50&back=7/);
  assert.equal(options.headers["x-ebirdapitoken"], "KEY");
});

test("HTTP errors map to typed errors", async (t) => {
  const point = { lat: 40, lng: -83, dist: 50 };
  stubFetch(t,
    ebirdResponse(429, null, { "retry-after": "30" }),
    ebirdResponse(403, null),
    ebirdResponse(503, null),
  );
  await assert.rejects(recentObservationsNearby(point, "k"), (e) => e instanceof RateLimitError && e.retryAfter === "30");
  await assert.rejects(recentObservationsNearby(point, "k"), EbirdClientError);
  await assert.rejects(recentObservationsNearby(point, "k"), EbirdServerError);
});
