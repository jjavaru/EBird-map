// eBird Needs Map: UI. Data flow per search:
//   1. GET /api/nearby  -> every species reported within 50 km (one eBird call)
//   2. GET /api/list    -> names on the life/year list (static, cached)
//   3. targets = nearby species not on the list, seen within the days slider's window
//   4. GET /api/species for each target, a few at a time, rendering as they arrive
// Every response is independent of the user's list and checked-off species, so the
// browser/CDN can cache them, and switching lists or undoing a check-off reuses them.
// Requests go back FETCH_DAYS and the slider filters here; widening it only loads the
// targets it newly brings in.
import {
  buildLocations, computeTargets, createPacer, filterLocations, groupReports, HttpError, isWithinDays,
  neededRarities, paced, parseEbirdDate, roundPoint, runLimited, withRetry,
} from './core.js';

const SPECIES_CONCURRENCY = 3;
// One pacer for the whole session, so what it learns about eBird's rate limit carries
// over to the next search. Starts at most ~6 requests/second.
const pacer = createPacer({ minIntervalMs: 150 });
const DEFAULT_CENTER = { lat: 39.95, lng: -82.99 }; // Columbus, OH
const DEFAULT_REGION = { code: 'US-OH', name: 'Ohio' }; // rarity link when no state is chosen
const SEEN_KEY = 'ebird-map.seenSpecies';
const LAST_SEARCH_KEY = 'ebird-map.lastSearch';
const SNAPSHOT_KEY = 'ebird-map.lastResults.v3';
const PICKER_REGION_KEY = 'ebird-map.pickerRegion';
const NOTABLE_FILTER_KEY = 'ebird-map.notableFilter';
const FETCH_DAYS = 30; // every request looks back this far (eBird's max); the slider filters

// Demo mode: fake data from demo-data.js, no API calls. Use ?demo in the URL
// (or open index.html straight from disk).
const DEMO_MODE = new URLSearchParams(window.location.search).has('demo')
  || window.location.protocol === 'file:';

// Experiment: ?notable=US-OH maps eBird's rare bird alert for a region: all of it, or only
// species missing from the life/year list. This is the region the page opened with; the
// view's own state dropdown can switch to another (see loadNotable).
const NOTABLE_REGION = new URLSearchParams(window.location.search).get('notable')?.toUpperCase() || null;

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const state = {
  listType: 'life',         // 'life' or 'year'; also 'all' (no filter) in ?notable mode
  home: null,               // rounded search center
  nearby: [],               // /api/nearby species for home
  lists: {},                // listType -> { sciNames, comNames }
  results: new Map(),       // resultKey(code) -> { speciesCode, comName, sightings }
  failed: new Set(),        // species codes whose request gave up
  loading: new Set(),       // species codes in flight
  picked: new Map(),        // speciesCode -> { name, region } picked via the species search
                            // (shown even if on the list); region null = within 50 km
  pickerRegion: storageGet(PICKER_REGION_KEY) || '', // '' = within 50 km, else e.g. 'US-OH'
  regions: [],              // [{ code, name }] for the state dropdown
  regionSpecies: new Map(), // region -> species reported there in the last FETCH_DAYS
  selected: null,           // species code highlighted on the map
  days: 7,
  offline: null,            // notice text when showing a saved snapshot
  search: null,             // AbortController for the current search
  notable: null,            // { region, results, reportCount } in ?notable mode
};

// ---------------------------------------------------------------------------
// Storage helpers (storage can be unavailable, e.g. private mode)
// ---------------------------------------------------------------------------
function storageGet(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}

function storageSet(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (e) {
    console.warn(`Could not save ${key} to localStorage:`, e);
  }
}

// Checked-off ("seen") species. Shape: { [speciesCode]: { name, checkedAt } }.
// Applies to both lists, since a sighting today counts toward both.
let seenSpecies = storageGet(SEEN_KEY) || {};
const isSeen = (code) => Object.prototype.hasOwnProperty.call(seenSpecies, code);

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------
let demoFetch = null;

async function apiGet(path, params, { signal } = {}) {
  const url = `/api/${path}?${new URLSearchParams(params)}`;
  let response;
  if (DEMO_MODE) {
    demoFetch ??= (await import('../demo-data.js')).demoFetch;
    response = await demoFetch(url);
  } else {
    response = await fetch(url, { signal });
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const retryAfter = Number(response.headers.get('retry-after')) || null;
    throw new HttpError(response.status, body.error || `HTTP ${response.status}`, retryAfter);
  }
  return response.json();
}

async function getList(listType) {
  state.lists[listType] ??= await apiGet('list', { type: listType });
  return state.lists[listType];
}

// ---------------------------------------------------------------------------
// Which species to show
// ---------------------------------------------------------------------------
function currentTargets() {
  const list = state.lists[state.listType];
  if (!list) return [];
  return computeTargets(state.nearby, list).filter((s) => isWithinDays(s.lastSeen, state.days));
}

/** Species codes that belong on the map right now. */
function visibleCodes() {
  const codes = new Set(currentTargets().map((s) => s.speciesCode).filter((c) => !isSeen(c)));
  state.picked.forEach((_, c) => codes.add(c));
  return codes;
}

