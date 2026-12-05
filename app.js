// Opt-in load-time instrumentation: add ?perf to the URL, then read the
// console table or window.__perf. Does nothing without the flag.
const PERF = new URLSearchParams(window.location.search).has("perf");
const longTasks = [];
if (PERF && PerformanceObserver.supportedEntryTypes?.includes("longtask")) {
  new PerformanceObserver((list) => longTasks.push(...list.getEntries()))
    .observe({ type: "longtask", buffered: true });
}

function perfMark(name) {
  if (PERF) performance.mark(name);
}

function perfMeasure(name, start, end) {
  if (PERF) performance.measure(name, start, end);
}

function reportPerf() {
  if (!PERF) return;
  // Everything fetched from the data directories: catalog, manifests, and track files.
  const dataFiles = performance
    .getEntriesByType("resource")
    .filter((entry) => /\/(by-date|generated)\//.test(entry.name));
  const total = (key) => dataFiles.reduce((sum, entry) => sum + entry[key], 0);
  const parseMs = performance
    .getEntriesByType("measure")
    .filter((entry) => entry.name.startsWith("parse:"))
    .reduce((sum, entry) => sum + entry.duration, 0);
  const at = (name) => performance.getEntriesByName(name)[0]?.startTime;
  const round = (value) => (Number.isFinite(value) ? Math.round(value) : null);
  const result = {
    dataFiles: dataFiles.length,
    transferKB: round(total("transferSize") / 1024),
    decodedKB: round(total("decodedBodySize") / 1024),
    parseMs: round(parseMs),
    firstTrackMs: round(at("first-track")),
    tracksReadyMs: round(at("tracks-ready")),
    playbackReadyMs: round(at("playback-ready")),
    longTaskMs: round(longTasks.reduce((sum, task) => sum + task.duration, 0)),
  };
  console.table(result);
  window.__perf = result;
}

const CATALOG_URL = new URL("./generated/catalog.json", document.baseURI);
// Add ?usegpx to the URL to load the canonical GPX files instead of the compact JSON copies.
const USE_GPX = new URLSearchParams(window.location.search).has("usegpx");
// Keep in sync with COMPACT_TRACK_VERSION in scripts/update_tracks.py.
const COMPACT_TRACK_VERSION = 1;
let trackManifestUrl = null;
let viewSelection = null;
let urlSpecifiesView = false;
const TRACK_COLORS = [
  "#59d5ff",
  "#ffcb5b",
  "#ff7297",
  "#9d8aff",
  "#7ee089",
  "#ff9864",
  "#f500f5",
  "#00f500",
  "#f53100",
  "#b4da1b",
  "#f500a3",
  "#1bdac7",
  "#009bf5",
  "#ff2954",
  "#ed6eed",
  "#00f572",
  "#9d5cff",
  "#f58b00",
  "#f5d400",
  "#6eda1b",
];

const DISCIPLINES = ["Windsurf", "Windfoil", "Wingfoil", "Parawing", "Formula"];

const TILE_URL =
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
const TILE_ATTRIBUTION =
  "Tiles &copy; Esri — Source: Esri, Vantor, Earthstar Geographics, and the GIS User Community";
const EARTH_RADIUS_METERS = 6_371_000;
const GPS_SPIKE_MAX_SPEED_METERS_PER_SECOND = 30;
const GPS_SPIKE_RETURN_DISTANCE_METERS = 100;
const GPS_SPIKE_MIN_EXCURSION_METERS = 500;
const GPS_SPIKE_LOOKAHEAD_POINTS = 60;
const clockFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  timeZone: "America/Los_Angeles",
  timeZoneName: "short",
});

const map = L.map("map", { preferCanvas: true }).setView([47.57, -122.2], 12);
L.tileLayer(TILE_URL, {
  attribution: TILE_ATTRIBUTION,
  maxZoom: 19,
}).addTo(map);
const markerRenderer = L.svg({ pane: "markerPane" });

const ui = {
  eventDateControl: document.querySelector("#event-date-control"),
  eventDate: document.querySelector("#event-date"),
  racer: document.querySelector("#racer"),
  clock: document.querySelector("#clock"),
  elapsed: document.querySelector("#elapsed"),
  mode: document.querySelector("#time-mode"),
  play: document.querySelector("#play-toggle"),
  reset: document.querySelector("#reset"),
  showFullTrack: document.querySelector("#show-full-track"),
  pinNames: document.querySelector("#pin-names"),
  leaderboard: document.querySelector("#leaderboard"),
  leaderboardCollapse: document.querySelector("#leaderboard-collapse"),
  leaderboardContent: document.querySelector("#leaderboard-content"),
  leaderboardList: document.querySelector("#leaderboard-list"),
  leaderboardEmpty: document.querySelector("#leaderboard-empty"),
  gpsSpikeCorrection: document.querySelector("#gps-spike-correction"),
  seek: document.querySelector("#seek"),
  speed: document.querySelector("#speed"),
  speedValue: document.querySelector("#speed-value"),
  speedMax: document.querySelector("#speed-max"),
  advancedSettings: document.querySelector("#advanced-settings"),
  syncLineControls: document.querySelector("#sync-line-controls"),
  syncPositionMarker: document.querySelector("#sync-position-marker"),
  drawSyncLine: document.querySelector("#draw-sync-line"),
  resetSyncLine: document.querySelector("#reset-sync-line"),
  status: document.querySelector("#status"),
  trackCount: document.querySelector("#track-count"),
  toggleTrackDetails: document.querySelector("#toggle-track-details"),
  disciplineFilters: document.querySelector("#discipline-filters"),
  trackList: document.querySelector("#track-list"),
};

const tracks = [];
const DEFAULT_MODE = "relative";
let mode = DEFAULT_MODE;
let rangeStart = 0;
let rangeEnd = 0;
let currentTime = 0;
let playing = false;
let frameId = 0;
let lastFrameAt = null;
let lastClockSecond = null;
let lastClockMode = null;
let lastLeaderboardSignature = null;
let triangulationContext = null;
let syncLine = null;
let defaultSyncLine = null;
let shareStateReady = false;
let syncLineLayer = null;
const syncLineHandles = [];
let drawingSyncLine = false;
let pendingSyncLinePoints = [];
let syncLineStartMarker = null;
let syncLinePreviewMarker = null;
let pendingSyncLinePreviewPoint = null;

function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainder = total % 60;
  return [hours, minutes, remainder].map((part) => String(part).padStart(2, "0")).join(":");
}

function formatRelativeTime(seconds) {
  const total = Math.floor(Math.abs(seconds));
  const sign = seconds < 0 && total > 0 ? "-" : "";
  return `${sign}${formatDuration(total)}`;
}

function formatClock(epochSeconds) {
  return clockFormatter.format(new Date(epochSeconds * 1000));
}

function participantDotBackground(track) {
  return track.secondaryColor
    ? `linear-gradient(135deg, ${track.color} 50%, ${track.secondaryColor} 50%)`
    : track.color;
}

function participantDotBorderColor(track) {
  return track.color === "#ffffff" ? "#26383c" : "#ffffff";
}

function participantMarkerIcon(track) {
  const dot = document.createElement("span");
  dot.className = "participant-map-dot";
  dot.style.background = participantDotBackground(track);
  dot.style.borderColor = participantDotBorderColor(track);
  return L.divIcon({
    className: "participant-marker-icon",
    html: dot,
    iconSize: [16, 16],
    iconAnchor: [8, 8],
  });
}

function distanceMeters(first, second) {
  const radians = (degrees) => (degrees * Math.PI) / 180;
  const latitudeDelta = radians(second.lat - first.lat);
  const longitudeDelta = radians(second.lon - first.lon);
  const latitude1 = radians(first.lat);
  const latitude2 = radians(second.lat);
  const a =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(latitude1) * Math.cos(latitude2) * Math.sin(longitudeDelta / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function detectGpsDropouts(points, nominalSampleSeconds) {
  const holds = [];
  for (let index = 1; index < points.length - 1; index += 1) {
    const previous = points[index - 1];
    const point = points[index];
    const intervalSeconds =
      previous.timestamp !== null && point.timestamp !== null
        ? point.timestamp - previous.timestamp
        : nominalSampleSeconds;
    if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) continue;
    if (distanceMeters(previous, point) / intervalSeconds <= GPS_SPIKE_MAX_SPEED_METERS_PER_SECOND) {
      continue;
    }

    const startIndex = index - 1;
    let maximumDeviation = 0;
    let endIndex = -1;
    const lookaheadEnd = Math.min(points.length - 1, index + GPS_SPIKE_LOOKAHEAD_POINTS);
    for (let candidate = index; candidate <= lookaheadEnd; candidate += 1) {
      const deviation = distanceMeters(points[startIndex], points[candidate]);
      maximumDeviation = Math.max(maximumDeviation, deviation);
      if (
        candidate > index &&
        maximumDeviation >= GPS_SPIKE_MIN_EXCURSION_METERS &&
        deviation <= GPS_SPIKE_RETURN_DISTANCE_METERS
      ) {
        endIndex = candidate;
        break;
      }
    }
    if (endIndex < 0) continue;

    const anchor = points[startIndex];
    for (let corrected = startIndex + 1; corrected < endIndex; corrected += 1) {
      points[corrected].lat = anchor.lat;
      points[corrected].lon = anchor.lon;
    }
    const durationSeconds =
      previous.timestamp !== null && points[endIndex].timestamp !== null
        ? points[endIndex].timestamp - anchor.timestamp
        : (endIndex - startIndex) * nominalSampleSeconds;
    if (Number.isFinite(durationSeconds) && durationSeconds > 0) {
      holds.push({ startIndex, endIndex, durationSeconds });
    }
    index = endIndex;
  }
  return holds;
}

function parseGpx(xmlText) {
  const documentXml = new DOMParser().parseFromString(xmlText, "application/xml");
  if (documentXml.querySelector("parsererror")) {
    throw new Error("The file is not valid XML.");
  }

  const pointElements = [...documentXml.getElementsByTagNameNS("*", "trkpt")];
  if (pointElements.length < 2) {
    throw new Error("The GPX file must contain at least two track points.");
  }

  const points = pointElements.map((element) => {
    const lat = Number(element.getAttribute("lat"));
    const lon = Number(element.getAttribute("lon"));
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
      throw new Error("The GPX file contains an invalid latitude or longitude.");
    }

    const timeElement = [...element.children].find((child) => child.localName === "time");
    const timestamp = timeElement ? Date.parse(timeElement.textContent) / 1000 : null;
    if (timeElement && !Number.isFinite(timestamp)) {
      throw new Error("The GPX file contains an invalid timestamp.");
    }

    return { lat, lon, timestamp };
  });

  const timestampCount = points.filter((point) => point.timestamp !== null).length;
  if (timestampCount > 0 && timestampCount !== points.length) {
    throw new Error("Only some track points have timestamps. Export a complete timed GPX or use a file with no timestamps.");
  }

  if (timestampCount === points.length) {
    for (let index = 1; index < points.length; index += 1) {
      if (points[index].timestamp < points[index - 1].timestamp) {
        throw new Error("Track timestamps must be in chronological order.");
      }
    }
    if (points[points.length - 1].timestamp <= points[0].timestamp) {
      throw new Error("Track timestamps must span a positive duration.");
    }
  }

  return { points, hasTimestamps: timestampCount === points.length };
}

