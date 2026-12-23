/*
 * TeslaMate drives card for Home Assistant.
 * Lists the drives TeslaMate recorded (newest first, grouped by day) with a route
 * outline, distance, time and energy. A click opens the drive in a full-window view:
 * the route on a map coloured by speed, the details, and speed / power / elevation /
 * battery charts linked to a marker on the map.
 *
 * The data comes from the teslamate_card integration (websocket commands
 * teslamate_card/drives and teslamate_card/drive), which reads TeslaMate's
 * database read-only.
 *
 *   type: custom:teslamate-drives-card
 *   title: Drives              # optional
 *   car_id: 1                  # optional, TeslaMate car id (default 1)
 *   limit: 10                  # optional, drives per page (default 10; "more" loads older ones)
 *   summary_days: 7            # optional, period of the header totals (0 hides them)
 *   scale: 1.1                 # optional size factor
 *   language: en               # optional: en or pl (default: Home Assistant's language)
 *   map_theme: auto            # optional: auto, light or dark map (OpenStreetMap tiles, darkened in dark mode)
 *   entity: device_tracker.car # optional: a small map with the car's current position at the top
 *   map_height: 180            # optional, height of that map in pixels
 *   map_zoom: 15               # optional, its zoom level
 *   heading_entity: sensor.car_heading  # optional; default: sensor.<tracker name>_heading if it exists
 *   min_width / max_width      # optional
 *
 * Part of ha-teslamate-card, GPL-3.0. Bundles Leaflet 1.9.4 (BSD-2-Clause).
 */
const DOMAIN = "teslamate_card";
const REFRESH_MS = 5 * 60 * 1000;
const SPEED_BANDS = [
  [30, "#2196f3"],
  [50, "#00bcd4"],
  [70, "#4caf50"],
  [90, "#cddc39"],
  [110, "#ffc107"],
  [130, "#ff9800"],
  [Infinity, "#f44336"],
];
const CHARTS = [
  // key, unit, colour, decimals
  ["speed", "km/h", "#03a9f4", 0],
  ["power", "kW", "#ff9800", 0],
  ["elevation", "m", "#8bc34a", 0],
  ["battery", "%", "#4caf50", 0],
];

const I18N = {
  en: {
    title: "Drives", today: "Today", yesterday: "Yesterday", drives1: "drive", drives: "drives", more: "Show older drives",
    none: "No drives recorded yet.", loading: "Loading…", last: "last {n} days", close: "Close", older: "Older drive", newer: "Newer drive",
    fullscreen: "Full screen", distance: "Distance", duration: "Duration", avg: "Avg speed", max: "Max speed", energy: "Energy",
    consumption: "Consumption", battery: "Battery", range: "Range used", outside: "Outside", inside: "Inside", climb: "Ascent / descent",
    powermax: "Max power", regen: "Max regen", odometer: "Odometer", from: "From", to: "To", speed: "Speed", power: "Power",
    elevation: "Elevation", nopos: "No position", now: "Current position", updated: "updated", not_configured: "The TeslaMate database is not configured. Add the TeslaMate Drives Card integration.",
    error: "Cannot read drives", min: "min", h: "h", unknown: "Unknown place", retry: "Retry",
  },
  pl: {
    title: "Przejazdy", today: "Dziś", yesterday: "Wczoraj", drives1: "przejazd", drives: "przejazdy", drives5: "przejazdów",
    more: "Pokaż starsze przejazdy", none: "Brak zapisanych przejazdów.", loading: "Wczytywanie…", last: "ostatnie {n} dni",
    close: "Zamknij", older: "Starszy przejazd", newer: "Nowszy przejazd", fullscreen: "Pełny ekran", distance: "Dystans",
    duration: "Czas", avg: "Śr. prędkość", max: "Maks. prędkość", energy: "Energia", consumption: "Zużycie", battery: "Bateria",
    range: "Zużyty zasięg", outside: "Na zewnątrz", inside: "Wewnątrz", climb: "Podjazdy / zjazdy", powermax: "Maks. moc",
    regen: "Maks. rekuperacja", odometer: "Przebieg", from: "Skąd", to: "Dokąd", speed: "Prędkość", power: "Moc",
    elevation: "Wysokość", nopos: "Brak pozycji", now: "Aktualna pozycja", updated: "aktualizacja", not_configured: "Nie skonfigurowano bazy TeslaMate. Dodaj integrację TeslaMate Drives Card.",
    error: "Nie można odczytać przejazdów", min: "min", h: "godz.", unknown: "Nieznane miejsce", retry: "Ponów",
  },
};

const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const num = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const speedColor = (v) => SPEED_BANDS.find(([max]) => (v ?? 0) < max)[1];

function applyWidths(card, min, max) {
  const css = (value) => (value === undefined || value === null || value === "" ? "" : /^[0-9.]+$/.test(String(value)) ? value + "px" : String(value));
  for (const [name, attr, value] of [["--minw", "data-minw", css(min)], ["--maxw", "data-maxw", css(max)]]) {
    if (value) {
      card.style.setProperty(name, value);
      card.setAttribute(attr, "");
    } else {
      card.style.removeProperty(name);
      card.removeAttribute(attr);
    }
  }
}

// Leaflet (bundled with the integration) is loaded the first time a drive is opened.
let leaflet;
function loadLeaflet() {
  if (!leaflet) {
    const js = new URL("./vendor/leaflet-1.9.4.esm.min.js", import.meta.url).href;
    const css = new URL("./vendor/leaflet-1.9.4.css", import.meta.url).href;
    leaflet = Promise.all([import(js), fetch(css).then((r) => r.text())])
      .then(([L, text]) => ({ L, css: text }))
      .catch((err) => {
        leaflet = null;
        throw err;
      });
  }
  return leaflet;
}