/** Species codes worth fetching now: hidden targets wait until they're shown again. */
function neededCodes() {
  return targetsHidden() ? new Set(state.picked.keys()) : visibleCodes();
}

// A species picked state-wide is fetched (and cached) separately from the same species
// within 50 km.
function pickedRegion(code) {
  return state.picked.get(code)?.region ?? null;
}

function resultKey(code) {
  const region = pickedRegion(code);
  return region ? `${region}:${code}` : code;
}

function speciesQuery(code) {
  const region = pickedRegion(code);
  return region
    ? { code, region, back: FETCH_DAYS }
    : { code, lat: state.home.lat, lng: state.home.lng, back: FETCH_DAYS };
}

function regionName(code) {
  return state.regions.find((r) => r.code === code)?.name ?? code;
}

/** Fetch any needed species we don't have yet, a few at a time. */
async function loadMissingSpecies() {
  const search = state.search;
  const todo = [...neededCodes()].filter(
    (c) => !state.results.has(resultKey(c)) && !state.loading.has(c),
  );
  if (!todo.length) return;
  todo.forEach((c) => { state.loading.add(c); state.failed.delete(c); });
  scheduleRender(); // show the count of what's loading right away

  // Work out keys up front: an unpick or re-pick while loading mustn't misfile a result
  const keys = new Map(todo.map((c) => [c, resultKey(c)]));
  await runLimited(
    todo,
    SPECIES_CONCURRENCY,
    // The pacer handles backoff for 429s, so retries needn't add their own delay
    (code) => withRetry(
      paced(pacer, () => apiGet('species', speciesQuery(code), { signal: search.signal })),
      { signal: search.signal, retries: 4, baseDelayMs: 0 },
    ),
    {
      signal: search.signal,
      onSettled(code, error, result) {
        state.loading.delete(code);
        if (error) {
          console.warn(`Could not load ${code}:`, error.message);
          state.failed.add(code);
        } else {
          state.results.set(keys.get(code), result);
        }
        scheduleRender();
      },
    },
  );
  if (search.signal.aborted) return;
  saveSnapshot();
  scheduleRender({ fit: !state.selected });
}

// ---------------------------------------------------------------------------
// Searching
// ---------------------------------------------------------------------------
async function searchAt(lat, lng, loadingText = 'Loading bird data...') {
  state.search?.abort();
  const search = (state.search = new AbortController());
  const home = roundPoint({ lat, lng });

  const loading = $('loading');
  loading.style.display = 'block';
  loading.textContent = loadingText;
  $('map').classList.add('loading');
  try {
    const [nearby] = await Promise.all([
      apiGet('nearby', { ...home, back: FETCH_DAYS }, { signal: search.signal }),
      getList(state.listType),
    ]);
    if (search.signal.aborted) return;
    storageSet(LAST_SEARCH_KEY, home);
    Object.assign(state, {
      home, nearby: nearby.species, offline: null, selected: null,
      results: new Map(), failed: new Set(), loading: new Set(), picked: new Map(),
    });
    $('data-timestamp').textContent = `Updated at ${formatTime(new Date())}`;
    loading.style.display = 'none';
    moveHome();
    render({ fit: false });
    loadMissingSpecies();
  } catch (error) {
    if (search.signal.aborted) return;
    console.error('Error loading bird data:', error);
    if (!restoreSnapshot(error)) {
      loading.innerHTML = `
        <div class="error">
          <div>Error loading bird data</div>
          <div style="font-size: 14px; margin-top: 10px;">${escapeHtml(error.message)}</div>
        </div>`;
    }
  } finally {
    $('map').classList.remove('loading');
  }
}

// ?notable=US-OH: eBird's rare bird alert for a region. "All" maps it with no filtering
// (duplicate reports, hybrids, unconfirmed and seen species all stay in); "Lifers" and
// "Year birds" keep only species still needed for that list.
function showNotable(region, start) {
  for (const id of ['species-picker-form', 'near-me-btn']) $(id).style.display = 'none';
  $('list-type-label').textContent = 'Show';
  $('legend-reports').style.display = '';
  const labels = { all: 'All', life: 'Lifers', year: 'Year birds' };
  document.querySelectorAll('.toggle-option').forEach((opt) => {
    opt.style.display = '';
    opt.textContent = labels[opt.dataset.listType];
  });
  $('notable-region-container').style.display = '';
  setListType('all');
  state.home = roundPoint(start);
  moveHome();
  return loadNotable(region);
}

/**
 * Load a region's rarities and show them, keeping the days and list filters. If it fails
 * with another region already on the map, that one stays.
 */
