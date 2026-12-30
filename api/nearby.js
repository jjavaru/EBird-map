// GET /api/nearby?lat=&lng=[&dist=]   every species reported within 50 km (last 7 days, or &back=)
// GET /api/nearby?region=US-OH&back=30 every species reported in a region
// One eBird request either way. Not filtered by life/year list, so the same response
// serves both lists, every user, and the species picker. The client picks targets.
import { isSpecies, recentObservations } from "../lib/ebird.js";
import { apiHandler, CACHE_OBSERVATIONS, parseScope, requireApiKey } from "../lib/http.js";

export function summarizeNearby(observations) {
  const bySpecies = new Map();
  for (const obs of observations) {
    if (!isSpecies(obs)) continue;
    const s = bySpecies.get(obs.speciesCode) ?? {
      speciesCode: obs.speciesCode,
      comName: obs.comName,
      sciName: obs.sciName,
      locCount: 0,
      lastSeen: obs.obsDt,
    };
    s.locCount++;
    if (obs.obsDt > s.lastSeen) s.lastSeen = obs.obsDt; // "YYYY-MM-DD HH:mm" sorts as text
    bySpecies.set(obs.speciesCode, s);
  }
  return [...bySpecies.values()].sort((a, b) => a.comName.localeCompare(b.comName));
}

export default apiHandler(async (req, res) => {
  const scope = parseScope(req.query);
  const observations = await recentObservations(scope, requireApiKey());
  res.setHeader("Cache-Control", CACHE_OBSERVATIONS);
  const where = scope.region ? { region: scope.region } : { home: { lat: scope.lat, lng: scope.lng } };
  res.status(200).json({ ...where, back: scope.back, species: summarizeNearby(observations) });
});