// a small SVG outline of the route for the list
function thumb(shape) {
  if (!shape || shape.length < 2) return '<svg class="thumb" viewBox="0 0 56 40"></svg>';
  const lat0 = (shape[0][0] * Math.PI) / 180;
  const xy = shape.map(([la, lo]) => [lo * Math.cos(lat0), -la]);
  const xs = xy.map((p) => p[0]);
  const ys = xy.map((p) => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const W = 56, H = 40, pad = 5;
  const s = Math.min((W - 2 * pad) / (x1 - x0 || 1e-9), (H - 2 * pad) / (y1 - y0 || 1e-9));
  const ox = (W - (x1 - x0) * s) / 2, oy = (H - (y1 - y0) * s) / 2;
  const pts = xy.map(([x, y]) => [((x - x0) * s + ox).toFixed(1), ((y - y0) * s + oy).toFixed(1)]);
  const [sx, sy] = pts[0], [ex, ey] = pts[pts.length - 1];
  return '<svg class="thumb" viewBox="0 0 56 40"><polyline points="' + pts.map((p) => p.join(",")).join(" ") +
    '"/><circle class="s" cx="' + sx + '" cy="' + sy + '" r="2.6"/><circle class="e" cx="' + ex + '" cy="' + ey + '" r="2.6"/></svg>';
}

const STYLE = String.raw`
  :host { display: block; }
  ha-card { font-size: calc(100% * var(--k)); padding: calc(16px * var(--k)); }
  :host([data-minw]) ha-card { overflow-x: auto; }
  :host([data-maxw]) ha-card { box-sizing: border-box; max-width: var(--maxw); margin-left: auto; margin-right: auto; }
  .inner { min-width: var(--minw, 0); }
  .head { display: flex; align-items: center; gap: calc(8px * var(--k)); flex-wrap: wrap; margin-bottom: calc(8px * var(--k)); }
  .title { font-size: 1.25em; font-weight: 500; flex: 1 1 auto; min-width: 0; }
  .chips { display: flex; gap: calc(6px * var(--k)); flex-wrap: wrap; }
  .chip { display: inline-flex; align-items: center; gap: calc(4px * var(--k)); padding: 2px calc(10px * var(--k));
          border-radius: 999px; font-size: 0.85em; line-height: 1.8; white-space: nowrap;
          background: var(--secondary-background-color); color: var(--primary-text-color); }
  .chip ha-icon { --mdc-icon-size: calc(16px * var(--k)); color: var(--secondary-text-color); }
  .day { display: flex; align-items: baseline; gap: 8px; margin: calc(12px * var(--k)) 0 calc(4px * var(--k));
         font-size: 0.85em; color: var(--secondary-text-color); text-transform: uppercase; letter-spacing: 0.04em; }
  .day .d { font-weight: 600; flex: 1 1 auto; }
  .row { display: flex; align-items: center; gap: calc(10px * var(--k)); padding: calc(7px * var(--k)) calc(6px * var(--k));
         border-radius: calc(8px * var(--k)); cursor: pointer; min-width: 0; }
  .row:hover, .row:focus-visible { background: var(--secondary-background-color); outline: none; }
  .thumb { width: calc(56px * var(--k)); height: calc(40px * var(--k)); flex: none; border-radius: calc(6px * var(--k));
           background: var(--secondary-background-color); }
  .row:hover .thumb { background: var(--card-background-color, var(--ha-card-background, #fff)); }
  .thumb polyline { fill: none; stroke: var(--primary-color); stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
  .thumb .s { fill: #43a047; } .thumb .e { fill: #e53935; }
  .mid { flex: 1 1 auto; min-width: 0; }
  .route { font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .route .arr { color: var(--secondary-text-color); margin: 0 0.25em; }
  .sub, .right .e2 { font-size: 0.85em; color: var(--secondary-text-color); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .right { text-align: right; flex: none; }
  .right .km { font-weight: 600; white-space: nowrap; }
  .msg { padding: calc(10px * var(--k)) calc(4px * var(--k)); color: var(--secondary-text-color); }
  .msg.err { color: var(--error-color, #db4437); }
  .moreb, .msg button { margin-top: calc(8px * var(--k)); width: 100%; padding: calc(8px * var(--k)); border-radius: calc(8px * var(--k));
          border: 1px solid var(--divider-color); background: none; color: var(--primary-color); font: inherit; cursor: pointer; }
  .msg button { width: auto; margin-left: 8px; padding: 2px 12px; }
  .moreb:hover { background: var(--secondary-background-color); }
  .moreb[hidden] { display: none; }

  /* full-window view */
  dialog.full { padding: 0; margin: 0; border: none; width: 100vw; height: 100vh; height: 100dvh; max-width: none; max-height: none;
                background: var(--primary-background-color, #111); color: var(--primary-text-color); overflow: hidden; }
  dialog.full::backdrop { background: rgba(0, 0, 0, 0.6); }
  .fwrap { display: flex; flex-direction: column; height: 100%; }
  .fbar { display: flex; align-items: center; gap: 8px; padding: 8px 10px; flex: none;
          background: var(--app-header-background-color, var(--primary-color)); color: var(--app-header-text-color, #fff); }
  .fbar .ft { flex: 1 1 auto; min-width: 0; }
  .fbar .f1 { font-size: 1.1em; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .fbar .f2 { font-size: 0.85em; opacity: 0.85; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .fbtn { width: 40px; height: 40px; border-radius: 50%; border: none; background: rgba(255, 255, 255, 0.14); color: inherit;
          display: inline-flex; align-items: center; justify-content: center; cursor: pointer; flex: none; padding: 0; }
  .fbtn:hover { background: rgba(255, 255, 255, 0.28); }
  .fbtn:disabled { opacity: 0.35; cursor: default; }
  .fbtn ha-icon { --mdc-icon-size: 24px; }
  @media (max-width: 520px) { .fbtn[data-a="fs"] { display: none; } .fbtn { width: 36px; height: 36px; } }
  .fbody { flex: 1 1 auto; display: flex; min-height: 0; }
  .map { flex: 1 1 auto; position: relative; min-width: 0; background: #ddd; }
  /* !important: Leaflet sets an inline position: relative on a container it cannot measure */
  .map .lf { position: absolute !important; inset: 0; background: #e9e9e9; }
  .lf.dark { background: #1b1b1b !important; }
  .lf.dark .leaflet-tile-pane { filter: invert(1) hue-rotate(180deg) brightness(0.9) contrast(0.88) saturate(0.6); }
  .mini { position: relative; height: calc(var(--mh, 180px) * var(--k)); margin: 0 0 calc(6px * var(--k)); border-radius: calc(10px * var(--k));
          overflow: hidden; border: 1px solid var(--divider-color); isolation: isolate; }
  .mini .lf { position: absolute !important; inset: 0; background: #e9e9e9; }
  .mini .nopos { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; z-index: 500;
                 color: var(--secondary-text-color); font-size: 0.9em; background: var(--secondary-background-color); }
  .mini .nopos[hidden] { display: none; }
  .mini .where { position: absolute; left: calc(8px * var(--k)); top: calc(8px * var(--k)); z-index: 500; max-width: 70%;
                 padding: 2px calc(10px * var(--k)); border-radius: 999px; font-size: 0.85em; line-height: 1.8; white-space: nowrap;
                 overflow: hidden; text-overflow: ellipsis; background: var(--card-background-color, #fff); color: var(--primary-text-color);
                 box-shadow: 0 1px 4px rgba(0,0,0,.3); }
  .mini .where:empty { display: none; }
  .carpin { width: 30px; height: 30px; border-radius: 50%; background: var(--primary-color); border: 3px solid #fff; box-sizing: border-box;
            box-shadow: 0 1px 6px rgba(0,0,0,.45); display: flex; align-items: center; justify-content: center; color: #fff; }
  .carpin ha-icon { --mdc-icon-size: 16px; }
  .carpin.arrow { background: none; border: 0; box-shadow: none; }
  .carpin.arrow svg { width: 30px; height: 30px; overflow: visible; filter: drop-shadow(0 1px 3px rgba(0,0,0,.55)); transition: transform .4s; }
  .carpin.arrow.scrub svg { transition: none; }
  .carpin.arrow path { fill: var(--primary-color); stroke: #fff; stroke-width: 2.5; stroke-linejoin: round; }
  .panel { width: 360px; flex: none; overflow-y: auto; padding: 12px 14px 20px; box-sizing: border-box;
           background: var(--card-background-color, var(--ha-card-background, #fff)); border-left: 1px solid var(--divider-color); }
  @media (max-width: 820px) {
    .fbody { flex-direction: column; }
    .map { flex: 1 1 52%; }
    .panel { width: auto; flex: 1 1 48%; border-left: none; border-top: 1px solid var(--divider-color); }
  }
  .stats { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .stat { padding: 7px 10px; border-radius: 8px; background: var(--secondary-background-color); min-width: 0; }
  .stat .l { font-size: 0.75em; color: var(--secondary-text-color); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .stat .v { font-size: 1.05em; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .places { margin: 14px 0 6px; display: grid; gap: 8px; }
  .place { display: flex; gap: 10px; align-items: flex-start; }
  .place .dot { width: 12px; height: 12px; border-radius: 50%; margin-top: 4px; flex: none; border: 2px solid #fff; box-shadow: 0 0 0 1px rgba(0,0,0,.3); }
  .place .pl { font-size: 0.75em; color: var(--secondary-text-color); }
  .place .pn { font-weight: 500; }
  .place .pa { font-size: 0.85em; color: var(--secondary-text-color); }
  .charts { margin-top: 12px; display: grid; gap: 10px; }
  .chart .ch { display: flex; justify-content: space-between; font-size: 0.8em; color: var(--secondary-text-color); margin-bottom: 2px; }
  .chart .ch b { color: var(--primary-text-color); font-weight: 500; }
  .chart svg { width: 100%; height: 64px; display: block; cursor: crosshair; touch-action: pan-y; }
  .chart .area { opacity: 0.18; }
  .chart .line { fill: none; stroke-width: 1.6; vector-effect: non-scaling-stroke; }
  .chart .cur { stroke: var(--primary-text-color); stroke-width: 1; vector-effect: non-scaling-stroke; opacity: 0.7; }
  .chart .zero { stroke: var(--divider-color); stroke-width: 1; vector-effect: non-scaling-stroke; stroke-dasharray: 3 3; }
  .readout { margin-top: 10px; font-size: 0.85em; color: var(--secondary-text-color); min-height: 1.3em; }
  .legend { position: absolute; left: 10px; bottom: 22px; z-index: 500; display: flex; gap: 2px; align-items: center;
            padding: 4px 8px; border-radius: 6px; background: rgba(255,255,255,0.85); color: #333; font-size: 11px; }
  .legend i { display: inline-block; width: 16px; height: 6px; border-radius: 2px; }
  .legend span { margin: 0 4px; }
  .busy { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; z-index: 600;
          color: var(--secondary-text-color); background: rgba(0,0,0,0.05); }
  .busy[hidden] { display: none; }
  dialog.live .panel, dialog.live .legend, dialog.live .fbtn[data-a="older"], dialog.live .fbtn[data-a="newer"] { display: none; }
  .mini .lf { cursor: pointer; }
`;

// the direction of travel at point i of a drive (degrees from north, clockwise): from a point a
// little behind to one a little ahead, skipping the ones too close together to give a direction
function bearingAt(p, i) {
  const n = p.lat.length;
  const far = (a, b) => Math.abs(p.lat[a] - p.lat[b]) + Math.abs(p.lon[a] - p.lon[b]) * 0.6 > 0.00008; // ~ 9 m
  let a = i, b = i;
  while (b < n - 1 && !far(i, b)) b++;
  while (a > 0 && !far(a, i)) a--;
  if (!far(a, b)) return null;
  const rad = Math.PI / 180;
  const f1 = p.lat[a] * rad, f2 = p.lat[b] * rad, dl = (p.lon[b] - p.lon[a]) * rad;
  const y = Math.sin(dl) * Math.cos(f2);
  const x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl);
  return (Math.atan2(y, x) / rad + 360) % 360;
}

