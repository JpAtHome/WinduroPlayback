const CATALOG_URL = new URL("./generated/catalog.json", document.baseURI);
let trackManifestUrl = null;
let trackBundleUrl = null;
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
const DEG_TO_RAD = Math.PI / 180;
const MAX_MERCATOR_LAT = 85.0511287798;
const GPS_SPIKE_MAX_SPEED_METERS_PER_SECOND = 30;
const GPS_SPIKE_RETURN_DISTANCE_METERS = 100;
const GPS_SPIKE_MIN_EXCURSION_METERS = 500;
const GPS_SPIKE_LOOKAHEAD_POINTS = 60;
const MAX_FRAME_DELTA_SECONDS = 0.25;
const SIMPLIFY_SQ_TOLERANCE = 0.25; // 0.5 CSS px tolerance (sharper than Leaflet's 1.0 px default)
const textDecoder = new TextDecoder("utf-8");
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
let lastLeaderboardState = null;
let leaderboardDirty = false;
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

function lonToMercatorX(lon) {
  return (lon + 180) / 360;
}

function latToMercatorY(lat) {
  const clamped = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat));
  const sin = Math.sin(clamped * DEG_TO_RAD);
  return 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI);
}

function buildTrackGeometry(track) {
  const count = track.pointCount;
  if (count === 0) {
    track.mx = null;
    track.my = null;
    track.bounds = null;
    track.simplifiedCache = null;
    track.simpleCursor = 0;
    return;
  }
  const lat = track.lat;
  const lon = track.lon;
  let mx = track.mx;
  let my = track.my;
  if (!mx || mx.length !== count) {
    mx = new Float64Array(count);
    my = new Float64Array(count);
    track.mx = mx;
    track.my = my;
  }
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minMx = Infinity;
  let maxMx = -Infinity;
  let minMy = Infinity;
  let maxMy = -Infinity;

  for (let i = 0; i < count; i += 1) {
    const la = lat[i];
    const lo = lon[i];
    const x = lonToMercatorX(lo);
    const y = latToMercatorY(la);
    mx[i] = x;
    my[i] = y;
    if (la < minLat) minLat = la;
    if (la > maxLat) maxLat = la;
    if (lo < minLon) minLon = lo;
    if (lo > maxLon) maxLon = lo;
    if (x < minMx) minMx = x;
    if (x > maxMx) maxMx = x;
    if (y < minMy) minMy = y;
    if (y > maxMy) maxMy = y;
  }

  track.bounds = [minLat, maxLat, minLon, maxLon];
  track.minMx = minMx;
  track.maxMx = maxMx;
  track.minMy = minMy;
  track.maxMy = maxMy;
  track.simplifiedCache = null;
  track.simpleCursor = 0;
}

function pointToSegmentDistSq(px, py, ax, ay, bx, by) {
  let dx = bx - ax;
  let dy = by - ay;
  if (dx !== 0 || dy !== 0) {
    const t = ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy);
    if (t > 1) {
      ax = bx;
      ay = by;
    } else if (t > 0) {
      ax += dx * t;
      ay += dy * t;
    }
  }
  dx = px - ax;
  dy = py - ay;
  return dx * dx + dy * dy;
}

function getSimplifiedTrack(track, zoom, worldSize) {
  const existing = track.simplifiedCache;
  if (existing && existing.zoom === zoom) return existing;
  const count = track.pointCount;
  if (count === 0) return null;

  const mx = track.mx;
  const my = track.my;

  // Pass 1: fast radial-distance filter in global pixel space at current zoom.
  const radIdx = new Int32Array(count);
  const radPx = new Float64Array(count);
  const radPy = new Float64Array(count);
  let radLen = 0;
  let prevX = mx[0] * worldSize;
  let prevY = my[0] * worldSize;
  radIdx[radLen] = 0;
  radPx[radLen] = prevX;
  radPy[radLen] = prevY;
  radLen += 1;

  for (let i = 1; i < count - 1; i += 1) {
    const x = mx[i] * worldSize;
    const y = my[i] * worldSize;
    const dx = x - prevX;
    const dy = y - prevY;
    if (dx * dx + dy * dy >= SIMPLIFY_SQ_TOLERANCE) {
      radIdx[radLen] = i;
      radPx[radLen] = x;
      radPy[radLen] = y;
      radLen += 1;
      prevX = x;
      prevY = y;
    }
  }

  if (count > 1) {
    const last = count - 1;
    radIdx[radLen] = last;
    radPx[radLen] = mx[last] * worldSize;
    radPy[radLen] = my[last] * worldSize;
    radLen += 1;
  }

  // Pass 2: iterative Douglas-Peucker on radial-filtered vertices.
  const keep = new Uint8Array(radLen);
  keep[0] = 1;
  keep[radLen - 1] = 1;
  if (radLen > 2) {
    const stack = [0, radLen - 1];
    while (stack.length > 0) {
      const last = stack.pop();
      const first = stack.pop();
      let maxSqDist = SIMPLIFY_SQ_TOLERANCE;
      let maxIndex = -1;
      const ax = radPx[first];
      const ay = radPy[first];
      const bx = radPx[last];
      const by = radPy[last];
      for (let i = first + 1; i < last; i += 1) {
        const sqDist = pointToSegmentDistSq(radPx[i], radPy[i], ax, ay, bx, by);
        if (sqDist > maxSqDist) {
          maxIndex = i;
          maxSqDist = sqDist;
        }
      }
      if (maxIndex !== -1) {
        keep[maxIndex] = 1;
        if (maxIndex - first > 1) stack.push(first, maxIndex);
        if (last - maxIndex > 1) stack.push(maxIndex, last);
      }
    }
  }

  let outLen = 0;
  for (let i = 0; i < radLen; i += 1) {
    if (keep[i]) outLen += 1;
  }
  const px = new Float64Array(outLen);
  const py = new Float64Array(outLen);
  const idx = new Int32Array(outLen);
  let write = 0;
  for (let i = 0; i < radLen; i += 1) {
    if (keep[i]) {
      px[write] = radPx[i];
      py[write] = radPy[i];
      idx[write] = radIdx[i];
      write += 1;
    }
  }

  const cache = { zoom, px, py, idx };
  track.simplifiedCache = cache;
  track.simpleCursor = 0;
  return cache;
}

