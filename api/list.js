// GET /api/list?type=life|year
// Names of the species already on a list, so the client can work out targets itself.
import { loadList } from "../lib/lists.js";
import { apiHandler, BadRequest, CACHE_LIST } from "../lib/http.js";

export default apiHandler(async (req, res) => {
  const type = req.query.type ?? "life";
  if (type !== "life" && type !== "year") throw new BadRequest("type must be life or year");
  res.setHeader("Cache-Control", CACHE_LIST);
  res.status(200).json({ type, ...loadList(type) });
});