class TeslaMateDrivesCard extends HTMLElement {
  static getStubConfig() {
    return { car_id: 1, limit: 10 };
  }

  setConfig(config) {
    this._config = { ...(config || {}) };
    this._built = false;
    this._entState = undefined;
    this._pin = null;
    this._pinAt = null;
    if (this._mini) this._mini.remove();
    this._mini = null;
    if (this._miniRo) this._miniRo.disconnect();
    this._drives = [];
    this._summary = null;
    this._more = false;
    this._error = null;
    this._loaded = false;
    if (this._hass) this._update(true);
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first || !this._built) this._update(true);
    if (this._darkKey !== undefined && this._darkKey !== this._dark()) this._setTiles();
    const ent = this._config && this._config.entity;
    const hd = ent ? this._headingState() : undefined;
    if (ent && (hass.states[ent] !== this._entState || hd !== this._hdState)) {
      this._entState = hass.states[ent];
      this._hdState = hd;
      this._updateMini();
      if (this._mode === "live" && this._fullOpen()) this._renderLive(false);
    }
  }

  connectedCallback() {
    if (this._hass && this._loaded) this._load();
    // Home Assistant builds a new card before it puts it on the page (e.g. back from a hidden tab)
    if (this._lib && !this._mini && this._config && this._config.entity) this._initMini();
    this._timer = setInterval(() => {
      if (document.visibilityState === "visible" && !this._fullOpen()) this._load();
    }, REFRESH_MS);
  }

  disconnectedCallback() {
    clearInterval(this._timer);
    this._closeFull();
  }

  getCardSize() {
    return 2 + Math.min(num(this._config && this._config.limit) ?? 10, 12);
  }

  // ---- values -------------------------------------------------------------
  t(key, vars) {
    let s = (I18N[this._lang] || I18N.en)[key] || I18N.en[key] || key;
    for (const [k, v] of Object.entries(vars || {})) s = s.replace("{" + k + "}", v);
    return s;
  }

  get _locale() {
    const h = this._hass;
    return (h && h.locale && h.locale.language) || (h && h.language) || (this._lang === "pl" ? "pl" : "en");
  }

  get _tz() {
    const h = this._hass;
    if (h && h.locale && h.locale.time_zone === "server" && h.config && h.config.time_zone) return h.config.time_zone;
    return undefined;
  }

  n(v, digits = 0) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return "–";
    return new Intl.NumberFormat(this._locale, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(v);
  }

  time(iso) {
    return new Date(iso).toLocaleTimeString(this._locale, { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: this._tz });
  }

  dayKey(iso) {
    return new Date(iso).toLocaleDateString("en-CA", { timeZone: this._tz }); // YYYY-MM-DD in the display time zone
  }

  dayLabel(iso) {
    const key = this.dayKey(iso);
    const today = this.dayKey(new Date().toISOString());
    const yest = this.dayKey(new Date(Date.now() - 86400000).toISOString());
    if (key === today) return this.t("today");
    if (key === yest) return this.t("yesterday");
    return new Date(iso).toLocaleDateString(this._locale, { weekday: "short", day: "numeric", month: "short", timeZone: this._tz });
  }

  longDate(iso) {
    return new Date(iso).toLocaleDateString(this._locale, { weekday: "short", day: "numeric", month: "long", year: "numeric", timeZone: this._tz });
  }

  dur(min) {
    if (min === null || min === undefined) return "–";
    if (min < 60) return min + " " + this.t("min");
    return Math.floor(min / 60) + " " + this.t("h") + " " + (min % 60) + " " + this.t("min");
  }

  count(n) {
    if (this._lang === "pl") {
      const k = n === 1 ? "drives1" : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? "drives" : "drives5";
      return n + " " + this.t(k);
    }
    return n + " " + this.t(n === 1 ? "drives1" : "drives");
  }

  place(p) {
    return (p && p.label) || this.t("unknown");
  }

  _dark() {
    const mode = this._config.map_theme || "auto";
    if (mode === "dark") return true;
    if (mode === "light") return false;
    return !!(this._hass && this._hass.themes && this._hass.themes.darkMode);
  }

  // ---- data -----------------------------------------------------------------
  async _ws(msg) {
    return this._hass.callWS({ type: DOMAIN + "/" + msg.type, ...msg.args });
  }

  async _load(append = false) {
    if (!this._hass || this._loading) return;
    this._loading = true;
    const limit = clamp(Math.round(num(this._config.limit) ?? 10), 1, 100);
    try {
      const args = { car_id: Math.round(num(this._config.car_id) ?? 1), limit, summary_days: clamp(Math.round(num(this._config.summary_days) ?? 7), 0, 366) };
      if (append && this._drives.length) args.before = this._drives[this._drives.length - 1].id;
      else if (!append && this._drives.length > limit) args.limit = Math.min(100, this._drives.length); // keep what is shown
      const res = await this._ws({ type: "drives", args });
      this._drives = append ? this._drives.concat(res.drives) : res.drives;
      this._more = res.more;
      if (res.summary) this._summary = res.summary;
      this._error = null;
    } catch (err) {
      this._error = err && err.code === "not_configured" ? this.t("not_configured") : this.t("error") + ": " + ((err && err.message) || err);
    } finally {
      this._loading = false;
      this._loaded = true;
      this._renderList();
    }
  }

  // ---- list -------------------------------------------------------------------
  _update(force) {
    if (!this._config || !this._hass) return;
    const lang = this._config.language || this._locale;
    const newLang = String(lang).toLowerCase().startsWith("pl") ? "pl" : "en";
    if (newLang !== this._lang) {
      this._lang = newLang;
      this._built = false;
    }
    this.style.setProperty("--k", String(clamp(num(this._config.scale) ?? 1.1, 0.5, 3)));
    applyWidths(this, this._config.min_width, this._config.max_width);
    if (!this._built) this._build();
    if (force && !this._loaded) this._load();
    else this._renderList();
  }

  _build() {
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    const cfg = this._config;
    this.shadowRoot.innerHTML = "<style>" + STYLE + "</style>" +
      '<ha-card><div class="inner">' +
      '<div class="head"><div class="title">' + esc(cfg.title || this.t("title")) + '</div><div class="chips"></div></div>' +
      (cfg.entity ? '<div class="mini"><div class="lf"></div><div class="where"></div><div class="nopos" hidden>' + esc(this.t("nopos")) + "</div></div>" : "") +
      '<div class="list"><div class="msg">' + esc(this.t("loading")) + "</div></div>" +
      '<button class="moreb" hidden>' + esc(this.t("more")) + "</button>" +
      "</div></ha-card>" +
      '<dialog class="full"><div class="fwrap">' +
      '<div class="fbar"><div class="ft"><div class="f1"></div><div class="f2"></div></div>' +
      '<button class="fbtn" data-a="older" title="' + esc(this.t("older")) + '"><ha-icon icon="mdi:chevron-left"></ha-icon></button>' +
      '<button class="fbtn" data-a="newer" title="' + esc(this.t("newer")) + '"><ha-icon icon="mdi:chevron-right"></ha-icon></button>' +
      '<button class="fbtn" data-a="fs" title="' + esc(this.t("fullscreen")) + '"><ha-icon icon="mdi:fullscreen"></ha-icon></button>' +
      '<button class="fbtn" data-a="close" title="' + esc(this.t("close")) + '"><ha-icon icon="mdi:close"></ha-icon></button></div>' +
      '<div class="fbody"><div class="map"><div class="lf"></div><div class="legend"></div><div class="busy" hidden>' + esc(this.t("loading")) + "</div></div>" +
      '<div class="panel"></div></div></div></dialog>';
    const root = this.shadowRoot;
    this._el = {
      chips: root.querySelector(".chips"),
      list: root.querySelector(".list"),
      more: root.querySelector(".moreb"),
      dialog: root.querySelector("dialog.full"),
    };
    this._el.more.addEventListener("click", () => this._load(true));
    this._el.list.addEventListener("click", (e) => {
      const row = e.target.closest(".row");
      if (row) this._openFull(Number(row.dataset.id));
      if (e.target.closest("[data-retry]")) this._load();
    });
    this._el.list.addEventListener("keydown", (e) => {
      const row = e.target.closest(".row");
      if (row && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        this._openFull(Number(row.dataset.id));
      }
    });
    const dlg = this._el.dialog;
    dlg.addEventListener("close", () => this._closeFull());
    dlg.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft") this._step("older");
      if (e.key === "ArrowRight") this._step("newer");
    });
    dlg.querySelector('[data-a="close"]').addEventListener("click", () => dlg.close());
    dlg.querySelector('[data-a="older"]').addEventListener("click", () => this._step("older"));
    dlg.querySelector('[data-a="newer"]').addEventListener("click", () => this._step("newer"));
    dlg.querySelector('[data-a="fs"]').addEventListener("click", () => {
      if (document.fullscreenElement) document.exitFullscreen();
      else if (dlg.requestFullscreen) dlg.requestFullscreen().catch(() => {});
    });
    dlg.querySelector(".legend").innerHTML = SPEED_BANDS.map(([max, c], i) =>
      '<i style="background:' + c + '"></i>' + (i < SPEED_BANDS.length - 1 ? "<span>" + max + "</span>" : "")).join("") + "<span>km/h</span>";
    this._built = true;
    // the old maps belonged to the shadow DOM that was just replaced
    if (this._map) this._map.remove();
    if (this._ro) this._ro.disconnect();
    this._map = this._layer = this._tiles = this._livePin = null;
    if (this._mini) this._mini.remove();
    if (this._miniRo) this._miniRo.disconnect();
    this._miniTiles = null;
    this._mini = null;
    this._pin = null;
    this._pinAt = null;
    if (cfg.entity) {
      this.style.setProperty("--mh", clamp(num(cfg.map_height) ?? 180, 80, 600) + "px");
      loadLeaflet().then((lib) => {
        this._lib = this._lib || lib;
        this._initMini();
      }).catch(() => {});
    }
  }

  // ---- small map with the car's current position ---------------------------------
  _leafletCss() {
    if (!this.shadowRoot.querySelector("style[data-leaflet]")) {
      const st = document.createElement("style");
      st.dataset.leaflet = "";
      st.textContent = this._lib.css;
      this.shadowRoot.prepend(st);
    }
  }

  _initMini() {
    const box = this.shadowRoot && this.shadowRoot.querySelector(".mini .lf");
    if (!box || this._mini || !this.isConnected) return;
    const { L } = this._lib;
    this._leafletCss();
    this._mini = L.map(box, { zoomControl: false, attributionControl: true, scrollWheelZoom: false, preferCanvas: true });
    this._mini.attributionControl.setPrefix(false);
    this._miniRo = new ResizeObserver(() => this._mini && this._mini.invalidateSize());
    this._miniRo.observe(box);
    this._mini.on("click", () => this._openLive());
    this._setTiles();
    this._updateMini(true);
  }

  // the car's heading in degrees (0 = north, clockwise), or null
  _heading() {
    const ent = this._config.entity || "";
    const id = this._config.heading_entity || (ent.startsWith("device_tracker.") ? "sensor." + ent.slice(15) + "_heading" : null);
    const st = id && this._hass && this._hass.states[id];
    if (st && num(st.state) !== null) return num(st.state);
    const a = (this._hass && this._hass.states[ent] && this._hass.states[ent].attributes) || {};
    return num(a.heading) ?? num(a.course);
  }

  _headingState() {
    const ent = this._config.entity || "";
    const id = this._config.heading_entity || (ent.startsWith("device_tracker.") ? "sensor." + ent.slice(15) + "_heading" : null);
    return id && this._hass ? this._hass.states[id] : undefined;
  }

  // an arrow pointing where the car is heading; the car icon when the heading is unknown
  _carIcon() {
    const { L } = this._lib;
    const h = this._heading();
    const html = h === null
      ? '<div class="carpin"><ha-icon icon="mdi:car"></ha-icon></div>'
      : '<div class="carpin arrow"><svg viewBox="0 0 30 30" style="transform: rotate(' + h + 'deg)"><path d="M15 2 L26 27 L15 21 L4 27 Z"/></svg></div>';
    return L.divIcon({ className: "", html, iconSize: [30, 30], iconAnchor: [15, 15] });
  }

  // turns an existing marker to the current heading (smoothly), or swaps its icon
  _turn(marker) {
    if (!marker) return;
    const h = this._heading();
    const svg = marker.getElement() && marker.getElement().querySelector(".carpin.arrow svg");
    if (h !== null && svg) {
      // the shorter way round, e.g. 350° to 10° turns by +20°, not -340°
      const prev = marker._deg ?? h;
      const deg = prev + ((((h - prev) % 360) + 540) % 360) - 180;
      marker._deg = deg;
      svg.style.transform = "rotate(" + deg + "deg)";
    } else if ((h === null) !== !svg) {
      marker._deg = h ?? undefined;
      marker.setIcon(this._carIcon());
    }
  }

  _updateMini(recenter) {
    const m = this._mini;
    if (!m) return;
    const { L } = this._lib;
    const id = this._config.entity;
    const st = this._hass && this._hass.states[id];
    const a = (st && st.attributes) || {};
    const lat = num(a.latitude), lon = num(a.longitude);
    const mini = this.shadowRoot.querySelector(".mini");
    mini.querySelector(".nopos").hidden = lat !== null && lon !== null;
    let where = "";
    if (st && !["unknown", "unavailable", "not_home"].includes(st.state)) {
      where = this._hass.formatEntityState ? this._hass.formatEntityState(st) : st.state;
    }
    mini.querySelector(".where").textContent = where;
    if (lat === null || lon === null) return;
    const ll = [lat, lon];
    if (!this._pin) {
      this._pin = L.marker(ll, { icon: this._carIcon(), keyboard: false }).addTo(m);
      this._pin.on("click", () => this._openLive());
      m.setView(ll, clamp(num(this._config.map_zoom) ?? 15, 3, 19));
      this._pinAt = ll;
      return;
    }
    const moved = this._pinAt && (Math.abs(this._pinAt[0] - lat) > 1e-6 || Math.abs(this._pinAt[1] - lon) > 1e-6);
    this._pin.setLatLng(ll);
    this._turn(this._pin);
    if (recenter || moved) m.panTo(ll, { animate: true });
    this._pinAt = ll;
  }

  _renderList() {
    if (!this._el) return;
    const s = this._summary;
    this._el.chips.innerHTML = s && s.count !== undefined
      ? [
          ["mdi:calendar-range", this.t("last", { n: s.days })],
          ["mdi:map-marker-distance", this.n(s.distance, 0) + " km"],
          ["mdi:car-clock", this.count(s.count)],
          ["mdi:lightning-bolt", (s.energy_estimated ? "≈ " : "") + this.n(s.energy, 1) + " kWh"],
        ].map(([i, v]) => '<span class="chip"><ha-icon icon="' + i + '"></ha-icon>' + esc(v) + "</span>").join("")
      : "";
    if (this._error) {
      this._el.list.innerHTML = '<div class="msg err">' + esc(this._error) + '<button data-retry>' + esc(this.t("retry")) + "</button></div>";
      this._el.more.hidden = true;
      return;
    }
    if (!this._loaded) return;
    if (!this._drives.length) {
      this._el.list.innerHTML = '<div class="msg">' + esc(this.t("none")) + "</div>";
      this._el.more.hidden = true;
      return;
    }
    const days = [];
    for (const d of this._drives) {
      const key = this.dayKey(d.start);
      let day = days[days.length - 1];
      if (!day || day.key !== key) days.push((day = { key, label: this.dayLabel(d.start), drives: [], km: 0 }));
      day.drives.push(d);
      day.km += d.distance || 0;
    }
    this._el.list.innerHTML = days.map((day) =>
      '<div class="day"><span class="d">' + esc(day.label) + "</span><span>" + esc(this.count(day.drives.length) + " · " + this.n(day.km, 1) + " km") + "</span></div>" +
      day.drives.map((d) =>
        '<div class="row" role="button" tabindex="0" data-id="' + d.id + '">' + thumb(d.shape) +
        '<div class="mid"><div class="route">' + esc(this.place(d.from)) + '<span class="arr">→</span>' + esc(this.place(d.to)) + "</div>" +
        '<div class="sub">' + esc(this.time(d.start) + "–" + this.time(d.end) + " · " + this.dur(d.duration_min)) + "</div></div>" +
        '<div class="right"><div class="km">' + esc(this.n(d.distance, 1) + " km") + "</div>" +
        '<div class="e2">' + esc((d.energy_estimated ? "≈ " : "") + this.n(d.energy, 1) + " kWh" + (d.efficiency ? " · " + this.n(d.efficiency, 0) + " Wh/km" : "")) + "</div></div></div>"
      ).join("")
    ).join("");
    this._el.more.hidden = !this._more;
  }

  // ---- full-window view ---------------------------------------------------------
  _fullOpen() {
    return !!(this._el && this._el.dialog && this._el.dialog.open);
  }

  // the small map, full-window: the car's current position, following it live
  async _openLive() {
    const dlg = this._el && this._el.dialog;
    if (!dlg || !this._lib) return;
    this._wanted = null;
    this._mode = "live";
    this._current = null;
    dlg.classList.add("live");
    dlg.querySelector(".busy").hidden = true;
    if (!dlg.open) dlg.showModal();
    this._renderLive(true);
  }

  _renderLive(recenter) {
    const dlg = this._el.dialog;
    const L = this._ensureMap();
    const id = this._config.entity;
    const st = this._hass && this._hass.states[id];
    const a = (st && st.attributes) || {};
    const lat = num(a.latitude), lon = num(a.longitude);
    dlg.querySelector(".f1").textContent = a.friendly_name ? a.friendly_name + " · " + this.t("now") : this.t("now");
    const where = st && !["unknown", "unavailable"].includes(st.state)
      ? (this._hass.formatEntityState ? this._hass.formatEntityState(st) : st.state) : "";
    const when = st && st.last_updated ? this.t("updated") + " " + this.time(st.last_updated) : "";
    dlg.querySelector(".f2").textContent = [where, when].filter(Boolean).join(" · ");    if (recenter) this._layer.clearLayers();
    if (lat === null || lon === null) return;
    const ll = [lat, lon];
    if (recenter || !this._livePin || !this._layer.hasLayer(this._livePin)) {
      this._livePin = L.marker(ll, { icon: this._carIcon(), keyboard: false }).addTo(this._layer);
      requestAnimationFrame(() => {
        this._map.invalidateSize();
        this._map.setView(ll, 16);
      });
    } else {
      this._livePin.setLatLng(ll);
      this._turn(this._livePin);
      this._map.panTo(ll, { animate: true });
    }
  }

  async _openFull(id) {
    const dlg = this._el && this._el.dialog;
    if (!dlg) return;
    if (!dlg.open) dlg.showModal();
    await this._showDrive(id);
  }

  async _step(dir) {
    const d = this._current;
    if (d && d[dir]) await this._showDrive(d[dir]);
  }

  async _showDrive(id) {
    const dlg = this._el.dialog;
    const busy = dlg.querySelector(".busy");
    busy.hidden = false;
    this._wanted = id;
    let drive, lib;
    try {
      [drive, lib] = await Promise.all([this._ws({ type: "drive", args: { drive_id: id } }), loadLeaflet()]);
    } catch (err) {
      busy.textContent = this.t("error") + ": " + ((err && err.message) || err);
      return;
    }
    if (this._wanted !== id || !dlg.open) return;
    busy.hidden = true;
    busy.textContent = this.t("loading");
    this._current = drive;
    this._lib = lib;
    this._mode = "drive";
    dlg.classList.remove("live");
    this._renderFull();
  }

  _ensureMap() {
    const { L } = this._lib;
    const dlg = this._el.dialog;
    this._leafletCss();
    if (!this._map) {
      const box = dlg.querySelector(".lf");
      this._map = L.map(box, { zoomControl: true, attributionControl: true, preferCanvas: true });
      this._layer = L.layerGroup().addTo(this._map);
      this._setTiles();
      this._ro = new ResizeObserver(() => this._map && this._map.invalidateSize());
      this._ro.observe(box);
    }
    return L;
  }

  // OpenStreetMap's standard tiles on both maps; in dark mode they are darkened with a CSS filter
  _setTiles() {
    const { L } = this._lib || {};
    if (!L) return;
    const dark = this._dark();
    this._darkKey = dark;
    for (const [map, key] of [[this._map, "_tiles"], [this._mini, "_miniTiles"]]) {
      if (!map) continue;
      if (this[key]) this[key].remove();
      this[key] = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        // Home Assistant pages send no Referer, and OpenStreetMap refuses tile requests without
        // one; the tiles send just the origin (their usage policy asks for a valid Referer)
        referrerPolicy: "strict-origin-when-cross-origin",
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
      }).addTo(map);
      map.getContainer().classList.toggle("dark", dark);
    }
  }

  _renderFull() {
    const d = this._current;
    const dlg = this._el.dialog;
    const L = this._ensureMap();
    dlg.querySelector(".f1").textContent = this.longDate(d.start) + " · " + this.time(d.start) + "–" + this.time(d.end);
    dlg.querySelector(".f2").textContent = this.place(d.from) + " → " + this.place(d.to);
    dlg.querySelector('[data-a="older"]').disabled = !d.older;
    dlg.querySelector('[data-a="newer"]').disabled = !d.newer;

    // the route, one polyline per run of points in the same speed band
    const p = d.points;
    const latlngs = p.lat.map((la, i) => [la, p.lon[i]]);
    this._layer.clearLayers();
    if (latlngs.length) {
      const halo = L.polyline(latlngs, { color: "#000", weight: 8, opacity: 0.25, interactive: false });
      halo.addTo(this._layer);
      let run = [latlngs[0]];
      let color = speedColor(p.speed[0]);
      for (let i = 1; i < latlngs.length; i++) {
        const c = speedColor(p.speed[i]);
        run.push(latlngs[i]);
        if (c !== color || i === latlngs.length - 1) {
          L.polyline(run, { color, weight: 5, opacity: 0.95, lineCap: "round", lineJoin: "round" }).addTo(this._layer);
          run = [latlngs[i]];
          color = c;
        }
      }
      const pin = (ll, fill, label) =>
        L.circleMarker(ll, { radius: 8, color: "#fff", weight: 3, fillColor: fill, fillOpacity: 1 }).bindTooltip(label).addTo(this._layer);
      pin(latlngs[0], "#43a047", this.t("from") + ": " + this.place(d.from) + " · " + this.time(d.start));
      pin(latlngs[latlngs.length - 1], "#e53935", this.t("to") + ": " + this.place(d.to) + " · " + this.time(d.end));
      this._cursor = L.marker(latlngs[0], {
        icon: L.divIcon({ className: "", html: '<div class="carpin arrow scrub"><svg viewBox="0 0 30 30"><path d="M15 2 L26 27 L15 21 L4 27 Z"/></svg></div>', iconSize: [30, 30], iconAnchor: [15, 15] }),
        interactive: false, keyboard: false, zIndexOffset: 1000,
      });
      requestAnimationFrame(() => {
        this._map.invalidateSize();
        this._map.fitBounds(L.latLngBounds(latlngs), { padding: [36, 36], maxZoom: 16 });
      });
    }

    // details
    const stat = (label, value) => '<div class="stat"><div class="l">' + esc(label) + '</div><div class="v">' + esc(value) + "</div></div>";
    const bat = d.battery_start !== null && d.battery_end !== null ? d.battery_start + " → " + d.battery_end + " %" : "–";
    const stats = [
      [this.t("distance"), this.n(d.distance, 1) + " km"],
      [this.t("duration"), this.dur(d.duration_min)],
      [this.t("avg"), this.n(d.speed_avg, 0) + " km/h"],
      [this.t("max"), this.n(d.speed_max, 0) + " km/h"],
      [this.t("energy"), (d.energy_estimated ? "≈ " : "") + this.n(d.energy, 2) + " kWh"],
      [this.t("consumption"), (d.energy_estimated ? "≈ " : "") + this.n(d.efficiency, 0) + " Wh/km"],
      [this.t("battery"), bat],
      [this.t("range"), this.n(d.range_used, 1) + " km"],
      [this.t("outside"), this.n(d.outside_temp, 1) + " °C"],
      [this.t("inside"), this.n(d.inside_temp, 1) + " °C"],
      [this.t("climb"), "↑ " + this.n(d.ascent, 0) + " m  ↓ " + this.n(d.descent, 0) + " m"],
      [this.t("powermax"), this.n(d.power_max, 0) + " kW"],
      [this.t("regen"), this.n(d.power_min === null ? null : Math.abs(Math.min(0, d.power_min)), 0) + " kW"],
      [this.t("odometer"), this.n(d.odometer_end, 0) + " km"],
    ];
    const place = (label, pl, iso, color) =>
      '<div class="place"><span class="dot" style="background:' + color + '"></span><div><div class="pl">' + esc(label + " · " + this.time(iso)) +
      '</div><div class="pn">' + esc(this.place(pl)) + "</div>" + (pl && pl.address && pl.address !== pl.label ? '<div class="pa">' + esc(pl.address) + "</div>" : "") + "</div></div>";
    const panel = dlg.querySelector(".panel");
    panel.innerHTML =
      '<div class="stats">' + stats.map(([l, v]) => stat(l, v)).join("") + "</div>" +
      '<div class="places">' + place(this.t("from"), d.from, d.start, "#43a047") + place(this.t("to"), d.to, d.end, "#e53935") + "</div>" +
      '<div class="charts">' + CHARTS.map(([key, unit, color]) => this._chart(key, unit, color)).join("") + "</div>" +
      '<div class="readout"></div>';
    panel.scrollTop = 0;
    const readout = panel.querySelector(".readout");
    panel.querySelectorAll(".chart svg").forEach((svg) => {
      const move = (e) => {
        const r = svg.getBoundingClientRect();
        const i = Math.round(clamp((e.clientX - r.left) / r.width, 0, 1) * (p.t.length - 1));
        this._hover(i, readout);
      };
      svg.addEventListener("pointermove", move);
      svg.addEventListener("pointerdown", move);
      // a mouse leaving the chart hides the marker; after a touch it stays where the finger left it
      svg.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") this._hover(null, readout); });
    });
  }

  _chart(key, unit, color) {
    const p = this._current.points;
    const vals = p[key];
    const n = vals.length;
    const ok = vals.filter((v) => v !== null && v !== undefined);
    if (n < 2 || !ok.length) return "";
    let lo = Math.min(...ok), hi = Math.max(...ok);
    if (key === "power") lo = Math.min(lo, 0);
    if (key === "speed" || key === "battery") lo = Math.min(lo, 0);
    if (hi - lo < 1) hi = lo + 1;
    const W = 1000, H = 64;
    const x = (i) => (i / (n - 1)) * W;
    const y = (v) => H - 2 - ((v - lo) / (hi - lo)) * (H - 4);
    let path = "", started = false;
    vals.forEach((v, i) => {
      if (v === null || v === undefined) return;
      path += (started ? "L" : "M") + x(i).toFixed(1) + " " + y(v).toFixed(1);
      started = true;
    });
    const base = y(Math.max(lo, Math.min(0, hi)));
    const area = path + "L" + W + " " + base.toFixed(1) + "L0 " + base.toFixed(1) + "Z";
    const zero = key === "power" && lo < 0 ? '<line class="zero" x1="0" x2="' + W + '" y1="' + y(0).toFixed(1) + '" y2="' + y(0).toFixed(1) + '"/>' : "";
    return '<div class="chart" data-k="' + key + '"><div class="ch"><span><b>' + esc(this.t(key)) + "</b> " + esc(unit) + "</span><span>" +
      esc(this.n(Math.min(...ok), 0) + " … " + this.n(Math.max(...ok), 0)) + "</span></div>" +
      '<svg viewBox="0 0 ' + W + " " + H + '" preserveAspectRatio="none">' + zero +
      '<path class="area" fill="' + color + '" d="' + area + '"/><path class="line" stroke="' + color + '" d="' + path + '"/>' +
      '<line class="cur" x1="-10" x2="-10" y1="0" y2="' + H + '"/></svg></div>';
  }

  _hover(i, readout) {
    const p = this._current && this._current.points;
    const dlg = this._el.dialog;
    const lines = dlg.querySelectorAll(".chart .cur");
    if (i === null || !p) {
      lines.forEach((l) => l.setAttribute("x1", "-10") || l.setAttribute("x2", "-10"));
      if (this._cursor) this._layer.removeLayer(this._cursor);
      readout.textContent = "";
      return;
    }
    const xv = ((i / (p.t.length - 1)) * 1000).toFixed(1);
    lines.forEach((l) => {
      l.setAttribute("x1", xv);
      l.setAttribute("x2", xv);
    });
    if (this._cursor) {
      this._cursor.setLatLng([p.lat[i], p.lon[i]]);
      if (!this._map.hasLayer(this._cursor)) this._layer.addLayer(this._cursor);
      const b = bearingAt(p, i);
      const svg = this._cursor.getElement() && this._cursor.getElement().querySelector("svg");
      if (svg && b !== null) svg.style.transform = "rotate(" + b.toFixed(0) + "deg)";
    }
    const parts = [this.time(new Date(p.t[i] * 1000).toISOString())];
    if (p.speed[i] !== null) parts.push(this.n(p.speed[i], 0) + " km/h");
    if (p.power[i] !== null) parts.push(this.n(p.power[i], 0) + " kW");
    if (p.elevation[i] !== null) parts.push(this.n(p.elevation[i], 0) + " m");
    if (p.battery[i] !== null) parts.push(this.n(p.battery[i], 0) + " %");
    readout.textContent = parts.join(" · ");
  }

  _closeFull() {
    this._wanted = null;
    this._mode = null;
    const dlg = this._el && this._el.dialog;
    if (!dlg) return;
    dlg.classList.remove("live");
    if (document.fullscreenElement === dlg) document.exitFullscreen().catch(() => {});
    if (dlg.open) dlg.close();
  }
}

if (!customElements.get("teslamate-drives-card")) {
  customElements.define("teslamate-drives-card", TeslaMateDrivesCard);
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: "teslamate-drives-card",
    name: "TeslaMate drives",
    description: "Drives recorded by TeslaMate; click one for a full-window map with its details and charts.",
    preview: false,
  });
}