async function loadNotable(region) {
  state.search?.abort(); // a newer choice replaces one still loading
  const { signal } = (state.search = new AbortController());
  renderNotableRegion(region);
  const loading = $('loading');
  loading.style.display = 'block';
  loading.textContent = `Loading notable birds in ${regionName(region)}...`;
  $('map').classList.add('loading');
  try {
    const { reports } = await withRetry(
      paced(pacer, () => apiGet('notable', { region, back: FETCH_DAYS }, { signal })),
      { signal, baseDelayMs: 0 });
    if (signal.aborted) return;
    const bySpecies = new Map();
    for (const r of reports) {
      const e = bySpecies.get(r.speciesCode) ?? { speciesCode: r.speciesCode, comName: r.comName, sciName: r.sciName, sightings: [] };
      e.sightings.push(r);
      bySpecies.set(r.speciesCode, e);
    }
    const firstLoad = !state.notable;
    state.notable = { region, results: [...bySpecies.values()], reportCount: reports.length };
    state.selected = null;
    // Keep the URL in step, so reloading or sharing it opens the same state
    const params = new URLSearchParams(window.location.search);
    params.set('notable', region);
    window.history.replaceState(null, '', pageUrl(params));
    $('data-timestamp').textContent = `Updated at ${formatTime(new Date())}`;
    loading.style.display = 'none';
    render({ fit: true });
    const saved = storageGet(NOTABLE_FILTER_KEY);
    if (firstLoad && (saved === 'life' || saved === 'year')) switchNotableFilter(saved);
  } catch (error) {
    if (signal.aborted) return;
    if (state.notable) {
      loading.style.display = 'none';
      renderNotableRegion(state.notable.region);
      alert(`Couldn't load notable birds in ${regionName(region)}: ${error.message}`);
      return;
    }
    loading.innerHTML = `<div class="error"><div>Error loading notable birds</div>
      <div style="font-size: 14px; margin-top: 10px;">${escapeHtml(error.message)}</div></div>`;
  } finally {
    if (!signal.aborted) $('map').classList.remove('loading');
  }
}

/** The rarity view's heading and state dropdown, set to `region`. */
function renderNotableRegion(region) {
  document.querySelector('#sidebar-header-text h2').textContent = `Notable: ${regionName(region)}`;
  // The URL can name a region that isn't a US state, and the states may not have loaded
  const listed = state.regions.some((r) => r.code === region);
  const select = $('notable-region');
  select.innerHTML = regionOptions(listed ? state.regions : [{ code: region, name: region }, ...state.regions]);
  select.value = region;
}

// Last results, so the app still shows something with no signal. One snapshot covers
// both lists, since species results don't depend on the list.
function saveSnapshot() {
  if (DEMO_MODE) return; // don't let fake data stand in for real results
  storageSet(SNAPSHOT_KEY, {
    savedAt: new Date().toISOString(),
    home: state.home,
    nearby: state.nearby,
    lists: state.lists,
    results: [...state.results.entries()],
  });
}

function restoreSnapshot(error) {
  const saved = storageGet(SNAPSHOT_KEY);
  if (!saved) return false;
  const when = formatSavedAt(saved.savedAt);
  Object.assign(state, {
    home: saved.home, nearby: saved.nearby, lists: { ...saved.lists, ...state.lists },
    results: new Map(saved.results),
    failed: new Set(), loading: new Set(), picked: new Map(), selected: null,
    offline: `Couldn't reach eBird (${error.message}). Showing your last results, from ${when}.`,
  });
  $('data-timestamp').textContent = `Saved results from ${when}`;
  $('loading').style.display = 'none';
  moveHome();
  render({ fit: true });
  return true;
}

function formatTime(date) {
  return date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
}

function formatSavedAt(iso) {
  const date = new Date(iso);
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? formatTime(date)
    : `${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${formatTime(date)}`;
}

// ---------------------------------------------------------------------------
// Map
// ---------------------------------------------------------------------------
let map = null;
let homeMarker = null;
let userDot = null;
let markers = [];

function createMap(center) {
  map = new maplibregl.Map({
    container: 'map',
    style: 'https://basemaps.cartocdn.com/gl/voyager-gl-style/style.json',
    center: [center.lng, center.lat],
    zoom: 9,
  });
  map.addControl(new maplibregl.NavigationControl(), 'top-right');
  map.on('click', onMapClick);
}

function moveHome() {
  const { lat, lng } = state.home;
  if (!homeMarker) {
    const el = document.createElement('div');
    el.className = 'home-marker';
    homeMarker = new maplibregl.Marker({ element: el })
      .setLngLat([lng, lat])
      .setPopup(new maplibregl.Popup().setHTML(
        '<b>Search Center</b><br><small>Click anywhere on map to search from new location</small>'))
      .addTo(map);
  }
  homeMarker.setLngLat([lng, lat]);
  map.jumpTo({ center: [lng, lat] });
}

function onMapClick(e) {
  if (state.notable) return; // the notable view is region-wide; no point searches
  if (e.originalEvent.target.closest('.maplibregl-marker')) return; // popup handles it
  if (map.getContainer().querySelector('.maplibregl-popup')) return; // click just closes it
  const lat = e.lngLat.lat.toFixed(4);
  const lng = e.lngLat.lng.toFixed(4);
  if (!confirm(`Search for birds near this location?\n\nLatitude: ${lat}\nLongitude: ${lng}\n\nThis will fetch new data from eBird.`)) {
    return;
  }
  searchAt(Number(lat), Number(lng), `Searching for birds near ${lat}, ${lng}...`);
}