function decodeDeltas(values, label) {
  if (!Array.isArray(values)) throw new Error(`Track data is missing ${label}.`);
  const decoded = new Array(values.length);
  let total = 0;
  for (let index = 0; index < values.length; index += 1) {
    if (!Number.isInteger(values[index])) throw new Error(`Track data contains an invalid ${label} value.`);
    total += values[index];
    decoded[index] = total;
  }
  return decoded;
}

// Decodes the per-track files written by scripts/update_tracks.py (build_compact_track).
function decodeCompactTrack(data) {
  if (!data || data.version !== COMPACT_TRACK_VERSION) {
    throw new Error("Track data is out of date; run scripts/update_tracks.py.");
  }
  if (typeof data.error === "string") throw new Error(data.error);
  if (!Number.isFinite(data.coordinateScale) || data.coordinateScale <= 0) {
    throw new Error("Track data has an invalid coordinate scale.");
  }

  const latitudes = decodeDeltas(data.lat, "latitude");
  const longitudes = decodeDeltas(data.lon, "longitude");
  const times = data.timeMs === null ? null : decodeDeltas(data.timeMs, "timestamp");
  if (longitudes.length !== latitudes.length || (times && times.length !== latitudes.length)) {
    throw new Error("Track data has mismatched point arrays.");
  }
  if (latitudes.length < 2) {
    throw new Error("The GPX file must contain at least two track points.");
  }

  const points = latitudes.map((latitude, index) => {
    const lat = latitude / data.coordinateScale;
    const lon = longitudes[index] / data.coordinateScale;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      throw new Error("The GPX file contains an invalid latitude or longitude.");
    }
    return { lat, lon, timestamp: times ? times[index] / 1000 : null };
  });

  if (times) {
    for (let index = 1; index < times.length; index += 1) {
      if (times[index] < times[index - 1]) {
        throw new Error("Track timestamps must be in chronological order.");
      }
    }
    if (times[times.length - 1] <= times[0]) {
      throw new Error("Track timestamps must span a positive duration.");
    }
  }

  return { points, hasTimestamps: times !== null };
}

function compactTrackUrl(file) {
  const gpxUrl = new URL(file, trackManifestUrl);
  const match = gpxUrl.pathname.match(/\/by-date\/(\d{4}-\d{2}-\d{2})\/([^/]+)\.gpx$/i);
  if (!match) throw new Error("Track files must be GPX files in a by-date event folder.");
  return new URL(`./generated/tracks/${match[1]}/${match[2]}.json`, document.baseURI);
}

function isAllowedTrackFileReference(file) {
  if (typeof file !== "string" || !file.toLowerCase().endsWith(".gpx")) return false;
  if (file.includes("\\") || file.startsWith("/")) return false;
  if (!file.includes("/")) return !file.includes("..");
  return /^\.\.\/\.\.\/\.\.\/by-date\/\d{4}-\d{2}-\d{2}\/[^/]+\.gpx$/i.test(file);
}

async function loadCatalog() {
  const response = await fetch(CATALOG_URL);
  if (!response.ok) throw new Error(`Could not load event catalog (${response.status} ${response.statusText}).`);

  const catalog = await response.json();
  if (!catalog || !Array.isArray(catalog.dates) || catalog.dates.length === 0) {
    throw new Error("catalog.json must contain a non-empty dates array.");
  }
  if (!Array.isArray(catalog.racers)) {
    throw new Error("catalog.json must contain a racers array.");
  }
  return catalog;
}

function resolveViewSelection(catalog) {
  const params = new URLSearchParams(window.location.search);
  const warnings = [];
  const fallbackDateId = catalog.dates[0].id;
  const racerParam = params.get("racer");
  const dateParam = params.get("date");
  const validRacer = catalog.racers.some((entry) => entry.id === racerParam);
  const validDate = catalog.dates.some((entry) => entry.id === dateParam);

  if (params.has("racer") && params.has("date")) {
    warnings.push("Only one of date or racer can be used in the URL; using racer.");
  }

  let kind = "date";
  let id = fallbackDateId;
  if (validRacer) {
    kind = "racer";
    id = racerParam;
  } else if (validDate) {
    kind = "date";
    id = dateParam;
  } else {
    if (racerParam) warnings.push("Ignored invalid racer in the URL.");
    if (dateParam) warnings.push("Ignored invalid date in the URL.");
  }

  urlSpecifiesView = (kind === "racer" && params.has("racer") && validRacer) || (kind === "date" && params.has("date") && validDate);
  viewSelection = { kind, id };
  trackManifestUrl =
    kind === "racer"
      ? new URL(`./generated/by-racer/${id}/tracks.json`, document.baseURI)
      : new URL(`./by-date/${id}/tracks.json`, document.baseURI);

  return { warning: warnings.join(" ") };
}

function populateViewControls(catalog) {
  ui.eventDate.replaceChildren();
  const blankEventOption = document.createElement("option");
  blankEventOption.value = "";
  blankEventOption.textContent = "--";
  ui.eventDate.append(blankEventOption);
  for (const entry of catalog.dates) {
    const option = document.createElement("option");
    option.value = entry.id;
    option.textContent = entry.label;
    ui.eventDate.append(option);
  }

  ui.racer.replaceChildren();
  const blankRacerOption = document.createElement("option");
  blankRacerOption.value = "";
  blankRacerOption.textContent = "--";
  ui.racer.append(blankRacerOption);
  for (const entry of catalog.racers) {
    const option = document.createElement("option");
    option.value = entry.id;
    option.textContent = entry.label;
    ui.racer.append(option);
  }

  if (viewSelection.kind === "racer") {
    ui.racer.value = viewSelection.id;
    ui.eventDate.value = "";
  } else {
    ui.eventDate.value = viewSelection.id;
    ui.racer.value = "";
  }
}

function navigateWithViewParams({ date, racer }) {
  const url = new URL(window.location.origin + window.location.pathname);
  const current = new URLSearchParams(window.location.search);
  for (const key of ["sync", "participants", "usegpx"]) {
    if (current.has(key)) url.searchParams.set(key, current.get(key));
  }
  if (racer) {
    url.searchParams.set("racer", racer);
  } else {
    if (current.has("mode")) url.searchParams.set("mode", current.get("mode"));
    if (date) url.searchParams.set("date", date);
  }
  window.location.href = url.href;
}

function bindViewControls() {
  ui.eventDate.addEventListener("change", () => {
    const selectedDate = ui.eventDate.value;
    if (!selectedDate || (viewSelection.kind === "date" && selectedDate === viewSelection.id)) return;
    navigateWithViewParams({ date: selectedDate });
  });
  ui.racer.addEventListener("change", () => {
    const selectedRacer = ui.racer.value;
    if (!selectedRacer) {
      if (viewSelection.kind !== "racer") return;
      window.location.href = window.location.pathname;
      return;
    }
    if (viewSelection.kind === "racer" && selectedRacer === viewSelection.id) return;
    navigateWithViewParams({ racer: selectedRacer });
  });
}

function routeAuditForFile(catalog, file) {
  const resolvedPath = new URL(file, trackManifestUrl).pathname;
  const match = resolvedPath.match(/\/by-date\/(\d{4}-\d{2}-\d{2})\/([^/]+)\.gpx$/i);
  if (!match) return null;
  const racerId = decodeURIComponent(match[2]);
  return catalog.routeAudits?.[`${match[1]}/${racerId}`] ?? null;
}

