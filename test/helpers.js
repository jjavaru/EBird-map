// Stand-ins for Vercel's req/res and for eBird's HTTP responses.
import { mock } from "node:test";

export function fakeReq(query = {}, method = "GET") {
  return { method, query };
}

export function fakeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(k, v) { res.headers[k.toLowerCase()] = v; return res; },
    status(code) { res.statusCode = code; return res; },
    json(body) { res.body = body; return res; },
    end() { return res; },
  };
  return res;
}

export function ebirdResponse(status, body, headers = {}) {
  return {
    status,
    url: "https://api.ebird.org/v2/fake",
    headers: new Headers(headers),
    json: async () => body,
  };
}

/** Replace global fetch for one test; returns the mock so calls can be inspected. */
export function stubFetch(t, ...responses) {
  const queue = [...responses];
  const fn = mock.fn(async () => queue.shift() ?? ebirdResponse(200, []));
  t.mock.method(globalThis, "fetch", fn);
  return fn;
}

export function withApiKey(t, key = "test-key") {
  const prev = process.env.EBIRD_API_KEY;
  process.env.EBIRD_API_KEY = key;
  t.after(() => {
    if (prev === undefined) delete process.env.EBIRD_API_KEY;
    else process.env.EBIRD_API_KEY = prev;
  });
}

export function obs(overrides = {}) {
  return {
    speciesCode: "grekis",
    comName: "Great Kiskadee",
    sciName: "Pitangus sulphuratus",
    locId: "L1",
    locName: "Some Park",
    lat: 40,
    lng: -83,
    obsDt: "2026-12-20 08:00",
    howMany: 1,
    subId: "S1",
    ...overrides,
  };
}