// Badge color buckets by species count
function colorForCount(n) {
  if (n >= 5) return '#e74c3c'; // red
  if (n >= 3) return '#f39c12'; // orange
  if (n === 2) return '#3498db'; // blue
  return '#9b59b6';             // purple
}

function checkButton(code, name) {
  return `<button class="check-btn" title="Mark as seen"
    data-species-code="${escapeHtml(code)}" data-species-name="${escapeHtml(name)}">✓</button>`;
}

const POPUP_REPORTS = 3; // newest reports shown per species; the rest are behind "more"

function reportLine(s) {
  return `<div class="species-details">
    ${escapeHtml(s.count)} seen on ${escapeHtml(s.date)}
    ${s.subId ? ` • <a href="https://ebird.org/checklist/${encodeURIComponent(s.subId)}" target="_blank">View checklist</a>` : ''}
  </div>`;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function buildPopupHtml(location) {
  const rows = groupReports(location.species).map((s) => `
    <div class="species-item species-row">
      <div class="species-text">
        <div class="species-name">
          <a href="https://ebird.org/species/${encodeURIComponent(s.speciesCode)}" target="_blank">${escapeHtml(s.commonName)}</a>
          ${s.reports.length > 1 ? `<span class="report-total">${s.reports.length} reports</span>` : ''}
        </div>
        ${s.reports.slice(0, POPUP_REPORTS).map(reportLine).join('')}
        ${s.reports.length > POPUP_REPORTS ? `<details>
          <summary>${s.reports.length - POPUP_REPORTS} more</summary>
          ${s.reports.slice(POPUP_REPORTS).map(reportLine).join('')}
        </details>` : ''}
      </div>
      ${checkButton(s.speciesCode, s.commonName)}
    </div>`).join('');
  const hotspotLink = location.locId
    ? `<a href="https://ebird.org/hotspot/${encodeURIComponent(location.locId)}" target="_blank" class="hotspot-link">🔗 View hotspot on eBird</a>`
    : '';
  return `
    <div class="location-popup">
      <h3>${escapeHtml(location.name)}</h3>
      <div class="info">${location.distance} mi away • ${location.speciesCount} species${state.notable ? ` • ${plural(location.species.length, 'report')}` : ''} ${hotspotLink}</div>
      <div class="species-list">${rows}</div>
    </div>`;
}

function createHotspotMarker(location) {
  const el = document.createElement('div');
  el.className = 'hotspot-badge';
  el.style.backgroundColor = colorForCount(location.speciesCount);
  el.textContent = location.speciesCount;
  el.title = location.name;
  if (location.species.length > location.speciesCount) { // repeat reports (rarity view only)
    const tag = document.createElement('span');
    tag.className = 'report-tag';
    tag.textContent = location.species.length;
    el.appendChild(tag);
    el.title += ` (${location.speciesCount} species, ${location.species.length} reports)`;
  }
  el.style.zIndex = location.speciesCount; // richer hotspots sit on top
  const marker = new maplibregl.Marker({ element: el })
    .setLngLat([location.lng, location.lat])
    .setPopup(new maplibregl.Popup({ offset: 16, maxWidth: '300px' }).setHTML(buildPopupHtml(location)))
    .addTo(map);
  return { marker, element: el, species: new Set(location.species.map((s) => s.speciesCode)) };
}

// With a species selected, hide the badges of hotspots that don't have it
function applyHighlight() {
  markers.forEach(({ marker, element, species }) => {
    const hide = !!state.selected && !species.has(state.selected);
    element.classList.toggle('filtered-out', hide);
    if (hide && marker.getPopup()?.isOpen()) marker.togglePopup();
  });
  document.querySelectorAll('#species-list .species-item').forEach((i) => {
    i.classList.toggle('active', i.dataset.speciesCode === state.selected);
  });
  $('clear-filter').classList.toggle('visible', !!state.selected);
}

function selectSpecies(code) {
  state.selected = state.selected === code ? null : code;
  applyHighlight();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
let renderTimer = null;
let pendingFit = false;

// Species arrive one at a time; render at most every 250 ms (a throttle, not a debounce:
// a steady stream of arrivals must not keep postponing it), and don't rebuild markers
// out from under an open popup.
function scheduleRender({ fit = false } = {}) {
  pendingFit ||= fit;
  if (renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    if (map?.getContainer().querySelector('.maplibregl-popup')) {
      scheduleRender();
      return;
    }
    const doFit = pendingFit;
    pendingFit = false;
    render({ fit: doFit });
  }, 250);
}

/** Rarities to show: all of them, or those needed for the chosen list and not checked off. */
function notableResults() {
  const { results } = state.notable;
  if (state.listType === 'all') return results;
  return neededRarities(results, state.lists[state.listType]).filter((s) => !isSeen(s.speciesCode));
}

function currentLocations(codes = visibleCodes()) {
  if (state.notable) {
    // Every report row of the species shown, nothing de-duplicated
    return filterLocations(buildLocations(state.home, notableResults()), { days: state.days });
  }
  const results = [...codes].map((c) => state.results.get(resultKey(c))).filter(Boolean);
  return filterLocations(buildLocations(state.home, results), { days: state.days });
}

// While any species is searched for, the map shows only those; the targets are still
// counted, and clearing the search brings them back (loading any not fetched yet).
function targetsHidden() {
  return state.picked.size > 0;
}

function render({ fit = false } = {}) {
  if (!state.home || (NOTABLE_REGION && !state.notable)) return; // nothing loaded yet
  const all = currentLocations();
  const locations = targetsHidden() ? currentLocations(new Set(state.picked.keys())) : all;

  markers.forEach(({ marker }) => marker.remove());
  markers = locations.map(createHotspotMarker);

  renderSpeciesList(all);
  renderStatus();
  renderPicker();
  applyHighlight();

  // With a species selected, frame its hotspots rather than everything
  const framed = state.selected
    ? locations.filter((loc) => loc.species.some((s) => s.speciesCode === state.selected))
    : locations;
  if (fit && framed.length) {
    const bounds = new maplibregl.LngLatBounds();
    framed.forEach((loc) => bounds.extend([loc.lng, loc.lat]));
    // The rarity view can be of a state far from home; don't zoom out to take in both
    if (!state.notable) bounds.extend([state.home.lng, state.home.lat]);
    map.fitBounds(bounds, { padding: 50, maxZoom: 12 });
  }
}

function renderNotableList(locations) {
  const bySpecies = new Map();
  for (const loc of locations) {
    for (const s of loc.species) {
      const e = bySpecies.get(s.speciesCode) ?? { code: s.speciesCode, name: s.commonName, count: 0, unit: 'report' };
      e.count++;
      bySpecies.set(s.speciesCode, e);
    }
  }
  const rows = [...bySpecies.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const reports = rows.reduce((n, r) => n + r.count, 0);
  const label = { all: 'Notable', life: 'Possible lifers', year: 'Needed for year list' }[state.listType];
  const unfiltered = state.listType === 'all' ? ', unfiltered' : '';
  $('species-list').innerHTML =
    `<h3 class="list-heading">${label} in ${escapeHtml(regionName(state.notable.region))} (${rows.length})
       <span class="list-heading-detail">${reports} reports at ${locations.length} locations, last ${state.days} days${unfiltered}</span></h3>` +
    (rows.map(speciesRow).join('') || '<div class="list-empty">None right now. Try a longer window.</div>');
}

function renderSpeciesList(locations) {
  if (state.notable) {
    renderNotableList(locations);
    return;
  }
  const bySpecies = new Map();
  for (const loc of locations) {
    for (const s of loc.species) {
      const e = bySpecies.get(s.speciesCode) ?? { code: s.speciesCode, name: s.commonName, count: 0 };
      e.count++;
      bySpecies.set(s.speciesCode, e);
    }
  }
  // Picked species with nothing in the window still get a row, so the pick is visible
  for (const [code, { name }] of state.picked) {
    if (!bySpecies.has(code)) bySpecies.set(code, { code, name, count: 0 });
  }
  const byCountThenName = (a, b) => b.count - a.count || a.name.localeCompare(b.name);
  const all = [...bySpecies.values()];
  const searched = all.filter((s) => state.picked.has(s.code)).sort(byCountThenName);
  const targets = all.filter((s) => !state.picked.has(s.code)).sort(byCountThenName);

  // Targets not loaded yet aren't rows, but they count
  const loadingTargets = state.offline ? 0 : [...visibleCodes()]
    .filter((c) => !state.picked.has(c) && !state.results.has(c) && !state.failed.has(c)).length;
  const label = state.listType === 'life' ? 'Possible lifers' : 'Needed for year list';
  const where = `last ${state.days} day${state.days > 1 ? 's' : ''}`;
  const targetCount = targets.length + loadingTargets;
  const loadingNote = loadingTargets && !targetsHidden() ? `, ${loadingTargets} still loading` : '';

  let targetRows;
  if (targetsHidden()) {
    targetRows = `<div class="list-empty">Hidden while searched species are shown.
      <button id="clear-picks" class="link-btn">Show them</button></div>`;
  } else if (targets.length || loadingTargets) {
    targetRows = targets.map(speciesRow).join('');
  } else {
    targetRows = '<div class="list-empty">None right now. Try a longer window or another spot.</div>';
  }

  $('species-list').innerHTML =
    (searched.length ? `<h3 class="list-heading">Searched (${searched.length})</h3>${searched.map(speciesRow).join('')}` : '') +
    `<h3 class="list-heading">${label} (${targetCount})
       <span class="list-heading-detail">within 50 km, ${where}${loadingNote}</span></h3>` +
    targetRows;
}

// Nothing in the slider's window: say when it was last reported, so widening is a real option
function noReportsText(code, where) {
  const latest = (state.results.get(resultKey(code))?.sightings ?? [])
    .reduce((max, s) => (s.date > max ? s.date : max), ''); // "YYYY-MM-DD HH:mm" sorts as text
  if (!latest) return `No reports${where}, last ${FETCH_DAYS} days`;
  const date = parseEbirdDate(latest).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return `None${where} in this window; last reported ${date}`;
}

function speciesRow(s) {
  const picked = state.picked.has(s.code);
  const region = pickedRegion(s.code);
  const where = region ? ` in ${regionName(region)}` : '';
  let detail;
  if (state.loading.has(s.code)) detail = 'Loading…';
  else if (state.failed.has(s.code)) detail = "Couldn't load";
  else if (s.count === 0) detail = noReportsText(s.code, where);
  else detail = `${s.count} ${s.unit ?? 'location'}${s.count > 1 ? 's' : ''}${where}`;
  return `
    <div class="species-item species-row${picked ? ' picked' : ''}" data-species-code="${escapeHtml(s.code)}">
      <div class="species-text">
        <div class="name">${picked ? '📌 ' : ''}${escapeHtml(s.name)}</div>
        <div class="count">${detail}</div>
      </div>
      ${picked
        ? `<button class="unpick-btn" title="Remove from map" data-species-code="${escapeHtml(s.code)}">✕</button>`
        : checkButton(s.code, s.name)}
    </div>`;
}

// Progress while species load, and a retry for any that gave up
function renderStatus() {
  const box = $('data-warning');
  box.innerHTML = '';
  const needed = neededCodes(); // narrowing the slider can leave others still loading
  const total = needed.size;
  const loading = [...needed].filter((c) => state.loading.has(c)).length;
  const failed = [...needed].filter((c) => state.failed.has(c)).length;
  let text = null;
  let retry = false;
  if (state.offline) {
    text = `⚠️ ${state.offline}`;
  } else if (loading) {
    text = `Loading species ${total - loading} of ${total}…`;
  } else if (failed) {
    text = `⚠️ ${failed} species couldn't be loaded from eBird (likely the rate limit).`;
    retry = true;
  }
  box.style.display = text ? 'block' : 'none';
  box.classList.toggle('progress', loading > 0 && !state.offline);
  if (!text) return;
  const div = document.createElement('div');
  div.textContent = text;
  box.appendChild(div);
  if (retry) {
    const btn = document.createElement('button');
    btn.id = 'load-more-btn';
    btn.textContent = 'Retry';
    btn.addEventListener('click', () => {
      state.failed.clear();
      loadMissingSpecies();
    });
    box.appendChild(btn);
  }
  const notice = $('map-notice');
  notice.style.display = state.offline ? 'block' : 'none';
  notice.textContent = state.offline ? '📴 Offline: showing saved results' : '';
}

// ---------------------------------------------------------------------------
// Species search: any species within 50 km, or anywhere in a chosen state
// ---------------------------------------------------------------------------
function pickerSpecies() {
  return state.pickerRegion ? state.regionSpecies.get(state.pickerRegion) : state.nearby;
}

let pickerFor = null;
function renderPicker() {
  const species = pickerSpecies();
  if (pickerFor === species) return;
  pickerFor = species;
  const input = $('species-picker');
  if (!species) {
    $('species-picker-options').innerHTML = '';
    input.placeholder = `Loading ${regionName(state.pickerRegion)} species…`;
    return;
  }
  const names = species.map((s) => s.comName).sort((a, b) => a.localeCompare(b));
  $('species-picker-options').innerHTML = names.map((n) => `<option value="${escapeHtml(n)}">`).join('');
  input.placeholder = 'Search any species…';
  input.title = `${names.length} species reported ${state.pickerRegion ? `in ${regionName(state.pickerRegion)}, last ${FETCH_DAYS} days` : `within 50 km, last ${FETCH_DAYS} days`}`;
}

function regionOptions(regions) {
  return regions.map((r) => `<option value="${escapeHtml(r.code)}">${escapeHtml(r.name)}</option>`).join('');
}

function renderRegionOptions() {
  const select = $('species-region');
  select.innerHTML = '<option value="">Within 50 km</option>' + regionOptions(state.regions);
  select.value = state.pickerRegion;
  if (select.value !== state.pickerRegion) select.value = state.pickerRegion = ''; // stale saved code
}

/** This page's URL with the given query parameters. */
function pageUrl(params) {
  const query = params.toString().replace(/=(?=&|$)/g, ''); // keep ?demo, not ?demo=
  return `${window.location.pathname}${query && `?${query}`}`;
}

// Link to the rarity view for the state chosen in the dropdown; in that view, a link back.
// Plain page loads, because the view is chosen by the URL.
function renderRarityLink() {
  const link = $('rarity-link');
  const params = new URLSearchParams(window.location.search);
  if (NOTABLE_REGION) {
    params.delete('notable');
    link.textContent = '← Back to nearby species';
  } else {
    const region = state.pickerRegion || DEFAULT_REGION.code;
    params.set('notable', region);
    link.textContent = `Rarities in ${region === DEFAULT_REGION.code ? DEFAULT_REGION.name : regionName(region)}`;
  }
  link.href = pageUrl(params);
}

async function loadRegions() {
  try {
    state.regions = (await apiGet('regions', { country: 'US' })).regions;
  } catch (error) {
    console.warn('Could not load states for the species search:', error.message);
  }
  renderRegionOptions();
}

async function setPickerRegion(region) {
  state.pickerRegion = region;
  storageSet(PICKER_REGION_KEY, region);
  renderPicker();
  renderRarityLink();
  if (!region || state.regionSpecies.has(region)) return;
  try {
    const { species } = await withRetry(
      paced(pacer, () => apiGet('nearby', { region, back: FETCH_DAYS })), { baseDelayMs: 0 });
    state.regionSpecies.set(region, species);
  } catch (error) {
    console.warn(`Could not load species for ${region}:`, error.message);
    $('species-picker').placeholder = `Couldn't load ${regionName(region)} species`;
    return;
  }
  renderPicker();
}

function pickSpecies(name) {
  const wanted = name.trim().toLowerCase();
  const species = pickerSpecies()?.find((s) => s.comName.toLowerCase() === wanted);
  if (!species) return false;
  const code = species.speciesCode;
  state.picked.set(code, { name: species.comName, region: state.pickerRegion || null });
  state.failed.delete(code);
  state.selected = code;
  render();
  loadMissingSpecies().then(() => {
    if (state.selected === code) render({ fit: true });
  });
  return true;
}

function renderSeenList() {
  const entries = Object.entries(seenSpecies)
    .sort((a, b) => b[1].checkedAt.localeCompare(a[1].checkedAt));
  $('seen-section').style.display = entries.length ? 'block' : 'none';
  $('seen-title').textContent = `Seen (${entries.length})`;
  $('seen-list').innerHTML = entries.map(([code, { name }]) => `
    <div class="seen-item">
      <span>${escapeHtml(name)}</span>
      <button class="undo-seen" data-species-code="${escapeHtml(code)}">Undo</button>
    </div>`).join('');
}

function setSeen(code, name, seen) {
  if (seen) seenSpecies[code] = { name, checkedAt: new Date().toISOString() };
  else delete seenSpecies[code];
  storageSet(SEEN_KEY, seenSpecies);
  if (state.selected === code && seen) state.selected = null;
  renderSeenList();
  render();
  if (!seen) loadMissingSpecies(); // un-checking may need a species we skipped
}

// ---------------------------------------------------------------------------
// Location
// ---------------------------------------------------------------------------
let lastKnownPosition = null;
let watchId = null;

function geoErrorMessage(err) {
  if (err.code === err.PERMISSION_DENIED) {
    return 'Location access is blocked. Allow location for this site to search near you.';
  }
  if (err.code === err.TIMEOUT) return 'Timed out finding your location.';
  return 'Could not determine your location.';
}

function getCurrentPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('Location is not available in this browser.'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const p = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        setUserPosition(p);
        startWatchingPosition();
        resolve(p);
      },
      (err) => reject(new Error(geoErrorMessage(err))),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 },
    );
  });
}

