// Fake API for demo mode (open the app with ?demo, or run `npm run demo`).
// Answers the same three endpoints as the real API, with dates relative to today so the
// days slider always has something to show. Hotspots are placed around whatever point
// is searched, so clicking the map to search elsewhere works too.
//
// URL options:
//   ?demo            normal demo data
//   ?demo=ratelimit  some species requests answer 429, to exercise retries and "Retry"

const SPECIES = {
  sabgul:  ["Sabine's Gull", 'Xema sabini'],
  redkno:  ['Red Knot', 'Calidris canutus'],
  whimbr:  ['Whimbrel', 'Numenius phaeopus'],
  hudgod:  ['Hudsonian Godwit', 'Limosa haemastica'],
  kirwar:  ["Kirtland's Warbler", 'Setophaga kirtlandii'],
  conwar:  ['Connecticut Warbler', 'Oporornis agilis'],
  lecspa:  ["Le Conte's Sparrow", 'Ammospiza leconteii'],
  nelspa:  ["Nelson's Sparrow", 'Ammospiza nelsoni'],
  yelrai:  ['Yellow Rail', 'Coturnicops noveboracensis'],
  kinrai4: ['King Rail', 'Rallus elegans'],
  amgplo:  ['American Golden-Plover', 'Pluvialis dominica'],
  bubsan:  ['Buff-breasted Sandpiper', 'Calidris subruficollis'],
  renpha:  ['Red-necked Phalarope', 'Phalaropus lobatus'],
  parjae:  ['Parasitic Jaeger', 'Stercorarius parasiticus'],
  snobun:  ['Snow Bunting', 'Plectrophenax nivalis'],
  laplon:  ['Lapland Longspur', 'Calcarius lapponicus'],
  nswowl:  ['Northern Saw-whet Owl', 'Aegolius acadicus'],
  loeowl:  ['Long-eared Owl', 'Asio otus'],
  grekis:  ['Great Kiskadee', 'Pitangus sulphuratus'],
  // On the life list; black-capped/red-headed are year-list targets only
  bkcchi:  ['Black-capped Chickadee', 'Poecile atricapillus'],
  rehwoo:  ['Red-headed Woodpecker', 'Melanerpes erythrocephalus'],
  norcar:  ['Northern Cardinal', 'Cardinalis cardinalis'],
  blujay:  ['Blue Jay', 'Cyanocitta cristata'],
};

const LISTS = {
  life: ['bkcchi', 'rehwoo', 'norcar', 'blujay', 'grekis'],
  year: ['norcar', 'blujay'],
};

// [name, lat offset, lng offset, [species codes], days ago for each]
// The first few sit close together to exercise overlapping markers and popups.
const HOTSPOTS = [
  ['Demo Marsh North',      0.10,  0.09, ['yelrai', 'kinrai4', 'lecspa', 'nelspa', 'sabgul', 'rehwoo', 'norcar'], [0, 1, 1, 2, 0, 3, 0]],
  ['Demo Marsh South',      0.09,  0.10, ['yelrai', 'nelspa', 'conwar', 'blujay'], [1, 2, 5, 1]],
  ['Demo Marsh Boardwalk',  0.105, 0.105, ['kinrai4'], [0]],
  ['Demo Reservoir Dam',    0.17,  0.12, ['sabgul', 'parjae', 'renpha', 'redkno'], [0, 2, 3, 6]],
  ['Demo Mudflats',        -0.06, -0.23, ['redkno', 'whimbr', 'hudgod', 'amgplo', 'bubsan'], [1, 1, 4, 2, 0]],
  ['Demo Sod Farm',        -0.20, -0.10, ['amgplo', 'bubsan', 'laplon'], [3, 3, 6]],
  ['Demo Pine Grove',       0.25, -0.15, ['nswowl', 'loeowl', 'bkcchi'], [2, 5, 0]],
  ['Demo Lakefront Park',   0.30,  0.25, ['snobun', 'laplon', 'grekis'], [4, 4, 1]],
  ['Demo Warbler Woods',   -0.12,  0.20, ['kirwar', 'conwar', 'norcar'], [6, 1, 2]],
  ["Demo Farmer's Field",  -0.28,  0.05, ['whimbr'], [5]],
  ['Demo Private Yard',     0.02, -0.04, ['loeowl', 'blujay'], [2, 0]],
];

// In ?demo=ratelimit mode: these fail once (the client's retry recovers) ...
const FLAKY = new Set(['redkno', 'snobun']);
// ... and these always fail, to show the "couldn't load" state
const BROKEN = new Set(['kirwar']);
const attempts = new Map();

function daysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  const pad = (x) => String(x).padStart(2, '0');
  // Same format eBird uses for obsDt
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(7 + (n % 10))}:${pad((n * 17) % 60)}`;
}

function sightingsAround(lat, lng) {
  const rows = [];
  HOTSPOTS.forEach(([locName, dLat, dLng, codes, ages], i) => {
    codes.forEach((code, j) => {
      rows.push({
        speciesCode: code,
        locId: `Ldemo${i}`,
        locName,
        lat: +(lat + dLat).toFixed(4),
        lng: +(lng + dLng).toFixed(4),
        date: daysAgo(ages[j]),
        count: (i + j) % 4 === 0 ? null : (i + j) % 4,
        subId: `S${100000000 + i * 100 + j}`,
      });
    });
  });
  return rows;
}

const json = (status, body) => ({ ok: status < 400, status, headers: new Headers(), json: async () => body });

/** Stand-in for fetch(`/api/...`) in demo mode. */
export async function demoFetch(url) {
  const { pathname, searchParams } = new URL(url, 'http://demo');
  const lat = Number(searchParams.get('lat'));
  const lng = Number(searchParams.get('lng'));
  await new Promise((r) => setTimeout(r, 150 + Math.random() * 250)); // mimic network latency

  if (pathname === '/api/list') {
    const codes = LISTS[searchParams.get('type')] ?? LISTS.life;
    return json(200, {
      sciNames: codes.map((c) => SPECIES[c][1]),
      comNames: codes.map((c) => SPECIES[c][0]),
    });
  }

  if (pathname === '/api/nearby') {
    const bySpecies = new Map();
    for (const s of sightingsAround(lat, lng)) {
      const e = bySpecies.get(s.speciesCode) ?? {
        speciesCode: s.speciesCode,
        comName: SPECIES[s.speciesCode][0],
        sciName: SPECIES[s.speciesCode][1],
        locCount: 0,
        lastSeen: s.date,
      };
      e.locCount++;
      if (s.date > e.lastSeen) e.lastSeen = s.date;
      bySpecies.set(s.speciesCode, e);
    }
    return json(200, { home: { lat, lng }, species: [...bySpecies.values()] });
  }

  if (pathname === '/api/species') {
    const code = searchParams.get('code');
    if (new URLSearchParams(window.location.search).get('demo') === 'ratelimit') {
      const n = (attempts.get(code) ?? 0) + 1;
      attempts.set(code, n);
      if (BROKEN.has(code) || (FLAKY.has(code) && n === 1)) {
        return json(429, { error: 'eBird rate limit reached', code: 'rate_limited' });
      }
    }
    const sightings = sightingsAround(lat, lng)
      .filter((s) => s.speciesCode === code)
      .map(({ speciesCode: _code, ...rest }) => rest);
    return json(200, { speciesCode: code, comName: SPECIES[code]?.[0] ?? null, sightings });
  }

  return json(404, { error: 'Not found' });
}
