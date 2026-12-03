/**
 * Controlador de mapa interativo (Leaflet) do Pilot Pro.
 * Gerencia camadas base, desenho/edicao de poligono e polilinha,
 * ponto de decolagem arrastavel, renderizacao multi-bateria, marcador de hover
 * e parser de coordenadas (Google Earth / Maps).
 */

const ROUTE_COLORS = ['#00d992', '#38bdf8', '#f59e0b', '#a78bfa'];

const DEFAULT_CENTER = [-3.964863, -38.377869];
const DEFAULT_ZOOM = 12;

/**
 * Converte uma unica coordenada (decimal com ou sem simbolo de grau, ou GMS/DMS) em numero.
 * @param {string} raw
 * @returns {number|null}
 */
export function parseSingleCoordinate(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    return null;
  }
  const str = String(raw)
    .trim()
    .replace(/[º°]/g, '°')
    .replace(/[′’']/g, "'")
    .replace(/[″”"]/g, '"');

  if (!str) return null;

  // Tenta formato GMS / DMS: ex. 3°57'53.5"S ou 3° 57' 53.5" S
  const dmsRegex = /^([+-]?\d+(?:\.\d+)?)\s*(?:°|d)\s*(?:(\d+(?:\.\d+)?)\s*(?:'|m)\s*)?(?:(\d+(?:\.\d+)?)\s*(?:"|s)\s*)?([NSEWO])?$/i;
  const dmsMatch = str.match(dmsRegex);
  if (dmsMatch && (dmsMatch[2] !== undefined || dmsMatch[3] !== undefined || dmsMatch[4] !== undefined)) {
    const deg = Number(dmsMatch[1]);
    const min = dmsMatch[2] !== undefined ? Number(dmsMatch[2]) : 0;
    const sec = dmsMatch[3] !== undefined ? Number(dmsMatch[3]) : 0;
    if (!Number.isFinite(deg) || !Number.isFinite(min) || !Number.isFinite(sec)) {
      return null;
    }
    if (min < 0 || min >= 60 || sec < 0 || sec >= 60) {
      return null;
    }
    const sign = deg < 0 ? -1 : 1;
    let value = sign * (Math.abs(deg) + min / 60 + sec / 3600);
    const hemi = dmsMatch[4] ? dmsMatch[4].toUpperCase() : '';
    if (hemi === 'S' || hemi === 'W' || hemi === 'O') {
      value = -Math.abs(value);
    } else if (hemi === 'N' || hemi === 'E') {
      value = Math.abs(value);
    }
    return Number.isFinite(value) ? value : null;
  }

  // Formato decimal com opcional ° e hemisferio N/S/E/W/O
  const decRegex = /^([NSEWO])?\s*([+-]?\d+(?:\.\d+)?)\s*°?\s*([NSEWO])?$/i;
  const decMatch = str.match(decRegex);
  if (!decMatch) return null;

  let value = Number(decMatch[2]);
  if (!Number.isFinite(value)) return null;

  const hemi = (decMatch[1] || decMatch[3] || '').toUpperCase();
  if (hemi === 'S' || hemi === 'W' || hemi === 'O') {
    value = -Math.abs(value);
  } else if (hemi === 'N' || hemi === 'E') {
    value = Math.abs(value);
  }
  return value;
}

/**
 * Interpreta um par de coordenadas colado do Google Earth ou Google Maps.
 * Suporta graus decimais (com ou sem °) e formato GMS/DMS.
 * @param {string} text
 * @returns {{lat: number, lon: number}|null}
 */
export function parseCoordinatePair(text) {
  if (typeof text !== 'string') return null;
  const normalized = text
    .trim()
    .replace(/[º°]/g, '°')
    .replace(/[′’']/g, "'")
    .replace(/[″”"]/g, '"')
    .replace(/\s+/g, ' ');

  if (!normalized) return null;

  // 1. Tenta extrair dois tokens DMS/GMS na mesma string (ex: 3°57'53.5"S 38°22'40.3"W)
  const dmsTokenRegex = /[+-]?\d+(?:\.\d+)?\s*(?:°|d)\s*\d+(?:\.\d+)?\s*(?:'|m)\s*(?:\d+(?:\.\d+)?\s*(?:"|s)\s*)?[NSEWO]?/gi;
  const dmsTokens = normalized.match(dmsTokenRegex);
  if (dmsTokens && dmsTokens.length === 2) {
    const lat = parseSingleCoordinate(dmsTokens[0]);
    const lon = parseSingleCoordinate(dmsTokens[1]);
    if (lat !== null && lon !== null && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
      return { lat, lon };
    }
  }

  // 2. Separacao explicita por virgula ou ponto-e-virgula
  let parts = null;
  if (normalized.includes(',')) {
    parts = normalized.split(',').map((s) => s.trim()).filter(Boolean);
  } else if (normalized.includes(';')) {
    parts = normalized.split(';').map((s) => s.trim()).filter(Boolean);
  } else {
    parts = normalized.split(/\s+/).filter(Boolean);
  }

  if (!parts || parts.length !== 2) {
    return null;
  }

  const lat = parseSingleCoordinate(parts[0]);
  const lon = parseSingleCoordinate(parts[1]);
  if (lat === null || lon === null) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;

  return { lat, lon };
}

/**
 * Setas de yaw (D4b): uma por linha obliqua, no ponto medio, apontando para onde a camera olha.
 * Mesma fonte do WPML: o headingDeg dos waypoints da linha (nao o azimute de deslocamento).
 * @param {Array<{lineIndex:number, passIndex?:number, midpoint?:{lat:number, lon:number}}>} lines
 * @param {Array<{lineIndex:number, headingDeg?:number|null}>} waypoints
 * @returns {Array<{lat:number, lon:number, rotationDeg:number, lineIndex:number, passIndex:number}>}
 */
export function buildYawArrows(lines, waypoints) {
  const headingByLine = new Map();
  (waypoints || []).forEach((wp) => {
    if (Number.isFinite(wp.headingDeg) && !headingByLine.has(wp.lineIndex)) {
      headingByLine.set(wp.lineIndex, wp.headingDeg);
    }
  });
  return (lines || [])
    .filter((line) => line.midpoint && headingByLine.has(line.lineIndex))
    .map((line) => ({
      lat: line.midpoint.lat,
      lon: line.midpoint.lon,
      rotationDeg: headingByLine.get(line.lineIndex),
      lineIndex: line.lineIndex,
      passIndex: line.passIndex ?? 1
    }));
}

const MAP_MAX_ZOOM = 21;
/** Zoom a partir do qual todos os numeros RC aparecem; abaixo, so os que nao colidem. */
const RC_ALL_ZOOM = 17;
/** Distancia minima (px) entre ancoras de rotulos no mapa. */
const LABEL_MIN_PX = 24;
const FALLBACK_MAX_LEVELS_UP = 4;

/**
 * Camada raster que, quando o tile nao existe (404), desenha o recorte ampliado do tile ancestral.
 * A Esri devolve a imagem "Map data not yet available" onde nao ha zoom alto; com blankTile=false
 * ela responde 404 e esta camada cai para o maior zoom disponivel naquela regiao.
 */
function createFallbackTileLayer(urlTemplate, options) {
  const L = globalThis.L;
  const FallbackLayer = L.GridLayer.extend({
    createTile(coords, done) {
      const size = this.getTileSize();
      const tile = document.createElement('canvas');
      tile.width = size.x;
      tile.height = size.y;
      const ctx = tile.getContext('2d');

      const tryLevel = (levelsUp) => {
        const factor = 2 ** levelsUp;
        const img = new Image();
        img.onload = () => {
          const sw = img.width / factor;
          const sh = img.height / factor;
          ctx.drawImage(img, (coords.x % factor) * sw, (coords.y % factor) * sh, sw, sh, 0, 0, size.x, size.y);
          done(null, tile);
        };
        img.onerror = () => {
          if (levelsUp < FALLBACK_MAX_LEVELS_UP && coords.z - levelsUp > 0) {
            tryLevel(levelsUp + 1);
          } else {
            done(new Error('Tile indisponivel'), tile);
          }
        };
        img.src = L.Util.template(urlTemplate, {
          x: Math.floor(coords.x / factor),
          y: Math.floor(coords.y / factor),
          z: coords.z - levelsUp
        });
      };

      tryLevel(0);
      return tile;
    }
  });
  return new FallbackLayer(options);
}

function createBaseLayers(maptilerKey) {
  const L = globalThis.L;

  const esriImagery = createFallbackTileLayer(
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}?blankTile=false',
    {
      attribution: 'Tiles &copy; Esri',
      maxZoom: MAP_MAX_ZOOM,
      maxNativeZoom: 19
    }
  );

  const esriBoundaries = L.tileLayer(
    'https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
    {
      attribution: '&copy; Esri',
      maxZoom: MAP_MAX_ZOOM,
      maxNativeZoom: 17,
      opacity: 0.92
    }
  );

  const esriTransport = L.tileLayer(
    'https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}',
    {
      attribution: '&copy; Esri',
      maxZoom: MAP_MAX_ZOOM,
      maxNativeZoom: 17,
      opacity: 0.55
    }
  );

  const esriLabelsGroup = L.layerGroup([esriTransport, esriBoundaries]);
  const esriComposite = L.layerGroup([esriImagery, esriLabelsGroup]);

  // Esri Dark Gray Canvas (gratuito e sem chave; substitui Carto Dark que passou a retornar placeholder de API key)
  const darkBase = L.tileLayer(
    'https://services.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
    {
      attribution: 'Tiles &copy; Esri',
      maxZoom: MAP_MAX_ZOOM,
      maxNativeZoom: 16
    }
  );
  const darkRef = L.tileLayer(
    'https://services.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
    {
      attribution: '&copy; Esri',
      maxZoom: MAP_MAX_ZOOM,
      maxNativeZoom: 16
    }
  );
  const darkComposite = L.layerGroup([darkBase, darkRef]);

  const layers = {
    esri: {
      key: 'esri',
      label: 'Satelite Hibrido (Esri + Cidades)',
      layer: esriComposite,
      labelsLayer: esriLabelsGroup
    },
    'carto-dark': {
      key: 'carto-dark',
      label: 'Mapa Escuro (Esri Dark Gray)',
      layer: darkComposite
    },
    osm: {
      key: 'osm',
      label: 'Mapa (OpenStreetMap)',
      layer: L.tileLayer(
        'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
        {
          attribution: '&copy; OpenStreetMap contributors',
          maxZoom: MAP_MAX_ZOOM,
          maxNativeZoom: 19
        }
      )
    }
  };

  if (typeof maptilerKey === 'string' && maptilerKey.trim().length > 0) {
    layers.maptiler = {
      key: 'maptiler',
      label: 'Satelite (MapTiler)',
      layer: L.tileLayer(
        `https://api.maptiler.com/maps/satellite/{z}/{x}/{y}.jpg?key=${encodeURIComponent(maptilerKey.trim())}`,
        {
          attribution: '&copy; MapTiler &copy; OpenStreetMap',
          maxZoom: MAP_MAX_ZOOM,
          maxNativeZoom: 20
        }
      )
    };
  }

  return layers;
}

function createVertexIcon(index) {
  const L = globalThis.L;
  return L.divIcon({
    className: 'ppr-vertex-icon',
    html: `<span class="ppr-vertex-dot" title="Vertice ${index + 1} (arraste para mover, clique direito para remover)" style="display:block;width:14px;height:14px;border-radius:50%;background:#ffffff;border:2px solid #101010;box-sizing:border-box;cursor:grab;"></span>`,
    iconSize: [14, 14],
    iconAnchor: [7, 7]
  });
}

function createMidpointIcon() {
  const L = globalThis.L;
  return L.divIcon({
    className: 'ppr-midpoint-icon',
    html: '<span class="ppr-midpoint-dot" title="Clique para inserir vertice intermediario" style="display:block;width:10px;height:10px;border-radius:50%;background:rgba(0,217,146,0.75);border:1.5px solid #101010;box-sizing:border-box;cursor:pointer;"></span>',
    iconSize: [10, 10],
    iconAnchor: [5, 5]
  });
}

function createTakeoffIcon(isSuggested) {
  const L = globalThis.L;
  const cls = isSuggested ? 'ppr-takeoff-pin is-suggested' : 'ppr-takeoff-pin';
  const bg = isSuggested ? '#f59e0b' : '#00d992';
  const border = isSuggested ? '#fde68a' : '#101010';
  return L.divIcon({
    className: 'ppr-takeoff-icon',
    html: `<div class="${cls}" title="Ponto de decolagem (arraste para ajustar)" style="display:flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:50%;background:${bg};color:#101010;border:2px solid ${border};font-weight:700;font-size:13px;font-family:Inter,sans-serif;box-sizing:border-box;cursor:grab;">H</div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14]
  });
}

function extractVerticesFromGeoJson(geojson, fallbackType = 'polygon') {
  if (!geojson || typeof geojson !== 'object') {
    return { geometryType: fallbackType, vertices: [] };
  }

  let geometry = geojson;
  if (geojson.type === 'FeatureCollection' && Array.isArray(geojson.features) && geojson.features.length > 0) {
    geometry = geojson.features[0].geometry;
  } else if (geojson.type === 'Feature') {
    geometry = geojson.geometry;
  }

  if (!geometry || !Array.isArray(geometry.coordinates)) {
    return { geometryType: fallbackType, vertices: [] };
  }

  if (geometry.type === 'Polygon') {
    const ring = geometry.coordinates[0] || [];
    const coords = ring.slice();
    if (coords.length > 1) {
      const first = coords[0];
      const last = coords[coords.length - 1];
      if (first[0] === last[0] && first[1] === last[1]) {
        coords.pop();
      }
    }
    return {
      geometryType: 'polygon',
      vertices: coords.map((c) => ({ lat: Number(c[1]), lon: Number(c[0]) }))
        .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon))
    };
  }

  if (geometry.type === 'MultiPolygon') {
    const ring = (geometry.coordinates[0] && geometry.coordinates[0][0]) || [];
    const coords = ring.slice();
    if (coords.length > 1) {
      const first = coords[0];
      const last = coords[coords.length - 1];
      if (first[0] === last[0] && first[1] === last[1]) {
        coords.pop();
      }
    }
    return {
      geometryType: 'polygon',
      vertices: coords.map((c) => ({ lat: Number(c[1]), lon: Number(c[0]) }))
        .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon))
    };
  }

  if (geometry.type === 'LineString') {
    return {
      geometryType: 'line',
      vertices: geometry.coordinates
        .map((c) => ({ lat: Number(c[1]), lon: Number(c[0]) }))
        .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon))
    };
  }

  return { geometryType: fallbackType, vertices: [] };
}

export class MapController {
  constructor(container, options = {}) {
    if (!globalThis.L) {
      throw new Error('Biblioteca Leaflet (L) nao carregada.');
    }

    const L = globalThis.L;
    this.container = typeof container === 'string'
      ? document.getElementById(container)
      : container;

    if (!this.container) {
      throw new Error('Container do mapa nao encontrado.');
    }

    this.callbacks = {
      onGeometryChange: options.onGeometryChange || (() => {}),
      onTakeoffChange: options.onTakeoffChange || (() => {}),
      onModeChange: options.onModeChange || (() => {}),
      onBaseLayerChange: options.onBaseLayerChange || (() => {}),
      onMapClick: options.onMapClick || (() => {})
    };

    const maptilerKey = options.maptilerKey !== undefined
      ? options.maptilerKey
      : (globalThis.CONFIG && globalThis.CONFIG.MAPTILER_KEY) || '';

    this.map = L.map(this.container, {
      center: options.center || DEFAULT_CENTER,
      zoom: options.zoom || DEFAULT_ZOOM,
      zoomControl: false,
      preferCanvas: true,
      maxZoom: MAP_MAX_ZOOM
    });

    L.control.zoom({ position: 'bottomleft' }).addTo(this.map);

    this.baseLayers = createBaseLayers(maptilerKey);
    this.activeBaseLayerKey = 'esri';
    this.esriLabelsVisible = true;
    this.baseLayers.esri.layer.addTo(this.map);

    this.geometryLayer = L.layerGroup().addTo(this.map);
    this.handlesLayer = L.layerGroup().addTo(this.map);
    this.routeLayer = L.layerGroup().addTo(this.map);
    this.takeoffLayer = L.layerGroup().addTo(this.map);
    this.overlayLayer = L.layerGroup().addTo(this.map);
    this.labelLayer = L.layerGroup().addTo(this.map);
    this._labelData = null;
    this.map.on('zoomend', () => this._placeLabels());

    this.mode = 'draw-polygon';
    this.geometryType = 'polygon';
    this.vertices = [];
    this.takeoffPoint = null;
    this.takeoffIsSuggested = false;
    this.takeoffMarker = null;
    this.hoverMarker = null;
    this.userLocationMarker = null;

    this._handleMapClick = this._onMapClick.bind(this);
    this.map.on('click', this._handleMapClick);

    this._updateCursor();
  }

  getAvailableBaseLayers() {
    return Object.values(this.baseLayers).map((entry) => ({
      key: entry.key,
      label: entry.label
    }));
  }

  setBaseLayer(layerKey) {
    if (!this.baseLayers[layerKey] || layerKey === this.activeBaseLayerKey) {
      return this.activeBaseLayerKey;
    }

    const current = this.baseLayers[this.activeBaseLayerKey];
    if (current && this.map.hasLayer(current.layer)) {
      this.map.removeLayer(current.layer);
    }

    this.baseLayers[layerKey].layer.addTo(this.map);
    this.activeBaseLayerKey = layerKey;

    if (layerKey === 'esri') {
      this._syncEsriLabels();
    }

    this.callbacks.onBaseLayerChange(layerKey);
    return layerKey;
  }

  setEsriLabelsVisible(visible) {
    this.esriLabelsVisible = Boolean(visible);
    this._syncEsriLabels();
  }

  _syncEsriLabels() {
    const esriEntry = this.baseLayers.esri;
    if (!esriEntry || !esriEntry.labelsLayer) return;
    const hasLabels = esriEntry.layer.hasLayer(esriEntry.labelsLayer);
    if (this.esriLabelsVisible && !hasLabels) {
      esriEntry.layer.addLayer(esriEntry.labelsLayer);
    } else if (!this.esriLabelsVisible && hasLabels) {
      esriEntry.layer.removeLayer(esriEntry.labelsLayer);
    }
  }

  setMode(mode) {
    const allowed = ['select', 'draw-polygon', 'draw-line', 'takeoff'];
    if (!allowed.includes(mode)) {
      return;
    }

    // Modo takeoff preserva integralmente vertices, poligono/corredor e rotas
    if (mode === 'draw-polygon' && this.geometryType !== 'polygon') {
      this.geometryType = 'polygon';
      this._renderEditableGeometry();
    } else if (mode === 'draw-line' && this.geometryType !== 'line') {
      this.geometryType = 'line';
      this._renderEditableGeometry();
    }

    this.mode = mode;
    this._updateCursor();
    this.callbacks.onModeChange(mode);
  }

  setGeometryType(geometryType, { clearIfChanged = false } = {}) {
    if (geometryType !== 'polygon' && geometryType !== 'line') {
      return;
    }
    const changed = this.geometryType !== geometryType;
    this.geometryType = geometryType;
    if (changed && clearIfChanged) {
      this.vertices = [];
      this._emitGeometryChange();
    }
    this._renderEditableGeometry();
  }

  _updateCursor() {
    if (!this.container) return;
    if (this.mode === 'draw-polygon' || this.mode === 'draw-line' || this.mode === 'takeoff') {
      this.container.style.cursor = 'crosshair';
    } else {
      this.container.style.cursor = '';
    }
  }

  _onMapClick(event) {
    const { lat, lng } = event.latlng;
    this.callbacks.onMapClick({ lat, lon: lng, mode: this.mode });

    if (this.mode === 'takeoff') {
      this.setTakeoffPoint({ lat, lon: lng }, { isSuggested: false, emit: true });
      return;
    }

    if (this.mode === 'draw-polygon' || this.mode === 'draw-line') {
      this.geometryType = this.mode === 'draw-line' ? 'line' : 'polygon';
      this.vertices.push({ lat, lon: lng });
      this._renderEditableGeometry();
      this._emitGeometryChange();
    }
  }

  getGeometry() {
    if (this.geometryType === 'polygon') {
      if (this.vertices.length < 3) return null;
      const ring = this.vertices.map((v) => [v.lon, v.lat]);
      ring.push([this.vertices[0].lon, this.vertices[0].lat]);
      return {
        type: 'Feature',
        properties: { geometryType: 'polygon' },
        geometry: {
          type: 'Polygon',
          coordinates: [ring]
        }
      };
    }

    if (this.vertices.length < 2) return null;
    return {
      type: 'Feature',
      properties: { geometryType: 'line' },
      geometry: {
        type: 'LineString',
        coordinates: this.vertices.map((v) => [v.lon, v.lat])
      }
    };
  }

  getVertexCount() {
    return this.vertices.length;
  }

  hasGeometry() {
    return this.vertices.length > 0;
  }

  setGeometry(geojson, { fit = false, emit = false } = {}) {
    const extracted = extractVerticesFromGeoJson(geojson, this.geometryType);
    this.geometryType = extracted.geometryType;
    this.vertices = extracted.vertices;
    this._renderEditableGeometry();
    if (fit && this.vertices.length > 0) {
      this.fitToGeometry(this.getGeometry());
    }
    if (emit) {
      this._emitGeometryChange();
    }
  }

  removeVertex(index) {
    if (index < 0 || index >= this.vertices.length) return;
    this.vertices.splice(index, 1);
    this._renderEditableGeometry();
    this._emitGeometryChange();
  }

  removeLastVertex() {
    if (this.vertices.length === 0) return;
    this.vertices.pop();
    this._renderEditableGeometry();
    this._emitGeometryChange();
  }

  clearGeometry() {
    this.vertices = [];
    this._renderEditableGeometry();
    this.clearMissionParts();
    this.setHoverMarker(null);
    this._emitGeometryChange();
  }

  _emitGeometryChange() {
    this.callbacks.onGeometryChange(this.getGeometry(), this.geometryType, this.vertices.length);
  }

  _renderEditableGeometry() {
    const L = globalThis.L;
    this.geometryLayer.clearLayers();
    this.handlesLayer.clearLayers();

    if (this.vertices.length === 0) {
      return;
    }

    const latLngs = this.vertices.map((v) => [v.lat, v.lon]);

    if (this.geometryType === 'polygon' && latLngs.length >= 3) {
      L.polygon(latLngs, {
        color: '#ffffff',
        weight: 2,
        opacity: 0.9,
        fillColor: '#00d992',
        fillOpacity: 0.12
      }).addTo(this.geometryLayer);
    } else if (latLngs.length >= 2) {
      L.polyline(latLngs, {
        color: '#ffffff',
        weight: 2.5,
        opacity: 0.9,
        dashArray: this.geometryType === 'polygon' ? '6 6' : null
      }).addTo(this.geometryLayer);
    }

    // Marcadores de vertices arrastaveis
    this.vertices.forEach((vertex, idx) => {
      const marker = L.marker([vertex.lat, vertex.lon], {
        icon: createVertexIcon(idx),
        draggable: true,
        zIndexOffset: 500
      });

      marker.on('drag', (ev) => {
        const pos = ev.target.getLatLng();
        this.vertices[idx] = { lat: pos.lat, lon: pos.lng };
        this._renderShapeOnly();
      });

      marker.on('dragend', (ev) => {
        const pos = ev.target.getLatLng();
        this.vertices[idx] = { lat: pos.lat, lon: pos.lng };
        this._renderEditableGeometry();
        this._emitGeometryChange();
      });

      marker.on('contextmenu', (ev) => {
        L.DomEvent.stopPropagation(ev);
        L.DomEvent.preventDefault(ev);
        this.removeVertex(idx);
      });

      marker.addTo(this.handlesLayer);
    });

    // Marcadores intermediarios para inserir novos vertices
    const segmentCount = this.geometryType === 'polygon'
      ? (this.vertices.length >= 3 ? this.vertices.length : this.vertices.length - 1)
      : this.vertices.length - 1;

    for (let i = 0; i < segmentCount; i += 1) {
      const a = this.vertices[i];
      const b = this.vertices[(i + 1) % this.vertices.length];
      if (!a || !b) continue;
      const midLat = (a.lat + b.lat) / 2;
      const midLon = (a.lon + b.lon) / 2;

      const midMarker = L.marker([midLat, midLon], {
        icon: createMidpointIcon(),
        zIndexOffset: 400
      });

      midMarker.on('click', (ev) => {
        L.DomEvent.stopPropagation(ev);
        this.vertices.splice(i + 1, 0, { lat: midLat, lon: midLon });
        this._renderEditableGeometry();
        this._emitGeometryChange();
      });

      midMarker.addTo(this.handlesLayer);
    }
  }

  _renderShapeOnly() {
    const L = globalThis.L;
    this.geometryLayer.clearLayers();
    const latLngs = this.vertices.map((v) => [v.lat, v.lon]);
    if (this.geometryType === 'polygon' && latLngs.length >= 3) {
      L.polygon(latLngs, {
        color: '#ffffff',
        weight: 2,
        opacity: 0.9,
        fillColor: '#00d992',
        fillOpacity: 0.12
      }).addTo(this.geometryLayer);
    } else if (latLngs.length >= 2) {
      L.polyline(latLngs, {
        color: '#ffffff',
        weight: 2.5,
        opacity: 0.9
      }).addTo(this.geometryLayer);
    }
  }

  setTakeoffPoint(point, { isSuggested = false, emit = false } = {}) {
    const L = globalThis.L;
    if (!point || !Number.isFinite(Number(point.lat)) || !Number.isFinite(Number(point.lon))) {
      this.clearTakeoffPoint();
      return;
    }

    const lat = Number(point.lat);
    const lon = Number(point.lon);
    this.takeoffPoint = { lat, lon, isManual: !isSuggested };
    this.takeoffIsSuggested = Boolean(isSuggested);

    this.takeoffLayer.clearLayers();
    this.takeoffMarker = L.marker([lat, lon], {
      icon: createTakeoffIcon(this.takeoffIsSuggested),
      draggable: true,
      zIndexOffset: 800
    });

    this.takeoffMarker.on('dragend', (ev) => {
      const pos = ev.target.getLatLng();
      this.takeoffPoint = { lat: pos.lat, lon: pos.lng, isManual: true };
      this.takeoffIsSuggested = false;
      this.takeoffMarker.setIcon(createTakeoffIcon(false));
      this.callbacks.onTakeoffChange(this.takeoffPoint);
    });

    this.takeoffMarker.bindTooltip(
      this.takeoffIsSuggested
        ? 'Decolagem sugerida (arraste para confirmar)'
        : 'Ponto de decolagem (Home)',
      { direction: 'top', offset: [0, -14] }
    );

    this.takeoffMarker.addTo(this.takeoffLayer);

    if (emit) {
      this.callbacks.onTakeoffChange(this.takeoffPoint);
    }
  }

  clearTakeoffPoint() {
    this.takeoffPoint = null;
    this.takeoffIsSuggested = false;
    this.takeoffMarker = null;
    this.takeoffLayer.clearLayers();
  }

  /**
   * Desenha a rota: cor = bateria (part.color), estilo = grade (G1 continua, G2 tracejada).
   * options.route { waypoints, lines, passes } (setas de yaw e contorno estendido), options.batteryMarkers
   * [{lat, lon, label, title, color}], options.rcLabels [{lat, lon, text, passIndex}]. Filtro via setPassFilter.
   */
  renderMissionParts(parts = [], options = {}) {
    this._lastRender = { parts, options };
    const L = globalThis.L;
    this.routeLayer.clearLayers();

    if (!Array.isArray(parts) || parts.length === 0) {
      this._labelData = null;
      this.labelLayer.clearLayers();
      return;
    }

    const takeoff = options.takeoffPoint || this.takeoffPoint;
    const filter = this.passFilter || 'all';
    const showPass = (p) => filter === 'all' || filter === (p ?? 1);
    const route = options.route || null;
    const clean = (text) => String(text ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    // Contorno estendido da obliqua (traco-ponto), sem preenchimento
    if (route && Array.isArray(route.passes)) {
      const seen = new Set();
      route.passes.forEach((pass) => {
        if (!pass.extendedAreaGeoJson || !showPass(pass.passIndex)) return;
        const key = JSON.stringify(pass.extendedAreaGeoJson.geometry);
        if (seen.has(key)) return;
        seen.add(key);
        L.geoJSON(pass.extendedAreaGeoJson, {
          style: { color: '#f4f4f5', weight: 1.2, opacity: 0.7, fill: false, dashArray: '10 4 2 4' },
          interactive: false
        }).addTo(this.routeLayer);
      });
    }

    parts.forEach((part, idx) => {
      const waypoints = Array.isArray(part.waypoints) ? part.waypoints : [];
      if (waypoints.length < 2) return;

      const color = part.color || ROUTE_COLORS[idx % ROUTE_COLORS.length];
      const latLngs = waypoints.map((wp) => [wp.lat, wp.lon]);
      const partNum = part.partIndex || (idx + 1);
      const name = part.label || `Parte ${partNum}`;

      // Linha de transito decolagem -> inicio e fim -> decolagem
      if (filter === 'all' && takeoff && Number.isFinite(takeoff.lat) && Number.isFinite(takeoff.lon)) {
        L.polyline([[takeoff.lat, takeoff.lon], latLngs[0]], {
          color, weight: 1.5, opacity: 0.5, dashArray: '4 6'
        }).addTo(this.routeLayer);
        L.polyline([latLngs[latLngs.length - 1], [takeoff.lat, takeoff.lon]], {
          color, weight: 1.5, opacity: 0.4, dashArray: '4 6'
        }).addTo(this.routeLayer);
      }

      const durationText = Number.isFinite(part.durationMin) ? ` (${part.durationMin.toFixed(1)} min)` : '';
      const tooltip = `${name}: ${waypoints.length} waypoints${durationText}`;

      // Trechos consecutivos da mesma grade viram uma polilinha; a perna de transicao leva o estilo da grade de destino
      let run = [latLngs[0]];
      let runPass = waypoints[1].passIndex ?? 1;
      const flush = () => {
        if (run.length >= 2 && showPass(runPass)) {
          L.polyline(run, {
            color,
            weight: 2.5,
            opacity: 0.95,
            dashArray: runPass === 2 ? '8 6' : null
          }).bindTooltip(tooltip, { sticky: true }).addTo(this.routeLayer);
        }
      };
      for (let i = 1; i < waypoints.length; i += 1) {
        const pass = waypoints[i].passIndex ?? 1;
        if (pass !== runPass) {
          flush();
          run = [latLngs[i - 1]];
          runPass = pass;
        }
        run.push(latLngs[i]);
      }
      flush();

      if (filter !== 'all') return;

      L.circleMarker(latLngs[0], {
        radius: 5, color: '#101010', weight: 2, fillColor: color, fillOpacity: 1
      }).bindTooltip(`Inicio ${name}`, { direction: 'top' }).addTo(this.routeLayer);

      L.circleMarker(latLngs[latLngs.length - 1], {
        radius: 4, color, weight: 2, fillColor: '#101010', fillOpacity: 1
      }).bindTooltip(`Fim ${name}`, { direction: 'top' }).addTo(this.routeLayer);
    });

    // Setas de yaw: desenhadas ja no angulo final (sem animacao de giro)
    if (route) {
      buildYawArrows(route.lines, route.waypoints).forEach((arrow) => {
        if (!showPass(arrow.passIndex)) return;
        L.marker([arrow.lat, arrow.lon], {
          icon: L.divIcon({
            className: 'ppr-yaw-arrow-icon',
            html: `<svg width="22" height="22" viewBox="-11 -11 22 22" style="transform: rotate(${Number(arrow.rotationDeg)}deg);" aria-hidden="true"><path d="M0 -10 L6 5 L0 2 L-6 5 Z" fill="#f4f4f5" stroke="#101010" stroke-width="1.5" stroke-linejoin="round"/></svg>`,
            iconSize: [22, 22],
            iconAnchor: [11, 11]
          }),
          interactive: false,
          keyboard: false
        }).addTo(this.routeLayer);
      });
    }

    // Rotulos (numeros RC e trocas de bateria) dependem do zoom: posicionados por _placeLabels (zoomend)
    this._labelData = {
      rc: (options.rcLabels || []).filter((lbl) => showPass(lbl.passIndex)),
      bat: filter === 'all' ? (options.batteryMarkers || []) : []
    };
    this._placeLabels();
  }

  /**
   * Coloca rotulos sem sobreposicao (guloso, em pixels do zoom atual), sem animacao.
   * Trocas de bateria primeiro: rotulo completo se couber, senao ponto numerado com o texto no tooltip
   * (ponto que colidiria com outro rotulo e omitido neste zoom; aproxime para ver).
   * Numeros RC: todos com zoom >= RC_ALL_ZOOM; abaixo disso, so os que ficam a >= LABEL_MIN_PX de outro rotulo.
   */
  _placeLabels() {
    const L = globalThis.L;
    this.labelLayer.clearLayers();
    const data = this._labelData;
    if (!data) return;

    const clean = (text) => String(text ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const placed = [];
    const toPx = (p) => this.map.latLngToLayerPoint([p.lat, p.lon]);
    const fullBoxes = [];
    // Caixa aproximada do rotulo completo (centrado): ~6.5 px por caractere a 10 px mono
    const box = (pt, text) => ({ x0: pt.x - text.length * 3.3 - 8, x1: pt.x + text.length * 3.3 + 8, y0: pt.y - 10, y1: pt.y + 10 });
    const hits = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

    data.bat.forEach((m) => {
      const pt = toPx(m);
      const b = box(pt, String(m.label));
      const compact = fullBoxes.some((o) => hits(o, b)) || placed.some((o) => Math.hypot(o.x - pt.x, o.y - pt.y) < LABEL_MIN_PX);
      // ponytail: ponto compacto colado em outro rotulo e omitido (segue na lista de baterias e na ficha de voo)
      if (compact && placed.some((o) => Math.hypot(o.x - pt.x, o.y - pt.y) < 18)) return;
      if (!compact) fullBoxes.push(b);
      placed.push(pt);
      const safeColor = /^#[0-9a-fA-F]{3,8}$/.test(String(m.color)) ? m.color : '#00d992';
      L.marker([m.lat, m.lon], {
        icon: L.divIcon({
          className: compact ? 'ppr-battery-swap is-compact' : 'ppr-battery-swap',
          html: `<span style="border-color:${safeColor}">${clean(compact ? (m.index ?? '') : m.label)}</span>`,
          iconSize: null
        }),
        keyboard: false
      }).bindTooltip(clean(compact ? `${m.label}. ${m.title || ''}` : (m.title || m.label)), { direction: 'top' })
        .addTo(this.labelLayer);
    });

    const showAll = this.map.getZoom() >= RC_ALL_ZOOM;
    data.rc.forEach((lbl) => {
      const pt = toPx(lbl);
      if (!showAll && (placed.some((o) => Math.abs(o.x - pt.x) < LABEL_MIN_PX && Math.abs(o.y - pt.y) < LABEL_MIN_PX) ||
        fullBoxes.some((b) => pt.x > b.x0 && pt.x < b.x1 && pt.y > b.y0 - 8 && pt.y < b.y1 + 8))) return;
      placed.push(pt);
      L.marker([lbl.lat, lbl.lon], {
        icon: L.divIcon({
          className: lbl.isResume ? 'ppr-rc-label is-resume' : 'ppr-rc-label',
          html: `<span title="${lbl.isResume ? 'Ponto de retomada (inicia o disparo)' : ''}">${lbl.isResume ? 'R ' : ''}${clean(lbl.text)}</span>`,
          iconSize: null
        }),
        interactive: false,
        keyboard: false
      }).addTo(this.labelLayer);
    });
  }

  /** Filtro de grade do mapa: 'all' | 1 | 2. Redesenha com os ultimos dados. */
  setPassFilter(filter) {
    this.passFilter = filter === 1 || filter === 2 ? filter : 'all';
    if (this._lastRender) {
      this.renderMissionParts(this._lastRender.parts, this._lastRender.options);
    }
  }

  clearMissionParts() {
    this._lastRender = null;
    this._labelData = null;
    this.routeLayer.clearLayers();
    this.labelLayer.clearLayers();
  }

  setHoverMarker(point) {
    const L = globalThis.L;
    if (this.hoverMarker) {
      this.overlayLayer.removeLayer(this.hoverMarker);
      this.hoverMarker = null;
    }

    if (!point || !Number.isFinite(Number(point.lat)) || !Number.isFinite(Number(point.lon))) {
      return;
    }

    this.hoverMarker = L.circleMarker([Number(point.lat), Number(point.lon)], {
      radius: 7,
      color: '#ffffff',
      weight: 2,
      fillColor: '#00d992',
      fillOpacity: 1
    }).addTo(this.overlayLayer);
  }

  fitToGeometry(geojson) {
    const L = globalThis.L;
    if (geojson) {
      try {
        const layer = L.geoJSON(geojson);
        const bounds = layer.getBounds();
        if (bounds && bounds.isValid()) {
          this.map.fitBounds(bounds, { padding: [48, 48], maxZoom: 18 });
          return true;
        }
      } catch (_err) {
        return false;
      }
    }

    if (this.vertices.length > 0) {
      const bounds = L.latLngBounds(this.vertices.map((v) => [v.lat, v.lon]));
      if (bounds.isValid()) {
        this.map.fitBounds(bounds, { padding: [48, 48], maxZoom: 18 });
        return true;
      }
    }

    return false;
  }

  locateUser() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) {
        reject(new Error('Geolocalizacao nao suportada neste navegador.'));
        return;
      }

      navigator.geolocation.getCurrentPosition(
        (position) => {
          const lat = position.coords.latitude;
          const lon = position.coords.longitude;
          this.goToCoordinates(lat, lon, 16);

          const L = globalThis.L;
          if (this.userLocationMarker) {
            this.overlayLayer.removeLayer(this.userLocationMarker);
          }
          this.userLocationMarker = L.circleMarker([lat, lon], {
            radius: 6,
            color: '#ffffff',
            weight: 2,
            fillColor: '#38bdf8',
            fillOpacity: 0.9
          })
            .bindTooltip('Sua localizacao atual', { direction: 'top' })
            .addTo(this.overlayLayer);

          resolve({ lat, lon });
        },
        (err) => {
          reject(new Error(err.message || 'Nao foi possivel obter sua localizacao.'));
        },
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 }
      );
    });
  }

  goToCoordinates(lat, lon, zoom = 16) {
    const numLat = typeof lat === 'string' ? parseSingleCoordinate(lat) : Number(lat);
    const numLon = typeof lon === 'string' ? parseSingleCoordinate(lon) : Number(lon);
    if (
      numLat === null ||
      numLon === null ||
      !Number.isFinite(numLat) ||
      !Number.isFinite(numLon) ||
      numLat < -90 ||
      numLat > 90 ||
      numLon < -180 ||
      numLon > 180
    ) {
      throw new Error('Coordenadas invalidas. Informe latitude (-90 a 90) e longitude (-180 a 180).');
    }
    this.map.setView([numLat, numLon], zoom, { animate: true });
    return { lat: numLat, lon: numLon };
  }

  invalidateSize() {
    if (this.map) {
      this.map.invalidateSize({ pan: false });
    }
  }

  destroy() {
    if (this.map) {
      this.map.off('click', this._handleMapClick);
      this.map.remove();
      this.map = null;
    }
  }
}

export function createMapController(container, options = {}) {
  return new MapController(container, options);
}