function findSimplifiedPrefixIndex(track, idxArray, targetPointIndex) {
  const len = idxArray.length;
  if (len === 0) return -1;
  let c = track.simpleCursor;
  if (c >= len) c = len - 1;
  if (c < 0) c = 0;

  // Fast sequential forward scan (common during playback).
  if (idxArray[c] <= targetPointIndex) {
    while (c + 1 < len && idxArray[c + 1] <= targetPointIndex) {
      c += 1;
      if (c - track.simpleCursor > 8) break;
    }
    if (c + 1 >= len || idxArray[c + 1] > targetPointIndex) {
      track.simpleCursor = c;
      return c;
    }
  }

  // Binary search fallback (common during scrubbing/reset).
  let low = 0;
  let high = len - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (idxArray[mid] <= targetPointIndex) low = mid;
    else high = mid - 1;
  }
  track.simpleCursor = low;
  return low;
}

const TrackCanvasLayer = L.Renderer.extend({
  initialize(drawFn, options) {
    L.Renderer.prototype.initialize.call(this, options);
    this._drawFn = drawFn;
    this._originX = 0;
    this._originY = 0;
    this._worldSize = 256;
    this._cssWidth = 0;
    this._cssHeight = 0;
    this._dpr = 1;
  },

  _initContainer() {
    const canvas = document.createElement("canvas");
    canvas.style.pointerEvents = "none";
    this._container = canvas;
    this._ctx = canvas.getContext("2d");
  },

  _destroyContainer() {
    L.DomUtil.remove(this._container);
    delete this._ctx;
    delete this._container;
  },

  _update() {
    if (this._map._animatingZoom && this._bounds) return;
    L.Renderer.prototype._update.call(this);
    const b = this._bounds;
    const size = b.getSize();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    L.DomUtil.setPosition(this._container, b.min);
    const pixelWidth = Math.max(1, Math.round(size.x * dpr));
    const pixelHeight = Math.max(1, Math.round(size.y * dpr));
    if (this._container.width !== pixelWidth || this._container.height !== pixelHeight) {
      this._container.width = pixelWidth;
      this._container.height = pixelHeight;
      this._container.style.width = `${size.x}px`;
      this._container.style.height = `${size.y}px`;
    }
    this._cssWidth = size.x;
    this._cssHeight = size.y;
    this._dpr = dpr;
    const pixelOrigin = this._map.getPixelOrigin();
    this._originX = pixelOrigin.x + b.min.x;
    this._originY = pixelOrigin.y + b.min.y;
    this._worldSize = 256 * Math.pow(2, this._zoom);
    this.redraw();
  },

  _onZoomEnd() {
    this._update();
  },

  redraw() {
    if (!this._ctx || !this._map) return;
    const ctx = this._ctx;
    ctx.setTransform(this._dpr, 0, 0, this._dpr, 0, 0);
    ctx.clearRect(0, 0, this._cssWidth, this._cssHeight);
    this._drawFn(
      ctx,
      this._originX,
      this._originY,
      this._worldSize,
      this._zoom,
      this._cssWidth,
      this._cssHeight,
    );
  },
});

function drawFullTracks(ctx, originX, originY, worldSize, zoom, width, height) {
  ctx.globalAlpha = 0.28;
  ctx.lineWidth = 1.0;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const minX = originX - 4;
  const maxX = originX + width + 4;
  const minY = originY - 4;
  const maxY = originY + height + 4;

  for (let t = 0; t < tracks.length; t += 1) {
    const track = tracks[t];
    if (!shouldShowFullTrack(track) || track.pointCount === 0) continue;
    if (
      track.maxMx * worldSize < minX ||
      track.minMx * worldSize > maxX ||
      track.maxMy * worldSize < minY ||
      track.minMy * worldSize > maxY
    ) {
      continue;
    }
    const cache = getSimplifiedTrack(track, zoom, worldSize);
    if (!cache || cache.px.length < 2) continue;

    const px = cache.px;
    const py = cache.py;
    ctx.strokeStyle = track.color;
    ctx.beginPath();
    ctx.moveTo(px[0] - originX, py[0] - originY);
    for (let i = 1; i < px.length; i += 1) {
      ctx.lineTo(px[i] - originX, py[i] - originY);
    }
    ctx.stroke();
  }
}

function drawProgressTracks(ctx, originX, originY, worldSize, zoom, width, height) {
  ctx.globalAlpha = 0.95;
  ctx.lineWidth = 1.5;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const minX = originX - 4;
  const maxX = originX + width + 4;
  const minY = originY - 4;
  const maxY = originY + height + 4;

  for (let t = 0; t < tracks.length; t += 1) {
    const track = tracks[t];
    const render = track.renderState;
    if (!track.visible || !render || !render.started || track.pointCount === 0) continue;
    if (
      track.maxMx * worldSize < minX ||
      track.minMx * worldSize > maxX ||
      track.maxMy * worldSize < minY ||
      track.minMy * worldSize > maxY
    ) {
      continue;
    }
    const cache = getSimplifiedTrack(track, zoom, worldSize);
    if (!cache || cache.px.length === 0) continue;

    const k = findSimplifiedPrefixIndex(track, cache.idx, render.index);
    const px = cache.px;
    const py = cache.py;
    const tipX = render.tipMx * worldSize - originX;
    const tipY = render.tipMy * worldSize - originY;

    ctx.strokeStyle = track.color;
    ctx.beginPath();
    ctx.moveTo(px[0] - originX, py[0] - originY);
    for (let i = 1; i <= k; i += 1) {
      ctx.lineTo(px[i] - originX, py[i] - originY);
    }
    if (k < 0 || Math.abs(px[k] - originX - tipX) > 0.05 || Math.abs(py[k] - originY - tipY) > 0.05) {
      ctx.lineTo(tipX, tipY);
    }
    ctx.stroke();
  }
}

const fullTrackLayer = new TrackCanvasLayer(drawFullTracks, { padding: 0.1 }).addTo(map);
const progressTrackLayer = new TrackCanvasLayer(drawProgressTracks, { padding: 0.1 }).addTo(map);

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

