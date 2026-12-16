// Lovelace card showing the observatory roof in 3D, driven by entity state.
//
// It deliberately makes no network call of its own. The iframe this
// replaces loaded straight from SkyHub, so a dashboard opened away from
// home — where the browser can reach Home Assistant but not the Pi — showed
// nothing at all. Everything here comes from `hass`, which is already
// solved for remote access, and the roof keeps its last known position on
// screen even while SkyHub is unreachable.

const STATIC_BASE = "/skyhub_core_static";
// Carry the card's own version query over to the viewer, so an update of
// the integration also gets past the browser cache for the 3D bundle.
const VERSION_QUERY = (() => {
  try {
    return new URL(import.meta.url).search;
  } catch {
    return "";
  }
})();
const VIEWER_URL = `${STATIC_BASE}/skyhub-roof-3d.js${VERSION_QUERY}`;

// The viewer is imported lazily rather than at module scope. A top-level
// import that fails aborts the whole module, so customElements.define below
// never runs and Lovelace reports "Custom element doesn't exist" — naming
// the card, which is fine, instead of the file that actually failed.
// Loading it here keeps the card registered and able to say what went wrong.
let viewerPromise = null;
function loadViewer() {
  if (!viewerPromise) viewerPromise = import(VIEWER_URL);
  return viewerPromise;
}

const TEXT = {
  de: {
    open: "Offen",
    closed: "Geschlossen",
    opening: "Öffnet",
    closing: "Schließt",
    stopped: "Gestoppt",
    unavailable: "Nicht erreichbar",
    unknown: "Position unbekannt",
    stale: "nicht kalibriert",
    failed: "3D-Ansicht konnte nicht geladen werden",
  },
  en: {
    open: "Open",
    closed: "Closed",
    opening: "Opening",
    closing: "Closing",
    stopped: "Stopped",
    unavailable: "Unavailable",
    unknown: "Position unknown",
    stale: "uncalibrated",
    failed: "3D view failed to load",
  },
};

const STYLE = `
  :host { display: block; }
  ha-card { overflow: hidden; height: 100%; }
  .viewport { position: relative; height: var(--skyhub-roof-height, 280px); overflow: hidden; }
  .viewport.interactive { cursor: grab; }
  skyhub-roof-3d { display: block; height: 100%; }
  .overlay {
    position: absolute; left: 16px; right: 16px; bottom: 14px;
    display: flex; align-items: center; gap: 10px; pointer-events: none;
  }
  .pill {
    display: inline-flex; align-items: center; gap: 8px;
    padding: 6px 12px; border-radius: 999px;
    background: color-mix(in srgb, var(--card-background-color, #1c1c1c) 82%, transparent);
    backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px);
    color: var(--primary-text-color); font-size: 13px; font-weight: 600; white-space: nowrap;
  }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--dot, #94a3b8); flex: 0 0 8px; }
  .moving .dot { animation: pulse 1.1s ease-in-out infinite; }
  .note { font-weight: 500; color: var(--warning-color, #f59e0b); }
  .bar {
    flex: 1; height: 4px; border-radius: 999px; overflow: hidden;
    background: color-mix(in srgb, var(--primary-text-color) 14%, transparent);
  }
  .fill { height: 100%; width: 0; border-radius: inherit; background: var(--dot, #94a3b8); transition: width .6s ease; }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: .3; } }
`;

class SkyHubRoofCard extends HTMLElement {
  #element = null;
  #viewport = null;
  #pill = null;
  #label = null;
  #note = null;
  #fill = null;
  #config = {};
  #hass = null;
  #lastPercent = undefined;
  #failed = false;

  static getStubConfig(hass) {
    const cover = Object.keys(hass?.states ?? {}).find(
      (id) => id.startsWith("cover.") && hass.states[id].attributes.device_class === "shutter",
    );
    return { entity: cover ?? "cover.skyhub" };
  }

  setConfig(config) {
    if (!config?.entity || !config.entity.startsWith("cover.")) {
      throw new Error("Set `entity` to the roof cover, e.g. cover.skyhub");
    }
    // `interactive: true` lets the scene be orbited and zoomed. It is off by
    // default because a live scene swallows the scroll wheel: scrolling the
    // dashboard past the card would zoom the roof instead of moving the page.
    // `locked: false` is the older spelling of the same option.
    const interactive = config.interactive === true || config.locked === false;
    this.#config = { ...config, interactive };
    this.#render();
    this.#applyInteractive();
    this.style.setProperty("--skyhub-roof-height", `${Number(config.height) || 280}px`);
  }

  getCardSize() {
    return 5;
  }

  getGridOptions() {
    return { columns: 12, rows: "auto", min_columns: 4 };
  }

  set hass(hass) {
    this.#hass = hass;
    this.#update();
  }

