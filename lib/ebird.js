// Thin eBird API 2.0 client. Each function makes exactly one request.
// https://documenter.getpostman.com/view/664302/S1ENwy59

export const API_ROOT = "https://api.ebird.org/v2";
export const DAYS_BACK = 7;
export const MAX_DIST_KM = 50; // eBird's limit for geo queries

export class EbirdApiError extends Error {
  constructor(message, status, url) {
    super(`${message} (HTTP ${status}): ${url}`);
    this.name = "EbirdApiError";
    this.status = status;
  }
}

export class RateLimitError extends EbirdApiError {
  constructor(status, url, retryAfter = null) {
    super("eBird rate limit exceeded", status, url);
    this.name = "RateLimitError";
    this.retryAfter = retryAfter;
  }
}

export class EbirdClientError extends EbirdApiError {
  constructor(status, url) {
    super("eBird request rejected", status, url);
    this.name = "EbirdClientError";
  }
}

export class EbirdServerError extends EbirdApiError {
  constructor(status, url) {
    super("eBird server error", status, url);
    this.name = "EbirdServerError";
  }
}

async function parseEbirdResponse(response) {
  const { status, url } = response;
  if (status === 429) {
    throw new RateLimitError(status, url, response.headers?.get?.("retry-after") ?? null);
  }
  if (status >= 400 && status < 500) throw new EbirdClientError(status, url);
  if (status >= 500) throw new EbirdServerError(status, url);
  return response.json();
}

function ebirdFetch(url, apiKey, fetchImpl = fetch) {
  return fetchImpl(url, {
    method: "GET",
    redirect: "follow",
    headers: { "x-ebirdapitoken": apiKey },
  }).then(parseEbirdResponse);
}

export const MAX_DAYS_BACK = 30; // eBird's limit for recent observations

// A scope is where to look: { lat, lng, dist, back } for a circle around a point, or
// { region, back } for a country/state/county code such as "US-OH".
function scopePath(scope) {
  return scope.region ? encodeURIComponent(scope.region) : "geo";
}

function scopeQuery(scope) {
  const where = scope.region ? "" : `lat=${scope.lat}&lng=${scope.lng}&dist=${scope.dist}&`;
  return `${where}back=${scope.back ?? DAYS_BACK}&includeProvisional=true`;
}

/**
 * Recent observations in a scope. Around a point: one row per species per location.
 * In a region: one row per species (its latest sighting).
 */
export function recentObservations(scope, apiKey, fetchImpl) {
  const url = `${API_ROOT}/data/obs/${scopePath(scope)}/recent?${scopeQuery(scope)}&maxResults=10000`;
  return ebirdFetch(url, apiKey, fetchImpl);
}

/** Recent observations of one species in a scope: its latest sighting at each location. */
export function recentSpeciesObservations(speciesCode, scope, apiKey, fetchImpl) {
  const url =
    `${API_ROOT}/data/obs/${scopePath(scope)}/recent/${encodeURIComponent(speciesCode)}?${scopeQuery(scope)}`;
  return ebirdFetch(url, apiKey, fetchImpl);
}

/**
 * eBird's rare bird alert for a scope: every report of a species flagged as rare or
 * out of season, one row per report (not de-duplicated). detail=simple, so observer
 * names are never fetched.
 */
export function recentNotableObservations(scope, apiKey, fetchImpl) {
  const url = `${API_ROOT}/data/obs/${scopePath(scope)}/recent/notable?${scopeQuery(scope)}&detail=simple`;
  return ebirdFetch(url, apiKey, fetchImpl);
}

/** States/provinces of a country: [{ code: "US-OH", name: "Ohio" }, ...] */
export function subnational1Regions(countryCode, apiKey, fetchImpl) {
  return ebirdFetch(`${API_ROOT}/ref/region/list/subnational1/${encodeURIComponent(countryCode)}`, apiKey, fetchImpl);
}

// eBird recent observations include hybrids, spuhs ("duck sp."), slashes, and domestics,
// which can never be a life-list need
export function isSpecies(obs) {
  return !/ sp\.|\/|\(hybrid\)| x |Domestic/.test(obs.comName);
}