async function loadTrackManifest(catalog) {
  const response = await fetch(trackManifestUrl);
  if (!response.ok) throw new Error(`Could not load track manifest (${response.status} ${response.statusText}).`);

  const manifest = await response.json();
  if (!manifest || !Array.isArray(manifest.tracks) || manifest.tracks.length === 0) {
    throw new Error("The track manifest must contain a non-empty tracks array.");
  }
  if (!manifest.syncLine) {
    throw new Error("The track manifest must define a two-point syncLine.");
  }

  const parseLinePoint = (value, label) => {
    if (
      !Array.isArray(value) ||
      value.length !== 2 ||
      typeof value[0] !== "number" ||
      typeof value[1] !== "number" ||
      !Number.isFinite(value[0]) ||
      !Number.isFinite(value[1]) ||
      value[0] < -90 ||
      value[0] > 90 ||
      value[1] < -180 ||
      value[1] > 180
    ) {
      throw new Error(`syncLine.${label} must be [latitude, longitude] in the track manifest.`);
    }
    return { lat: value[0], lon: value[1] };
  };
  const parsedSyncLine = {
    start: parseLinePoint(manifest.syncLine.start, "start"),
    end: parseLinePoint(manifest.syncLine.end, "end"),
  };
  if (distanceMeters(parsedSyncLine.start, parsedSyncLine.end) < 1) {
    throw new Error("The syncLine endpoints in the track manifest must be at least one meter apart.");
  }

  const files = new Set();
  const names = new Set();
  const colors = new Set();
  const definitions = manifest.tracks.map((entry, index) => {
    if (!entry || typeof entry.name !== "string" || !entry.name.trim()) {
      throw new Error(`Track ${index + 1} needs a non-empty name in the track manifest.`);
    }
    if (!isAllowedTrackFileReference(entry.file)) {
      throw new Error(
        `Track ${entry.name} needs a GPX filename or ../../../by-date/YYYY-MM-DD/name.gpx reference in the track manifest.`,
      );
    }
    const fileKey = entry.file.toLowerCase();
    const nameKey = entry.name.trim().toLowerCase();
    if (files.has(fileKey) || names.has(nameKey)) {
      throw new Error(`Track names and GPX filenames must be unique; check ${entry.name} in the track manifest.`);
    }
    files.add(fileKey);
    names.add(nameKey);

    const hasGear = entry.gear !== undefined && entry.gear !== null;
    if (hasGear && (typeof entry.gear !== "string" || !entry.gear.trim())) {
      throw new Error(`${entry.name} gear must be a non-empty string in the track manifest.`);
    }
    if (entry.finished !== undefined && typeof entry.finished !== "boolean") {
      throw new Error(`${entry.name} finished must be a boolean in the track manifest.`);
    }
    for (const boundaryFlag of ["startAtFirstRecordedPoint", "finishAtLastRecordedPoint"]) {
      if (entry[boundaryFlag] !== undefined && typeof entry[boundaryFlag] !== "boolean") {
        throw new Error(`${entry.name} ${boundaryFlag} must be a boolean in the track manifest.`);
      }
    }
    const hasCompletionTime = entry.completionTime !== undefined && entry.completionTime !== null;
    if (
      hasCompletionTime &&
      (typeof entry.completionTime !== "number" ||
        !Number.isFinite(entry.completionTime) ||
        entry.completionTime <= 0)
    ) {
      throw new Error(`${entry.name} completionTime must be a positive number of seconds in the track manifest.`);
    }
    if (hasCompletionTime && entry.finished === false) {
      throw new Error(`${entry.name} cannot set completionTime when finished is false.`);
    }
    const hasStopTime = entry.stopTime !== undefined && entry.stopTime !== null;
    if (hasStopTime) {
      const stopHasTimezone =
        typeof entry.stopTime === "string" &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(
          entry.stopTime,
        );
      if (!stopHasTimezone || !Number.isFinite(Date.parse(entry.stopTime))) {
        throw new Error(`${entry.name} stopTime must be an ISO 8601 date-time with a timezone.`);
      }
    }
    if (hasStopTime && hasCompletionTime) {
      throw new Error(`${entry.name} cannot combine stopTime with completionTime.`);
    }
    if (hasStopTime && entry.finished === false) {
      throw new Error(`${entry.name} cannot use stopTime when finished is false.`);
    }
    if (entry.startAtFirstRecordedPoint === true && entry.startTime !== undefined && entry.startTime !== null) {
      throw new Error(`${entry.name} cannot combine startAtFirstRecordedPoint with startTime.`);
    }
    if (entry.finishAtLastRecordedPoint === true && hasCompletionTime) {
      throw new Error(`${entry.name} cannot combine finishAtLastRecordedPoint with completionTime.`);
    }
    if (entry.finishAtLastRecordedPoint === true && entry.finished === false) {
      throw new Error(`${entry.name} cannot use finishAtLastRecordedPoint when finished is false.`);
    }
    if (hasStopTime && entry.finishAtLastRecordedPoint === true) {
      throw new Error(`${entry.name} cannot combine stopTime with finishAtLastRecordedPoint.`);
    }
    if (!DISCIPLINES.includes(entry.discipline)) {
      throw new Error(
        `${entry.name} discipline must be Windsurf, Windfoil, Wingfoil, Parawing, or Formula in the track manifest.`,
      );
    }

    // Keep rendering resilient; CI separately requires explicit colors in the manifest.
    const hasColor = entry.color !== undefined && entry.color !== null;
    if (hasColor && (typeof entry.color !== "string" || !/^#[\da-f]{6}$/i.test(entry.color))) {
      throw new Error(`${entry.name} color must be a six-digit hex color in the track manifest.`);
    }
    const color = (hasColor ? entry.color : TRACK_COLORS[index])?.toLowerCase();
    if (!color) {
      throw new Error(`Add a unique color to ${entry.name} or extend the track color palette in app.js.`);
    }
    if (colors.has(color)) {
      throw new Error(`Track colors must be unique; check ${entry.name} in the track manifest.`);
    }
    colors.add(color);
    const hasSecondaryColor = entry.secondaryColor !== undefined && entry.secondaryColor !== null;
    if (
      hasSecondaryColor &&
      (typeof entry.secondaryColor !== "string" || !/^#[\da-f]{6}$/i.test(entry.secondaryColor))
    ) {
      throw new Error(`${entry.name} secondaryColor must be a six-digit hex color in the track manifest.`);
    }
    const secondaryColor = hasSecondaryColor ? entry.secondaryColor.toLowerCase() : null;
    if (secondaryColor === color) {
      throw new Error(`${entry.name} color and secondaryColor must be different.`);
    }

    const hasStartTime = entry.startTime !== undefined && entry.startTime !== null;
    if (hasStartTime) {
      const startHasTimezone =
        typeof entry.startTime === "string" &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(entry.startTime);
      if (!startHasTimezone || !Number.isFinite(Date.parse(entry.startTime))) {
        throw new Error(`${entry.name} startTime must be an ISO 8601 date-time with a timezone.`);
      }
    }
    if (entry.durationSeconds !== undefined && entry.durationSeconds !== null) {
      throw new Error(`${entry.name} durationSeconds must be provided inside timing.`);
    }
    const hasTiming = entry.timing !== undefined && entry.timing !== null;
    if (hasTiming && (typeof entry.timing !== "object" || Array.isArray(entry.timing))) {
      throw new Error(`${entry.name} timing must be an object.`);
    }
    let timing = null;
    if (hasTiming) {
      const hasTimingStart = entry.timing.start !== undefined && entry.timing.start !== null;
      const hasTimingDuration =
        entry.timing.durationSeconds !== undefined && entry.timing.durationSeconds !== null;
      if (!hasTimingStart || !hasTimingDuration) {
        throw new Error(`${entry.name} timing must contain both startTime and durationSeconds.`);
      }
      const timingStartHasTimezone =
        typeof entry.timing.start === "string" &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(
          entry.timing.start,
        );
      if (!timingStartHasTimezone || !Number.isFinite(Date.parse(entry.timing.start))) {
        throw new Error(`${entry.name} timing.start must be an ISO 8601 date-time with a timezone.`);
      }
      if (
        typeof entry.timing.durationSeconds !== "number" ||
        !Number.isFinite(entry.timing.durationSeconds) ||
        entry.timing.durationSeconds <= 0
      ) {
        throw new Error(`${entry.name} timing.durationSeconds must be a positive number.`);
      }
      timing = {
        start: entry.timing.start,
        durationSeconds: entry.timing.durationSeconds,
      };
    }
    if (entry.syncTime !== undefined && entry.syncTime !== null) {
      throw new Error(`${entry.name} syncTime is no longer supported; use startTime.`);
    }
    if (entry.syncAtStart !== undefined) {
      throw new Error(`${entry.name} syncAtStart is no longer supported; use startTime.`);
    }

    return {
      name: entry.name.trim(),
      file: entry.file,
      discipline: entry.discipline,
      gear: hasGear ? entry.gear.trim() : null,
      finished: entry.finished ?? true,
      startTime: hasStartTime ? entry.startTime : null,
      startAtFirstRecordedPoint: entry.startAtFirstRecordedPoint ?? false,
      finishAtLastRecordedPoint: entry.finishAtLastRecordedPoint ?? false,
      stopTime: hasStopTime ? entry.stopTime : null,
      completionTime: hasCompletionTime ? entry.completionTime : null,
      timing,
      routeAudit: routeAuditForFile(catalog, entry.file),
      color,
      secondaryColor,
    };
  });
  return { tracks: definitions, syncLine: parsedSyncLine };
}

function createTwoCenterContext(points, line) {
  let latitudeTotal = 0;
  let longitudeTotal = 0;
  for (const point of points) {
    latitudeTotal += point.lat;
    longitudeTotal += point.lon;
  }
  const origin = {
    lat: latitudeTotal / points.length,
    lon: longitudeTotal / points.length,
  };
  const metersPerLongitude = 111_320 * Math.cos((origin.lat * Math.PI) / 180);
  let centerX = 0;
  let centerY = 0;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const point of points) {
    const x = (point.lon - origin.lon) * metersPerLongitude;
    const y = (point.lat - origin.lat) * 111_132;
    centerX += x;
    centerY += y;
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  centerX /= points.length;
  centerY /= points.length;
  const quarterSpan = (maxY - minY) / 4;
  const centers = [
    { x: centerX, y: centerY - quarterSpan },
    { x: centerX, y: centerY + quarterSpan },
  ];
  const gateCenter = {
    x: ((line.start.lon + line.end.lon) / 2 - origin.lon) * metersPerLongitude,
    y: ((line.start.lat + line.end.lat) / 2 - origin.lat) * 111_132,
  };
  return {
    origin,
    metersPerLongitude,
    centers: centers.map((point) => ({
      ...point,
      startAngle: Math.atan2(gateCenter.y - point.y, gateCenter.x - point.x),
    })),
  };
}

function getTwoCenterProgress(position, context) {
  const x = (position.lon - context.origin.lon) * context.metersPerLongitude;
  const y = (position.lat - context.origin.lat) * 111_132;
  const angularProgress = (center) => {
    const angle = Math.atan2(y - center.y, x - center.x) - center.startAngle;
    return ((angle / (2 * Math.PI)) % 1 + 1) % 1;
  };
  return (angularProgress(context.centers[0]) + angularProgress(context.centers[1])) / 2;
}

function copySyncLine(line) {
  return {
    start: { ...line.start },
    end: { ...line.end },
  };
}

function parseSyncLineParameter(value) {
  const parts = value.split(",");
  if (parts.length !== 4 || parts.some((part) => part.trim() === "")) return null;
  const [startLat, startLon, endLat, endLon] = parts.map(Number);
  const values = [startLat, startLon, endLat, endLon];
  if (
    values.some((coordinate) => !Number.isFinite(coordinate)) ||
    startLat < -90 ||
    startLat > 90 ||
    endLat < -90 ||
    endLat > 90 ||
    startLon < -180 ||
    startLon > 180 ||
    endLon < -180 ||
    endLon > 180
  ) {
    return null;
  }
  const line = {
    start: { lat: startLat, lon: startLon },
    end: { lat: endLat, lon: endLon },
  };
  return distanceMeters(line.start, line.end) >= 1 ? line : null;
}

function readShareState(manifest) {
  const params = new URLSearchParams(window.location.search);
  const warnings = [];
  let sharedMode = DEFAULT_MODE;
  if (viewSelection?.kind !== "racer" && params.has("mode")) {
    const requestedMode = params.get("mode");
    if (requestedMode === "absolute" || requestedMode === "relative") sharedMode = requestedMode;
    else warnings.push("Ignored invalid time mode in the URL.");
  } else if (viewSelection?.kind === "racer" && params.has("mode")) {
    warnings.push("Relative time is required when comparing racers across events.");
  }

  let sharedSyncLine = manifest.syncLine;
  if (params.has("sync")) {
    const parsedLine = parseSyncLineParameter(params.get("sync"));
    if (parsedLine) sharedSyncLine = parsedLine;
    else warnings.push("Ignored invalid sync points in the URL.");
  }

  let participantNames = null;
  if (params.has("participants")) {
    const requestedNames = params.get("participants").split(",").filter(Boolean);
    const availableNames = new Set(manifest.tracks.map((track) => track.name));
    const unknownNames = requestedNames.filter((name) => !availableNames.has(name));
    participantNames = new Set(requestedNames.filter((name) => availableNames.has(name)));
    if (unknownNames.length > 0) {
      warnings.push(`Ignored unknown participant${unknownNames.length === 1 ? "" : "s"}: ${unknownNames.join(", ")}.`);
    }
  }

  return {
    mode: sharedMode,
    syncLine: sharedSyncLine,
    participantNames,
    warning: warnings.join(" "),
  };
}

function syncLinesMatch(first, second) {
  return ["start", "end"].every(
    (endpoint) =>
      Math.abs(first[endpoint].lat - second[endpoint].lat) < 1e-10 &&
      Math.abs(first[endpoint].lon - second[endpoint].lon) < 1e-10,
  );
}

function updateShareUrl() {
  if (!shareStateReady) return;
  const url = new URL(window.location.href);
  const params = url.searchParams;

  params.delete("mode");
  if (viewSelection?.kind !== "racer" && mode !== DEFAULT_MODE) params.set("mode", mode);

  params.delete("sync");
  if (!syncLinesMatch(syncLine, defaultSyncLine)) {
    params.set(
      "sync",
      [
        syncLine.start.lat,
        syncLine.start.lon,
        syncLine.end.lat,
        syncLine.end.lon,
      ].join(","),
    );
  }

  params.delete("participants");
  if (!tracks.every((track) => track.visible)) {
    params.set(
      "participants",
      tracks.filter((track) => track.visible).map((track) => track.name).join(","),
    );
  }

  params.delete("date");
  params.delete("racer");
  if (urlSpecifiesView && viewSelection) {
    if (viewSelection.kind === "date") params.set("date", viewSelection.id);
    else params.set("racer", viewSelection.id);
  }

  window.history.replaceState(window.history.state, "", url.href);
}

function estimatePointTimes(track, startEpoch, durationSeconds) {
  const cumulative = [0];
  for (let index = 1; index < track.points.length; index += 1) {
    cumulative.push(cumulative[index - 1] + distanceMeters(track.points[index - 1], track.points[index]));
  }
  const totalDistance = cumulative[cumulative.length - 1];
  const rawHoldDuration = track.gpsHolds.reduce((total, hold) => total + hold.durationSeconds, 0);
  const heldDuration = Math.min(rawHoldDuration, durationSeconds * 0.25);
  const holdScale = rawHoldDuration > 0 ? heldDuration / rawHoldDuration : 1;
  const holds = track.gpsHolds.map((hold) => ({
    ...hold,
    durationSeconds: hold.durationSeconds * holdScale,
  }));
  let holdIndex = 0;
  let completedHoldDuration = 0;
  const movingDuration = durationSeconds - heldDuration;
  track.points.forEach((point, index) => {
    const fraction = totalDistance > 0 ? cumulative[index] / totalDistance : index / (track.points.length - 1);
    while (holdIndex < holds.length && index > holds[holdIndex].endIndex) {
      completedHoldDuration += holds[holdIndex].durationSeconds;
      holdIndex += 1;
    }
    const activeHold = holds[holdIndex];
    const withinHoldDuration =
      activeHold && index > activeHold.startIndex && index <= activeHold.endIndex
        ? activeHold.durationSeconds *
          ((index - activeHold.startIndex) / (activeHold.endIndex - activeHold.startIndex))
        : 0;
    point.elapsed = movingDuration * fraction + completedHoldDuration + withinHoldDuration;
    point.timestamp = startEpoch + point.elapsed;
  });
  track.approximate = true;
}

function projectToSyncLine(point, origin, latitudeScale) {
  return {
    x: (point.lon - origin.lon) * latitudeScale,
    y: (point.lat - origin.lat) * 111_132,
  };
}

function crossProduct(first, second) {
  return first.x * second.y - first.y * second.x;
}

function findSegmentIntersectionFraction(trackStart, trackEnd, lineStart, lineEnd, origin, latitudeScale) {
  const p = projectToSyncLine(trackStart, origin, latitudeScale);
  const p2 = projectToSyncLine(trackEnd, origin, latitudeScale);
  const q = projectToSyncLine(lineStart, origin, latitudeScale);
  const q2 = projectToSyncLine(lineEnd, origin, latitudeScale);
  const r = { x: p2.x - p.x, y: p2.y - p.y };
  const s = { x: q2.x - q.x, y: q2.y - q.y };
  const qMinusP = { x: q.x - p.x, y: q.y - p.y };
  const denominator = crossProduct(r, s);
  if (Math.abs(denominator) < 1e-8) return null;

  const trackFraction = crossProduct(qMinusP, s) / denominator;
  const lineFraction = crossProduct(qMinusP, r) / denominator;
  if (trackFraction < -1e-8 || trackFraction > 1 + 1e-8 || lineFraction < -1e-8 || lineFraction > 1 + 1e-8) {
    return null;
  }
  return Math.max(0, Math.min(1, trackFraction));
}

function findNearestPointToSyncLine(points, line, origin, latitudeScale) {
  const lineStart = projectToSyncLine(line.start, origin, latitudeScale);
  const lineEnd = projectToSyncLine(line.end, origin, latitudeScale);
  const lineVector = { x: lineEnd.x - lineStart.x, y: lineEnd.y - lineStart.y };
  const lineLengthSquared = lineVector.x ** 2 + lineVector.y ** 2;
  let nearestIndex = 0;
  let nearestDistance = Number.POSITIVE_INFINITY;

  points.forEach((point, index) => {
    const projected = projectToSyncLine(point, origin, latitudeScale);
    const fromStart = { x: projected.x - lineStart.x, y: projected.y - lineStart.y };
    const fraction = Math.max(
      0,
      Math.min(1, (fromStart.x * lineVector.x + fromStart.y * lineVector.y) / lineLengthSquared),
    );
    const closest = {
      x: lineStart.x + fraction * lineVector.x,
      y: lineStart.y + fraction * lineVector.y,
    };
    const distance = Math.hypot(projected.x - closest.x, projected.y - closest.y);
    if (distance < nearestDistance) {
      nearestIndex = index;
      nearestDistance = distance;
    }
  });

  return nearestIndex;
}

function auditedCompletionDuration(audit) {
  if (!Number.isFinite(audit?.startEpochSeconds) || !Number.isFinite(audit?.finishEpochSeconds)) {
    return null;
  }
  const duration = audit.finishEpochSeconds - audit.startEpochSeconds;
  return Number.isFinite(duration) && duration > 0 ? duration : null;
}

function getTrackSyncElapsed(track, line) {
  const usesDefaultSync = defaultSyncLine && syncLinesMatch(line, defaultSyncLine);
  if (usesDefaultSync) {
    const startEpochSeconds = track.startTime
      ? Date.parse(track.startTime) / 1000
      : track.routeAudit?.startEpochSeconds;
    return Number.isFinite(startEpochSeconds) ? startEpochSeconds - track.absoluteStart : null;
  }

  const origin = {
    lat: (line.start.lat + line.end.lat) / 2,
    lon: (line.start.lon + line.end.lon) / 2,
  };
  const latitudeScale = 111_320 * Math.cos((origin.lat * Math.PI) / 180);
  for (let index = 0; index < track.points.length - 1; index += 1) {
    const fraction = findSegmentIntersectionFraction(
      track.points[index],
      track.points[index + 1],
      line.start,
      line.end,
      origin,
      latitudeScale,
    );
    if (fraction === null) continue;

    const first = track.points[index];
    const second = track.points[index + 1];
    return first.elapsed + (second.elapsed - first.elapsed) * fraction;
  }

  const nearestIndex = findNearestPointToSyncLine(track.points, line, origin, latitudeScale);
  return track.points[nearestIndex].elapsed;
}

function setTrackSyncPoint(track, line) {
  if (!track.timingReady || track.error || track.points.length === 0) {
    track.syncElapsed = null;
    track.relativePlaybackUnavailable = true;
    return;
  }
  const syncElapsed = getTrackSyncElapsed(track, line);
  track.syncElapsed = Number.isFinite(syncElapsed) ? syncElapsed : null;
  track.relativePlaybackUnavailable = track.syncElapsed === null;
}

function calculateTrackCompletion(track, line) {
  if (
    track.completionCalculated ||
    !track.timingReady ||
    track.error ||
    !isDefaultSyncLine(line)
  ) {
    return;
  }
  const audit = track.routeAudit;
  if (!audit || audit.checks?.start?.status !== "passed") return;
  const completionDuration = auditedCompletionDuration(audit);
  if (
    audit?.status === "finished" &&
    completionDuration !== null
  ) {
    track.completionCalculated = true;
    track.completionStartTime = audit.startEpochSeconds;
    track.completionTime = audit.finishEpochSeconds;
    track.completionDuration = completionDuration;
    track.dnfDuration = Math.max(0, track.absoluteEnd - track.completionStartTime);
    if (track.card) setTrackTimes(track);
    return;
  }
  if (
    audit?.status === "DNF" &&
    Number.isFinite(audit.startEpochSeconds)
  ) {
    track.completionCalculated = true;
    track.completionStartTime = audit.startEpochSeconds;
    track.completionTime = null;
    track.completionDuration = null;
    track.dnfDuration = Math.max(0, track.absoluteEnd - audit.startEpochSeconds);
    if (track.card) setTrackTimes(track);
    return;
  }
}

function updateSyncLineLayer(line = syncLine) {
  syncLineLayer.setLatLngs([
    [line.start.lat, line.start.lon],
    [line.end.lat, line.end.lon],
  ]);
}

function isDefaultSyncLine(line) {
  return Boolean(line && defaultSyncLine && syncLinesMatch(line, defaultSyncLine));
}

function syncLineHandleIcon(line) {
  return L.divIcon({
    className: `sync-line-handle${isDefaultSyncLine(line) ? " sync-line-handle-default" : ""}`,
    html: "",
    iconSize: [18, 18],
    iconAnchor: [9, 9],
  });
}

function updateSyncLineHandleAppearance(line = syncLine) {
  const isDefault = isDefaultSyncLine(line);
  for (const handle of syncLineHandles) {
    const element = handle.getElement();
    if (!element) continue;
    element.classList.toggle("sync-line-handle-default", isDefault);
    element.style.backgroundImage = isDefault ? "" : "none";
  }
}

function updateSyncLineHandleIcons(line = syncLine) {
  for (const handle of syncLineHandles) handle.setIcon(syncLineHandleIcon(line));
}

function createSyncLineHandle(endpoint) {
  const marker = L.marker([0, 0], {
    draggable: true,
    icon: syncLineHandleIcon(syncLine),
    title: `Drag to move the sync-line ${endpoint} point`,
  }).addTo(map);
  marker.dragging?.disable();
  marker.on("drag", () => {
    const position = marker.getLatLng();
    const point = { lat: position.lat, lon: position.lng };
    const line = { ...syncLine, [endpoint]: point };
    updateSyncLineLayer(line);
    updateSyncLineHandleAppearance(line);
  });
  marker.on("dragend", () => {
    const position = marker.getLatLng();
    const point = { lat: position.lat, lon: position.lng };
    const line = { ...syncLine, [endpoint]: point };
    if (distanceMeters(line.start, line.end) < 1) {
      marker.setLatLng([syncLine[endpoint].lat, syncLine[endpoint].lon]);
      updateSyncLineLayer();
      ui.status.textContent = "Sync-line endpoints must stay at least one meter apart.";
      return;
    }
    setSyncLine(line, true);
  });
  return marker;
}

function updateSyncLineVisibility() {
  const advancedOpen = ui.advancedSettings.open;
  const showHandles = advancedOpen && !drawingSyncLine;
  for (const handle of syncLineHandles) {
    if (!showHandles) {
      handle.dragging?.disable();
      setLayerVisibility(handle, false);
      continue;
    }

    setLayerVisibility(handle, true);
    if (mode === "relative") handle.dragging?.enable();
    else handle.dragging?.disable();
  }
  updateSyncLineHandleAppearance();
  if (syncLineLayer) setLayerVisibility(syncLineLayer, true);
}

function setSyncLine(line, resetRelativeTimeline = false) {
  syncLine = line;
  updateSyncLineLayer();
  for (const track of tracks) {
    setTrackSyncPoint(track, syncLine);
    setLayerVisibility(track.fullLine, shouldShowFullTrack(track));
  }
  if (syncLineHandles.length === 0) {
    syncLineHandles.push(createSyncLineHandle("start"), createSyncLineHandle("end"));
  }
  syncLineHandles[0].setLatLng([syncLine.start.lat, syncLine.start.lon]);
  syncLineHandles[1].setLatLng([syncLine.end.lat, syncLine.end.lon]);
  updateSyncLineHandleIcons();
  updateSyncLineHandleAppearance();
  ui.resetSyncLine.disabled = !syncLineLayer || isDefaultSyncLine(syncLine);
  updateSyncLineVisibility();

  if (resetRelativeTimeline && mode === "relative") {
    pause();
    currentTime = 0;
    refreshTimeline();
  }
  updateShareUrl();
}

function finishSyncLineDrawing() {
  drawingSyncLine = false;
  pendingSyncLinePoints = [];
  pendingSyncLinePreviewPoint = null;
  ui.drawSyncLine.textContent = "Draw sync line";
  map.getContainer().style.cursor = "";
  if (syncLineStartMarker && map.hasLayer(syncLineStartMarker)) map.removeLayer(syncLineStartMarker);
  if (syncLinePreviewMarker && map.hasLayer(syncLinePreviewMarker)) map.removeLayer(syncLinePreviewMarker);
  syncLineStartMarker = null;
  syncLinePreviewMarker = null;
  updateSyncLineVisibility();
}

function cancelSyncLineDrawing() {
  if (!drawingSyncLine) return;
  finishSyncLineDrawing();
  updateSyncLineLayer();
  updateSyncLineVisibility();
}

function updateSyncLineControls() {
  const showControls = mode === "relative";
  ui.syncLineControls.hidden = !showControls;
  ui.drawSyncLine.disabled = !syncLineLayer;
  ui.resetSyncLine.disabled = !syncLineLayer || isDefaultSyncLine(syncLine);
  if (!showControls) cancelSyncLineDrawing();
  updateSyncLineVisibility();
}

function updateSyncLinePreview(point) {
  pendingSyncLinePreviewPoint = point;
  syncLineLayer.setLatLngs([
    [pendingSyncLinePoints[0].lat, pendingSyncLinePoints[0].lon],
    [point.lat, point.lon],
  ]);
  if (syncLinePreviewMarker) syncLinePreviewMarker.setLatLng([point.lat, point.lon]);
}

function handleSyncLineMapMove(event) {
  if (!drawingSyncLine || pendingSyncLinePoints.length === 0) return;
  updateSyncLinePreview({ lat: event.latlng.lat, lon: event.latlng.lng });
}

function handleSyncLineMapClick(event) {
  if (!drawingSyncLine) return;
  const point = { lat: event.latlng.lat, lon: event.latlng.lng };
  if (pendingSyncLinePoints.length === 0) {
    pendingSyncLinePoints.push(point);
    updateSyncLinePreview(point);
    setLayerVisibility(syncLineLayer, true);
    syncLineStartMarker = L.marker([point.lat, point.lon], {
      draggable: true,
      icon: L.divIcon({
        className: "sync-line-handle",
        html: "",
        iconSize: [18, 18],
        iconAnchor: [9, 9],
      }),
      title: "Drag to move the first sync-line endpoint",
    }).addTo(map);
    syncLineStartMarker.on("drag", (dragEvent) => {
      const start = dragEvent.target.getLatLng();
      pendingSyncLinePoints[0] = { lat: start.lat, lon: start.lng };
      if (pendingSyncLinePreviewPoint) updateSyncLinePreview(pendingSyncLinePreviewPoint);
    });
    syncLinePreviewMarker = L.circleMarker([point.lat, point.lon], {
      pane: "markerPane",
      radius: 4,
      color: "#ffffff",
      weight: 2,
      fillColor: "#73d5b1",
      fillOpacity: 1,
      renderer: markerRenderer,
    }).addTo(map);
    return;
  }

  const line = { start: pendingSyncLinePoints[0], end: point };
  if (distanceMeters(line.start, line.end) < 1) {
    ui.status.textContent = "Choose a sync-line endpoint at least one meter from the first point.";
    return;
  }

  finishSyncLineDrawing();
  setSyncLine(line, true);
}

function toggleSyncLineDrawing() {
  if (drawingSyncLine) {
    cancelSyncLineDrawing();
    return;
  }
  drawingSyncLine = true;
  pendingSyncLinePoints = [];
  updateSyncLineVisibility();
  ui.drawSyncLine.textContent = "Cancel drawing";
  map.getContainer().style.cursor = "crosshair";
}

function trackCard(track) {
  const card = document.createElement("article");
  card.className = "track-card";
  card.innerHTML = `
    <div class="track-name">
      <input class="track-visibility" type="checkbox" checked>
      <span class="swatch participant-color-dot"></span>
      <span class="track-label"></span>
      <span class="track-discipline-badge"></span>
      <span class="track-audit-badge" hidden>Error</span>
      <span class="track-completion" title="Completion duration"></span>
    </div>
    <div class="track-detail" hidden>
      <p class="track-gear"></p>
      <p class="track-times"></p>
      <p class="track-metadata"></p>
    </div>
  `;
  const swatch = card.querySelector(".swatch");
  swatch.style.background = participantDotBackground(track);
  swatch.style.borderColor = participantDotBorderColor(track);
  card.querySelector(".track-label").textContent = track.name;
  const disciplineBadge = card.querySelector(".track-discipline-badge");
  disciplineBadge.textContent = track.discipline;
  disciplineBadge.dataset.discipline = track.discipline;
  disciplineBadge.setAttribute("aria-label", `Discipline: ${track.discipline}`);
  const auditBadge = card.querySelector(".track-audit-badge");
  const auditErrors = track.routeAudit?.errors ?? [];
  const recommendations = track.routeAudit?.recommendations ?? [];
  auditBadge.hidden = auditErrors.length === 0;
  auditBadge.title = [
    ...auditErrors,
    ...recommendations.map((recommendation) => `Recommendation: ${recommendation}`),
  ].join(" ");
  auditBadge.setAttribute("aria-label", `Route audit unresolved for ${track.name}`);
  track.cardCompletion = card.querySelector(".track-completion");
  track.cardGear = card.querySelector(".track-gear");
  track.cardTimes = card.querySelector(".track-times");
  track.cardDetail = card.querySelector(".track-metadata");
  const visibility = card.querySelector(".track-visibility");
  visibility.setAttribute("aria-label", `Show ${track.name} on map`);
  visibility.addEventListener("change", () => {
    track.visible = visibility.checked;
    syncTrackVisibility(track);
    updateDisciplineFilterButtons();
    fitVisibleTracks();
    refreshTimeline();
    updateShareUrl();
  });
  track.card = card;
  return card;
}

function setTrackDetailsExpanded(expanded) {
  ui.toggleTrackDetails.setAttribute("aria-expanded", String(expanded));
  ui.toggleTrackDetails.textContent = expanded ? "Hide all details" : "Show all details";
  for (const track of tracks) {
    const details = track.card.querySelector(".track-detail");
    details.hidden = !expanded;
    track.card.classList.toggle("track-card-expanded", expanded);
  }
}

function setTrackError(track, message) {
  track.error = message;
  if (track.cardDetail) {
    track.cardCompletion.textContent = track.finished ? "Unavailable" : "DNF";
    track.cardCompletion.title =
      track.finished ? "Completion duration unavailable" : "Did not finish.";
    track.cardGear.textContent = track.gear ? `Gear: ${track.gear}` : "Gear: not provided";
    track.cardTimes.textContent = "Start and finish times unavailable";
    setTrackMetadata(track, message);
  }
}

function setTrackMetadata(track, message) {
  const auditErrors = track.routeAudit?.errors ?? [];
  const recommendations = track.routeAudit?.recommendations ?? [];
  track.cardDetail.textContent = [
    message,
    ...auditErrors,
    ...recommendations.map((recommendation) => `Recommendation: ${recommendation}`),
  ]
    .filter(Boolean)
    .join(" · ");
  track.cardDetail.classList.toggle("track-error", auditErrors.length > 0 || Boolean(track.error));
}

function gpsHoldNote(track) {
  if (track.gpsHolds.length === 0) return "";
  const count = track.gpsHolds.length;
  const rawDuration = track.gpsHolds.reduce((total, hold) => total + hold.durationSeconds, 0);
  const heldDuration = Math.min(rawDuration, (track.durationSeconds || rawDuration) * 0.25);
  const estimatedDuration = track.hasTimestamps
    ? ""
    : ` (~${formatDuration(Math.ceil(heldDuration))})`;
  return `${count} GPS jump${count === 1 ? "" : "s"} held at prior position${estimatedDuration}`;
}

function setTrackTimes(track) {
  if (track.error) return;
  track.card.classList.toggle("track-card-estimated", Boolean(track.approximate));
  if (!track.finished) {
    track.cardCompletion.textContent = "DNF";
    track.cardCompletion.title = "Did not finish.";
  }
  if (track.hasTimestamps) {
    if (track.timing) {
      setTrackError(track, `${track.name} timing is only for tracks without GPX timestamps.`);
      return;
    }
    track.absoluteStart = track.points[0].timestamp;
    track.absoluteEnd = track.points[track.points.length - 1].timestamp;
    track.points.forEach((point) => {
      point.elapsed = point.timestamp - track.absoluteStart;
    });
    track.timingReady = true;
  } else if (track.timing) {
    const startEpoch = Date.parse(track.timing.start) / 1000;
    track.durationSeconds = track.timing.durationSeconds;
    estimatePointTimes(track, startEpoch, track.durationSeconds);
    track.absoluteStart = startEpoch;
    track.absoluteEnd = startEpoch + track.durationSeconds;
    track.timingReady = true;
  }
  track.cardGear.textContent = track.gear ? `Gear: ${track.gear}` : "Gear: not provided";
  if (!track.timingReady) {
    track.cardCompletion.textContent = track.finished ? "Unavailable" : "DNF";
    track.cardCompletion.title = track.finished
      ? "Playback timing is unavailable."
      : "Did not finish; playback timing is unavailable.";
    track.cardTimes.textContent = "Playback timing unavailable";
    setTrackMetadata(
      track,
      `${track.points.length.toLocaleString()} points · timing unavailable; not played back`,
    );
    return;
  }
  if (!track.completionCalculated) {
    track.cardCompletion.textContent = track.finished ? "Unavailable" : "DNF";
    track.cardCompletion.title = "No audited completion timing is available.";
    track.cardTimes.textContent = "Completion timing unavailable";
    setTrackMetadata(track, `${track.points.length.toLocaleString()} points · awaiting route audit timing`);
    return;
  }
  if (
    track.finished &&
    (!Number.isFinite(track.completionStartTime) ||
      !Number.isFinite(track.completionTime) ||
      !Number.isFinite(track.completionDuration))
  ) {
    track.cardCompletion.textContent = "Unavailable";
    track.cardCompletion.title = "No calculated or self-reported completion time is available.";
    track.cardTimes.textContent = "Completion timing unavailable";
    setTrackMetadata(track, `${track.points.length.toLocaleString()} points · completion timing unavailable`);
    return;
  }
  if (track.timingReady) {
    const completionStartTime = track.completionStartTime;
    const completionTime = track.completionTime;
    const completionDuration = track.completionDuration;
    if (track.finished) {
      track.cardCompletion.textContent = `${track.approximate ? "* " : ""}${formatDuration(completionDuration)}`;
      track.cardCompletion.title = `${track.approximate ? "Estimated " : ""}duration from race start to finish.`;
    }
    track.cardTimes.textContent = !track.finished
      ? `Start: ${formatClock(completionStartTime)} · Last recorded: ${formatClock(track.absoluteEnd)}`
      : `Start: ${formatClock(completionStartTime)} · Finish: ${formatClock(completionTime)}`;
    const timingDetails = [
      track.approximate ? "Estimated timing" : "Recorded GPX timestamps",
      gpsHoldNote(track),
      !track.finished ? `DNF · ${formatDuration(track.dnfDuration)} to last recorded point` : "",
    ].filter(Boolean);
    setTrackMetadata(
      track,
      `${track.points.length.toLocaleString()} points · ${timingDetails.join(" · ")}`,
    );
  } else {
    track.cardCompletion.textContent = track.finished ? "Unavailable" : "DNF";
    track.cardCompletion.title =
      track.finished ? "Completion duration unavailable" : "Did not finish.";
    track.cardTimes.textContent = "Start and finish times unavailable";
    setTrackMetadata(
      track,
      `${track.points.length.toLocaleString()} points · missing timing.start and timing.durationSeconds in the track manifest`,
    );
  }
}

function configureGpsSpikeCorrection(track, enabled) {
  if (!track.sourcePoints) return;
  track.points = track.sourcePoints.map((point) => ({ ...point }));
  track.hasTimestamps = track.sourceHasTimestamps;
  const nominalSampleSeconds =
    track.hasTimestamps || !track.durationSeconds
      ? null
      : track.durationSeconds / (track.points.length - 1);
  track.gpsHolds = enabled ? detectGpsDropouts(track.points, nominalSampleSeconds) : [];
  track.fullLine.setLatLngs(trackCoordinates(track));
  setLayerVisibility(track.fullLine, shouldShowFullTrack(track));
  track.lastIndex = -1;
  if (track.card) setTrackTimes(track);
}

function pointTime(track, index, activeMode) {
  return activeMode === "absolute"
    ? track.points[index].timestamp
    : track.points[index].elapsed - track.syncElapsed;
}

function canPlaybackTrack(track) {
  return (
    track.timingReady &&
    !track.error &&
    (mode === "absolute" || Number.isFinite(track.syncElapsed))
  );
}

function shouldShowFullTrack(track) {
  return (
    track.visible &&
    (
      !track.timingReady ||
      (mode === "relative" && track.relativePlaybackUnavailable) ||
      ui.showFullTrack.checked
    )
  );
}

function getTimelineBounds() {
  const readyTracks = tracks.filter(
    (track) => track.visible && canPlaybackTrack(track),
  );
  if (readyTracks.length === 0) return null;
  if (mode === "relative") {
    const start = Math.min(
      ...readyTracks.map((track) => track.points[0].elapsed - track.syncElapsed),
    );
    const end = Math.max(
      ...readyTracks.map(
        (track) => track.points[track.points.length - 1].elapsed - track.syncElapsed,
      ),
    );
    return { start, end };
  }
  return {
    start: Math.min(...readyTracks.map((track) => track.absoluteStart)),
    end: Math.max(...readyTracks.map((track) => track.absoluteEnd)),
  };
}

function rebuildTrackPolyline(track, index, position) {
  const coordinates = track.points.slice(0, index + 1).map((point) => [point.lat, point.lon]);
  if (position && (coordinates.length === 0 || coordinates[coordinates.length - 1][0] !== position.lat || coordinates[coordinates.length - 1][1] !== position.lon)) {
    coordinates.push([position.lat, position.lon]);
  }
  track.progressLine.setLatLngs(coordinates);
}

function setMarkerVisible(track, visible) {
  track.marker.setOpacity(visible ? 1 : 0);
}

function setLayerVisibility(layer, visible) {
  const isVisible = map.hasLayer(layer);
  if (visible && !isVisible) layer.addTo(map);
  else if (!visible && isVisible) map.removeLayer(layer);
}

function syncTrackVisibility(track) {
  setLayerVisibility(track.marker, track.visible);
  setLayerVisibility(track.progressLine, track.visible);
  setLayerVisibility(track.fullLine, shouldShowFullTrack(track));
  if (track.visible) updateMap(true);
}

function setTrackNamePinned(track, pinned) {
  track.marker.unbindTooltip();
  track.marker.bindTooltip(track.name, {
    className: "participant-name-tooltip",
    direction: "top",
    offset: [0, -8],
    opacity: 0.95,
    permanent: pinned && !track.error && track.points?.length > 0,
  });
}

function findPosition(track, time) {
  const firstTime = pointTime(track, 0, mode);
  const lastTime = pointTime(track, track.points.length - 1, mode);
  if (time < firstTime) {
    return { index: 0, position: track.points[0], started: false };
  }
  if (time >= lastTime) {
    const last = track.points.length - 1;
    return { index: last, position: track.points[last], started: true };
  }

  let low = 0;
  let high = track.points.length - 1;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (pointTime(track, middle, mode) <= time) low = middle;
    else high = middle;
  }

  const first = track.points[low];
  const second = track.points[high];
  const firstTimeAt = pointTime(track, low, mode);
  const secondTimeAt = pointTime(track, high, mode);
  const fraction = secondTimeAt > firstTimeAt ? (time - firstTimeAt) / (secondTimeAt - firstTimeAt) : 0;
  return {
    index: low,
    started: true,
    position: {
      lat: first.lat + (second.lat - first.lat) * fraction,
      lon: first.lon + (second.lon - first.lon) * fraction,
    },
  };
}

function createLeaderboardRow(track) {
  const row = document.createElement("li");
  row.className = "leaderboard-row";
  row.dataset.participant = track.name;
  const place = document.createElement("span");
  place.className = "leaderboard-place";
  const name = document.createElement("span");
  name.className = "leaderboard-name";
  name.textContent = track.name;
  const completion = document.createElement("span");
  completion.className = "leaderboard-time";
  const color = document.createElement("span");
  color.className = "participant-color-dot leaderboard-color";
  color.setAttribute("aria-hidden", "true");
  color.style.background = participantDotBackground(track);
  color.style.borderColor = participantDotBorderColor(track);
  row.append(place, name, completion, color);
  return row;
}

function animateLeaderboardRows(rows, previousPositions) {
  if (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
  ) {
    return;
  }

  for (const row of rows) {
    const previousTop = previousPositions.get(row);
    if (previousTop === undefined || typeof row.animate !== "function") continue;
    const offset = previousTop - row.getBoundingClientRect().top;
    if (Math.abs(offset) < 1) continue;
    row.animate(
      [{ transform: `translateY(${offset}px)` }, { transform: "translateY(0)" }],
      { duration: 220, easing: "ease-out" },
    );
  }
}

function setLeaderboardCollapsed(collapsed) {
  ui.leaderboardContent.hidden = collapsed;
  ui.leaderboardCollapse.setAttribute("aria-expanded", String(!collapsed));
  ui.leaderboardCollapse.setAttribute(
    "aria-label",
    `${collapsed ? "Expand" : "Collapse"} leaderboard`,
  );
  ui.leaderboardCollapse.textContent = collapsed ? "+" : "-";
}

function updateLeaderboard(positionStates) {
  const entries = positionStates
    .map(({ track, state }) => {
      const finishTime =
        mode === "relative"
          ? track.completionTime - track.absoluteStart - track.syncElapsed
          : track.completionTime;
      const trackEndTime = pointTime(track, track.points.length - 1, mode);
      const raceStartTime = mode === "relative" ? 0 : track.completionStartTime;
      return {
        track,
        progress:
          currentTime < raceStartTime
            ? 0
            : getTwoCenterProgress(state.position, triangulationContext),
        finished: track.finished && currentTime >= finishTime,
        didNotFinish: !track.finished && currentTime >= trackEndTime,
      };
    });

  const compareFinishers = (first, second) =>
    first.track.completionDuration - second.track.completionDuration ||
    first.track.order - second.track.order;
  const compareDnfs = (first, second) =>
    second.track.dnfDuration - first.track.dnfDuration ||
    first.track.order - second.track.order;
  const compareResult = (first, second) => {
    if (first.didNotFinish !== second.didNotFinish) return first.didNotFinish ? 1 : -1;
    return first.didNotFinish ? compareDnfs(first, second) : compareFinishers(first, second);
  };
  const compareProgress = (first, second) => {
    if (first.didNotFinish !== second.didNotFinish) return first.didNotFinish ? 1 : -1;
    if (first.didNotFinish) return compareDnfs(first, second);
    if (first.finished !== second.finished) return first.finished ? -1 : 1;
    if (first.finished) return compareFinishers(first, second);
    return second.progress - first.progress || first.track.order - second.track.order;
  };
  const ranking = [...entries].sort(
    mode === "absolute"
      ? compareResult
      : compareProgress,
  );

  const wasHidden = ui.leaderboard.hidden;
  ui.leaderboard.hidden = false;
  const signature = JSON.stringify(
    ranking.map(({ track, finished, didNotFinish }) => [track.name, finished, didNotFinish]),
  );
  if (signature === lastLeaderboardSignature) return;
  lastLeaderboardSignature = signature;

  const existingRows = new Map(
    Array.from(ui.leaderboardList.children, (row) => [row.dataset.participant, row]),
  );
  const previousPositions = new Map();
  if (!wasHidden && !ui.leaderboardContent.hidden) {
    for (const row of existingRows.values()) {
      previousPositions.set(row, row.getBoundingClientRect().top);
    }
  }
  for (const row of existingRows.values()) {
    for (const animation of row.getAnimations?.() ?? []) animation.cancel();
  }

  const rows = ranking.map(({ track, finished, didNotFinish }, index) => {
    const row = existingRows.get(track.name) ?? createLeaderboardRow(track);
    const place = row.querySelector(".leaderboard-place");
    place.textContent = String(index + 1);
    place.setAttribute(
      "aria-label",
      `${mode === "absolute" ? "Completion result" : "Two-center angle"} rank ${index + 1}`,
    );
    const completion = row.querySelector(".leaderboard-time");
    completion.textContent = didNotFinish
      ? "DNF"
      : finished
      ? `${track.approximate ? "* " : ""}${formatDuration(track.completionDuration)}`
      : "";
    completion.title = didNotFinish
      ? `Did not finish; ordered by ${formatDuration(track.dnfDuration)} from race start to last recorded point.`
      : finished
      ? `${track.approximate ? "Estimated " : ""}completion time reached.`
      : "";
    return row;
  });
  ui.leaderboardList.replaceChildren(...rows);
  ui.leaderboardEmpty.hidden = ranking.length > 0;
  ui.leaderboardEmpty.textContent = tracks.some(
    (track) => track.visible && !track.completionCalculated,
  )
    ? "Unverified routes are excluded from the leaderboard."
    : "No visible participants.";
  animateLeaderboardRows(rows, previousPositions);
}

function updateMap(force = false) {
  const positionStates = [];
  for (const track of tracks) {
    if (!track.visible || (track.error && !track.relativePlaybackUnavailable)) {
      setMarkerVisible(track, false);
      track.progressLine.setLatLngs([]);
      continue;
    }
    if (!canPlaybackTrack(track)) {
      if (!track.relativePlaybackUnavailable) {
        setMarkerVisible(track, false);
        track.progressLine.setLatLngs([]);
        continue;
      }
      track.progressLine.setLatLngs([]);
      setLayerVisibility(track.fullLine, true);
      const lastPoint = track.points[track.points.length - 1];
      if (lastPoint) {
        track.marker.setLatLng([lastPoint.lat, lastPoint.lon]);
        setMarkerVisible(track, true);
      } else {
        setMarkerVisible(track, false);
      }
      continue;
    }
    if (track.relativePlaybackUnavailable && mode === "relative") {
      setLayerVisibility(track.fullLine, true);
    }
    const state = findPosition(track, currentTime);
    if (!state) {
      setMarkerVisible(track, false);
      track.progressLine.setLatLngs([]);
      continue;
    }
    if (track.completionCalculated) positionStates.push({ track, state });
    track.marker.setLatLng([state.position.lat, state.position.lon]);
    setMarkerVisible(track, true);
    if (!state.started) {
      track.progressLine.setLatLngs([]);
      track.lastIndex = -1;
      continue;
    }
    if (force || state.index !== track.lastIndex) {
      rebuildTrackPolyline(track, state.index, state.position);
      track.lastIndex = state.index;
    }
  }
  updateLeaderboard(positionStates);
}

function updateClock(force = false) {
  const second = Math.floor(currentTime);
  if (!force && second === lastClockSecond && mode === lastClockMode) return;
  lastClockSecond = second;
  lastClockMode = mode;
  const playbackTime =
    mode === "absolute" ? formatClock(currentTime) : formatRelativeTime(currentTime);
  ui.elapsed.textContent = playbackTime;
  ui.clock.textContent = playbackTime;
  ui.seek.value = String(Math.round(currentTime - rangeStart));
}

function refreshTimeline(resetPosition = false) {
  const visibleTracks = tracks.filter((track) => track.visible);
  const hasStaticTracks = visibleTracks.some(
    (track) => track.relativePlaybackUnavailable && !canPlaybackTrack(track),
  );
  const hasAbsoluteUnsyncedTracks =
    mode === "absolute" &&
    visibleTracks.some((track) => track.relativePlaybackUnavailable && canPlaybackTrack(track));
  const bounds = getTimelineBounds();
  if (!bounds || !Number.isFinite(bounds.end) || bounds.end <= bounds.start) {
    pause();
    ui.syncPositionMarker.hidden = true;
    ui.play.disabled = true;
    ui.reset.disabled = true;
    ui.seek.disabled = true;
    ui.seek.max = "0";
    ui.clock.textContent = "--:--:--";
    ui.elapsed.textContent = "00:00:00";
    ui.status.textContent =
      visibleTracks.length === 0
        ? "Select at least one participant to enable playback."
        : visibleTracks.some((track) => track.error)
          ? "One or more selected tracks could not be loaded. See participant details."
          : hasStaticTracks
            ? "Routes without usable timing or a relative start are shown as full tracks with racer markers at their ends; they are not played back."
            : "Add timing.start and timing.durationSeconds for untimed tracks in the track manifest to enable playback.";
    updateMap(true);
    return;
  }

  rangeStart = bounds.start;
  rangeEnd = bounds.end;
  ui.seek.max = String(Math.ceil(rangeEnd - rangeStart));
  ui.syncPositionMarker.hidden = mode !== "relative";
  if (mode === "relative") {
    ui.syncPositionMarker.style.left = `${(-rangeStart / Number(ui.seek.max)) * 100}%`;
  }
  ui.seek.disabled = false;
  ui.play.disabled = false;
  ui.reset.disabled = false;
  if (resetPosition || currentTime < rangeStart || currentTime > rangeEnd) {
    currentTime = mode === "relative" ? 0 : rangeStart;
  }
  const statusMessages = [];
  if (visibleTracks.some((track) => track.error)) {
    statusMessages.push("One or more tracks could not be loaded. See participant details.");
  }
  if (hasAbsoluteUnsyncedTracks) {
    statusMessages.push(
      "Routes without a relative start are playing in Absolute mode for inspection; they are excluded from leaderboard and completion results.",
    );
  }
  if (hasStaticTracks) {
    statusMessages.push(
      "Routes without usable timing or a relative start remain static with racer markers at their ends.",
    );
  }
  if (!hasAbsoluteUnsyncedTracks && !hasStaticTracks && visibleTracks.some((track) => !track.timingReady)) {
    statusMessages.push(
      "All routes are shown. Add timing.start and timing.durationSeconds in the track manifest to include untimed tracks in playback.",
    );
  }
  if (visibleTracks.some((track) => (track.routeAudit?.errors?.length ?? 0) > 0)) {
    statusMessages.push("Route audit issues are shown in participant details and do not block timed playback.");
  }
  ui.status.textContent = statusMessages.join(" ");
  updateClock(true);
  updateMap(true);
}

function pause() {
  playing = false;
  if (frameId) cancelAnimationFrame(frameId);
  frameId = 0;
  lastFrameAt = null;
  ui.play.textContent = "Play";
}

function animate(now) {
  if (!playing) return;
  const deltaSeconds = lastFrameAt === null ? 0 : (now - lastFrameAt) / 1000;
  lastFrameAt = now;
  currentTime = Math.min(rangeEnd, currentTime + deltaSeconds * Number(ui.speed.value));
  updateClock();
  updateMap();
  if (currentTime >= rangeEnd) {
    pause();
    return;
  }
  frameId = requestAnimationFrame(animate);
}

function startPause() {
  if (playing) {
    pause();
    return;
  }
  if (currentTime >= rangeEnd) currentTime = rangeStart;
  playing = true;
  lastFrameAt = null;
  ui.play.textContent = "Pause";
  frameId = requestAnimationFrame(animate);
}

function setSpeedLabel() {
  const speed = Number(ui.speed.value);
  ui.speedValue.textContent = speed === 1 ? "1× · real time" : `${speed}×`;
}

function setDefaultPlaybackSpeed() {
  const durations = tracks
    .filter(
      (track) =>
        track.timingReady &&
        !track.error &&
        track.completionCalculated &&
        track.finished &&
        Number.isFinite(track.completionDuration),
    )
    .map((track) => track.completionDuration)
    .sort((first, second) => first - second);
  if (durations.length === 0) return;

  const middle = Math.floor(durations.length / 2);
  const medianDuration =
    durations.length % 2 === 0 ? (durations[middle - 1] + durations[middle]) / 2 : durations[middle];
  const step = Number(ui.speed.step);
  const minimum = Number(ui.speed.min);
  const defaultSpeed = Math.max(minimum, Math.round((medianDuration / 60) / step) * step);
  const maxSpeed = Math.max(500, Math.ceil((defaultSpeed * 1.5) / step) * step);

  ui.speed.max = String(maxSpeed);
  ui.speed.value = String(defaultSpeed);
  ui.speedMax.textContent = `${maxSpeed}×`;
  setSpeedLabel();
}

function trackCoordinates(track) {
  return track.points.map((point) => [point.lat, point.lon]);
}

async function loadTrack(definition) {
  const track = {
    ...definition,
    durationSeconds: definition.timing?.durationSeconds ?? null,
    order: tracks.length,
    hasTimestamps: true,
    timingReady: false,
    visible: true,
    error: null,
    lastIndex: -1,
    gpsHolds: [],
    sourcePoints: null,
    sourceHasTimestamps: false,
  };
  tracks.push(track);
  track.fullLine = L.polyline([], {
    color: track.color,
    opacity: 0.28,
    weight: 1.0,
    renderer: L.canvas(),
  });
  track.progressLine = L.polyline([], {
    color: track.color,
    opacity: 0.95,
    weight: 1.5,
    renderer: L.canvas(),
  }).addTo(map);
  track.marker = L.marker([0, 0], {
    pane: "markerPane",
    icon: participantMarkerIcon(track),
    opacity: 0,
    keyboard: false,
  }).addTo(map);
  try {
    const response = await fetch(USE_GPX ? new URL(definition.file, trackManifestUrl) : compactTrackUrl(definition.file));
    if (!response.ok) {
      const source = USE_GPX ? "GPX" : "track data";
      throw new Error(`Could not load ${source} (${response.status} ${response.statusText}).`);
    }
    const body = await response.text();
    const parseLabel = `parse:${definition.name}`;
    perfMark(`${parseLabel}:start`);
    let parsed;
    try {
      parsed = USE_GPX ? parseGpx(body) : decodeCompactTrack(JSON.parse(body));
    } finally {
      perfMark(`${parseLabel}:end`);
      perfMeasure(parseLabel, `${parseLabel}:start`, `${parseLabel}:end`);
    }
    track.name = definition.name;
    track.sourcePoints = parsed.points;
    track.sourceHasTimestamps = parsed.hasTimestamps;
    configureGpsSpikeCorrection(track, ui.gpsSpikeCorrection.checked);
  } catch (error) {
    track.error = error instanceof Error ? error.message : "Could not load this GPX file.";
    track.points = [];
  }
  setTrackNamePinned(track, ui.pinNames.checked);
  track.card = trackCard(track);
  if (!track.error) setTrackTimes(track);
  track.relativePlaybackUnavailable = !track.timingReady;
  if (track.error) setTrackError(track, track.error);
  else if (track.relativePlaybackUnavailable) setTrackTimes(track);
  setLayerVisibility(track.fullLine, shouldShowFullTrack(track));
  perfMark("first-track");
}

function sortParticipantList() {
  const sortedTracks = [...tracks].sort((first, second) => {
    if (first.relativePlaybackUnavailable !== second.relativePlaybackUnavailable) {
      return first.relativePlaybackUnavailable ? 1 : -1;
    }
    if (first.completionCalculated !== second.completionCalculated) {
      return first.completionCalculated ? -1 : 1;
    }
    if (first.timingReady !== second.timingReady) return first.timingReady ? -1 : 1;
    if (first.timingReady && !first.relativePlaybackUnavailable) {
      if (first.finished !== second.finished) return first.finished ? -1 : 1;
      const durationDifference = first.finished
        ? first.completionDuration - second.completionDuration
        : second.dnfDuration - first.dnfDuration;
      if (durationDifference !== 0) return durationDifference;
    }
    return first.order - second.order;
  });
  ui.trackList.replaceChildren(...sortedTracks.map((track) => track.card));
}

function updateDisciplineFilterButtons() {
  for (const button of ui.disciplineFilters.querySelectorAll("[data-discipline]")) {
    const discipline = button.dataset.discipline;
    const disciplineTracks = tracks.filter((track) => track.discipline === discipline);
    const allVisible =
      disciplineTracks.length > 0 && disciplineTracks.every((track) => track.visible);
    button.disabled = disciplineTracks.length === 0;
    button.setAttribute("aria-pressed", String(allVisible));
    button.title = allVisible
      ? `Hide all ${discipline} participants`
      : `Show all ${discipline} participants`;
  }
}

function toggleDisciplineVisibility(discipline) {
  const disciplineTracks = tracks.filter((track) => track.discipline === discipline);
  if (disciplineTracks.length === 0) return;

  const visible = !disciplineTracks.every((track) => track.visible);
  for (const track of disciplineTracks) {
    track.visible = visible;
    track.card.querySelector(".track-visibility").checked = visible;
    syncTrackVisibility(track);
  }
  updateDisciplineFilterButtons();
  fitVisibleTracks();
  refreshTimeline();
  updateShareUrl();
}

function fitVisibleTracks() {
  const visiblePoints = tracks
    .filter((track) => track.visible && !track.error)
    .flatMap((track) => track.points || []);
  if (visiblePoints.length === 0) return;
  const bounds = L.latLngBounds(visiblePoints.map((point) => [point.lat, point.lon]));
  if (bounds.isValid()) map.fitBounds(bounds.pad(0.08), { maxZoom: 15 });
}

ui.play.addEventListener("click", startPause);
ui.drawSyncLine.addEventListener("click", toggleSyncLineDrawing);
ui.disciplineFilters.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-discipline]");
  const discipline = button?.dataset.discipline;
  if (DISCIPLINES.includes(discipline)) toggleDisciplineVisibility(discipline);
});
ui.resetSyncLine.addEventListener("click", () => {
  if (!defaultSyncLine || isDefaultSyncLine(syncLine)) return;
  setSyncLine(copySyncLine(defaultSyncLine), true);
});
ui.toggleTrackDetails.addEventListener("click", () => {
  const expanded = ui.toggleTrackDetails.getAttribute("aria-expanded") !== "true";
  setTrackDetailsExpanded(expanded);
});
ui.advancedSettings.addEventListener("toggle", updateSyncLineVisibility);
map.on("click", handleSyncLineMapClick);
map.on("mousemove", handleSyncLineMapMove);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") cancelSyncLineDrawing();
});
ui.showFullTrack.addEventListener("change", () => {
  for (const track of tracks) {
    setLayerVisibility(track.fullLine, shouldShowFullTrack(track));
  }
});
ui.pinNames.addEventListener("change", () => {
  for (const track of tracks) setTrackNamePinned(track, ui.pinNames.checked);
});
ui.leaderboardCollapse.addEventListener("click", () => {
  setLeaderboardCollapsed(ui.leaderboardCollapse.getAttribute("aria-expanded") === "true");
});
ui.gpsSpikeCorrection.addEventListener("change", () => {
  pause();
  for (const track of tracks) {
    configureGpsSpikeCorrection(track, ui.gpsSpikeCorrection.checked);
    setTrackSyncPoint(track, syncLine);
  }
  refreshTimeline(mode === "relative");
});
ui.reset.addEventListener("click", () => {
  pause();
  currentTime = mode === "relative" ? 0 : rangeStart;
  updateClock(true);
  updateMap(true);
});
ui.seek.addEventListener("input", () => {
  currentTime = rangeStart + Number(ui.seek.value);
  updateClock();
  updateMap(true);
});
ui.speed.addEventListener("input", setSpeedLabel);
ui.mode.addEventListener("change", () => {
  const progress = rangeEnd > rangeStart ? (currentTime - rangeStart) / (rangeEnd - rangeStart) : 0;
  mode = ui.mode.value;
  updateSyncLineControls();
  for (const track of tracks) {
    setLayerVisibility(track.fullLine, shouldShowFullTrack(track));
  }
  const bounds = getTimelineBounds();
  if (bounds) currentTime = bounds.start + progress * (bounds.end - bounds.start);
  refreshTimeline();
  updateShareUrl();
});

