// Life/year list CSVs (eBird "download my data" exports) -> species names.
import fs from "fs";
import path from "path";

export const LIST_FILES = {
  life: "ebird_world_life_list.csv",
  year: "ebird_world_year_list.csv",
};

// Minimal RFC 4180 CSV parser (handles quoted fields with commas, quotes, and newlines)
export function parseCsv(text) {
  const rows = [];
  let row = [], field = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') inQuotes = false;
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((f) => f.trim()));
}

export function parseLifeListCsv(csvContent) {
  const [header = [], ...rows] = parseCsv(csvContent.replace(/^\uFEFF/, ""));
  const col = (name) => header.indexOf(name);
  const [cat, com, sci] = [col("Category"), col("Common Name"), col("Scientific Name")];
  return rows.map((cols) => ({
    category: cols[cat],
    commonName: cols[com],
    scientificName: cols[sci],
  }));
}

/**
 * Names of the countable species on a list. Only true species count; spuhs, slashes and
 * hybrids don't. Callers match on scientific name (stable across eBird's yearly
 * common-name changes) with common name as a fallback.
 * Only names are returned: the CSV also holds dates and locations, which stay private.
 */
export function listNames(csvContent) {
  const countable = parseLifeListCsv(csvContent).filter((b) => b.category === "species");
  return {
    sciNames: [...new Set(countable.map((b) => b.scientificName))].sort(),
    comNames: [...new Set(countable.map((b) => b.commonName))].sort(),
  };
}

export function loadList(listType, root = process.cwd()) {
  const file = path.join(root, LIST_FILES[listType]);
  return listNames(fs.readFileSync(file, "utf-8"));
}
