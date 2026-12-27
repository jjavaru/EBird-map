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

/** All recent observations within dist km of a point (one row per species per location). */
export function recentObservationsNearby({ lat, lng, dist, back = DAYS_BACK }, apiKey, fetchImpl) {
  const url =
    `${API_ROOT}/data/obs/geo/recent?lat=${lat}&lng=${lng}&dist=${dist}` +
    `&back=${back}&maxResults=10000&includeProvisional=true`;
  return ebirdFetch(url, apiKey, fetchImpl);
}

/** Recent observations of one species within dist km of a point. */
export function recentSpeciesObservations(speciesCode, { lat, lng, dist, back = DAYS_BACK }, apiKey, fetchImpl) {
  const url =
    `${API_ROOT}/data/obs/geo/recent/${encodeURIComponent(speciesCode)}` +
    `?lat=${lat}&lng=${lng}&dist=${dist}&back=${back}&includeProvisional=true`;
  return ebirdFetch(url, apiKey, fetchImpl);
}

// eBird recent observations include hybrids, spuhs ("duck sp."), slashes, and domestics,
// which can never be a life-list need
export function isSpecies(obs) {
  return !/ sp\.|\/|\(hybrid\)| x |Domestic/.test(obs.comName);
}
