// Pure client logic: no DOM, no globals, so it runs (and is tested) under Node too.

/** Round a search point so nearby searches hit the same cached API responses (~1 km). */
export function roundPoint({ lat, lng }) {
  return { lat: Math.round(Number(lat) * 100) / 100, lng: Math.round(Number(lng) * 100) / 100 };
}

/**
 * Is a species on a list? Matches scientific name (stable across eBird's yearly
 * common-name changes) with common name as a fallback.
 */
export function makeListMatcher({ sciNames = [], comNames = [] } = {}) {
  const sci = new Set(sciNames);
  const com = new Set(comNames);
  return (species) => sci.has(species.sciName) || com.has(species.comName);
}

/** Species reported nearby that aren't on the list, most widespread first. */
export function computeTargets(nearbySpecies, list) {
  const onList = makeListMatcher(list);
  return nearbySpecies
    .filter((s) => !onList(s))
    .sort((a, b) => b.locCount - a.locCount || a.comName.localeCompare(b.comName));
}

// eBird recent observations include hybrids, spuhs ("duck sp."), slashes, and domestics,
// which can never be a life-list need
export function isSpecies(obs) {
  return !/ sp\.|\/|\(hybrid\)| x |Domestic/.test(obs.comName);
}

/**
 * Rarities that would be new for a list. Drops non-species and anything on the list. A
 * subspecies group ("Iceland Gull (Thayer's)", "Larus glaucoides thayeri") counts as its
 * species, since that's what lists hold.
 */
export function neededRarities(rarities, list) {
  const onList = makeListMatcher(list);
  return rarities.filter((r) => isSpecies(r) && !onList(r) && !onList({
    sciName: r.sciName?.split(" ").slice(0, 2).join(" "),
    comName: r.comName.replace(/ \(.*\)$/, ""),
  }));
}

export function distanceMiles(lat1, lon1, lat2, lon2) {
  const R = 3959;
  const toRad = (x) => (x * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Distinct species in a hotspot's rows; in the rarity view one species can have many. */
const countSpecies = (rows) => new Set(rows.map((s) => s.speciesCode)).size;

/** A hotspot's rows grouped by species: most-reported species first, newest report first. */
export function groupReports(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.speciesCode)) {
      groups.set(row.speciesCode, { speciesCode: row.speciesCode, commonName: row.commonName, reports: [] });
    }
    groups.get(row.speciesCode).reports.push(row);
  }
  for (const g of groups.values()) g.reports.sort((a, b) => b.date.localeCompare(a.date));
  return [...groups.values()]
    .sort((a, b) => b.reports.length - a.reports.length || a.commonName.localeCompare(b.commonName));
}

/**
 * Turn per-species sightings into hotspots for the map.
 * speciesResults: iterable of { speciesCode, comName, sightings: [{ locId, locName, lat, lng, date, count, subId }] }
 * Returns hotspots sorted by species count, then distance.
 */
export function buildLocations(home, speciesResults) {
  const byLocId = new Map();
  for (const { speciesCode, comName, sightings } of speciesResults) {
    for (const s of sightings) {
      let loc = byLocId.get(s.locId);
      if (!loc) {
        loc = {
          locId: s.locId,
          name: s.locName || s.locId,
          lat: s.lat,
          lng: s.lng,
          distance: Math.round(distanceMiles(home.lat, home.lng, s.lat, s.lng) * 10) / 10,
          species: [],
        };
        byLocId.set(s.locId, loc);
      }
      loc.species.push({
        commonName: comName,
        speciesCode,
        count: s.count ?? "?",
        date: s.date,
        subId: s.subId,
      });
    }
  }
  return [...byLocId.values()]
    .map((loc) => ({ ...loc, speciesCount: countSpecies(loc.species) }))
    .sort((a, b) => b.speciesCount - a.speciesCount || a.distance - b.distance);
}

// eBird dates look like "2026-05-16 14:01"; make them ISO so every browser parses them
export function parseEbirdDate(str) {
  return new Date(String(str).replace(" ", "T"));
}

/** Is an eBird date within the last `days` days? */
export function isWithinDays(date, days, now = new Date()) {
  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - days);
  return parseEbirdDate(date) >= cutoff;
}

/** Keep sightings from the last `days` days that pass `keep`; drop hotspots left empty. */
export function filterLocations(locations, { days, keep = () => true, now = new Date() }) {
  return locations
    .map((loc) => {
      const species = loc.species.filter((s) => isWithinDays(s.date, days, now) && keep(s));
      return species.length ? { ...loc, species, speciesCount: countSpecies(species) } : null;
    })
    .filter(Boolean);
}

export class HttpError extends Error {
  constructor(status, message, retryAfterSeconds = null) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Call fn, retrying when it throws a 429 (or a network/5xx error), with exponential
 * backoff that honours Retry-After. Other errors (e.g. 400) are thrown straight away.
 */
export async function withRetry(fn, { retries = 3, baseDelayMs = 1000, wait = sleep, signal } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const retryable = !(error instanceof HttpError) || error.status === 429 || error.status >= 500;
      if (!retryable || attempt >= retries || signal?.aborted) throw error;
      const delay = error.retryAfterSeconds != null
        ? error.retryAfterSeconds * 1000
        : baseDelayMs * 2 ** attempt;
      await wait(delay);
    }
  }
}

/**
 * Run worker over items with at most `limit` in flight. Results are reported through
 * onSettled as each finishes, so the UI can fill in progressively. Never rejects;
 * stops starting new work once signal is aborted.
 */
export async function runLimited(items, limit, worker, { onSettled = () => {}, signal } = {}) {
  let next = 0;
  async function lane() {
    while (next < items.length && !signal?.aborted) {
      const item = items[next++];
      let result = null, error = null;
      try {
        result = await worker(item);
      } catch (e) {
        error = e;
      }
      if (signal?.aborted) return; // a newer search took over; drop stale results
      onSettled(item, error, result);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
}

/**
 * Shared pacing for requests to a rate-limited API. Every request awaits acquire()
 * before starting, so starts are at least `interval` ms apart across all lanes. A 429
 * doubles the interval and pauses everyone (for Retry-After if given); each success
 * eases it back down by `easeFactor`, so recovering from the cap takes ~30 successes
 * rather than hundreds.
 */
export function createPacer({
  minIntervalMs = 100,
  maxIntervalMs = 2000,
  easeFactor = 0.9,
  now = () => Date.now(),
  wait = sleep,
} = {}) {
  let interval = minIntervalMs;
  let nextAt = 0;
  return {
    get intervalMs() { return interval; },
    async acquire() {
      // Loop: a 429 elsewhere may push nextAt later while we wait
      for (;;) {
        const t = now();
        if (t >= nextAt) {
          nextAt = t + interval;
          return;
        }
        await wait(nextAt - t);
      }
    },
    success() {
      interval = Math.max(minIntervalMs, Math.round(interval * easeFactor));
    },
    rateLimited(retryAfterSeconds = null) {
      interval = Math.min(maxIntervalMs, interval * 2);
      const pause = retryAfterSeconds != null ? retryAfterSeconds * 1000 : interval;
      nextAt = Math.max(nextAt, now() + pause);
    },
  };
}

/** Wrap fn so it waits its turn with the pacer and reports how it went. */
export function paced(pacer, fn) {
  return async () => {
    await pacer.acquire();
    try {
      const result = await fn();
      pacer.success();
      return result;
    } catch (error) {
      if (error instanceof HttpError && error.status === 429) pacer.rateLimited(error.retryAfterSeconds);
      throw error;
    }
  };
}