function distanceMetersCoords(lat1, lon1, lat2, lon2) {
  const latitudeDelta = (lat2 - lat1) * DEG_TO_RAD;
  const longitudeDelta = (lon2 - lon1) * DEG_TO_RAD;
  const rLat1 = lat1 * DEG_TO_RAD;
  const rLat2 = lat2 * DEG_TO_RAD;
  const sinLat = Math.sin(latitudeDelta / 2);
  const sinLon = Math.sin(longitudeDelta / 2);
  const a = sinLat * sinLat + Math.cos(rLat1) * Math.cos(rLat2) * sinLon * sinLon;
  return 2 * EARTH_RADIUS_METERS * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function distanceMeters(first, second) {
  return distanceMetersCoords(first.lat, first.lon, second.lat, second.lon);
}

function detectGpsDropouts(rawLat, rawLon, rawTime, nominalSampleSeconds) {
  const count = rawLat.length;
  const holds = [];
  let lat = rawLat;
  let lon = rawLon;
  let cloned = false;

  for (let index = 1; index < count - 1; index += 1) {
    const intervalSeconds = rawTime !== null ? rawTime[index] - rawTime[index - 1] : nominalSampleSeconds;
    if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) continue;
    if (
      distanceMetersCoords(lat[index - 1], lon[index - 1], lat[index], lon[index]) / intervalSeconds <=
      GPS_SPIKE_MAX_SPEED_METERS_PER_SECOND
    ) {
      continue;
    }

    const startIndex = index - 1;
    const anchorLat = lat[startIndex];
    const anchorLon = lon[startIndex];
    let maximumDeviation = 0;
    let endIndex = -1;
    const lookaheadEnd = Math.min(count - 1, index + GPS_SPIKE_LOOKAHEAD_POINTS);
    for (let candidate = index; candidate <= lookaheadEnd; candidate += 1) {
      const deviation = distanceMetersCoords(anchorLat, anchorLon, lat[candidate], lon[candidate]);
      if (deviation > maximumDeviation) maximumDeviation = deviation;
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

    if (!cloned) {
      lat = new Float64Array(rawLat);
      lon = new Float64Array(rawLon);
      cloned = true;
    }
    for (let corrected = startIndex + 1; corrected < endIndex; corrected += 1) {
      lat[corrected] = anchorLat;
      lon[corrected] = anchorLon;
    }
    const durationSeconds =
      rawTime !== null ? rawTime[endIndex] - rawTime[startIndex] : (endIndex - startIndex) * nominalSampleSeconds;
    if (Number.isFinite(durationSeconds) && durationSeconds > 0) {
      holds.push({ startIndex, endIndex, durationSeconds });
    }
    index = endIndex;
  }

  return { lat, lon, holds };
}

function readSignedVarint(bytes, cursor) {
  const first = bytes[cursor.offset++];
  if (first < 0x80) {
    return (first & 1) === 0 ? first >> 1 : -((first + 1) >> 1);
  }
  let unsigned = first & 0x7f;
  let multiplier = 128;
  while (true) {
    const byte = bytes[cursor.offset++];
    if (byte < 0x80) {
      unsigned += byte * multiplier;
      return unsigned % 2 === 0 ? unsigned / 2 : -((unsigned + 1) / 2);
    }
    unsigned += (byte & 0x7f) * multiplier;
    multiplier *= 128;
  }
}

async function decodeTrackBundle(arrayBuffer) {
  if (typeof DecompressionStream !== "function") return null;
  const decompressedStream = new Blob([arrayBuffer]).stream().pipeThrough(new DecompressionStream("gzip"));
  const rawBuffer = await new Response(decompressedStream).arrayBuffer();
  const bytes = new Uint8Array(rawBuffer);
  const view = new DataView(rawBuffer);

  if (
    bytes.length < 7 ||
    bytes[0] !== 0x57 || // W
    bytes[1] !== 0x54 || // T
    bytes[2] !== 0x52 || // R
    bytes[3] !== 0x42 || // B
    bytes[4] !== 1
  ) {
    return null;
  }

  const trackCount = view.getUint16(5, true);
  const cursor = { offset: 7 };
  const bundle = new Map();

  for (let t = 0; t < trackCount; t += 1) {
    const keyLen = view.getUint16(cursor.offset, true);
    cursor.offset += 2;
    const fileKey = textDecoder.decode(bytes.subarray(cursor.offset, cursor.offset + keyLen));
    cursor.offset += keyLen;

    const flags = bytes[cursor.offset++];
    const hasTimestamps = (flags & 1) !== 0;
    const pointCount = view.getUint32(cursor.offset, true);
    cursor.offset += 4;

    const lat = new Float64Array(pointCount);
    const lon = new Float64Array(pointCount);
    let time = null;

    if (pointCount > 0) {
      let curLat = view.getInt32(cursor.offset, true);
      let curLon = view.getInt32(cursor.offset + 4, true);
      cursor.offset += 8;
      lat[0] = curLat * 1e-7;
      lon[0] = curLon * 1e-7;
      for (let i = 1; i < pointCount; i += 1) {
        curLat += readSignedVarint(bytes, cursor);
        curLon += readSignedVarint(bytes, cursor);
        lat[i] = curLat * 1e-7;
        lon[i] = curLon * 1e-7;
      }

      if (hasTimestamps) {
        time = new Float64Array(pointCount);
        let curTsMs = view.getFloat64(cursor.offset, true);
        cursor.offset += 8;
        time[0] = curTsMs * 1e-3;
        for (let i = 1; i < pointCount; i += 1) {
          curTsMs += readSignedVarint(bytes, cursor);
          time[i] = curTsMs * 1e-3;
        }
      }
    }

    bundle.set(fileKey, { lat, lon, time, hasTimestamps, pointCount });
  }

  return bundle;
}

async function fetchTrackBundle() {
  if (!trackBundleUrl || typeof DecompressionStream !== "function") return null;
  try {
    const response = await fetch(trackBundleUrl);
    if (!response.ok) return null;
    return await decodeTrackBundle(await response.arrayBuffer());
  } catch {
    return null;
  }
}

function parseGpx(xmlText) {
  const documentXml = new DOMParser().parseFromString(xmlText, "application/xml");
  if (documentXml.querySelector("parsererror")) {
    throw new Error("The file is not valid XML.");
  }

  const pointElements = documentXml.getElementsByTagNameNS("*", "trkpt");
  const count = pointElements.length;
  if (count < 2) {
    throw new Error("The GPX file must contain at least two track points.");
  }

  const lat = new Float64Array(count);
  const lon = new Float64Array(count);
  const time = new Float64Array(count);
  let timestampCount = 0;

  for (let i = 0; i < count; i += 1) {
    const element = pointElements[i];
    const la = Number(element.getAttribute("lat"));
    const lo = Number(element.getAttribute("lon"));
    if (!Number.isFinite(la) || la < -90 || la > 90 || !Number.isFinite(lo) || lo < -180 || lo > 180) {
      throw new Error("The GPX file contains an invalid latitude or longitude.");
    }
    lat[i] = la;
    lon[i] = lo;

    let timeElement = null;
    for (let child = element.firstElementChild; child; child = child.nextElementSibling) {
      if (child.localName === "time") {
        timeElement = child;
        break;
      }
    }
    if (timeElement) {
      const ts = Date.parse(timeElement.textContent) / 1000;
      if (!Number.isFinite(ts)) {
        throw new Error("The GPX file contains an invalid timestamp.");
      }
      time[i] = ts;
      timestampCount += 1;
    } else {
      time[i] = NaN;
    }
  }

  if (timestampCount > 0 && timestampCount !== count) {
    throw new Error("Only some track points have timestamps. Export a complete timed GPX or use a file with no timestamps.");
  }

  const hasTimestamps = timestampCount === count;
  if (hasTimestamps) {
    for (let index = 1; index < count; index += 1) {
      if (time[index] < time[index - 1]) {
        throw new Error("Track timestamps must be in chronological order.");
      }
    }
    if (time[count - 1] <= time[0]) {
      throw new Error("Track timestamps must span a positive duration.");
    }
  }

  return { lat, lon, time: hasTimestamps ? time : null, hasTimestamps, pointCount: count };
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

  urlSpecifiesView =
    (kind === "racer" && params.has("racer") && validRacer) ||
    (kind === "date" && params.has("date") && validDate);
  viewSelection = { kind, id };
  trackManifestUrl =
    kind === "racer"
      ? new URL(`./generated/by-racer/${id}/tracks.json`, document.baseURI)
      : new URL(`./by-date/${id}/tracks.json`, document.baseURI);
  trackBundleUrl =
    kind === "racer"
      ? new URL(`./generated/by-racer/${id}/tracks.wtrb`, document.baseURI)
      : new URL(`./generated/by-date/${id}/tracks.wtrb`, document.baseURI);

  return { warning: warnings.join(" ") };
}

function populateViewControls(catalog) {
  ui.eventDate.replaceChildren();
  const blankEventOption = document.createElement("option");
  blankEventOption.value = "";
  blankEventOption.textContent = "--";
  if (viewSelection.kind === "date") {
    blankEventOption.disabled = true;
    blankEventOption.hidden = true;
  }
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
  if (current.has("sync")) url.searchParams.set("sync", current.get("sync"));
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
    if (!selectedDate) {
      if (viewSelection.kind === "date") ui.eventDate.value = viewSelection.id;
      return;
    }
    if (viewSelection.kind === "date" && selectedDate === viewSelection.id) return;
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

function createTwoCenterContext(trackList, line) {
  let latitudeTotal = 0;
  let longitudeTotal = 0;
  let totalCount = 0;
  for (const track of trackList) {
    if (track.error || track.pointCount === 0) continue;
    const lat = track.lat;
    const lon = track.lon;
    const count = track.pointCount;
    for (let i = 0; i < count; i += 1) {
      latitudeTotal += lat[i];
      longitudeTotal += lon[i];
    }
    totalCount += count;
  }
  if (totalCount === 0) return null;

  const origin = {
    lat: latitudeTotal / totalCount,
    lon: longitudeTotal / totalCount,
  };
  const metersPerLongitude = 111_320 * Math.cos(origin.lat * DEG_TO_RAD);
  let centerX = 0;
  let centerY = 0;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const track of trackList) {
    if (track.error || track.pointCount === 0) continue;
    const lat = track.lat;
    const lon = track.lon;
    const count = track.pointCount;
    for (let i = 0; i < count; i += 1) {
      const x = (lon[i] - origin.lon) * metersPerLongitude;
      const y = (lat[i] - origin.lat) * 111_132;
      centerX += x;
      centerY += y;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  centerX /= totalCount;
  centerY /= totalCount;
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

function getTwoCenterProgress(lat, lon, context) {
  const x = (lon - context.origin.lon) * context.metersPerLongitude;
  const y = (lat - context.origin.lat) * 111_132;
  const c0 = context.centers[0];
  const c1 = context.centers[1];
  const a0 = (((Math.atan2(y - c0.y, x - c0.x) - c0.startAngle) / (2 * Math.PI)) % 1 + 1) % 1;
  const a1 = (((Math.atan2(y - c1.y, x - c1.x) - c1.startAngle) / (2 * Math.PI)) % 1 + 1) % 1;
  return (a0 + a1) / 2;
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
  const count = track.pointCount;
  const lat = track.lat;
  const lon = track.lon;
  const cumulative = new Float64Array(count);
  for (let index = 1; index < count; index += 1) {
    cumulative[index] =
      cumulative[index - 1] + distanceMetersCoords(lat[index - 1], lon[index - 1], lat[index], lon[index]);
  }
  const totalDistance = cumulative[count - 1];
  const rawHoldDuration = track.gpsHolds.reduce((total, hold) => total + hold.durationSeconds, 0);
  const heldDuration = Math.min(rawHoldDuration, durationSeconds * 0.25);
  const holdScale = rawHoldDuration > 0 ? heldDuration / rawHoldDuration : 1;
  const holds = track.gpsHolds.map((hold) => ({
    ...hold,
    durationSeconds: hold.durationSeconds * holdScale,
  }));

  const elapsed = track.elapsed && track.elapsed.length === count ? track.elapsed : new Float64Array(count);
  const timestamp = track.timestamp && track.timestamp.length === count ? track.timestamp : new Float64Array(count);
  track.elapsed = elapsed;
  track.timestamp = timestamp;

  let holdIndex = 0;
  let completedHoldDuration = 0;
  const movingDuration = durationSeconds - heldDuration;
  const invCountMinus1 = count > 1 ? 1 / (count - 1) : 0;

  for (let index = 0; index < count; index += 1) {
    const fraction = totalDistance > 0 ? cumulative[index] / totalDistance : index * invCountMinus1;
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
    const e = movingDuration * fraction + completedHoldDuration + withinHoldDuration;
    elapsed[index] = e;
    timestamp[index] = startEpoch + e;
  }
  track.approximate = true;
}

function findSegmentIntersectionFractionCoords(
  lat1,
  lon1,
  lat2,
  lon2,
  qx,
  qy,
  sx,
  sy,
  originLat,
  originLon,
  latitudeScale,
) {
  const px = (lon1 - originLon) * latitudeScale;
  const py = (lat1 - originLat) * 111_132;
  const p2x = (lon2 - originLon) * latitudeScale;
  const p2y = (lat2 - originLat) * 111_132;
  const rx = p2x - px;
  const ry = p2y - py;
  const denominator = rx * sy - ry * sx;
  if (Math.abs(denominator) < 1e-8) return null;

  const qmx = qx - px;
  const qmy = qy - py;
  const trackFraction = (qmx * sy - qmy * sx) / denominator;
  const lineFraction = (qmx * ry - qmy * rx) / denominator;
  if (trackFraction < -1e-8 || trackFraction > 1 + 1e-8 || lineFraction < -1e-8 || lineFraction > 1 + 1e-8) {
    return null;
  }
  return Math.max(0, Math.min(1, trackFraction));
}

function findNearestPointToSyncLine(lat, lon, count, lineStartX, lineStartY, lineVecX, lineVecY, originLat, originLon, latitudeScale) {
  const lineLengthSquared = lineVecX * lineVecX + lineVecY * lineVecY;
  let nearestIndex = 0;
  let nearestDistSq = Number.POSITIVE_INFINITY;

  for (let index = 0; index < count; index += 1) {
    const px = (lon[index] - originLon) * latitudeScale;
    const py = (lat[index] - originLat) * 111_132;
    const fx = px - lineStartX;
    const fy = py - lineStartY;
    let fraction = (fx * lineVecX + fy * lineVecY) / lineLengthSquared;
    if (fraction < 0) fraction = 0;
    else if (fraction > 1) fraction = 1;
    const dx = px - (lineStartX + fraction * lineVecX);
    const dy = py - (lineStartY + fraction * lineVecY);
    const distSq = dx * dx + dy * dy;
    if (distSq < nearestDistSq) {
      nearestIndex = index;
      nearestDistSq = distSq;
    }
  }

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

  const originLat = (line.start.lat + line.end.lat) / 2;
  const originLon = (line.start.lon + line.end.lon) / 2;
  const latitudeScale = 111_320 * Math.cos(originLat * DEG_TO_RAD);
  const qx = (line.start.lon - originLon) * latitudeScale;
  const qy = (line.start.lat - originLat) * 111_132;
  const q2x = (line.end.lon - originLon) * latitudeScale;
  const q2y = (line.end.lat - originLat) * 111_132;
  const sx = q2x - qx;
  const sy = q2y - qy;

  const lat = track.lat;
  const lon = track.lon;
  const elapsed = track.elapsed;
  const count = track.pointCount;

  for (let index = 0; index < count - 1; index += 1) {
    const fraction = findSegmentIntersectionFractionCoords(
      lat[index],
      lon[index],
      lat[index + 1],
      lon[index + 1],
      qx,
      qy,
      sx,
      sy,
      originLat,
      originLon,
      latitudeScale,
    );
    if (fraction === null) continue;
    return elapsed[index] + (elapsed[index + 1] - elapsed[index]) * fraction;
  }

  const nearestIndex = findNearestPointToSyncLine(
    lat,
    lon,
    count,
    qx,
    qy,
    sx,
    sy,
    originLat,
    originLon,
    latitudeScale,
  );
  return elapsed[nearestIndex];
}

function setTrackSyncPoint(track, line) {
  if (!track.timingReady || track.error || track.pointCount === 0) {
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
  if (audit?.status === "finished" && completionDuration !== null) {
    track.completionCalculated = true;
    track.completionStartTime = audit.startEpochSeconds;
    track.completionTime = audit.finishEpochSeconds;
    track.completionDuration = completionDuration;
    track.dnfDuration = Math.max(0, track.absoluteEnd - track.completionStartTime);
    if (track.card) renderTrackCardTimes(track);
    return;
  }
  if (audit?.status === "DNF" && Number.isFinite(audit.startEpochSeconds)) {
    track.completionCalculated = true;
    track.completionStartTime = audit.startEpochSeconds;
    track.completionTime = null;
    track.completionDuration = null;
    track.dnfDuration = Math.max(0, track.absoluteEnd - audit.startEpochSeconds);
    if (track.card) renderTrackCardTimes(track);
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
      updateSyncLineHandleAppearance();
      ui.status.textContent = "Sync-line endpoints must stay at least one meter apart.";
      return;
    }
    setSyncLine(line, true);
  });
  return marker;
}

function updateSyncLineVisibility() {
  const advancedOpen = ui.advancedSettings.open;
  const showHandles = advancedOpen && mode === "relative" && !drawingSyncLine;
  for (const handle of syncLineHandles) {
    if (!showHandles) {
      handle.dragging?.disable();
      setLayerVisibility(handle, false);
      continue;
    }

    setLayerVisibility(handle, true);
    handle.dragging?.enable();
  }
  updateSyncLineHandleAppearance();
  if (syncLineLayer) setLayerVisibility(syncLineLayer, true);
}

function setSyncLine(line, resetRelativeTimeline = false) {
  syncLine = line;
  updateSyncLineLayer();
  for (const track of tracks) {
    setTrackSyncPoint(track, syncLine);
  }
  fullTrackLayer.redraw();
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
  track.cardDetailsPanel = card.querySelector(".track-detail");
  const visibility = card.querySelector(".track-visibility");
  track.cardVisibility = visibility;
  visibility.setAttribute("aria-label", `Show ${track.name} on map`);
  visibility.addEventListener("change", () => {
    track.visible = visibility.checked;
    syncTrackVisibility(track, true);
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
    track.cardDetailsPanel.hidden = !expanded;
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

function computeTrackTimes(track) {
  if (track.error) return;
  if (track.hasTimestamps) {
    if (track.timing) {
      setTrackError(track, `${track.name} timing is only for tracks without GPX timestamps.`);
      return;
    }
    const count = track.pointCount;
    const rawTime = track.rawTime;
    const start = rawTime[0];
    track.absoluteStart = start;
    track.absoluteEnd = rawTime[count - 1];
    track.timestamp = rawTime;
    const elapsed = track.elapsed && track.elapsed.length === count ? track.elapsed : new Float64Array(count);
    for (let i = 0; i < count; i += 1) {
      elapsed[i] = rawTime[i] - start;
    }
    track.elapsed = elapsed;
    track.timingReady = true;
  } else if (track.timing) {
    const startEpoch = Date.parse(track.timing.start) / 1000;
    track.durationSeconds = track.timing.durationSeconds;
    estimatePointTimes(track, startEpoch, track.durationSeconds);
    track.absoluteStart = startEpoch;
    track.absoluteEnd = startEpoch + track.durationSeconds;
    track.timingReady = true;
  }
}

function renderTrackCardTimes(track) {
  if (track.error || !track.card) return;
  track.card.classList.toggle("track-card-estimated", Boolean(track.approximate));
  if (!track.finished) {
    track.cardCompletion.textContent = "DNF";
    track.cardCompletion.title = "Did not finish.";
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
      `${track.pointCount.toLocaleString()} points · timing unavailable; not played back`,
    );
    return;
  }
  if (!track.completionCalculated) {
    track.cardCompletion.textContent = track.finished ? "Unavailable" : "DNF";
    track.cardCompletion.title = "No audited completion timing is available.";
    track.cardTimes.textContent = "Completion timing unavailable";
    setTrackMetadata(track, `${track.pointCount.toLocaleString()} points · awaiting route audit timing`);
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
    setTrackMetadata(track, `${track.pointCount.toLocaleString()} points · completion timing unavailable`);
    return;
  }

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
    `${track.pointCount.toLocaleString()} points · ${timingDetails.join(" · ")}`,
  );
}

function setTrackTimes(track) {
  computeTrackTimes(track);
  renderTrackCardTimes(track);
}

function configureGpsSpikeCorrection(track, enabled, redrawFull = false) {
  if (!track.rawLat) return;
  track.hasTimestamps = track.sourceHasTimestamps;
  const nominalSampleSeconds =
    track.hasTimestamps || !track.durationSeconds || track.pointCount < 2
      ? null
      : track.durationSeconds / (track.pointCount - 1);
  if (enabled) {
    const result = detectGpsDropouts(track.rawLat, track.rawLon, track.rawTime, nominalSampleSeconds);
    track.lat = result.lat;
    track.lon = result.lon;
    track.gpsHolds = result.holds;
  } else {
    track.lat = track.rawLat;
    track.lon = track.rawLon;
    track.gpsHolds = [];
  }
  buildTrackGeometry(track);
  track.lastIndex = -1;
  if (track.card) setTrackTimes(track);
  if (redrawFull) fullTrackLayer.redraw();
}

function pointTime(track, index, activeMode) {
  return activeMode === "absolute"
    ? track.timestamp[index]
    : track.elapsed[index] - track.syncElapsed;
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
  let start = Infinity;
  let end = -Infinity;
  let found = false;
  for (const track of tracks) {
    if (!track.visible || !canPlaybackTrack(track) || track.pointCount === 0) continue;
    found = true;
    if (mode === "relative") {
      const s = track.elapsed[0] - track.syncElapsed;
      const e = track.elapsed[track.pointCount - 1] - track.syncElapsed;
      if (s < start) start = s;
      if (e > end) end = e;
    } else {
      if (track.absoluteStart < start) start = track.absoluteStart;
      if (track.absoluteEnd > end) end = track.absoluteEnd;
    }
  }
  return found ? { start, end } : null;
}

function setMarkerVisible(track, visible) {
  if (track.markerVisible === visible) return;
  track.markerVisible = visible;
  track.marker.setOpacity(visible ? 1 : 0);
}

function setMarkerPosition(track, lat, lon) {
  if (track.markerLat === lat && track.markerLon === lon) return;
  track.markerLat = lat;
  track.markerLon = lon;
  track.marker.setLatLng([lat, lon]);
}

function setLayerVisibility(layer, visible) {
  const isVisible = map.hasLayer(layer);
  if (visible && !isVisible) layer.addTo(map);
  else if (!visible && isVisible) map.removeLayer(layer);
}

function syncTrackVisibility(track, skipRedraw = false) {
  setLayerVisibility(track.marker, track.visible);
  if (!skipRedraw) {
    fullTrackLayer.redraw();
    if (track.visible) updateMap(true);
    else progressTrackLayer.redraw();
  }
}

function setTrackNamePinned(track, pinned) {
  track.marker.unbindTooltip();
  track.marker.bindTooltip(track.name, {
    className: "participant-name-tooltip",
    direction: "top",
    offset: [0, -8],
    opacity: 0.95,
    permanent: pinned && !track.error && track.pointCount > 0,
  });
  if (!track.markerVisible) {
    track.marker.setOpacity(0);
  }
}

function findPosition(track, time) {
  const count = track.pointCount;
  const last = count - 1;
  const firstTime = pointTime(track, 0, mode);
  const lastTime = pointTime(track, last, mode);
  const out = track.posResult;

  if (time < firstTime) {
    out.index = 0;
    out.lat = track.lat[0];
    out.lon = track.lon[0];
    out.mx = track.mx[0];
    out.my = track.my[0];
    out.started = false;
    return out;
  }
  if (time >= lastTime) {
    out.index = last;
    out.lat = track.lat[last];
    out.lon = track.lon[last];
    out.mx = track.mx[last];
    out.my = track.my[last];
    out.started = true;
    return out;
  }

  let low = 0;
  let high = last;
  const hint = track.lastIndex;
  if (hint >= 0 && hint < last) {
    const hintTime = pointTime(track, hint, mode);
    if (hintTime <= time) {
      let step = hint;
      const scanLimit = Math.min(last, hint + 16);
      while (step < scanLimit && pointTime(track, step + 1, mode) <= time) {
        step += 1;
      }
      if (step < last && pointTime(track, step + 1, mode) > time) {
        low = step;
        high = step + 1;
      } else {
        low = step;
      }
    } else {
      high = hint;
    }
  }

  while (low + 1 < high) {
    const middle = (low + high) >> 1;
    if (pointTime(track, middle, mode) <= time) low = middle;
    else high = middle;
  }

  const firstTimeAt = pointTime(track, low, mode);
  const secondTimeAt = pointTime(track, high, mode);
  const fraction = secondTimeAt > firstTimeAt ? (time - firstTimeAt) / (secondTimeAt - firstTimeAt) : 0;
  const lat0 = track.lat[low];
  const lon0 = track.lon[low];
  const mx0 = track.mx[low];
  const my0 = track.my[low];
  out.index = low;
  out.started = true;
  out.lat = lat0 + (track.lat[high] - lat0) * fraction;
  out.lon = lon0 + (track.lon[high] - lon0) * fraction;
  out.mx = mx0 + (track.mx[high] - mx0) * fraction;
  out.my = my0 + (track.my[high] - my0) * fraction;
  return out;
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
  row._place = place;
  row._completion = completion;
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
  if (!collapsed && leaderboardDirty) {
    updateLeaderboard(false);
  }
}

function leaderboardStatesEqual(previous, nextMode, nextEmptyMessage, ranking) {
  if (
    !previous ||
    previous.mode !== nextMode ||
    previous.emptyMessage !== nextEmptyMessage ||
    previous.items.length !== ranking.length
  ) {
    return false;
  }
  const prevItems = previous.items;
  for (let i = 0; i < ranking.length; i += 1) {
    const a = prevItems[i];
    const b = ranking[i];
    if (a.name !== b.track.name || a.finished !== b.finished || a.didNotFinish !== b.didNotFinish) {
      return false;
    }
  }
  return true;
}

function updateLeaderboard(animate = true) {
  const wasHidden = ui.leaderboard.hidden;
  ui.leaderboard.hidden = false;
  if (ui.leaderboardContent.hidden) {
    leaderboardDirty = true;
    return;
  }
  leaderboardDirty = false;

  const entries = [];
  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i];
    if (!track.visible || !canPlaybackTrack(track) || !track.completionCalculated || track.pointCount === 0) {
      continue;
    }
    const finishTime =
      mode === "relative"
        ? track.completionTime - track.absoluteStart - track.syncElapsed
        : track.completionTime;
    const trackEndTime = pointTime(track, track.pointCount - 1, mode);
    const raceStartTime = mode === "relative" ? 0 : track.completionStartTime;
    const render = track.renderState;
    entries.push({
      track,
      progress:
        mode === "relative" && currentTime >= raceStartTime && triangulationContext
          ? getTwoCenterProgress(render.tipLat, render.tipLon, triangulationContext)
          : 0,
      finished: track.finished && Number.isFinite(finishTime) && currentTime >= finishTime,
      didNotFinish: !track.finished && currentTime >= trackEndTime,
    });
  }

  const compareFinishers = (first, second) => {
    const a = Number.isFinite(first.track.completionDuration) ? first.track.completionDuration : Infinity;
    const b = Number.isFinite(second.track.completionDuration) ? second.track.completionDuration : Infinity;
    return a - b || first.track.order - second.track.order;
  };
  const compareDnfs = (first, second) => {
    const a = Number.isFinite(first.track.dnfDuration) ? first.track.dnfDuration : -Infinity;
    const b = Number.isFinite(second.track.dnfDuration) ? second.track.dnfDuration : -Infinity;
    return b - a || first.track.order - second.track.order;
  };
  const compareResult = (first, second) => {
    const firstDnf = !first.track.finished;
    const secondDnf = !second.track.finished;
    if (firstDnf !== secondDnf) return firstDnf ? 1 : -1;
    return firstDnf ? compareDnfs(first, second) : compareFinishers(first, second);
  };
  const compareProgress = (first, second) => {
    if (first.didNotFinish !== second.didNotFinish) return first.didNotFinish ? 1 : -1;
    if (first.didNotFinish) return compareDnfs(first, second);
    if (first.finished !== second.finished) return first.finished ? -1 : 1;
    if (first.finished) return compareFinishers(first, second);
    return second.progress - first.progress || first.track.order - second.track.order;
  };

  entries.sort(mode === "absolute" ? compareResult : compareProgress);

  const emptyMessage = tracks.some((track) => track.visible && !track.completionCalculated)
    ? "Unverified routes are excluded from the leaderboard."
    : "No visible participants.";

  if (leaderboardStatesEqual(lastLeaderboardState, mode, emptyMessage, entries)) return;
  lastLeaderboardState = {
    mode,
    emptyMessage,
    items: entries.map(({ track, finished, didNotFinish }) => ({
      name: track.name,
      finished,
      didNotFinish,
    })),
  };

  const existingRows = new Map();
  for (const row of ui.leaderboardList.children) {
    existingRows.set(row.dataset.participant, row);
  }
  const previousPositions = new Map();
  if (animate && !wasHidden && !ui.leaderboardContent.hidden) {
    for (const row of existingRows.values()) {
      previousPositions.set(row, row.getBoundingClientRect().top);
    }
  }
  for (const row of existingRows.values()) {
    for (const animation of row.getAnimations?.() ?? []) animation.cancel();
  }

  const rankPrefix = mode === "absolute" ? "Completion result" : "Two-center angle";
  const rows = entries.map(({ track, finished, didNotFinish }, index) => {
    const row = existingRows.get(track.name) ?? createLeaderboardRow(track);
    const place = row._place;
    place.textContent = String(index + 1);
    place.setAttribute("aria-label", `${rankPrefix} rank ${index + 1}`);
    const completion = row._completion;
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
  ui.leaderboardEmpty.hidden = entries.length > 0;
  ui.leaderboardEmpty.textContent = emptyMessage;
  if (animate) animateLeaderboardRows(rows, previousPositions);
}

function updateMap(force = false) {
  let progressDirty = force;

  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i];
    const render = track.renderState;

    if (!track.visible || (track.error && !track.relativePlaybackUnavailable)) {
      setMarkerVisible(track, false);
      if (render.started) {
        render.started = false;
        progressDirty = true;
      }
      continue;
    }

    if (!canPlaybackTrack(track)) {
      if (render.started) {
        render.started = false;
        progressDirty = true;
      }
      if (!track.relativePlaybackUnavailable) {
        setMarkerVisible(track, false);
        continue;
      }
      if (track.pointCount > 0) {
        const last = track.pointCount - 1;
        setMarkerPosition(track, track.lat[last], track.lon[last]);
        setMarkerVisible(track, true);
      } else {
        setMarkerVisible(track, false);
      }
      continue;
    }

    const state = findPosition(track, currentTime);
    if (!state) {
      setMarkerVisible(track, false);
      if (render.started) {
        render.started = false;
        progressDirty = true;
      }
      continue;
    }

    setMarkerPosition(track, state.lat, state.lon);
    setMarkerVisible(track, true);

    if (!state.started) {
      if (render.started) {
        render.started = false;
        progressDirty = true;
      }
      render.index = 0;
      render.tipLat = state.lat;
      render.tipLon = state.lon;
      render.tipMx = state.mx;
      render.tipMy = state.my;
      track.lastIndex = -1;
      continue;
    }

    if (
      force ||
      !render.started ||
      state.index !== track.lastIndex ||
      render.tipLat !== state.lat ||
      render.tipLon !== state.lon
    ) {
      render.started = true;
      render.index = state.index;
      render.tipLat = state.lat;
      render.tipLon = state.lon;
      render.tipMx = state.mx;
      render.tipMy = state.my;
      track.lastIndex = state.index;
      progressDirty = true;
    }
  }

  if (progressDirty) {
    progressTrackLayer.redraw();
  }
  updateLeaderboard(true);
}

function updateClock(force = false) {
  const second = Math.floor(currentTime);
  if (!force && second === lastClockSecond && mode === lastClockMode) return;
  lastClockSecond = second;
  lastClockMode = mode;
  ui.clock.classList.toggle("clock-absolute", mode === "absolute");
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
    ui.clock.classList.remove("clock-absolute");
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
    fullTrackLayer.redraw();
    updateMap(true);
    return;
  }

  rangeStart = bounds.start;
  rangeEnd = bounds.end;
  const maxSeek = Math.ceil(rangeEnd - rangeStart);
  ui.seek.max = String(maxSeek);
  const syncRatio = mode === "relative" && maxSeek > 0 ? -rangeStart / maxSeek : NaN;
  const showSyncMarker = Number.isFinite(syncRatio) && syncRatio >= 0 && syncRatio <= 1;
  ui.syncPositionMarker.hidden = !showSyncMarker;
  if (showSyncMarker) {
    ui.syncPositionMarker.style.left = `calc(8px + (100% - 16px) * ${syncRatio})`;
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
  fullTrackLayer.redraw();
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
  const deltaSeconds =
    lastFrameAt === null ? 0 : Math.min(MAX_FRAME_DELTA_SECONDS, Math.max(0, (now - lastFrameAt) / 1000));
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

async function loadTrack(definition, bundleMap) {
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
    pointCount: 0,
    rawLat: null,
    rawLon: null,
    rawTime: null,
    lat: null,
    lon: null,
    timestamp: null,
    elapsed: null,
    mx: null,
    my: null,
    bounds: null,
    minMx: Infinity,
    maxMx: -Infinity,
    minMy: Infinity,
    maxMy: -Infinity,
    simplifiedCache: null,
    simpleCursor: 0,
    sourceHasTimestamps: false,
    markerVisible: false,
    markerLat: NaN,
    markerLon: NaN,
    posResult: { index: 0, lat: 0, lon: 0, mx: 0, my: 0, started: false },
    renderState: { started: false, index: 0, tipLat: 0, tipLon: 0, tipMx: 0, tipMy: 0 },
  };
  tracks.push(track);
  track.marker = L.marker([0, 0], {
    pane: "markerPane",
    icon: participantMarkerIcon(track),
    opacity: 0,
    keyboard: false,
  }).addTo(map);
  try {
    let parsed = bundleMap?.get(definition.file) ?? null;
    if (!parsed) {
      const response = await fetch(new URL(definition.file, trackManifestUrl));
      if (!response.ok) throw new Error(`Could not load GPX (${response.status} ${response.statusText}).`);
      parsed = parseGpx(await response.text());
    }
    track.name = definition.name;
    track.rawLat = parsed.lat;
    track.rawLon = parsed.lon;
    track.rawTime = parsed.time;
    track.pointCount = parsed.pointCount;
    track.sourceHasTimestamps = parsed.hasTimestamps;
    configureGpsSpikeCorrection(track, ui.gpsSpikeCorrection.checked, false);
  } catch (error) {
    track.error = error instanceof Error ? error.message : "Could not load this GPX file.";
    track.pointCount = 0;
  }
  setTrackNamePinned(track, ui.pinNames.checked);
  track.card = trackCard(track);
  if (!track.error) setTrackTimes(track);
  track.relativePlaybackUnavailable = !track.timingReady;
  if (track.error) setTrackError(track, track.error);
  else if (track.relativePlaybackUnavailable) renderTrackCardTimes(track);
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
    if (
      first.timingReady &&
      !first.relativePlaybackUnavailable &&
      first.completionCalculated &&
      second.completionCalculated
    ) {
      if (first.finished !== second.finished) return first.finished ? -1 : 1;
      const durationDifference = first.finished
        ? first.completionDuration - second.completionDuration
        : second.dnfDuration - first.dnfDuration;
      if (Number.isFinite(durationDifference) && durationDifference !== 0) return durationDifference;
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
    track.cardVisibility.checked = visible;
    syncTrackVisibility(track, true);
  }
  updateDisciplineFilterButtons();
  fitVisibleTracks();
  refreshTimeline();
  updateShareUrl();
}

function fitVisibleTracks() {
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  let hasBounds = false;
  for (const track of tracks) {
    if (!track.visible || track.error || !track.bounds) continue;
    const [bMinLat, bMaxLat, bMinLon, bMaxLon] = track.bounds;
    if (bMinLat < minLat) minLat = bMinLat;
    if (bMaxLat > maxLat) maxLat = bMaxLat;
    if (bMinLon < minLon) minLon = bMinLon;
    if (bMaxLon > maxLon) maxLon = bMaxLon;
    hasBounds = true;
  }
  if (!hasBounds) return;
  const bounds = L.latLngBounds([minLat, minLon], [maxLat, maxLon]);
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
ui.advancedSettings.addEventListener("toggle", () => {
  if (!ui.advancedSettings.open && drawingSyncLine) {
    cancelSyncLineDrawing();
    return;
  }
  updateSyncLineVisibility();
});
map.on("click", handleSyncLineMapClick);
map.on("mousemove", handleSyncLineMapMove);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") cancelSyncLineDrawing();
});
ui.showFullTrack.addEventListener("change", () => {
  fullTrackLayer.redraw();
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
    configureGpsSpikeCorrection(track, ui.gpsSpikeCorrection.checked, false);
    setTrackSyncPoint(track, syncLine);
  }
  fullTrackLayer.redraw();
  refreshTimeline(mode === "relative");
});
ui.reset.addEventListener("click", () => {
  pause();
  currentTime = mode === "relative" ? 0 : rangeStart;
  updateClock(true);
  updateMap(true);
});
ui.seek.addEventListener("input", () => {
  currentTime = Math.min(rangeEnd, Math.max(rangeStart, rangeStart + Number(ui.seek.value)));
  updateClock(true);
  updateMap(true);
});
ui.speed.addEventListener("input", setSpeedLabel);
ui.mode.addEventListener("change", () => {
  const progress = rangeEnd > rangeStart ? (currentTime - rangeStart) / (rangeEnd - rangeStart) : 0;
  mode = ui.mode.value;
  updateSyncLineControls();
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
    const [manifest, bundleMap] = await Promise.all([
      loadTrackManifest(catalog),
      fetchTrackBundle(),
    ]);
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
    await Promise.all(definitions.map((definition) => loadTrack(definition, bundleMap)));
    triangulationContext = createTwoCenterContext(tracks, defaultSyncLine);
    for (const track of tracks) calculateTrackCompletion(track, defaultSyncLine);
    ui.toggleTrackDetails.disabled = false;
    if (shareState.participantNames) {
      for (const track of tracks) {
        track.visible = shareState.participantNames.has(track.name);
        track.cardVisibility.checked = track.visible;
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
      if (!track.visible) syncTrackVisibility(track, true);
    }
    updateSyncLineControls();
    setDefaultPlaybackSpeed();
    fitVisibleTracks();
    shareStateReady = true;
    refreshTimeline(true);
    updateShareUrl();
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
