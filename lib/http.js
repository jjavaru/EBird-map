// Shared request/response plumbing for the /api functions.
import { DAYS_BACK, EbirdApiError, MAX_DAYS_BACK, MAX_DIST_KM, RateLimitError } from "./ebird.js";

// Results are the same for everyone at a given point, so let the browser and Vercel's
// CDN reuse them. eBird data moves slowly enough that a few minutes stale is fine.
export const CACHE_OBSERVATIONS = "public, max-age=600, s-maxage=900, stale-while-revalidate=3600";
// Lists only change on deploy, and a deploy clears the CDN cache.
export const CACHE_LIST = "public, max-age=3600, s-maxage=86400";
// eBird reference data (region names) barely ever changes.
export const CACHE_REFERENCE = "public, max-age=604800, s-maxage=604800";

export class BadRequest extends Error {}

/** lat/lng/dist from the query string; rounded so nearby searches share cache entries. */
export function parsePoint(query) {
  const lat = Number(query.lat);
  const lng = Number(query.lng);
  const dist = Math.min(Number(query.dist ?? MAX_DIST_KM), MAX_DIST_KM);
  if (query.lat == null || query.lng == null || !(Math.abs(lat) <= 90) || !(Math.abs(lng) <= 180) || !(dist > 0)) {
    throw new BadRequest("Invalid lat, lng, or dist");
  }
  return { lat: round(lat, 2), lng: round(lng, 2), dist };
}

// Country ("US"), state ("US-OH") or county ("US-OH-049")
const REGION_CODE = /^[A-Z]{2}(-[A-Z0-9]{1,3}){0,2}$/;

/**
 * Where to look, from the query string: ?region=US-OH or ?lat=&lng=&dist=, plus an
 * optional ?back= (days, 1-30; default 7).
 */
export function parseScope(query) {
  const back = query.back == null ? DAYS_BACK : Number(query.back);
  if (!Number.isInteger(back) || back < 1 || back > MAX_DAYS_BACK) {
    throw new BadRequest(`back must be a whole number of days from 1 to ${MAX_DAYS_BACK}`);
  }
  if (query.region != null) {
    const region = String(query.region).toUpperCase();
    if (!REGION_CODE.test(region)) throw new BadRequest("Invalid region code");
    return { region, back };
  }
  return { ...parsePoint(query), back };
}

export function round(n, places) {
  const f = 10 ** places;
  return Math.round(n * f) / f;
}

/** Wraps a handler with CORS, method checks, the API key, and error -> status mapping. */
export function apiHandler(fn) {
  return async function handler(req, res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    if (req.method === "OPTIONS") return res.status(204).end();
    if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });

    try {
      await fn(req, res);
    } catch (error) {
      res.setHeader("Cache-Control", "no-store");
      if (error instanceof BadRequest) {
        return res.status(400).json({ error: error.message });
      }
      if (error instanceof RateLimitError) {
        if (error.retryAfter) res.setHeader("Retry-After", error.retryAfter);
        return res.status(429).json({ error: "eBird rate limit reached", code: "rate_limited" });
      }
      if (error instanceof EbirdApiError) {
        console.warn(error.message);
        return res.status(502).json({ error: `eBird error (HTTP ${error.status})`, code: "ebird_error" });
      }
      console.error(error);
      return res.status(500).json({ error: error.message });
    }
  };
}

export function requireApiKey() {
  const key = process.env.EBIRD_API_KEY;
  if (!key) throw new Error("EBIRD_API_KEY not configured");
  return key;
}
