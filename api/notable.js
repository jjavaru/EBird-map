// GET /api/notable?region=US-OH[&back=7]   (or ?lat=&lng=)
// eBird's rare bird alert, unfiltered: every report row eBird returns, including
// duplicates across checklists, hybrids, and unconfirmed reports. One eBird request.
import { recentNotableObservations } from "../lib/ebird.js";
import { apiHandler, CACHE_OBSERVATIONS, parseScope, requireApiKey } from "../lib/http.js";

export function toReports(observations) {
  return observations.map((obs) => ({
    speciesCode: obs.speciesCode,
    comName: obs.comName,
    sciName: obs.sciName,
    locId: obs.locId,
    locName: obs.locName,
    lat: obs.lat,
    lng: obs.lng,
    date: obs.obsDt,
    count: obs.howMany ?? null,
    subId: obs.subId,
    reviewed: Boolean(obs.obsReviewed),
    valid: Boolean(obs.obsValid),
  }));
}

export default apiHandler(async (req, res) => {
  const scope = parseScope(req.query);
  const observations = await recentNotableObservations(scope, requireApiKey());
  res.setHeader("Cache-Control", CACHE_OBSERVATIONS);
  res.status(200).json({ ...(scope.region ? { region: scope.region } : {}), back: scope.back, reports: toReports(observations) });
});