setSpeedLabel();
async function initialize() {
  try {
    const catalog = await loadCatalog();
    const viewState = resolveViewSelection(catalog);
    populateViewControls(catalog);
    bindViewControls();
    const manifest = await loadTrackManifest(catalog);
    const shareState = readShareState(manifest);
    if (viewSelection.kind === "racer") {
      mode = DEFAULT_MODE;
      ui.mode.value = DEFAULT_MODE;
      ui.mode.disabled = true;
    } else {
      mode = shareState.mode;
      ui.mode.value = mode;
      ui.mode.disabled = false;
    }
    defaultSyncLine = copySyncLine(manifest.syncLine);
    const definitions = manifest.tracks;
    ui.trackCount.textContent = String(definitions.length);
    perfMark("tracks-start");
    await Promise.all(definitions.map((definition) => loadTrack(definition)));
    perfMark("tracks-ready");
    const coursePoints = tracks
      .filter((track) => !track.error && track.points.length > 0)
      .flatMap((track) => track.points);
    if (coursePoints.length > 0) {
      triangulationContext = createTwoCenterContext(coursePoints, defaultSyncLine);
    }
    for (const track of tracks) calculateTrackCompletion(track, defaultSyncLine);
    ui.toggleTrackDetails.disabled = false;
    if (shareState.participantNames) {
      for (const track of tracks) {
        track.visible = shareState.participantNames.has(track.name);
        track.card.querySelector(".track-visibility").checked = track.visible;
      }
    }
    updateDisciplineFilterButtons();
    syncLineLayer = L.polyline([], {
      color: "#ffffff",
      opacity: 0.95,
      weight: 3,
      dashArray: "8 6",
      renderer: markerRenderer,
    });
    setSyncLine(shareState.syncLine);
    sortParticipantList();
    for (const track of tracks) {
      if (!track.visible) syncTrackVisibility(track);
    }
    updateSyncLineControls();
    setDefaultPlaybackSpeed();
    fitVisibleTracks();
    shareStateReady = true;
    refreshTimeline(true);
    updateShareUrl();
    perfMark("playback-ready");
    reportPerf();
    const warnings = [viewState.warning, shareState.warning].filter(Boolean).join(" ");
    if (warnings) {
      ui.status.textContent = [ui.status.textContent, warnings].filter(Boolean).join(" ");
    }
    ui.gpsSpikeCorrection.disabled = false;
  } catch (error) {
    ui.trackCount.textContent = "0";
    ui.status.textContent = error instanceof Error ? error.message : "Could not load the track manifest.";
  }
}

initialize();
