// GET /api/regions?country=US
// States/provinces for the state-wide search dropdown. Changes almost never.
import { subnational1Regions } from "../lib/ebird.js";
import { apiHandler, BadRequest, CACHE_REFERENCE, requireApiKey } from "../lib/http.js";

export default apiHandler(async (req, res) => {
  const country = String(req.query.country ?? "US").toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw new BadRequest("Invalid country code");
  const regions = await subnational1Regions(country, requireApiKey());
  res.setHeader("Cache-Control", CACHE_REFERENCE);
  res.status(200).json({
    country,
    regions: regions.map(({ code, name }) => ({ code, name })).sort((a, b) => a.name.localeCompare(b.name)),
  });
});