  #t() {
    // `language: de` in the card config pins the labels; otherwise they
    // follow the language of the Home Assistant user.
    const lang = String(
      this.#config.language ?? this.#hass?.locale?.language ?? this.#hass?.language ?? "en",
    ).slice(0, 2);
    return TEXT[lang] ?? TEXT.en;
  }

  #update() {
    const hass = this.#hass;
    if (!hass || !this.#element) return;
    const t = this.#t();
    const state = hass.states[this.#config.entity];

    if (!state || state.state === "unavailable") {
      // Keep the last rendered position rather than snapping the roof to
      // an arbitrary one: an unreachable controller means the position is
      // unknown, not that the roof moved.
      this.#show(this.#failed ? t.failed : t.unavailable, "", "var(--error-color, #ef4444)", null, false);
      return;
    }

    const raw = state.attributes.current_position;
    const percent = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
    if (percent !== this.#lastPercent) {
      this.#lastPercent = percent;
      // Set the property, not the attribute. Attributes arrive as strings,
      // and Vue only casts attributes of props typed exactly `Number` —
      // `percent` is `[Number, null]`, so "42" stayed a string, failed the
      // viewer's Number.isFinite check and every update after the first
      // render was ignored. A property keeps the number a number.
      this.#element.percent = percent;
    }

    const s = state.state;
    const moving = s === "opening" || s === "closing";
    let label;
    let color;
    if (moving) {
      label = `${s === "opening" ? t.opening : t.closing}${percent == null ? "" : ` · ${percent} %`}`;
      color = "#60a5fa";
    } else if (percent === 0 || s === "closed") {
      label = t.closed;
      color = "#22c55e";
    } else if (percent === 100) {
      label = t.open;
      color = "#f59e0b";
    } else if (percent != null) {
      label = `${s === "open" ? t.open : t.stopped} · ${percent} %`;
      color = "#f59e0b";
    } else {
      label = t.unknown;
      color = "#94a3b8";
    }
    const note = state.attributes.position_stale === true ? t.stale : "";
    this.#show(this.#failed ? t.failed : label, note, color, percent, moving);
  }

  #show(label, note, color, percent, moving) {
    if (!this.#pill) return;
    this.style.setProperty("--dot", color);
    if (this.#label.textContent !== label) this.#label.textContent = label;
    if (this.#note.textContent !== note) this.#note.textContent = note;
    this.#note.hidden = !note;
    this.#pill.classList.toggle("moving", moving);
    this.#fill.style.width = `${percent == null ? 0 : percent}%`;
  }

  #applyInteractive() {
    if (!this.#element) return;
    const interactive = this.#config.interactive;
    // `locked` freezes OrbitControls inside the viewer; pointer-events lets
    // the page scroll normally even before the viewer has loaded.
    this.#element.locked = !interactive;
    this.#element.style.pointerEvents = interactive ? "auto" : "none";
    this.#viewport.classList.toggle("interactive", interactive);
  }

  #render() {
    if (this.#element) return;
    const root = this.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = STYLE;

    const card = document.createElement("ha-card");
    const viewport = document.createElement("div");
    viewport.className = "viewport";
    // Deliberately no tap action. The roof is driven from the dashboard's
    // own buttons, which ask for confirmation; a tap on the picture that
    // opened the cover dialog was a way round those confirmations.

    this.#element = document.createElement("skyhub-roof-3d");
    // Served by the integration, not from the SkyHub host — the whole
    // point of the card.
    this.#element.setAttribute("model-base", `${STATIC_BASE}/models`);

    const overlay = document.createElement("div");
    overlay.className = "overlay";
    this.#pill = document.createElement("span");
    this.#pill.className = "pill";
    this.#pill.setAttribute("role", "status");
    const dot = document.createElement("span");
    dot.className = "dot";
    this.#label = document.createElement("span");
    this.#note = document.createElement("span");
    this.#note.className = "note";
    this.#note.hidden = true;
    this.#pill.append(dot, this.#label, this.#note);
    const bar = document.createElement("div");
    bar.className = "bar";
    this.#fill = document.createElement("div");
    this.#fill.className = "fill";
    bar.append(this.#fill);
    overlay.append(this.#pill, bar);

    viewport.append(this.#element, overlay);
    card.append(viewport);
    root.append(style, card);
    this.#viewport = viewport;

    loadViewer().then(
      () => this.#update(),
      (error) => {
        // Name the file that failed in the console. The card stays
        // registered either way, so the dashboard shows this rather than a
        // missing-element message pointing at the wrong thing.
        this.#failed = true;
        this.#update();
        console.error(`skyhub-roof-card: could not load the viewer from ${VIEWER_URL}`, error);
      },
    );
  }
}

customElements.define("skyhub-roof-card", SkyHubRoofCard);

window.customCards = window.customCards || [];
window.customCards.push({
  type: "skyhub-roof-card",
  name: "SkyHub Roof 3D",
  description: "The observatory roof in 3D, driven by the cover entity.",
  preview: false,
});