// Once we have permission, keep the "you are here" dot current while the app is open
function startWatchingPosition() {
  if (watchId !== null) return;
  watchId = navigator.geolocation.watchPosition(
    (pos) => setUserPosition({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
    () => {}, // keep the last known dot on errors
    { enableHighAccuracy: true, maximumAge: 30000 },
  );
}

function setUserPosition(p) {
  lastKnownPosition = p;
  if (!map) return;
  if (!userDot) {
    const el = document.createElement('div');
    el.className = 'user-dot';
    el.style.zIndex = 1000; // above badges and the search center; taps pass through
    userDot = new maplibregl.Marker({ element: el }).setLngLat([p.lng, p.lat]).addTo(map);
  }
  userDot.setLngLat([p.lng, p.lat]);
}

// Where to search on startup: near you if the location comes back quickly,
// otherwise the last place searched, otherwise the default.
async function startingLocation() {
  try {
    return await Promise.race([
      getCurrentPosition(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Location took too long')), 8000)),
    ]);
  } catch (e) {
    console.warn('Starting without device location:', e.message);
    return storageGet(LAST_SEARCH_KEY) || DEFAULT_CENTER;
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
function toggleSidebar() {
  $('sidebar').classList.toggle('active');
  $('sidebar-backdrop').classList.toggle('active');
  $('sidebar-toggle').classList.toggle('active');
}

function setListType(listType) {
  state.listType = listType;
  document.querySelectorAll('.toggle-option').forEach((opt) => {
    opt.classList.toggle('active', opt.dataset.listType === listType);
  });
}

// The rarity view's All / Lifers / Year birds toggle. The list is loaded before switching,
// so a failure leaves the current filter in place.
let wantedFilter = null;
async function switchNotableFilter(filter) {
  if (!state.notable) return; // reports still loading
  wantedFilter = filter;
  try {
    if (filter !== 'all') await getList(filter);
  } catch (error) {
    if (wantedFilter === filter) alert(`Couldn't load the ${filter} list: ${error.message}`);
    return;
  }
  if (wantedFilter !== filter) return; // another option was chosen meanwhile
  setListType(filter);
  storageSet(NOTABLE_FILTER_KEY, filter);
  // A selected species that's now filtered out would leave the map blank
  if (!notableResults().some((s) => s.speciesCode === state.selected)) state.selected = null;
  render({ fit: true });
}

async function switchList(listType) {
  if (NOTABLE_REGION) {
    switchNotableFilter(listType);
    return;
  }
  if (listType === state.listType) return;
  setListType(listType);
  document.querySelector('#sidebar-header-text h2').textContent =
    listType === 'life' ? 'Species Nearby (Life List)' : 'Species Nearby (Year List)';
  try {
    await getList(listType);
  } catch (error) {
    alert(`Couldn't load the ${listType} list: ${error.message}`);
    return;
  }
  render({ fit: true });
  if (!state.offline) loadMissingSpecies(); // only species not already loaded
}

function wireUi() {
  $('sidebar-toggle').addEventListener('click', toggleSidebar);
  $('sidebar-backdrop').addEventListener('click', toggleSidebar);

  // Legend: collapsed by default on mobile, tap the heading to expand/collapse
  const legend = document.querySelector('.legend');
  if (window.innerWidth < 768) legend.classList.add('collapsed');
  legend.querySelector('h4').addEventListener('click', () => legend.classList.toggle('collapsed'));

  // One delegated handler for check-offs, undo, and unpick (capture phase, so the
  // species-row click doesn't also fire)
  document.addEventListener('click', (e) => {
    const check = e.target.closest('.check-btn');
    if (check) {
      e.stopPropagation();
      setSeen(check.dataset.speciesCode, check.dataset.speciesName, true);
      return;
    }
    const undo = e.target.closest('.undo-seen');
    if (undo) {
      setSeen(undo.dataset.speciesCode, null, false);
      return;
    }
    const unpick = e.target.closest('.unpick-btn');
    if (unpick) {
      e.stopPropagation();
      state.picked.delete(unpick.dataset.speciesCode);
      if (state.selected === unpick.dataset.speciesCode) state.selected = null;
      render({ fit: state.picked.size === 0 });
      if (!state.offline) loadMissingSpecies(); // targets skipped while hidden
      return;
    }
    if (e.target.id === 'clear-picks') {
      e.stopPropagation();
      state.picked.clear();
      state.selected = null;
      render({ fit: true });
      if (!state.offline) loadMissingSpecies(); // targets skipped while hidden
      return;
    }
    if (e.target.id === 'clear-seen' && confirm('Clear all checked-off species?')) {
      seenSpecies = {};
      storageSet(SEEN_KEY, seenSpecies);
      renderSeenList();
      render();
      loadMissingSpecies();
    }
  }, true);

  $('species-list').addEventListener('click', (e) => {
    const item = e.target.closest('.species-item');
    if (!item) return;
    selectSpecies(item.dataset.speciesCode);
    if (window.innerWidth < 768) toggleSidebar(); // show the map on mobile
  });

  $('clear-filter').addEventListener('click', () => selectSpecies(null));

  document.querySelectorAll('.toggle-option').forEach((opt) => {
    opt.addEventListener('click', () => switchList(opt.dataset.listType));
  });

  $('days-slider').addEventListener('input', (e) => {
    state.days = parseInt(e.target.value, 10);
    $('days-filter-value').textContent = state.days;
    render({ fit: true });
  });

  // On release rather than while dragging, so passing through 30 days doesn't fetch it all
  $('days-slider').addEventListener('change', () => {
    if (state.home && !state.notable && !state.offline) loadMissingSpecies();
  });

  $('species-picker-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('species-picker');
    if (pickSpecies(input.value)) {
      input.value = '';
      if (window.innerWidth < 768) toggleSidebar();
    } else {
      input.setCustomValidity('Pick a species from the list');
      input.reportValidity();
    }
  });
  $('species-picker').addEventListener('input', (e) => e.target.setCustomValidity(''));
  $('species-region').addEventListener('change', (e) => setPickerRegion(e.target.value));
  $('notable-region').addEventListener('change', (e) => loadNotable(e.target.value));

  const nearMeBtn = $('near-me-btn');
  nearMeBtn.addEventListener('click', async () => {
    const label = nearMeBtn.textContent;
    nearMeBtn.disabled = true;
    nearMeBtn.textContent = '📍 Finding you...';
    try {
      const pos = await getCurrentPosition();
      await searchAt(pos.lat, pos.lng, 'Searching for birds near you...');
    } catch (error) {
      alert(error.message); // location errors; searchAt handles its own
    } finally {
      nearMeBtn.disabled = false;
      nearMeBtn.textContent = label;
    }
  });

  $('map-notice').addEventListener('click', (e) => { e.currentTarget.style.display = 'none'; });
}

async function main() {
  if (DEMO_MODE) {
    document.title = '[DEMO] ' + document.title;
    const badge = document.createElement('div');
    badge.id = 'demo-badge';
    badge.textContent = 'DEMO DATA';
    document.body.appendChild(badge);
  }

  wireUi();
  renderSeenList();
  renderRarityLink();
  $('loading').textContent = 'Finding your location...';
  const start = await startingLocation();
  createMap(start);
  if (lastKnownPosition) setUserPosition(lastKnownPosition);
  if (NOTABLE_REGION) {
    await loadRegions();
    showNotable(NOTABLE_REGION, start);
    return;
  }
  searchAt(start.lat, start.lng);
  loadRegions().then(() => setPickerRegion(state.pickerRegion));

  // Installable app / offline support (not available when opened from disk)
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js')
      .catch((e) => console.warn('Service worker registration failed:', e));
  }
}

main();
