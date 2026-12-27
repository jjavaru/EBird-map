// GET /api/nearby?lat=&lng=&dist=
// Every species reported near a point in the last 7 days: one eBird request.
// Not filtered by life/year list, so the same response serves both lists, every user,
// and the species picker. The client decides which ones are targets.
import { isSpecies, recentObservationsNearby } from "../lib/ebird.js";
import { apiHandler, CACHE_OBSERVATIONS, parsePoint, requireApiKey } from "../lib/http.js";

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
  const point = parsePoint(req.query);
  const observations = await recentObservationsNearby(point, requireApiKey());
  res.setHeader("Cache-Control", CACHE_OBSERVATIONS);
  res.status(200).json({ home: { lat: point.lat, lng: point.lng }, species: summarizeNearby(observations) });
});
