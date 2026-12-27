// GET /api/species?code=&lat=&lng=&dist=
// Where one species has been reported near a point in the last 7 days: one eBird request.
// Works for any species, whether or not it's on a list.
import { recentSpeciesObservations } from "../lib/ebird.js";
import { apiHandler, BadRequest, CACHE_OBSERVATIONS, parsePoint, requireApiKey } from "../lib/http.js";

const SPECIES_CODE = /^[a-z0-9]{3,12}$/i;

export function toSightings(observations) {
  return observations.map((obs) => ({
    locId: obs.locId,
    locName: obs.locName,
    lat: obs.lat,
    lng: obs.lng,
    date: obs.obsDt,
    count: obs.howMany ?? null,
    subId: obs.subId,
  }));
}

export default apiHandler(async (req, res) => {
  const code = String(req.query.code ?? "");
  if (!SPECIES_CODE.test(code)) throw new BadRequest("Invalid species code");
  const point = parsePoint(req.query);
  const observations = await recentSpeciesObservations(code, point, requireApiKey());
  res.setHeader("Cache-Control", CACHE_OBSERVATIONS);
  res.status(200).json({
    speciesCode: code,
    comName: observations[0]?.comName ?? null,
    sightings: toSightings(observations),
  });
});
