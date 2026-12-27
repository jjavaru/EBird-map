import { test } from "node:test";
import assert from "node:assert/strict";
import { listNames, loadList, parseCsv, parseLifeListCsv } from "../lib/lists.js";

test("parseCsv handles quotes, embedded commas, escaped quotes, newlines, and CRLF", () => {
  const rows = parseCsv('a,b,c\r\n"x, y","say ""hi""","line1\nline2"\r\n');
  assert.deepEqual(rows, [
    ["a", "b", "c"],
    ["x, y", 'say "hi"', "line1\nline2"],
  ]);
});

test("parseCsv drops blank rows and keeps a final row without a newline", () => {
  assert.deepEqual(parseCsv("a,b\n\n1,2"), [["a", "b"], ["1", "2"]]);
});

test("parseLifeListCsv strips a BOM and finds columns by header name", () => {
  const csv = "﻿Scientific Name,Category,Common Name\nPitangus sulphuratus,species,Great Kiskadee\n";
  assert.deepEqual(parseLifeListCsv(csv), [
    { category: "species", commonName: "Great Kiskadee", scientificName: "Pitangus sulphuratus" },
  ]);
});

test("listNames keeps only true species and de-duplicates", () => {
  const csv = [
    "Category,Common Name,Scientific Name,Location",
    "species,Blue Jay,Cyanocitta cristata,Secret Spot",
    "species,Blue Jay,Cyanocitta cristata,Other Spot",
    "spuh,duck sp.,Anatidae sp.,X",
    "hybrid,Mallard x American Black Duck (hybrid),Anas x,X",
    "slash,Downy/Hairy Woodpecker,Dryobates sp.,X",
  ].join("\n");
  assert.deepEqual(listNames(csv), {
    sciNames: ["Cyanocitta cristata"],
    comNames: ["Blue Jay"],
  });
});

test("loadList reads the committed CSVs and exposes names only", () => {
  for (const type of ["life", "year"]) {
    const list = loadList(type);
    assert.ok(list.sciNames.length > 100, `${type} list has species`);
    assert.deepEqual(Object.keys(list), ["sciNames", "comNames"]);
  }
});
