/**
 * Orquestrador principal do Pilot Pro.
 * Conecta autenticacao SSO (workbench-bridge.js), mapa Leaflet, motor fotogrametrico,
 * geracao de rotas, elevacao Terrain Follow, divisor multi-bateria, exportador WPML e Supabase.
 */

import { BUILTIN_DRONES, getDroneByKey, validateCustomDrone, getAvgPhotoMb } from './js/drones.js';
import { calculatePhotogrammetry } from './js/photogrammetry.js';
import {
  computeAreaSqm,
  computeOptimalAngle,
  suggestTakeoffPoint,
  generateSimpleGrid,
  generateDoubleGrid,
  generateCorridor,
  parseAreaFile,
  haversineDistanceM,
  OBLIQUE_EDGE_FACTOR
} from './js/geometry.js';
import {
  densifyWaypointsForTerrain,
  computeRelativeAltitudes,
  fetchElevations,
  computeLookPoints,
  evaluateObliqueRelief
} from './js/elevation.js';
import {
  splitMissionByBattery,
  planSingleMission,
  resumeFromWaypoint,
  buildValidationMission,
  estimatePhotosByPass,
  BATTERY_PALETTE
} from './js/battery-splitter.js';
import {
  slugifyMissionName,
  exportSinglePartKmz,
  exportMissionPackage,
  GIMBAL_YAW_LOGIC_VERSION,
  toRcNumber
} from './js/wpml-exporter.js';
import {
  createMapController,
  parseCoordinatePair,
  parseSingleCoordinate
} from './js/map-controller.js';
import { renderElevationProfile } from './js/profile-chart.js';
import { latLonToUtm, utmToLatLon, parseUtmText, buildUtmTxt } from './js/utm.js';
import {
  listMissions,
  saveMission,
  duplicateMission,
  deleteMission,
  listCustomDrones,
  saveCustomDrone,
  deleteCustomDrone,
  listDroneValidations,
  saveDroneValidation
} from './js/storage.js';

const DEFAULT_PARAMS = {
  altitudeM: 100,
  frontOverlapPct: 75,
  sideOverlapPct: 65,
  maxSpeedMs: 9.0,
  shutterDenominator: 500,
  limitToBlurFree: false,
  intervalMode: 'auto',
  rotationDeg: 0,
  overshootM: 15,
  reverseDirection: false,
  straightenFlightPath: true,
  corridorWidthM: 100,
  altitudeMode: 'terrain_follow',
  gimbalPitchDeg: -90,
  finishAction: 'goHome',
  triggerMode: 'wpml',
  maxWaypointsPerPart: 99,
  batteryReservePct: 20,
  // Dupla 3D (docs/specs/dupla-3d-hibrida.md). Missao salva sem doubleGridProfile abre como 'cross_nadir'.
  doubleGridProfile: 'hybrid',
  obliquePitchDeg: -60,
  coverOuterFacades: true,
  exportFormat: 'single',
  includeValidationMission: null // null = automatico (ligado nos perfis com obliqua)
};

const PROFILE_HELP = {
  hybrid: 'G1 nadir (-90) + G2 obliqua em diagonal (camera a 45 graus da linha): fachadas dos 4 lados com poucas fotos a mais.',
  full_oblique: 'G1 e G2 obliquas olhando para frente: maximo de fachadas, dataset e tempo maiores.',
  cross_nadir: 'G1 e G2 a -90 (comportamento antigo): ortomosaico e MDS mais robustos, pouca fachada.'
};

const PROFILE_LABELS = {
  grid: 'Grade Simples',
  hybrid: 'Hibrido',
  cross_nadir: 'Nadir Cruzado',
  full_oblique: 'Obliquo Completo'
};

const state = {
  initialized: false,
  listenersBound: false,
  session: null,
  supabaseClient: null,
  mapController: null,
  profileChartHandle: null,

  missionId: null,
  missionName: 'Nova Missao',
  hasUnsavedChanges: false,
  missionType: 'grid',
  droneKey: 'dji-mini-4-pro',
  customDrones: [],
  missionsCache: [],

  areaGeoJson: null,
  takeoffPoint: null,
  takeoffIsSuggested: false,

  params: { ...DEFAULT_PARAMS },

  photogrammetry: null,
  rawRoute: null,
  elevationResult: null,
  elevationStatus: 'idle',
  elevationSource: null,
  elevationError: null,
  elevationAbortController: null,
  elevationDebounceTimer: null,

  splitResult: null,
  plan: null,
  areaSqm: 0,

  photogrammetry2: null,
  reliefResult: null,
  reliefStatus: 'idle',
  reliefError: null,
  reliefAbortController: null,
  validations: [],
  validationsStatus: 'idle',
  compareTimer: null
};

function $(id) {
  return document.getElementById(id);
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isSafeRedirectUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
}

function safeRedirectToPortal() {
  const portalUrl = globalThis.CONFIG && globalThis.CONFIG.PORTAL_URL;
  if (isSafeRedirectUrl(portalUrl)) {
    globalThis.location.href = portalUrl;
  }
}

function showFatalError(title, message) {
  document.body.style.display = 'flex';
  const shell = $('app-shell');
  const fallback = $('app-error-fallback');
  const titleEl = $('app-error-title');
  const msgEl = $('app-error-message');
  if (shell) shell.hidden = true;
  if (fallback) fallback.hidden = false;
  if (titleEl) titleEl.textContent = title;
  if (msgEl) msgEl.textContent = message;
}

function showToast(message, variant = 'default', durationMs = 3500) {
  const container = $('toast-container');
  if (!container) return;

  const toast = document.createElement('div');
  toast.className = 'toast';
  if (variant === 'success') toast.classList.add('toast-success');
  if (variant === 'danger') toast.classList.add('toast-danger');
  toast.textContent = message;
  container.appendChild(toast);

  window.setTimeout(() => {
    if (toast.parentNode === container) {
      container.removeChild(toast);
    }
  }, durationMs);
}

function formatDistance(meters) {
  if (!Number.isFinite(meters) || meters <= 0) return '--';
  if (meters >= 1000) return `${(meters / 1000).toFixed(2)} km`;
  return `${Math.round(meters)} m`;
}

function formatArea(sqm) {
  if (!Number.isFinite(sqm) || sqm <= 0) return '--';
  if (sqm >= 10000) return `${(sqm / 10000).toFixed(2)} ha`;
  return `${Math.round(sqm)} m2`;
}

function formatDuration(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) return '--';
  const totalSec = Math.round(minutes * 60);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}

function getActiveDrone() {
  return getDroneByKey(state.droneKey, state.customDrones) || BUILTIN_DRONES[0];
}

function hasDrawnGeometry() {
  return Boolean(state.mapController && state.mapController.hasGeometry()) || Boolean(state.areaGeoJson);
}

function confirmGeometrySwitch() {
  if (!hasDrawnGeometry()) return true;
  return window.confirm('Trocar o tipo de missao vai limpar a geometria desenhada. Deseja continuar?');
}

function updateSaveStatusUI() {
  const el = $('mission-save-status');
  if (!el) return;
  if (state.missionId && !state.hasUnsavedChanges) {
    el.textContent = `Salva: ${state.missionName}`;
    el.classList.add('is-saved');
  } else {
    el.textContent = 'Alteracoes nao salvas';
    el.classList.remove('is-saved');
  }
}

function markMissionDirty() {
  state.hasUnsavedChanges = true;
  updateSaveStatusUI();
}

function clearRuntimeState() {
  if (state.elevationAbortController) {
    state.elevationAbortController.abort();
    state.elevationAbortController = null;
  }
  if (state.elevationDebounceTimer) {
    clearTimeout(state.elevationDebounceTimer);
    state.elevationDebounceTimer = null;
  }
  state.session = null;
  state.missionId = null;
  state.areaGeoJson = null;
  state.takeoffPoint = null;
  state.rawRoute = null;
  state.elevationResult = null;
  state.splitResult = null;
  state.plan = null;
  cancelReliefCheck();
  state.customDrones = [];
  state.missionsCache = [];
}

function openModal(modalId) {
  const modal = $(modalId);
  if (!modal) return;
  modal.hidden = false;
  const focusable = modal.querySelector('input:not([type="hidden"]), button, select');
  if (focusable) {
    focusable.focus();
  }
}

function closeModal(modalId) {
  const modal = $(modalId);
  if (!modal) return;
  modal.hidden = true;
}

function closeAllModals() {
  ['modal-export', 'modal-flight-sheet', 'modal-missions', 'modal-custom-drone', 'modal-dji-guide'].forEach(closeModal);
}

function closePopovers() {
  const layersMenu = $('layers-menu');
  const layersBtn = $('btn-layers-toggle');
  const coordsPopover = $('coords-popover');
  const coordsBtn = $('btn-goto-coords');

  if (layersMenu) layersMenu.hidden = true;
  if (layersBtn) layersBtn.setAttribute('aria-expanded', 'false');
  if (coordsPopover) coordsPopover.hidden = true;
  if (coordsBtn) coordsBtn.setAttribute('aria-expanded', 'false');
}

function setMapHint(text) {
  const chip = $('map-hint-chip');
  if (!chip) return;
  if (!text) {
    chip.hidden = true;
    chip.textContent = '';
    return;
  }
  chip.textContent = text;
  chip.hidden = false;
}

function updateToolbarActiveState(mode) {
  const btnPoly = $('btn-tool-polygon');
  const btnCorr = $('btn-tool-corridor');
  const btnTakeoff = $('btn-tool-takeoff');

  if (btnPoly) btnPoly.classList.toggle('is-active', mode === 'draw-polygon');
  if (btnCorr) btnCorr.classList.toggle('is-active', mode === 'draw-line');
  if (btnTakeoff) btnTakeoff.classList.toggle('is-active', mode === 'takeoff');

  if (mode === 'draw-polygon') {
    setMapHint('Clique no mapa para adicionar vertices do poligono. Arraste para ajustar ou clique direito para remover.');
  } else if (mode === 'draw-line') {
    setMapHint('Clique no mapa para tracar o eixo do corredor linear. Arraste vertices para ajustar.');
  } else if (mode === 'takeoff') {
    setMapHint('Clique no mapa para definir o ponto de decolagem (Home).');
  } else {
    setMapHint('');
  }
}

function renderDroneSelector() {
  const select = $('select-drone');
  if (!select) return;

  select.innerHTML = '';

  const builtinGroup = document.createElement('optgroup');
  builtinGroup.label = 'Catalogo DJI Fly';
  BUILTIN_DRONES.forEach((drone) => {
    const opt = document.createElement('option');
    opt.value = drone.drone_key;
    opt.textContent = drone.name;
    builtinGroup.appendChild(opt);
  });
  select.appendChild(builtinGroup);

  if (state.customDrones.length > 0) {
    const customGroup = document.createElement('optgroup');
    customGroup.label = 'Perfis Customizados';
    state.customDrones.forEach((profile) => {
      const opt = document.createElement('option');
      opt.value = `custom:${profile.id}`;
      opt.textContent = profile.name;
      customGroup.appendChild(opt);
    });
    select.appendChild(customGroup);
  }

  const active = getActiveDrone();
  state.droneKey = active.is_builtin ? active.drone_key : `custom:${active.id}`;
  select.value = state.droneKey;

  renderDroneSpecSummary(active);
}

function renderDroneSpecSummary(drone) {
  const el = $('drone-spec-summary');
  if (!el || !drone) return;
  const shutter = drone.has_mechanical_shutter ? 'Mecanico' : 'Eletronico';
  el.textContent =
    `Sensor ${drone.sensor_width_mm}x${drone.sensor_height_mm}mm | ` +
    `Focal ${drone.focal_length_mm}mm | ${drone.image_width_px}x${drone.image_height_px}px | ` +
    `${drone.max_flight_time_min} min | ${shutter}`;
  renderDroneValidationSeal();
}

function syncMissionTypeUI() {
  const buttons = document.querySelectorAll('#mission-type-group [data-mission-type]');
  buttons.forEach((btn) => {
    const active = btn.dataset.missionType === state.missionType;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  const corridorGroup = $('corridor-width-group');
  if (corridorGroup) {
    corridorGroup.hidden = state.missionType !== 'corridor';
  }
  syncProfileUI();
}

function isDoubleGrid() {
  return state.missionType === 'double_grid';
}

function hasOblique() {
  return isDoubleGrid() && state.params.doubleGridProfile !== 'cross_nadir';
}

function clampObliquePitch(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.max(-75, Math.min(-45, n)) : -60;
}

function includeValidationMission() {
  const v = state.params.includeValidationMission;
  return v === null || v === undefined ? hasOblique() : Boolean(v);
}

/** Perfil 3D, angulo obliquo e fachadas (so na Dupla 3D); o slider global de gimbal some na Dupla 3D. */
function syncProfileUI() {
  const isDouble = isDoubleGrid();
  const profile = state.params.doubleGridProfile;
  const block = $('double-grid-profile-block');
  if (block) block.hidden = !isDouble;
  const gimbalField = $('gimbal-field');
  if (gimbalField) gimbalField.hidden = isDouble;

  document.querySelectorAll('#double-grid-profile-group [data-profile]').forEach((btn) => {
    const active = btn.dataset.profile === profile;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  const help = $('double-grid-profile-help');
  if (help) help.textContent = PROFILE_HELP[profile] || '';

  const oblique = profile !== 'cross_nadir';
  const pitchField = $('oblique-pitch-field');
  const facadesField = $('outer-facades-field');
  if (pitchField) pitchField.hidden = !oblique;
  if (facadesField) facadesField.hidden = !oblique;

  const facadesToggle = $('toggle-outer-facades');
  if (facadesToggle) facadesToggle.checked = state.params.coverOuterFacades !== false;

  // d = 0.5 * H * tan(theta): mostra o quanto a grade obliqua avanca alem da borda
  const badge = $('facades-extension-badge');
  if (badge) {
    const theta = ((90 - Math.abs(clampObliquePitch(state.params.obliquePitchDeg))) * Math.PI) / 180;
    const d = OBLIQUE_EDGE_FACTOR * state.params.altitudeM * Math.tan(theta);
    badge.textContent = `(+${Math.round(d)} m)`;
  }

  if (!isDouble) {
    const legend = $('map-pass-legend');
    if (legend) legend.hidden = true;
    if (state.mapController) state.mapController.passFilter = 'all';
    document.querySelectorAll('#pass-filter-group [data-pass-filter]').forEach((item) => {
      const active = item.dataset.passFilter === 'all';
      item.classList.toggle('is-active', active);
      item.setAttribute('aria-pressed', String(active));
    });
  }
}

function syncAltitudeModeUI() {
  const buttons = document.querySelectorAll('#altitude-mode-group [data-altitude-mode]');
  buttons.forEach((btn) => {
    const active = btn.dataset.altitudeMode === state.params.altitudeMode;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
}

function syncTriggerModeUI() {
  const buttons = document.querySelectorAll('#trigger-mode-group [data-trigger-mode]');
  buttons.forEach((btn) => {
    const active = btn.dataset.triggerMode === state.params.triggerMode;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  const hint = $('manual-trigger-hint');
  const intervalVal = $('manual-trigger-interval-value');
  if (hint) {
    hint.hidden = state.params.triggerMode !== 'manual';
  }
  if (intervalVal && state.photogrammetry) {
    intervalVal.textContent = `${state.photogrammetry.intervalS}s`;
  }
}

function syncIntervalModeUI() {
  const buttons = document.querySelectorAll('#interval-mode-group [data-interval]');
  const currentVal = String(state.params.intervalMode);
  buttons.forEach((btn) => {
    const active = btn.dataset.interval === currentVal;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  const badge = $('interval-effective-badge');
  if (badge && state.photogrammetry) {
    badge.textContent = state.params.intervalMode === 'auto'
      ? `Auto (${state.photogrammetry.intervalS}s)`
      : `Travado (${state.photogrammetry.intervalS}s)`;
  }
}

function syncTakeoffInfoUI() {
  const el = $('takeoff-info');
  if (!el) return;
  if (!state.takeoffPoint) {
    el.textContent = 'Ponto de decolagem: nao definido';
    return;
  }
  const latStr = state.takeoffPoint.lat.toFixed(6);
  const lonStr = state.takeoffPoint.lon.toFixed(6);
  const tag = state.takeoffIsSuggested ? ' (sugerido)' : ' (confirmado)';
  const elevText = state.elevationResult && Number.isFinite(state.elevationResult.stats.takeoffElevationM)
    ? ` | ${state.elevationResult.stats.takeoffElevationM.toFixed(1)} m MSL`
    : '';
  el.textContent = `Decolagem${tag}: ${latStr}, ${lonStr}${elevText}`;
}

function syncAllInputsFromState() {
  const pairs = [
    ['input-altitude', 'range-altitude', state.params.altitudeM],
    ['input-front-overlap', 'range-front-overlap', state.params.frontOverlapPct],
    ['input-side-overlap', 'range-side-overlap', state.params.sideOverlapPct],
    ['input-max-speed', 'range-max-speed', state.params.maxSpeedMs],
    ['input-rotation', 'range-rotation', state.params.rotationDeg],
    ['input-overshoot', 'range-overshoot', state.params.overshootM],
    ['input-gimbal', 'range-gimbal', state.params.gimbalPitchDeg],
    ['input-oblique-pitch', 'range-oblique-pitch', clampObliquePitch(state.params.obliquePitchDeg)],
    ['input-corridor-width', 'range-corridor-width', state.params.corridorWidthM]
  ];

  pairs.forEach(([numId, rangeId, value]) => {
    const numEl = $(numId);
    const rangeEl = $(rangeId);
    if (numEl) numEl.value = String(value);
    if (rangeEl) rangeEl.value = String(value);
  });

  const nameEl = $('input-mission-name');
  if (nameEl) nameEl.value = state.missionName;

  const revEl = $('toggle-reverse-direction');
  if (revEl) revEl.checked = Boolean(state.params.reverseDirection);

  const strEl = $('toggle-straighten-path');
  if (strEl) strEl.checked = Boolean(state.params.straightenFlightPath);

  const shutterEl = $('input-shutter');
  if (shutterEl) shutterEl.value = String(state.params.shutterDenominator);

  const blurToggleEl = $('toggle-limit-blur');
  if (blurToggleEl) blurToggleEl.checked = Boolean(state.params.limitToBlurFree);

  const finishEl = $('select-finish-action');
  if (finishEl) finishEl.value = state.params.finishAction;

  const maxWpEl = $('input-max-waypoints');
  if (maxWpEl) maxWpEl.value = String(state.params.maxWaypointsPerPart);

  const reserveEl = $('input-battery-reserve');
  if (reserveEl) reserveEl.value = String(state.params.batteryReservePct);

  syncMissionTypeUI();
  syncAltitudeModeUI();
  syncTriggerModeUI();
  syncIntervalModeUI();
  syncTakeoffInfoUI();
}

function renderPhotogrammetryReadout() {
  const p = state.photogrammetry;
  if (!p) return;

  const gsdEl = $('readout-gsd');
  const spacingEl = $('readout-line-spacing');
  const photoDistEl = $('readout-photo-dist');
  const speedEl = $('readout-speed');

  if (gsdEl) gsdEl.textContent = `${p.gsdCm.toFixed(2)} cm/px`;
  if (spacingEl) spacingEl.textContent = `${p.lineSpacingM.toFixed(1)} m`;
  if (photoDistEl) photoDistEl.textContent = `${p.photoDistanceM.toFixed(1)} m`;
  if (speedEl) {
    speedEl.textContent = `${p.flightSpeedMs.toFixed(1)} m/s (${p.effectiveFrontOverlapPct.toFixed(0)}%)`;
  }
  const blurEl = $('readout-blur-speed');
  if (blurEl) blurEl.textContent = `${p.blurFreeSpeedMs.toFixed(1)} m/s`;

  const metricGsd = $('metric-gsd');
  const metricSpacing = $('metric-spacing');
  const metricIntSpd = $('metric-interval-speed');
  if (metricGsd) metricGsd.textContent = `${p.gsdCm.toFixed(2)} cm/px`;
  if (metricSpacing) metricSpacing.textContent = `${p.lineSpacingM.toFixed(1)} m`;
  if (metricIntSpd) metricIntSpd.textContent = `${p.intervalS}s @ ${p.flightSpeedMs.toFixed(1)} m/s`;

  syncIntervalModeUI();
  syncTriggerModeUI();
}

function formatMb(mb) {
  if (!Number.isFinite(mb) || mb <= 0) return '--';
  return mb >= 1024 ? `~${(mb / 1024).toFixed(1)} GB` : `~${Math.round(mb)} MB`;
}

/** Leitura em duas colunas (Grade 1 / Grade 2 + total) na Dupla 3D; uma coluna nos demais tipos. */
function renderDualReadout() {
  const single = $('photogrammetry-readout');
  const dual = $('photogrammetry-readout-dual');
  const on = isDoubleGrid() && Boolean(state.photogrammetry2);
  if (single) single.hidden = on;
  if (!dual) return;
  dual.hidden = !on;
  if (!on) return;

  const passes = [state.photogrammetry, state.photogrammetry2];
  const drone = getActiveDrone();
  const mbPerPhoto = getAvgPhotoMb(drone);
  // Mesmo modelo do planejador de baterias: total == telemetria
  const byPass = estimatePhotosByPass(getActiveWaypoints(), { ...splitOptions(), drone });
  // ponytail: total = planejador (soma por bateria, igual a telemetria); G1/G2 repartidos pela proporcao do
  // estimatePhotosByPass da rota inteira. Trocar por contagem por grade por bateria se o splitter expuser.
  const plannerTotal = state.splitResult ? state.splitResult.totals.estimatedPhotos : byPass.total;
  const g1 = byPass.total > 0 ? Math.round((plannerTotal * byPass[1]) / byPass.total) : 0;
  const photos = [g1, Math.max(0, plannerTotal - g1)];
  const totalPhotos = plannerTotal;
  const gsd = (p) => (p.thetaDeg > 0
    ? `${p.gsdCm.toFixed(2)} / ${p.gsdCenterCm.toFixed(2)}`
    : p.gsdCm.toFixed(2));
  const rows = [
    ['Gimbal', passes.map((p) => String(Math.round(-90 + p.thetaDeg))), ''],
    ['GSD cm/px', passes.map(gsd), ''],
    ['Espacamento', passes.map((p) => `${p.lineSpacingM.toFixed(1)} m`), ''],
    ['Velocidade', passes.map((p) => `${p.flightSpeedMs.toFixed(1)} m/s`), ''],
    ['Intervalo', passes.map((p) => `${p.intervalS}s`), ''],
    ['Sobr. ef. F/L', passes.map((p) => `${p.effectiveFrontOverlapPct.toFixed(0)}/${state.params.sideOverlapPct}%`), ''],
    ['Fotos', photos.map((n) => (n > 0 ? String(n) : '--')), totalPhotos > 0 ? String(totalPhotos) : '--'],
    ['Dataset', photos.map((n) => formatMb(n * mbPerPhoto)), formatMb(totalPhotos * mbPerPhoto)]
  ];

  dual.innerHTML = `
    <table class="dual-table">
      <thead><tr><th scope="col"><span class="sr-only">Metrica</span></th><th scope="col">Grade 1</th><th scope="col">Grade 2</th><th scope="col">Total</th></tr></thead>
      <tbody>
        ${rows.map(([label, vals, total]) => `<tr><th scope="row">${escapeHtml(label)}</th><td>${escapeHtml(vals[0])}</td><td>${escapeHtml(vals[1])}</td><td>${escapeHtml(total)}</td></tr>`).join('')}
      </tbody>
    </table>
    <p class="muted-note">GSD obliqua: nadir / centro da foto. Velocidade da obliqua limitada pelo GSD nadir (anti-blur).</p>
  `;
}

function renderAlerts() {
  const container = $('alerts-container');
  if (!container) return;

  const alerts = [];

  [state.photogrammetry, isDoubleGrid() ? state.photogrammetry2 : null].forEach((p, i) => {
    if (!p || !Array.isArray(p.alerts)) return;
    p.alerts.forEach((alert) => {
      const message = isDoubleGrid() ? `Grade ${i + 1}: ${alert.message}` : alert.message;
      if (!alerts.some((a) => a.message.endsWith(alert.message))) alerts.push({ ...alert, message });
    });
  });

  if (isDoubleGrid() && state.rawRoute && Array.isArray(state.rawRoute.passes)) {
    const maxExt = Math.max(0, ...state.rawRoute.passes.map((p) => Number(p.extensionM) || 0));
    if (maxExt > 50) {
      alerts.push({
        level: 'warning',
        code: 'OBLIQUE_EXTENSION',
        message: `Extensao de borda da obliqua de ${maxExt.toFixed(0)} m (> 50 m): a rota sai bem alem do poligono. Confira obstaculos e espaco aereo ou reduza altitude/angulo.`
      });
    }
  }

  if (state.splitResult && Array.isArray(state.splitResult.warnings) &&
      state.splitResult.warnings.includes('BATTERY_PASS_BOUNDARY_NOT_RESPECTED')) {
    alerts.push({
      level: 'warning',
      code: 'BATTERY_PASS_BOUNDARY_NOT_RESPECTED',
      message: 'Corte de bateria nao respeita a fronteira G1/G2 (respeitar custaria uma bateria a mais). Uma bateria troca o gimbal no meio do voo.'
    });
  }

  if (state.reliefStatus === 'success' && state.reliefResult && state.reliefResult.alert) {
    alerts.push(state.reliefResult.alert);
  }

  if (
    state.params.altitudeMode === 'terrain_follow' &&
    state.takeoffPoint &&
    state.takeoffIsSuggested
  ) {
    alerts.push({
      level: 'warning',
      code: 'TAKEOFF_SUGGESTED',
      message:
        'Ponto de decolagem sugerido automaticamente. Confirme ou arraste o pino H para o local real de decolagem antes de exportar com Terrain Follow.'
    });
  }

  if (state.params.altitudeMode === 'terrain_follow' && state.areaGeoJson) {
    alerts.push({
      level: 'warning',
      code: 'SRTM_ACCURACY',
      message:
        'O relevo SRTM (30 m) nao detecta arvores, torres ou cabos. Mantenha margem segura de altitude AGL.'
    });
  }

  if (state.elevationResult && Array.isArray(state.elevationResult.alerts)) {
    alerts.push(...state.elevationResult.alerts);
  }

  // Estado da verificacao de relevo na direcao da camera (D11): loading / error (sucesso vira alerta acima)
  let reliefHtml = '';
  if (state.reliefStatus === 'loading') {
    reliefHtml = '<p class="muted-note"><span class="spinner" aria-hidden="true"></span> Verificando relevo na direcao da camera...</p>';
  } else if (state.reliefStatus === 'error') {
    reliefHtml = `<div class="alert-card alert-warning">Nao foi possivel verificar o relevo na direcao da camera (${escapeHtml(state.reliefError || 'erro de rede')}). <button type="button" class="btn-link" data-relief-retry>Tentar novamente</button></div>`;
  }

  if (alerts.length === 0) {
    container.innerHTML = reliefHtml || '<p class="muted-note">Nenhum alerta ativo.</p>';
    return;
  }

  container.innerHTML = alerts
    .map((alert) => {
      const cls = alert.level === 'danger' ? 'alert-card alert-danger' : 'alert-card alert-warning';
      return `<div class="${cls}">${escapeHtml(alert.message)}</div>`;
    })
    .join('') + reliefHtml;
}

function renderTelemetryAndParts() {
  const distEl = $('metric-distance');
  const durEl = $('metric-duration');
  const photosEl = $('metric-photos');
  const batEl = $('metric-batteries');
  const areaEl = $('metric-area');
  const partsList = $('battery-parts-list');

  if (areaEl) {
    areaEl.textContent = state.areaSqm > 0 ? formatArea(state.areaSqm) : '--';
  }

  const storageEl = $('readout-storage');
  if (storageEl) {
    const photos = state.splitResult ? state.splitResult.totals.estimatedPhotos : 0;
    storageEl.textContent = photos > 0 ? formatMb(photos * getAvgPhotoMb(getActiveDrone())) : '--';
  }

  if (!state.splitResult || state.splitResult.parts.length === 0) {
    if (distEl) distEl.textContent = '--';
    if (durEl) durEl.textContent = '--';
    if (photosEl) photosEl.textContent = '--';
    if (batEl) batEl.textContent = '--';
    if (partsList) {
      partsList.innerHTML = '<p class="muted-note">Desenhe ou importe uma area para calcular as partes.</p>';
    }
    return;
  }

  const totals = state.splitResult.totals;
  if (distEl) distEl.textContent = formatDistance(totals.totalDistanceM);
  if (durEl) durEl.textContent = formatDuration(totals.durationMin);
  if (photosEl) photosEl.textContent = String(totals.estimatedPhotos);
  if (batEl) batEl.textContent = `${totals.batteryCount} bat`;

  if (partsList) {
    partsList.innerHTML = state.splitResult.parts
      .map((part) => {
        const safeColor = escapeHtml(part.color || '#00d992');
        if (part.mark) {
          // Formato missao unica: bateria = trecho entre marcadores de retomada
          const fileText = state.plan && state.plan.files.length > 1 ? `Arq. ${part.mark.fileIndex + 1}, ` : '';
          const midLine = (part.mark.warnings || []).includes('RESUME_MID_LINE') ? ' (meio da linha)' : '';
          return `
          <div class="part-card" style="border-left-color: ${safeColor};">
            <div class="part-card-header">
              <span>${escapeHtml(part.label)}</span>
              <span class="mono">${part.batteryUsagePct.toFixed(0)}% bat</span>
            </div>
            <div class="part-card-meta">
              <span>Inicia em ${escapeHtml(fileText)}WP ${part.mark.resumeRcNumber}${midLine}</span>
              <span>${formatDuration(part.durationMin)}</span>
              <span>Gimbal ${escapeHtml(part.pitchText)}</span>
            </div>
          </div>
        `;
        }
        return `
          <div class="part-card" style="border-left-color: ${safeColor};">
            <div class="part-card-header">
              <span>${escapeHtml(part.label)}</span>
              <span class="mono">${part.batteryUsagePct.toFixed(0)}% bat</span>
            </div>
            <div class="part-card-meta">
              <span>${formatDistance(part.totalDistanceM)}</span>
              <span>${formatDuration(part.durationMin)}</span>
              <span>${part.waypointCount} wps</span>
              <span>${part.estimatedPhotos} fotos</span>
            </div>
          </div>
        `;
      })
      .join('');
  }
}

function renderElevationStatusUI() {
  const bar = $('elevation-status-bar');
  const loading = $('elevation-loading');
  const errorBox = $('elevation-error');
  const errorMsg = $('elevation-error-msg');

  if (!bar || !loading || !errorBox) return;

  if (state.elevationStatus === 'loading') {
    bar.hidden = false;
    loading.hidden = false;
    errorBox.hidden = true;
  } else if (state.elevationStatus === 'error') {
    bar.hidden = false;
    loading.hidden = true;
    errorBox.hidden = false;
    if (errorMsg) {
      errorMsg.textContent = state.elevationError || 'Falha ao consultar elevacao do terreno.';
    }
  } else {
    bar.hidden = true;
    loading.hidden = true;
    errorBox.hidden = true;
  }
}

function renderProfileChartUI() {
  const panel = $('profile-panel');
  const chartContainer = $('elevation-profile-chart');
  const sourceBadge = $('profile-source-badge');
  const minAglEl = $('profile-min-agl');
  const maxAglEl = $('profile-max-agl');
  const rangeEl = $('profile-terrain-range');

  if (!chartContainer) return;

  if (!state.elevationResult || !state.elevationResult.waypoints.length) {
    if (minAglEl) minAglEl.textContent = '--';
    if (maxAglEl) maxAglEl.textContent = '--';
    if (rangeEl) rangeEl.textContent = '--';
    if (sourceBadge) sourceBadge.textContent = 'SRTM';
    chartContainer.innerHTML = '<p class="muted-note">Desenhe uma area para visualizar o perfil altimetrico.</p>';
    return;
  }

  const stats = state.elevationResult.stats;
  if (sourceBadge) {
    const labels = {
      terrarium: 'AWS SRTM',
      'open-meteo': 'Open-Meteo',
      mixed: 'SRTM + Open-Meteo'
    };
    sourceBadge.textContent = labels[state.elevationSource] || 'SRTM';
  }
  if (minAglEl) minAglEl.textContent = `${stats.minClearanceM.toFixed(1)} m`;
  if (maxAglEl) maxAglEl.textContent = `${stats.maxClearanceM.toFixed(1)} m`;
  if (rangeEl) rangeEl.textContent = `${stats.minGroundM.toFixed(0)} a ${stats.maxGroundM.toFixed(0)} m`;

  if (panel && !panel.hidden) {
    state.profileChartHandle = renderElevationProfile(chartContainer, state.elevationResult.waypoints, {
      minClearanceWarningM: 20,
      height: 170,
      shadePassIndex: isDoubleGrid() ? 2 : null,
      flaggedIndexes: new Set(state.reliefResult ? state.reliefResult.flaggedWaypointIndexes : []),
      onHoverPoint: (pt) => {
        if (state.mapController) {
          state.mapController.setHoverMarker(pt);
        }
      }
    });
  }
}

function getActiveWaypoints() {
  if (!(state.elevationResult && state.elevationResult.waypoints.length >= 2)) {
    return state.rawRoute ? state.rawRoute.waypoints : [];
  }
  // Waypoints com relevo podem vir de um calculo anterior: reaplica velocidade/intervalo atuais por grade
  if (!isDoubleGrid() || !state.photogrammetry2) return state.elevationResult.waypoints;
  const byPass = { 1: state.photogrammetry, 2: state.photogrammetry2 };
  return state.elevationResult.waypoints.map((wp) => {
    const p = byPass[wp.passIndex];
    return p ? { ...wp, speedMs: p.flightSpeedMs, intervalS: p.intervalS } : wp;
  });
}

function splitOptions(p1 = state.photogrammetry, p2 = state.photogrammetry2) {
  const fastest = Math.max(p1.flightSpeedMs, p2 ? p2.flightSpeedMs : 0);
  return {
    flightSpeedMs: p1.flightSpeedMs,
    transitionSpeedMs: Math.max(fastest, 9.0),
    intervalS: p1.intervalS,
    altitudeAglM: state.params.altitudeM,
    gimbalPitchDeg: state.params.gimbalPitchDeg,
    reserveRatio: Math.max(0.05, Math.min(0.5, state.params.batteryReservePct / 100)),
    maxWaypointsPerPart: Math.max(10, Math.min(500, Math.round(state.params.maxWaypointsPerPart)))
  };
}

function pitchSummary(wps) {
  const pitches = [...new Set(wps.map((wp) => Math.round(wp.gimbalPitchDeg ?? state.params.gimbalPitchDeg)))];
  return pitches.join(' / ');
}

/** Indice global do waypoint de inicio de cada bateria do plano de missao unica. */
function batteryStartIndexes(plan) {
  return plan.batteryMarks.map((m) => plan.files[m.fileIndex].globalStartIndex + m.resumeRcNumber - 1);
}

/** Baterias do plano "missao unica" como partes desenhaveis (cor = bateria); trecho vai ate o inicio da proxima. */
function batteryPartsFromPlan(plan) {
  const starts = batteryStartIndexes(plan);
  const last = plan.waypoints.length - 1;
  return plan.batteryMarks.map((mark, i) => {
    const a = starts[i];
    const b = i + 1 < starts.length ? starts[i + 1] : last;
    const wps = plan.waypoints.slice(a, Math.max(a + 1, b) + 1);
    return {
      partIndex: mark.batteryIndex,
      label: mark.label,
      color: BATTERY_PALETTE[i % BATTERY_PALETTE.length],
      waypoints: wps,
      durationMin: mark.estDurationS / 60,
      batteryUsagePct: (mark.estDurationS / plan.context.usableTimeS) * 100,
      pitchText: pitchSummary(wps),
      mark
    };
  });
}

/** Divisao conforme o formato de exportacao: plano de retomada (missao unica) ou uma missao por bateria. */
function computeSplit(waypoints, takeoff, drone, opts, format = state.params.exportFormat) {
  if (format === 'per_battery') {
    return { plan: null, split: splitMissionByBattery(waypoints, takeoff, drone, opts) };
  }
  const plan = planSingleMission(waypoints, takeoff, drone, opts);
  return { plan, split: { parts: batteryPartsFromPlan(plan), totals: plan.totals, warnings: plan.warnings } };
}

/** Arquivos KMZ exportados: plan.files (missao unica) ou partes por bateria. */
function getExportParts() {
  if (state.plan) return state.plan.files;
  return state.splitResult ? state.splitResult.parts : [];
}

function renderRouteOnMap(takeoff) {
  if (!state.mapController) return;
  const files = getExportParts();
  // Numero RC 2 (1-based, por arquivo) no inicio de cada linha
  const rcLabels = files.flatMap((file) => file.waypoints
    .map((wp, idx) => ({ wp, idx }))
    .filter(({ wp }) => wp.role === 'line_start' || wp.role === 'resume_point')
    .map(({ wp, idx }) => ({
      lat: wp.lat,
      lon: wp.lon,
      text: toRcNumber(idx),
      passIndex: wp.passIndex ?? 1,
      isResume: wp.role === 'resume_point'
    })));

  const batteryMarkers = [];
  if (state.plan) {
    const starts = batteryStartIndexes(state.plan);
    state.plan.batteryMarks.forEach((mark, i) => {
      if (mark.batteryIndex === 1) return;
      const wp = state.plan.waypoints[starts[i]];
      const fileText = state.plan.files.length > 1 ? ` (arq. ${mark.fileIndex + 1})` : '';
      const midLine = (mark.warnings || []).includes('RESUME_MID_LINE')
        ? ' Linha maior que uma bateria: retomada no meio da linha.'
        : '';
      batteryMarkers.push({
        lat: wp.lat,
        lon: wp.lon,
        color: BATTERY_PALETTE[i % BATTERY_PALETTE.length],
        index: mark.batteryIndex,
        label: `Bat. ${mark.batteryIndex} -> WP ${mark.resumeRcNumber}`,
        title: `Troque a bateria e retome no WP ${mark.resumeRcNumber}${fileText}. Gimbal esperado ${mark.expectedGimbalPitchDeg}.${midLine}`
      });
    });
  }

  state.mapController.renderMissionParts(state.splitResult.parts, {
    takeoffPoint: takeoff,
    route: isDoubleGrid() ? state.rawRoute : null,
    rcLabels,
    batteryMarkers
  });

  const legend = $('map-pass-legend');
  if (legend) legend.hidden = !isDoubleGrid();
}

function recomputeSplitAndRenderMap() {
  const drone = getActiveDrone();
  const activeWaypoints = getActiveWaypoints();

  if (!activeWaypoints || activeWaypoints.length < 2) {
    state.splitResult = null;
    state.plan = null;
    if (state.mapController) state.mapController.clearMissionParts();
    renderTelemetryAndParts();
    renderAlerts();
    return;
  }

  const takeoff = state.takeoffPoint || suggestTakeoffPoint(activeWaypoints);
  const { plan, split } = computeSplit(activeWaypoints, takeoff, drone, splitOptions());
  state.plan = plan;
  state.splitResult = split;

  renderRouteOnMap(takeoff);
  renderTelemetryAndParts();
  renderAlerts();
  renderDualReadout(); // fotos/dataset por grade acompanham o total do planejador (inclusive apos o relevo)
}

function cancelReliefCheck() {
  if (state.reliefAbortController) {
    state.reliefAbortController.abort();
    state.reliefAbortController = null;
  }
  state.reliefResult = null;
  state.reliefStatus = 'idle';
  state.reliefError = null;
}

/** D11: compara o terreno no ponto de mira de cada waypoint obliquo com o terreno sob o drone. */
async function runReliefCheck() {
  cancelReliefCheck();
  const wps = state.elevationResult ? state.elevationResult.waypoints : null;
  const lookPoints = hasOblique() && wps ? computeLookPoints(wps, state.params.altitudeM) : [];
  if (lookPoints.length === 0) {
    renderAlerts();
    return;
  }

  const controller = new AbortController();
  state.reliefAbortController = controller;
  state.reliefStatus = 'loading';
  renderAlerts();

  try {
    const response = await fetchElevations(
      lookPoints.map((pt) => ({ lat: pt.lookLat, lon: pt.lookLon })),
      { zoom: 12, signal: controller.signal }
    );
    if (controller.signal.aborted) return;
    state.reliefResult = evaluateObliqueRelief(
      lookPoints.map((pt, i) => ({
        index: pt.index,
        droneGroundM: wps[pt.index].groundElevationM,
        lookGroundM: response.elevations[i]
      })),
      state.params.altitudeM
    );
    state.reliefStatus = 'success';
  } catch (err) {
    if (controller.signal.aborted) return;
    state.reliefStatus = 'error';
    state.reliefError = err && err.message ? err.message : 'erro de rede';
  }
  state.reliefAbortController = null;
  renderAlerts();
  renderProfileChartUI();
}

function cancelPendingElevation() {
  if (state.elevationDebounceTimer) {
    clearTimeout(state.elevationDebounceTimer);
    state.elevationDebounceTimer = null;
  }
  if (state.elevationAbortController) {
    state.elevationAbortController.abort();
    state.elevationAbortController = null;
  }
}

function scheduleElevationUpdate() {
  if (state.elevationDebounceTimer) {
    clearTimeout(state.elevationDebounceTimer);
  }
  state.elevationDebounceTimer = window.setTimeout(() => {
    state.elevationDebounceTimer = null;
    runElevationUpdate();
  }, 280);
}

async function runElevationUpdate() {
  if (!state.rawRoute || !state.rawRoute.waypoints || state.rawRoute.waypoints.length < 2) {
    state.elevationResult = null;
    state.elevationStatus = 'idle';
    renderElevationStatusUI();
    renderProfileChartUI();
    return;
  }

  if (state.elevationAbortController) {
    state.elevationAbortController.abort();
  }
  const controller = new AbortController();
  state.elevationAbortController = controller;

  const baseWaypoints = state.params.altitudeMode === 'terrain_follow'
    ? densifyWaypointsForTerrain(state.rawRoute.waypoints, 50)
    : state.rawRoute.waypoints.map((wp) => ({ ...wp }));

  const takeoff = state.takeoffPoint || suggestTakeoffPoint(baseWaypoints);
  const queryPoints = [
    { lat: takeoff.lat, lon: takeoff.lon },
    ...baseWaypoints.map((wp) => ({ lat: wp.lat, lon: wp.lon }))
  ];

  state.elevationStatus = 'loading';
  state.elevationError = null;
  renderElevationStatusUI();

  try {
    const response = await fetchElevations(queryPoints, {
      zoom: 12,
      signal: controller.signal
    });

    if (controller.signal.aborted) return;

    const takeoffElevationM = response.elevations[0];
    const waypointsWithGround = baseWaypoints.map((wp, idx) => ({
      ...wp,
      groundElevationM: response.elevations[idx + 1]
    }));

    state.elevationSource = response.source;
    state.elevationResult = computeRelativeAltitudes(
      waypointsWithGround,
      takeoffElevationM,
      state.params.altitudeM,
      state.params.altitudeMode
    );
    state.elevationStatus = 'success';
    renderElevationStatusUI();
    syncTakeoffInfoUI();
    renderProfileChartUI();
    recomputeSplitAndRenderMap();
    runReliefCheck();
  } catch (err) {
    if (controller.signal.aborted) return;
    state.elevationStatus = 'error';
    state.elevationError = err && err.message ? err.message : 'Erro ao consultar elevacao.';
    state.elevationResult = null;
    cancelReliefCheck();
    renderElevationStatusUI();
    renderProfileChartUI();
    recomputeSplitAndRenderMap();
  }
}

function photogrammetryParams(gimbalPitchDeg = -90) {
  return {
    altitudeM: state.params.altitudeM,
    frontOverlapPct: state.params.frontOverlapPct,
    sideOverlapPct: state.params.sideOverlapPct,
    maxSpeedMs: state.params.maxSpeedMs,
    intervalMode: state.params.intervalMode,
    shutterDenominator: state.params.shutterDenominator,
    limitToBlurFree: state.params.limitToBlurFree,
    gimbalPitchDeg
  };
}

/** Motor fotogrametrico por grade (D6): G1 nadir no Hibrido/Cruzado, G2 obliqua exceto no Cruzado. */
function computePassPhotogrammetry(missionType, profile) {
  const drone = getActiveDrone();
  if (missionType !== 'double_grid') {
    return { p1: calculatePhotogrammetry(drone, photogrammetryParams()), p2: null };
  }
  const pitch = clampObliquePitch(state.params.obliquePitchDeg);
  return {
    p1: calculatePhotogrammetry(drone, photogrammetryParams(profile === 'full_oblique' ? pitch : -90)),
    p2: calculatePhotogrammetry(drone, photogrammetryParams(profile === 'cross_nadir' ? -90 : pitch))
  };
}

function generateRoute(missionType, profile, p1, p2) {
  const area = state.areaGeoJson;
  const geomType = area.geometry && area.geometry.type;
  const common = {
    overshootM: state.params.overshootM,
    reverseDirection: state.params.reverseDirection,
    straightenFlightPath: state.params.straightenFlightPath
  };

  if (missionType === 'corridor' || geomType === 'LineString') {
    return generateCorridor(area, {
      ...common,
      corridorWidthM: state.params.corridorWidthM,
      lineSpacingM: p1.lineSpacingM
    });
  }
  if (missionType === 'double_grid') {
    const passOf = (p) => ({ lineSpacingM: p.lineSpacingM, speedMs: p.flightSpeedMs, intervalS: p.intervalS });
    return generateDoubleGrid(area, {
      ...common,
      angleDeg: state.params.rotationDeg,
      profile,
      obliquePitchDeg: clampObliquePitch(state.params.obliquePitchDeg),
      coverOuterFacades: state.params.coverOuterFacades !== false,
      altitudeM: state.params.altitudeM,
      lineSpacingM: p1.lineSpacingM,
      pass1: passOf(p1),
      pass2: passOf(p2)
    });
  }
  return generateSimpleGrid(area, {
    ...common,
    angleDeg: state.params.rotationDeg,
    lineSpacingM: p1.lineSpacingM
  });
}

function recomputeMission({ fetchElevation = true } = {}) {
  const { p1, p2 } = computePassPhotogrammetry(state.missionType, state.params.doubleGridProfile);
  state.photogrammetry = p1;
  state.photogrammetry2 = p2;

  renderPhotogrammetryReadout();
  syncProfileUI();

  if (!state.areaGeoJson) {
    cancelPendingElevation();
    cancelReliefCheck();
    state.rawRoute = null;
    state.elevationResult = null;
    state.elevationStatus = 'idle';
    state.splitResult = null;
    state.plan = null;
    state.areaSqm = 0;
    if (state.mapController) {
      state.mapController.clearMissionParts();
      state.mapController.setHoverMarker(null);
    }
    const legend = $('map-pass-legend');
    if (legend) legend.hidden = true;
    renderElevationStatusUI();
    renderProfileChartUI();
    renderTelemetryAndParts();
    renderAlerts();
    renderDualReadout();
    scheduleProfileCompare();
    return;
  }

  if (fetchElevation) {
    cancelPendingElevation();
    cancelReliefCheck();
    state.elevationResult = null;
    state.elevationStatus = 'idle';
    renderElevationStatusUI();
    renderProfileChartUI();
  }

  try {
    state.rawRoute = generateRoute(state.missionType, state.params.doubleGridProfile, p1, p2);
    const geomType = state.areaGeoJson.geometry && state.areaGeoJson.geometry.type;
    state.areaSqm = state.missionType === 'corridor' || geomType === 'LineString'
      ? state.rawRoute.stats.mappingDistanceM * p1.lineSpacingM
      : computeAreaSqm(state.areaGeoJson);
  } catch (err) {
    state.rawRoute = null;
    state.splitResult = null;
    state.plan = null;
    showToast(err.message || 'Erro ao gerar geometria da missao.', 'danger');
    renderTelemetryAndParts();
    renderAlerts();
    renderDualReadout();
    return;
  }

  // Sugerir ponto de decolagem automaticamente se o usuario ainda nao definiu manualmente
  if (state.rawRoute && state.rawRoute.waypoints.length > 0) {
    if (!state.takeoffPoint || state.takeoffIsSuggested) {
      const suggested = suggestTakeoffPoint(state.rawRoute.waypoints);
      if (suggested) {
        state.takeoffPoint = { ...suggested, isManual: false };
        state.takeoffIsSuggested = true;
        if (state.mapController) {
          state.mapController.setTakeoffPoint(state.takeoffPoint, { isSuggested: true, emit: false });
        }
      }
    }
  }

  syncTakeoffInfoUI();
  recomputeSplitAndRenderMap();
  renderDualReadout();
  scheduleProfileCompare();

  if (fetchElevation) {
    scheduleElevationUpdate();
  }
}

// ============================================================================
// Comparar perfis (D10): roda o motor puro para cada perfil, sem relevo
// ============================================================================

function scheduleProfileCompare() {
  const details = $('profile-compare');
  if (!details || !details.open || !isDoubleGrid()) return;
  if (state.compareTimer) clearTimeout(state.compareTimer);
  state.compareTimer = window.setTimeout(() => {
    state.compareTimer = null;
    renderProfileCompare();
  }, 250);
}

function renderProfileCompare() {
  const body = $('profile-compare-body');
  if (!body) return;
  if (!state.areaGeoJson || state.missionType === 'corridor') {
    body.innerHTML = '<p class="muted-note">Desenhe uma area para comparar.</p>';
    return;
  }

  const drone = getActiveDrone();
  const mbPerPhoto = getAvgPhotoMb(drone);
  const active = isDoubleGrid() ? state.params.doubleGridProfile : 'grid';
  const rows = ['grid', 'hybrid', 'cross_nadir', 'full_oblique'].map((key) => {
    try {
      const type = key === 'grid' ? 'grid' : 'double_grid';
      const { p1, p2 } = computePassPhotogrammetry(type, key);
      const route = generateRoute(type, key, p1, p2);
      if (route.waypoints.length < 2) throw new Error('rota vazia');
      const takeoff = state.takeoffPoint || suggestTakeoffPoint(route.waypoints);
      const { split } = computeSplit(route.waypoints, takeoff, drone, splitOptions(p1, p2));
      const t = split.totals;
      return { key, photos: t.estimatedPhotos, mb: t.estimatedPhotos * mbPerPhoto, durationMin: t.durationMin, batteries: t.batteryCount };
    } catch (_err) {
      return { key, error: true };
    }
  });

  body.innerHTML = `
    <div class="compare-row compare-head" aria-hidden="true">
      <span>Perfil</span><span>Fotos</span><span>Dataset</span><span>Tempo</span><span>Bat.</span>
    </div>
    ${rows.map((r) => `
      <button type="button" class="compare-row${r.key === active ? ' is-active' : ''}" data-compare-profile="${r.key}" aria-pressed="${r.key === active}">
        <span>${PROFILE_LABELS[r.key]}</span>
        ${r.error
          ? '<span>--</span><span>--</span><span>--</span><span>--</span>'
          : `<span>${r.photos}</span><span>${formatMb(r.mb)}</span><span>${formatDuration(r.durationMin)}</span><span>${r.batteries}</span>`}
      </button>`).join('')}
    <p class="muted-note">Estimativa sem relevo; clique numa linha para usar o perfil.</p>
  `;
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function buildExportConfig(fileSlug) {
  return {
    missionName: state.missionName,
    fileSlug,
    finishAction: state.params.finishAction,
    altitudeAglM: state.params.altitudeM,
    flightSpeedMs: state.photogrammetry ? state.photogrammetry.flightSpeedMs : state.params.maxSpeedMs,
    transitionSpeedMs: Math.max(
      state.photogrammetry ? state.photogrammetry.flightSpeedMs : 9.0,
      9.0
    ),
    gimbalPitchDeg: state.params.gimbalPitchDeg,
    intervalS: state.photogrammetry ? state.photogrammetry.intervalS : 3,
    triggerMode: state.params.triggerMode,
    straightenFlightPath: state.params.straightenFlightPath,
    exportFormat: state.params.exportFormat === 'per_battery' ? 'per_battery' : 'single'
  };
}

function validateBeforeExport() {
  if (!state.areaGeoJson) {
    return 'Desenhe ou importe uma area ou corredor antes de exportar.';
  }
  if (!state.splitResult || !state.splitResult.parts || state.splitResult.parts.length === 0) {
    return 'Nenhuma rota valida gerada. Verifique a area e o espacamento entre linhas.';
  }
  if (state.splitResult.totals.waypointCount < 2) {
    return 'A missao precisa ter pelo menos 2 waypoints para exportar.';
  }
  if (!Number.isFinite(state.params.altitudeM) || state.params.altitudeM <= 0) {
    return 'Altitude AGL invalida.';
  }
  return null;
}

function activeDroneValidation() {
  return state.validations.find((v) => v.drone_key === state.droneKey &&
    Number(v.logic_version) === GIMBAL_YAW_LOGIC_VERSION) || null;
}

/** Aviso amarelo (D7c) quando o drone nao tem selo para a logica atual. Nunca bloqueia a exportacao. */
function renderExportSealWarning() {
  const box = $('export-seal-warning');
  if (!box) return;
  if (!hasOblique() || (state.validationsStatus === 'success' && activeDroneValidation())) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  if (state.validationsStatus === 'loading' || state.validationsStatus === 'idle') {
    box.textContent = 'Verificando selo "Validado em campo" deste drone...';
  } else if (state.validationsStatus === 'error') {
    box.textContent = 'Nao foi possivel verificar o selo "Validado em campo". A exportacao segue liberada; voe a missao de validacao se tiver duvida.';
  } else {
    box.textContent = `${getActiveDrone().name} ainda nao foi validado em campo para a logica de gimbal/yaw v${GIMBAL_YAW_LOGIC_VERSION}. ` +
      'Voe primeiro a missao de validacao (00-validacao.kmz), confira gimbal e yaw e marque "Validei em campo". A exportacao segue liberada.';
  }
}

function populateExportModal({ keepFilename = false } = {}) {
  const filenameInput = $('export-filename-input');
  const summaryGrid = $('export-summary-metrics');
  const manualBanner = $('export-manual-trigger-banner');
  const manualInterval = $('export-manual-interval');
  const validationBox = $('export-validation-error');
  const partsContainer = $('export-parts-list');
  const downloadAllBtn = $('btn-export-download-all');
  const isSingle = state.params.exportFormat !== 'per_battery';

  if (filenameInput && !keepFilename) {
    filenameInput.value = slugifyMissionName(state.missionName);
  }

  document.querySelectorAll('#export-format-field input[name="export-format"]').forEach((radio) => {
    radio.checked = radio.value === (isSingle ? 'single' : 'per_battery');
  });

  const validationRow = $('export-include-validation-row');
  const validationCheckbox = $('export-include-validation');
  if (validationRow) validationRow.hidden = !isDoubleGrid();
  if (validationCheckbox) validationCheckbox.checked = includeValidationMission();
  renderExportSealWarning();

  const partsTitle = $('export-parts-title');
  if (partsTitle) partsTitle.textContent = isSingle ? 'Arquivos KMZ (limite de WP por arquivo)' : 'Partes geradas (uma por bateria)';

  const validationError = validateBeforeExport();
  if (validationBox) {
    validationBox.hidden = !validationError;
    validationBox.textContent = validationError || '';
  }

  if (manualBanner) {
    manualBanner.hidden = state.params.triggerMode !== 'manual';
  }
  if (manualInterval && state.photogrammetry) {
    manualInterval.textContent = `${state.photogrammetry.intervalS}s`;
  }

  const sheetBtn = $('btn-open-flight-sheet');
  if (sheetBtn) sheetBtn.disabled = Boolean(validationError);

  if (validationError) {
    if (summaryGrid) summaryGrid.innerHTML = '';
    if (partsContainer) partsContainer.innerHTML = '';
    if (downloadAllBtn) downloadAllBtn.disabled = true;
    return;
  }

  const { totals } = state.splitResult;
  const files = getExportParts();
  if (summaryGrid) {
    summaryGrid.innerHTML = `
      <div class="readout-cell"><span class="readout-label">Baterias</span><strong>${totals.batteryCount}</strong></div>
      <div class="readout-cell"><span class="readout-label">Arquivos</span><strong>${files.length}</strong></div>
      <div class="readout-cell"><span class="readout-label">Duracao</span><strong>${formatDuration(totals.durationMin)}</strong></div>
      <div class="readout-cell"><span class="readout-label">Waypoints</span><strong>${getActiveWaypoints().length}</strong></div>
      <div class="readout-cell"><span class="readout-label">Fotos Est.</span><strong>${totals.estimatedPhotos}</strong></div>
    `;
  }

  if (partsContainer) {
    partsContainer.innerHTML = files
      .map((part, idx) => `
        <div class="part-card" style="border-left-color: ${escapeHtml(part.color || '#00d992')};">
          <div class="part-card-header">
            <span>${escapeHtml(part.label)} (${part.waypoints.length} wps / ${formatDuration(part.durationMin)})</span>
            <button type="button" class="btn btn-secondary btn-xs" data-export-part-index="${idx}">
              Baixar .kmz
            </button>
          </div>
          ${part.endsInFlight ? `<div class="part-card-meta sheet-note">${escapeHtml(endsInFlightText(idx))}</div>` : ''}
        </div>
      `)
      .join('');
  }

  if (downloadAllBtn) {
    const count = files.length + (isDoubleGrid() && includeValidationMission() ? 1 : 0);
    downloadAllBtn.disabled = false;
    downloadAllBtn.textContent = count > 1 ? `Baixar ZIP (${count} arquivos)` : 'Baixar KMZ';
  }
}

// ============================================================================
// Ficha de voo (D9): tabela por bateria + calculadora de retomada, imprimivel
// ============================================================================

/** Arquivo que termina no meio da bateria (finishAction noAction): o drone paira e o piloto troca o arquivo. */
function endsInFlightText(fileIndex) {
  return `Fim do arquivo ${fileIndex + 1}: o drone paira no ultimo WP. Carregue o arquivo ${fileIndex + 2} e inicie no WP 1.`;
}

function locateRc(files, globalIdx) {
  const fi = files.findIndex((f) => globalIdx >= f.globalStartIndex && globalIdx <= f.globalEndIndex);
  return fi < 0 ? null : { fileIndex: fi, rc: toRcNumber(globalIdx - files[fi].globalStartIndex) };
}

function passText(passIndexes) {
  return (passIndexes || [1]).map((p) => `G${p}`).join(' + ');
}

function populateFlightSheet() {
  const rowsEl = $('flight-sheet-rows');
  const meta = $('flight-sheet-meta');
  const calc = $('resume-calculator');
  const unavailable = $('resume-unavailable');
  if (!rowsEl || !state.splitResult) return;

  const drone = getActiveDrone();
  const totals = state.splitResult.totals;
  const profileText = isDoubleGrid() ? `Dupla 3D ${PROFILE_LABELS[state.params.doubleGridProfile]}` : (state.missionType === 'corridor' ? 'Corredor' : 'Grade Simples');
  const formatText = state.plan ? 'Missao unica + plano de retomada' : 'Uma missao por bateria';
  if (meta) {
    meta.textContent = `${state.missionName} | ${drone.name} | ${profileText} | ${formatText} | ` +
      `${totals.batteryCount} bateria(s), ${formatDuration(totals.durationMin)} | numeracao = RC 2 (1-based, por arquivo)`;
  }

  let rows = [];
  if (state.plan) {
    const { files, batteryMarks } = state.plan;
    const starts = batteryStartIndexes(state.plan);
    rows = batteryMarks.map((mark, i) => {
      const endGlobal = i + 1 < starts.length ? starts[i + 1] - 1 : state.plan.waypoints.length - 1;
      const end = locateRc(files, Math.max(starts[i], endGlobal));
      const endText = end && end.fileIndex !== mark.fileIndex ? `${end.rc} (arq. ${end.fileIndex + 1})` : (end ? end.rc : '--');
      const wps = state.plan.waypoints.slice(starts[i], Math.max(starts[i], endGlobal) + 1);
      const startWp = state.plan.waypoints[starts[i]];
      const midLine = (startWp && startWp.role === 'resume_point') || (mark.warnings || []).includes('RESUME_MID_LINE');
      const startText = i === 0
        ? String(mark.resumeRcNumber)
        : `retomar no WP ${mark.resumeRcNumber}${midLine ? ' (meio da linha, disparo reinicia)' : ''}`;
      return [mark.batteryIndex, files.length > 1 ? `Arq. ${mark.fileIndex + 1}` : 'Unico',
        `${startText} -> ${endText}`, passText(mark.passIndexes), pitchSummary(wps),
        formatDuration(mark.estDurationS / 60)];
    });
  } else {
    rows = state.splitResult.parts.map((part) => [part.partIndex, `Parte ${part.partIndex}`,
      `1 -> ${toRcNumber(part.waypoints.length - 1)}`, passText(part.passIndexes), pitchSummary(part.waypoints),
      formatDuration(part.durationMin)]);
  }
  rowsEl.innerHTML = rows.map((cells) => `<tr>${cells.map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`).join('') +
    getExportParts()
      .map((file, i) => (file.endsInFlight ? `<tr><td colspan="6" class="sheet-note">${escapeHtml(endsInFlightText(i))}</td></tr>` : ''))
      .join('');

  if (calc) calc.hidden = !state.plan;
  if (unavailable) unavailable.hidden = Boolean(state.plan);
  const select = $('resume-file-select');
  if (state.plan && select) {
    select.innerHTML = state.plan.files
      .map((f, i) => `<option value="${i}">Arquivo ${i + 1} (WP 1 a ${f.waypoints.length})</option>`)
      .join('');
    const lastInput = $('resume-last-wp');
    if (lastInput) lastInput.value = '';
    updateResumeResult();
  }
}

function updateResumeResult() {
  const out = $('resume-result');
  const select = $('resume-file-select');
  const lastInput = $('resume-last-wp');
  if (!out || !state.plan || !select || !lastInput) return;
  const raw = lastInput.value.trim();
  if (!raw) {
    out.textContent = 'Informe o ultimo WP concluido (numero mostrado no RC 2).';
    return;
  }
  const fileIndex = Number(select.value) || 0;
  try {
    const r = resumeFromWaypoint(state.plan, fileIndex, Number(raw));
    if (r.resumeRcNumber === null) {
      out.textContent = 'Missao concluida: nada a retomar.';
      return;
    }
    const fileText = r.fileIndex !== fileIndex ? ` do arquivo ${r.fileIndex + 1}` : '';
    out.textContent = `Retomar no WP ${r.resumeRcNumber}${fileText} | tempo restante ${formatDuration(r.remainingDurationS / 60)} | ` +
      `${r.remainingBatteries} bateria(s) restante(s)`;
  } catch (_err) {
    const file = state.plan.files[fileIndex];
    out.textContent = `WP fora do arquivo (1 a ${file ? file.waypoints.length : '?'}).`;
  }
}

// ============================================================================
// Selo "Validado em campo" por drone (D7c): 4 estados, nunca bloqueia
// ============================================================================

async function loadDroneValidations() {
  if (!state.supabaseClient || !state.session || !state.session.user) {
    state.validationsStatus = 'error';
    renderDroneValidationSeal();
    return;
  }
  state.validationsStatus = 'loading';
  renderDroneValidationSeal();
  try {
    state.validations = await listDroneValidations(state.supabaseClient, state.session.user.id);
    state.validationsStatus = 'success';
  } catch (_err) {
    state.validations = [];
    state.validationsStatus = 'error';
  }
  renderDroneValidationSeal();
}

function renderDroneValidationSeal() {
  const seal = $('drone-validation-seal');
  const retry = $('btn-drone-validation-retry');
  if (retry) retry.hidden = state.validationsStatus !== 'error';
  renderExportSealWarning();
  if (!seal) return;
  seal.classList.remove('is-valid', 'is-error');
  seal.removeAttribute('title');
  if (state.validationsStatus === 'loading' || state.validationsStatus === 'idle') {
    seal.textContent = 'Verificando selo...';
    return;
  }
  if (state.validationsStatus === 'error') {
    seal.textContent = 'Selo indisponivel';
    seal.classList.add('is-error');
    return;
  }
  const v = activeDroneValidation();
  if (v) {
    seal.textContent = `Validado em campo (v${GIMBAL_YAW_LOGIC_VERSION})`;
    seal.classList.add('is-valid');
    const date = v.validated_at ? new Date(v.validated_at).toLocaleDateString('pt-BR') : '';
    seal.title = [date, v.note].filter(Boolean).join(' - ');
  } else {
    seal.textContent = `Nao validado (v${GIMBAL_YAW_LOGIC_VERSION})`;
  }
}

async function handleDroneValidate() {
  if (!state.supabaseClient || !state.session || !state.session.user) {
    showToast('Sessao nao autenticada para salvar o selo.', 'danger');
    return;
  }
  const drone = getActiveDrone();
  const note = window.prompt(
    `Confirmar que ${drone.name} voou a missao de validacao com gimbal e yaw corretos (logica v${GIMBAL_YAW_LOGIC_VERSION})?\nNota opcional:`,
    ''
  );
  if (note === null) return;
  const btn = $('btn-drone-validate');
  if (btn) btn.disabled = true;
  try {
    const saved = await saveDroneValidation(state.supabaseClient, state.session.user.id, {
      drone_key: state.droneKey,
      logic_version: GIMBAL_YAW_LOGIC_VERSION,
      note
    });
    state.validations = [saved, ...state.validations.filter((v) => v.id !== saved.id &&
      !(v.drone_key === saved.drone_key && Number(v.logic_version) === Number(saved.logic_version)))];
    state.validationsStatus = 'success';
    showToast(`${drone.name} marcado como validado em campo.`, 'success');
  } catch (err) {
    showToast(err && err.message ? err.message : 'Falha ao salvar o selo.', 'danger');
  } finally {
    if (btn) btn.disabled = false;
    renderDroneValidationSeal();
  }
}

async function maybeAutoSaveBeforeExport(exportSlug) {
  const saveCheckbox = $('export-save-mission-checkbox');
  if (!saveCheckbox || !saveCheckbox.checked) return;
  if (!state.supabaseClient || !state.session || !state.areaGeoJson) return;

  const currentName = String(state.missionName || '').trim();
  const isDefaultName = !currentName || currentName.toLowerCase() === 'nova missao';
  if (isDefaultName && exportSlug) {
    state.missionName = exportSlug;
    const nameInput = $('input-mission-name');
    if (nameInput) nameInput.value = exportSlug;
  }

  try {
    const saved = await saveMission(state.supabaseClient, state.session.user.id, {
      id: state.missionId,
      name: state.missionName || exportSlug || 'Missao Pilot Pro',
      mission_type: state.missionType,
      drone_key: state.droneKey,
      area_geojson: state.areaGeoJson,
      takeoff_point: state.takeoffPoint,
      flight_params: { ...state.params },
      summary_metrics: {
        areaSqm: state.areaSqm,
        ...(state.splitResult ? state.splitResult.totals : {}),
        gsdCm: state.photogrammetry ? state.photogrammetry.gsdCm : null
      }
    });
    state.missionId = saved.id;
    state.missionName = saved.name;
    state.hasUnsavedChanges = false;
    updateSaveStatusUI();
    showToast(`Missao "${saved.name}" salva na sua conta.`, 'success');
  } catch (err) {
    showToast(
      `Aviso: falha ao salvar missao (${err && err.message ? err.message : 'erro de rede'}), prosseguindo com o download.`,
      'danger'
    );
  }
}

async function handleExportAll() {
  const validationError = validateBeforeExport();
  if (validationError) {
    showToast(validationError, 'danger');
    return;
  }

  const filenameInput = $('export-filename-input');
  const rawFilename = filenameInput ? filenameInput.value.trim() : '';
  const slug = slugifyMissionName(rawFilename || state.missionName);
  const config = buildExportConfig(slug);

  await maybeAutoSaveBeforeExport(rawFilename || slug);

  let validationPart = null;
  if (isDoubleGrid() && includeValidationMission()) {
    try {
      const wps = getActiveWaypoints();
      validationPart = buildValidationMission(wps, state.takeoffPoint || suggestTakeoffPoint(wps), getActiveDrone(), splitOptions());
    } catch (err) {
      showToast(`Missao de validacao nao gerada: ${err && err.message ? err.message : 'erro'}`, 'danger');
    }
  }

  try {
    const pkg = await exportMissionPackage(getExportParts(), { ...config, validationPart }, globalThis.JSZip);
    if (!pkg.blob) {
      throw new Error('Navegador sem suporte a Blob para download.');
    }
    triggerBlobDownload(pkg.blob, pkg.filename);
    showToast(`Arquivo ${pkg.filename} gerado com sucesso.`, 'success');
  } catch (err) {
    showToast(err.message || 'Falha ao exportar pacote KMZ.', 'danger');
  }
}

function buildMissionUtmTxt() {
  const validationError = validateBeforeExport();
  if (validationError) throw new Error(validationError);
  return buildUtmTxt(getActiveWaypoints(), state.params.altitudeM);
}

function handleExportUtmTxt() {
  try {
    const txt = buildMissionUtmTxt();
    const filenameInput = $('export-filename-input');
    const slug = slugifyMissionName((filenameInput && filenameInput.value.trim()) || state.missionName);
    triggerBlobDownload(new Blob([txt], { type: 'text/plain;charset=utf-8' }), `${slug}-utm.txt`);
    showToast('TXT UTM gerado com sucesso.', 'success');
  } catch (err) {
    showToast(err.message || 'Falha ao gerar TXT UTM.', 'danger');
  }
}

async function handleCopyUtm() {
  try {
    const txt = buildMissionUtmTxt();
    if (!navigator.clipboard) throw new Error('Area de transferencia indisponivel neste navegador.');
    await navigator.clipboard.writeText(txt);
    showToast('Coordenadas UTM copiadas.', 'success');
  } catch (err) {
    showToast(err.message || 'Falha ao copiar coordenadas.', 'danger');
  }
}

async function handleExportSinglePart(partIdx) {
  const validationError = validateBeforeExport();
  if (validationError) {
    showToast(validationError, 'danger');
    return;
  }

  const exportParts = getExportParts();
  const part = exportParts[partIdx];
  if (!part) return;

  const filenameInput = $('export-filename-input');
  const rawFilename = filenameInput ? filenameInput.value.trim() : '';
  const slug = slugifyMissionName(rawFilename || state.missionName);
  const config = {
    ...buildExportConfig(slug),
    totalParts: exportParts.length,
    partFileLabel: state.plan ? 'arquivo' : 'parte'
  };

  await maybeAutoSaveBeforeExport(rawFilename || slug);

  try {
    const result = await exportSinglePartKmz(part, config, globalThis.JSZip);
    if (!result.blob) {
      throw new Error('Navegador sem suporte a Blob para download.');
    }
    triggerBlobDownload(result.blob, result.filename);
    showToast(`Arquivo ${result.filename} baixado.`, 'success');
  } catch (err) {
    showToast(err.message || 'Falha ao exportar parte KMZ.', 'danger');
  }
}

function setMissionsModalState(mode, errorMessage = '') {
  const loading = $('missions-state-loading');
  const empty = $('missions-state-empty');
  const errorBox = $('missions-state-error');
  const errorText = $('missions-error-message');
  const success = $('missions-state-success');

  if (loading) loading.hidden = mode !== 'loading';
  if (empty) empty.hidden = mode !== 'empty';
  if (errorBox) errorBox.hidden = mode !== 'error';
  if (success) success.hidden = mode !== 'success';
  if (errorText && errorMessage) errorText.textContent = errorMessage;
}

function renderMissionsList(filterText = '') {
  const listEl = $('missions-list');
  if (!listEl) return;

  const query = String(filterText || '').trim().toLowerCase();
  const filtered = query
    ? state.missionsCache.filter((m) => String(m.name || '').toLowerCase().includes(query))
    : state.missionsCache;

  if (state.missionsCache.length === 0) {
    setMissionsModalState('empty');
    return;
  }

  setMissionsModalState('success');

  if (filtered.length === 0) {
    listEl.innerHTML = '<p class="muted-note">Nenhuma missao encontrada para o filtro informado.</p>';
    return;
  }

  const typeLabels = {
    grid: 'Grade',
    double_grid: 'Dupla 3D',
    corridor: 'Corredor'
  };

  listEl.innerHTML = filtered
    .map((mission) => {
      const updated = mission.updated_at
        ? new Date(mission.updated_at).toLocaleDateString('pt-BR')
        : '';
      const metrics = mission.summary_metrics || {};
      const bats = metrics.batteryCount ? `${metrics.batteryCount} bat` : '';
      const dist = metrics.totalDistanceM ? formatDistance(metrics.totalDistanceM) : '';
      const metaParts = [typeLabels[mission.mission_type] || mission.mission_type, dist, bats, updated]
        .filter(Boolean)
        .join(' | ');

      return `
        <div class="part-card" data-mission-id="${escapeHtml(mission.id)}">
          <div class="part-card-header">
            <span>${escapeHtml(mission.name)}</span>
          </div>
          <div class="mission-item-meta">${escapeHtml(metaParts)}</div>
          <div class="mission-item-actions">
            <button type="button" class="btn btn-primary btn-xs" data-mission-action="open" data-mission-id="${escapeHtml(mission.id)}">Abrir</button>
            <button type="button" class="btn btn-secondary btn-xs" data-mission-action="duplicate" data-mission-id="${escapeHtml(mission.id)}">Duplicar</button>
            <button type="button" class="btn btn-ghost btn-xs" data-mission-action="delete" data-mission-id="${escapeHtml(mission.id)}">Excluir</button>
          </div>
        </div>
      `;
    })
    .join('');
}

async function loadMissionsList() {
  if (!state.supabaseClient || !state.session) {
    setMissionsModalState('error', 'Sessao nao autenticada.');
    return;
  }

  setMissionsModalState('loading');
  try {
    const missions = await listMissions(state.supabaseClient, state.session.user.id);
    state.missionsCache = missions;
    const searchEl = $('input-search-missions');
    renderMissionsList(searchEl ? searchEl.value : '');
  } catch (err) {
    setMissionsModalState('error', err && err.message ? err.message : 'Falha ao carregar missoes.');
  }
}

async function handleSaveMission() {
  if (!state.supabaseClient || !state.session) {
    showToast('Sessao nao autenticada para salvar no banco.', 'danger');
    return;
  }
  if (!state.areaGeoJson) {
    showToast('Desenhe ou importe uma area antes de salvar a missao.', 'danger');
    return;
  }

  const nameInput = $('input-mission-name');
  const missionName = String((nameInput && nameInput.value) || state.missionName || 'Nova Missao').trim() || 'Nova Missao';
  state.missionName = missionName;

  const btn = $('btn-save-mission');
  if (btn) btn.disabled = true;

  try {
    const saved = await saveMission(state.supabaseClient, state.session.user.id, {
      id: state.missionId,
      name: missionName,
      mission_type: state.missionType,
      drone_key: state.droneKey,
      area_geojson: state.areaGeoJson,
      takeoff_point: state.takeoffPoint,
      flight_params: { ...state.params },
      summary_metrics: {
        areaSqm: state.areaSqm,
        ...(state.splitResult ? state.splitResult.totals : {}),
        gsdCm: state.photogrammetry ? state.photogrammetry.gsdCm : null
      }
    });
    state.missionId = saved.id;
    state.missionName = saved.name;
    state.hasUnsavedChanges = false;
    updateSaveStatusUI();
    showToast(`Missao "${saved.name}" salva com sucesso.`, 'success');
  } catch (err) {
    showToast(err && err.message ? err.message : 'Falha ao salvar missao.', 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function loadMissionIntoWorkspace(mission) {
  state.missionId = mission.id;
  state.missionName = mission.name || 'Missao Carregada';
  state.hasUnsavedChanges = false;
  state.missionType = mission.mission_type || 'grid';
  state.droneKey = mission.drone_key || 'dji-mini-4-pro';
  const savedParams = mission.flight_params || {};
  state.params = {
    ...DEFAULT_PARAMS,
    ...savedParams,
    // D1: missao salva antes da Dupla 3D Hibrida abre como Nadir Cruzado (nao herda o padrao 'hybrid')
    doubleGridProfile: savedParams.doubleGridProfile || 'cross_nadir'
  };
  state.areaGeoJson = mission.area_geojson || null;
  state.takeoffPoint = mission.takeoff_point || null;
  state.takeoffIsSuggested = Boolean(mission.takeoff_point && mission.takeoff_point.isManual === false);

  renderDroneSelector();
  syncAllInputsFromState();

  if (state.mapController) {
    if (state.areaGeoJson) {
      state.mapController.setGeometry(state.areaGeoJson, { fit: true, emit: false });
    } else {
      state.mapController.clearGeometry();
    }
    if (state.takeoffPoint) {
      state.mapController.setTakeoffPoint(state.takeoffPoint, {
        isSuggested: state.takeoffIsSuggested,
        emit: false
      });
    } else {
      state.mapController.clearTakeoffPoint();
    }
  }

  recomputeMission({ fetchElevation: true });
  updateSaveStatusUI();
  closeModal('modal-missions');
  showToast(`Missao "${state.missionName}" carregada.`, 'success');
}

function renderCustomDronesList() {
  const container = $('custom-drones-list');
  if (!container) return;

  if (state.customDrones.length === 0) {
    container.innerHTML = '<p class="muted-note">Nenhum perfil customizado salvo ainda.</p>';
    return;
  }

  container.innerHTML = state.customDrones
    .map((profile) => `
      <div class="part-card">
        <div class="part-card-header">
          <span>${escapeHtml(profile.name)}</span>
          <div class="mission-item-actions">
            <button type="button" class="btn btn-secondary btn-xs" data-drone-action="edit" data-drone-id="${escapeHtml(profile.id)}">Editar</button>
            <button type="button" class="btn btn-ghost btn-xs" data-drone-action="delete" data-drone-id="${escapeHtml(profile.id)}">Excluir</button>
          </div>
        </div>
        <div class="mission-item-meta">
          ${profile.sensor_width_mm}x${profile.sensor_height_mm}mm | f=${profile.focal_length_mm}mm | ${profile.image_width_px}x${profile.image_height_px}px | ${profile.max_flight_time_min} min
        </div>
      </div>
    `)
    .join('');
}

function resetCustomDroneForm() {
  const form = $('form-custom-drone');
  if (form) form.reset();
  const idEl = $('custom-drone-id');
  if (idEl) idEl.value = '';
  const errEl = $('custom-drone-error');
  if (errEl) {
    errEl.hidden = true;
    errEl.textContent = '';
  }
}

function populateCustomDroneForm(profile) {
  if (!profile) return;
  const setVal = (id, val) => {
    const el = $(id);
    if (el) el.value = String(val ?? '');
  };
  setVal('custom-drone-id', profile.id || '');
  setVal('custom-drone-name', profile.name || '');
  setVal('custom-drone-sensor-w', profile.sensor_width_mm);
  setVal('custom-drone-sensor-h', profile.sensor_height_mm);
  setVal('custom-drone-focal', profile.focal_length_mm);
  setVal('custom-drone-flight-time', profile.max_flight_time_min);
  setVal('custom-drone-img-w', profile.image_width_px);
  setVal('custom-drone-img-h', profile.image_height_px);
  setVal('custom-drone-max-speed', profile.max_safe_speed_ms);
  setVal('custom-drone-avg-photo-mb', profile.avg_photo_mb);
  const shutterEl = $('custom-drone-mech-shutter');
  if (shutterEl) shutterEl.checked = Boolean(profile.has_mechanical_shutter);
}

async function handleSaveCustomDrone(event) {
  event.preventDefault();
  const errEl = $('custom-drone-error');
  if (errEl) {
    errEl.hidden = true;
    errEl.textContent = '';
  }

  const raw = {
    id: ($('custom-drone-id') && $('custom-drone-id').value) || undefined,
    name: $('custom-drone-name') ? $('custom-drone-name').value : '',
    sensor_width_mm: Number($('custom-drone-sensor-w') && $('custom-drone-sensor-w').value),
    sensor_height_mm: Number($('custom-drone-sensor-h') && $('custom-drone-sensor-h').value),
    focal_length_mm: Number($('custom-drone-focal') && $('custom-drone-focal').value),
    image_width_px: Number($('custom-drone-img-w') && $('custom-drone-img-w').value),
    image_height_px: Number($('custom-drone-img-h') && $('custom-drone-img-h').value),
    max_flight_time_min: Number($('custom-drone-flight-time') && $('custom-drone-flight-time').value),
    max_safe_speed_ms: Number($('custom-drone-max-speed') && $('custom-drone-max-speed').value),
    has_mechanical_shutter: Boolean($('custom-drone-mech-shutter') && $('custom-drone-mech-shutter').checked),
    avg_photo_mb: ($('custom-drone-avg-photo-mb') && $('custom-drone-avg-photo-mb').value.trim()) || null
  };

  const validation = validateCustomDrone(raw);
  if (!validation.valid) {
    if (errEl) {
      errEl.textContent = validation.errors.join(' ');
      errEl.hidden = false;
    }
    return;
  }

  try {
    const saved = await saveCustomDrone(state.supabaseClient, state.session.user.id, {
      ...validation.normalized,
      id: raw.id || undefined
    });
    const idx = state.customDrones.findIndex((d) => d.id === saved.id);
    if (idx >= 0) {
      state.customDrones[idx] = saved;
    } else {
      state.customDrones.unshift(saved);
    }
    state.droneKey = `custom:${saved.id}`;
    renderDroneSelector();
    renderCustomDronesList();
    resetCustomDroneForm();
    recomputeMission({ fetchElevation: true });
    showToast(`Perfil "${saved.name}" salvo.`, 'success');
  } catch (err) {
    if (errEl) {
      errEl.textContent = err && err.message ? err.message : 'Falha ao salvar perfil customizado.';
      errEl.hidden = false;
    }
  }
}

function bindSliderAndNumber(rangeId, numberId, paramKey, { min, max, fetchElevation = false } = {}) {
  const rangeEl = $(rangeId);
  const numEl = $(numberId);

  const applyValue = (rawVal) => {
    let val = Number(rawVal);
    if (!Number.isFinite(val)) return;
    if (min !== undefined) val = Math.max(min, val);
    if (max !== undefined) val = Math.min(max, val);
    state.params[paramKey] = val;
    if (rangeEl) rangeEl.value = String(val);
    if (numEl) numEl.value = String(val);
    markMissionDirty();
    recomputeMission({ fetchElevation });
  };

  if (rangeEl) {
    rangeEl.addEventListener('input', () => applyValue(rangeEl.value));
  }
  if (numEl) {
    numEl.addEventListener('change', () => applyValue(numEl.value));
  }
}

function bindFallbackListenersOnce() {
  const retryBtn = $('btn-error-retry');
  if (retryBtn) {
    retryBtn.addEventListener('click', () => {
      globalThis.location.reload();
    });
  }
  const portalBtn = $('btn-error-portal');
  if (portalBtn) {
    portalBtn.addEventListener('click', () => {
      safeRedirectToPortal();
    });
  }
}

function bindStaticListenersOnce() {
  if (state.listenersBound) return;
  state.listenersBound = true;

  // Toolbar do mapa
  const btnPoly = $('btn-tool-polygon');
  if (btnPoly) {
    btnPoly.addEventListener('click', () => {
      if (state.missionType === 'corridor') {
        if (!confirmGeometrySwitch()) return;
        state.missionType = 'grid';
        syncMissionTypeUI();
        markMissionDirty();
        if (state.mapController) {
          state.mapController.setGeometryType('polygon', { clearIfChanged: true });
        }
      }
      if (state.mapController) {
        state.mapController.setMode('draw-polygon');
      }
    });
  }

  const btnCorr = $('btn-tool-corridor');
  if (btnCorr) {
    btnCorr.addEventListener('click', () => {
      if (state.missionType !== 'corridor') {
        if (!confirmGeometrySwitch()) return;
        state.missionType = 'corridor';
        syncMissionTypeUI();
        markMissionDirty();
        if (state.mapController) {
          state.mapController.setGeometryType('line', { clearIfChanged: true });
        }
      }
      if (state.mapController) {
        state.mapController.setMode('draw-line');
      }
    });
  }

  const btnTakeoff = $('btn-tool-takeoff');
  if (btnTakeoff) {
    btnTakeoff.addEventListener('click', () => {
      if (state.mapController) {
        state.mapController.setMode('takeoff');
      }
    });
  }

  const btnImport = $('btn-import-area');
  const fileInput = $('input-import-file');
  if (btnImport && fileInput) {
    btnImport.addEventListener('click', () => {
      fileInput.value = '';
      fileInput.click();
    });

    fileInput.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      try {
        let sourceName = file.name;
        let text;
        if (file.name.toLowerCase().endsWith('.kmz')) {
          if (!globalThis.JSZip) throw new Error('Leitor de KMZ indisponivel (JSZip nao carregado).');
          const zip = await globalThis.JSZip.loadAsync(file);
          const kmlEntry = Object.values(zip.files).find((f) => !f.dir && f.name.toLowerCase().endsWith('.kml'));
          if (!kmlEntry) throw new Error('KMZ sem arquivo .kml interno.');
          text = await kmlEntry.async('string');
          sourceName = kmlEntry.name;
        } else {
          text = await file.text();
        }
        const parsed = parseAreaFile(sourceName, text);
        state.areaGeoJson = parsed.geojson;
        state.takeoffPoint = null;
        state.takeoffIsSuggested = false;

        if (parsed.geometryType === 'line') {
          state.missionType = 'corridor';
          if (state.mapController) state.mapController.setMode('draw-line');
        } else if (state.missionType === 'corridor') {
          state.missionType = 'grid';
          if (state.mapController) state.mapController.setMode('draw-polygon');
        }

        syncMissionTypeUI();
        if (state.mapController) {
          state.mapController.setGeometry(parsed.geojson, { fit: true, emit: false });
        }

        markMissionDirty();
        recomputeMission({ fetchElevation: true });
        showToast(`Arquivo "${file.name}" importado com sucesso.`, 'success');
      } catch (err) {
        showToast(err && err.message ? err.message : 'Erro ao importar arquivo.', 'danger');
      }
    });
  }

  const btnClear = $('btn-clear-area');
  if (btnClear) {
    btnClear.addEventListener('click', () => {
      if (hasDrawnGeometry()) {
        const confirmed = window.confirm('Limpar a geometria e a rota atual?');
        if (!confirmed) return;
      }
      cancelPendingElevation();
      state.missionId = null;
      state.hasUnsavedChanges = false;
      state.areaGeoJson = null;
      state.takeoffPoint = null;
      state.takeoffIsSuggested = false;
      state.rawRoute = null;
      state.elevationResult = null;
      state.elevationStatus = 'idle';
      state.splitResult = null;
      state.plan = null;
      cancelReliefCheck();
      const legend = $('map-pass-legend');
      if (legend) legend.hidden = true;
      if (state.mapController) {
        state.mapController.clearGeometry();
        state.mapController.clearTakeoffPoint();
      }
      syncTakeoffInfoUI();
      updateSaveStatusUI();
      renderElevationStatusUI();
      renderProfileChartUI();
      renderTelemetryAndParts();
      renderAlerts();
      showToast('Area e rota limpas.');
    });
  }

  // Camadas base e rotulos Esri
  const btnLayers = $('btn-layers-toggle');
  const layersMenu = $('layers-menu');
  const toggleEsriLabels = $('toggle-esri-labels');
  if (btnLayers && layersMenu) {
    btnLayers.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const willOpen = layersMenu.hidden;
      closePopovers();
      layersMenu.hidden = !willOpen;
      btnLayers.setAttribute('aria-expanded', String(willOpen));
    });

    layersMenu.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const item = ev.target.closest('[data-layer]');
      if (!item || !state.mapController) return;
      const layerKey = item.dataset.layer;
      state.mapController.setBaseLayer(layerKey);
      layersMenu.querySelectorAll('[data-layer]').forEach((btn) => {
        const active = btn.dataset.layer === layerKey;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-checked', String(active));
      });
      closePopovers();
    });
  }

  if (toggleEsriLabels) {
    toggleEsriLabels.addEventListener('change', () => {
      if (state.mapController) {
        state.mapController.setEsriLabelsVisible(toggleEsriLabels.checked);
      }
    });
  }

  // Geolocalizacao
  const btnLocate = $('btn-locate-user');
  if (btnLocate) {
    btnLocate.addEventListener('click', async () => {
      if (!state.mapController) return;
      try {
        await state.mapController.locateUser();
        showToast('Mapa centralizado na sua localizacao.', 'success');
      } catch (err) {
        showToast(err && err.message ? err.message : 'Nao foi possivel localizar.', 'danger');
      }
    });
  }

  // Ir para coordenadas (com suporte a Ctrl+V de pares do Google Earth / Maps)
  const btnGoto = $('btn-goto-coords');
  const coordsPopover = $('coords-popover');
  const btnGotoCancel = $('btn-goto-cancel');
  const btnGotoSubmit = $('btn-goto-submit');
  const gotoLatInput = $('input-goto-lat');
  const gotoLonInput = $('input-goto-lon');

  const utmXInput = $('input-utm-x');
  const utmYInput = $('input-utm-y');
  const utmZoneInput = $('input-utm-zone');

  const fillUtmFromLatLon = (lat, lon) => {
    const u = latLonToUtm(lat, lon);
    if (utmXInput) utmXInput.value = u.easting.toFixed(4);
    if (utmYInput) utmYInput.value = u.northing.toFixed(4);
    if (utmZoneInput) utmZoneInput.value = `${u.zone}${u.hemisphere}`;
  };

  const readLatLonInputs = () => {
    const rawLat = gotoLatInput ? gotoLatInput.value.trim() : '';
    const rawLon = gotoLonInput ? gotoLonInput.value.trim() : '';
    const pair = parseCoordinatePair(rawLat) || parseCoordinatePair(rawLon);
    if (pair) return pair;
    const lat = parseSingleCoordinate(rawLat);
    const lon = parseSingleCoordinate(rawLon);
    if (lat === null || lon === null) throw new Error('Latitude/longitude invalidas.');
    return { lat, lon };
  };

  const handleCoordPaste = (ev) => {
    const pasted = ev.clipboardData && ev.clipboardData.getData('text');
    if (!pasted) return;
    let pair = null;
    try {
      pair = parseCoordinatePair(pasted) || parseUtmText(pasted);
    } catch (err) {
      ev.preventDefault();
      showToast(err.message, 'danger');
      return;
    }
    if (!pair) return;
    ev.preventDefault();
    if (gotoLatInput) gotoLatInput.value = pair.lat.toFixed(6);
    if (gotoLonInput) gotoLonInput.value = pair.lon.toFixed(6);
    try { fillUtmFromLatLon(pair.lat, pair.lon); } catch { /* fora da faixa UTM: mantem so lat/lon */ }
    showToast('Coordenadas preenchidas automaticamente.', 'success');
  };

  [utmXInput, utmYInput, utmZoneInput].forEach((el) => {
    if (el) el.addEventListener('paste', handleCoordPaste);
  });

  const btnGeoToUtm = $('btn-geo-to-utm');
  if (btnGeoToUtm) {
    btnGeoToUtm.addEventListener('click', () => {
      try {
        const { lat, lon } = readLatLonInputs();
        fillUtmFromLatLon(lat, lon);
      } catch (err) {
        showToast(err.message, 'danger');
      }
    });
  }

  const btnUtmToGeo = $('btn-utm-to-geo');
  if (btnUtmToGeo) {
    btnUtmToGeo.addEventListener('click', () => {
      try {
        const zoneMatch = String(utmZoneInput ? utmZoneInput.value : '').trim().match(/^(\d{1,2})\s*([NS])?$/i);
        if (!zoneMatch) throw new Error('Informe a zona UTM (ex.: 24S).');
        const { lat, lon } = utmToLatLon(
          Number(zoneMatch[1]),
          zoneMatch[2] || 'S', // padrao Brasil: hemisferio sul, como no conversor Python
          Number(String(utmXInput ? utmXInput.value : '').replace(',', '.')),
          Number(String(utmYInput ? utmYInput.value : '').replace(',', '.'))
        );
        if (gotoLatInput) gotoLatInput.value = lat.toFixed(7);
        if (gotoLonInput) gotoLonInput.value = lon.toFixed(7);
      } catch (err) {
        showToast(err.message, 'danger');
      }
    });
  }

  const btnPopoverCopyUtm = $('btn-popover-copy-utm');
  if (btnPopoverCopyUtm) btnPopoverCopyUtm.addEventListener('click', () => handleCopyUtm());
  const btnPopoverUtmTxt = $('btn-popover-utm-txt');
  if (btnPopoverUtmTxt) btnPopoverUtmTxt.addEventListener('click', () => handleExportUtmTxt());

  const btnGotoClear = $('btn-goto-clear');
  if (btnGotoClear) {
    btnGotoClear.addEventListener('click', () => {
      [gotoLatInput, gotoLonInput, utmXInput, utmYInput, utmZoneInput].forEach((el) => {
        if (el) el.value = '';
      });
    });
  }

  if (gotoLatInput) gotoLatInput.addEventListener('paste', handleCoordPaste);
  if (gotoLonInput) gotoLonInput.addEventListener('paste', handleCoordPaste);

  if (btnGoto && coordsPopover) {
    btnGoto.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const willOpen = coordsPopover.hidden;
      closePopovers();
      coordsPopover.hidden = !willOpen;
      btnGoto.setAttribute('aria-expanded', String(willOpen));
      if (willOpen && gotoLatInput) {
        gotoLatInput.focus();
      }
    });
    coordsPopover.addEventListener('click', (ev) => ev.stopPropagation());
  }
  if (btnGotoCancel) {
    btnGotoCancel.addEventListener('click', () => closePopovers());
  }
  if (btnGotoSubmit) {
    btnGotoSubmit.addEventListener('click', () => {
      if (!state.mapController) return;
      try {
        const { lat, lon } = readLatLonInputs();
        if (gotoLatInput) gotoLatInput.value = lat.toFixed(6);
        if (gotoLonInput) gotoLonInput.value = lon.toFixed(6);
        state.mapController.goToCoordinates(lat, lon, 16);
        closePopovers();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    });
  }

  // Fechar popovers ao clicar fora
  document.addEventListener('click', () => closePopovers());

  // Minhas Missoes
  const btnMissions = $('btn-my-missions');
  if (btnMissions) {
    btnMissions.addEventListener('click', () => {
      openModal('modal-missions');
      loadMissionsList();
    });
  }

  const searchMissions = $('input-search-missions');
  if (searchMissions) {
    searchMissions.addEventListener('input', () => {
      renderMissionsList(searchMissions.value);
    });
  }

  const btnMissionsRetry = $('btn-missions-retry');
  if (btnMissionsRetry) {
    btnMissionsRetry.addEventListener('click', () => loadMissionsList());
  }

  const missionsList = $('missions-list');
  if (missionsList) {
    missionsList.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('[data-mission-action]');
      if (!btn) return;
      const action = btn.dataset.missionAction;
      const missionId = btn.dataset.missionId;
      const mission = state.missionsCache.find((m) => m.id === missionId);

      if (action === 'open' && mission) {
        loadMissionIntoWorkspace(mission);
      } else if (action === 'duplicate' && missionId) {
        try {
          await duplicateMission(state.supabaseClient, state.session.user.id, missionId);
          showToast('Missao duplicada.', 'success');
          await loadMissionsList();
        } catch (err) {
          showToast(err && err.message ? err.message : 'Falha ao duplicar missao.', 'danger');
        }
      } else if (action === 'delete' && missionId) {
        const confirmed = window.confirm(
          `Excluir a missao "${mission ? mission.name : ''}"? Esta acao nao pode ser desfeita.`
        );
        if (!confirmed) return;
        try {
          await deleteMission(state.supabaseClient, state.session.user.id, missionId);
          if (state.missionId === missionId) {
            state.missionId = null;
          }
          showToast('Missao excluida.', 'success');
          await loadMissionsList();
        } catch (err) {
          showToast(err && err.message ? err.message : 'Falha ao excluir missao.', 'danger');
        }
      }
    });
  }

  // Elevacao retry e fallback
  const btnElevRetry = $('btn-elevation-retry');
  if (btnElevRetry) {
    btnElevRetry.addEventListener('click', () => runElevationUpdate());
  }
  const btnElevFixed = $('btn-elevation-fallback-fixed');
  if (btnElevFixed) {
    btnElevFixed.addEventListener('click', () => {
      state.params.altitudeMode = 'fixed';
      state.elevationStatus = 'idle';
      syncAltitudeModeUI();
      renderElevationStatusUI();
      recomputeMission({ fetchElevation: false });
      showToast('Modo alterado para Altitude Fixa.');
    });
  }

  // Perfil altimetrico toggle
  const btnToggleProfile = $('btn-toggle-profile');
  const btnCloseProfile = $('btn-close-profile');
  const profilePanel = $('profile-panel');
  const toggleProfile = (forceOpen) => {
    if (!profilePanel) return;
    const willOpen = forceOpen !== undefined ? forceOpen : profilePanel.hidden;
    profilePanel.hidden = !willOpen;
    if (btnToggleProfile) {
      btnToggleProfile.setAttribute('aria-expanded', String(willOpen));
    }
    if (willOpen) {
      renderProfileChartUI();
    } else if (state.mapController) {
      state.mapController.setHoverMarker(null);
    }
    if (state.mapController) {
      window.setTimeout(() => state.mapController.invalidateSize(), 60);
    }
  };
  if (btnToggleProfile) {
    btnToggleProfile.addEventListener('click', () => toggleProfile());
  }
  if (btnCloseProfile) {
    btnCloseProfile.addEventListener('click', () => toggleProfile(false));
  }

  // Sidebar collapse (desktop) e bottom sheet (mobile)
  const panel = $('control-panel');
  const btnCollapse = $('btn-collapse-sidebar');
  const btnExpand = $('btn-expand-sidebar');
  const sheetHandle = $('sheet-drag-handle');

  if (btnCollapse && panel && btnExpand) {
    btnCollapse.addEventListener('click', () => {
      panel.classList.add('is-collapsed');
      btnExpand.hidden = false;
      if (state.mapController) window.setTimeout(() => state.mapController.invalidateSize(), 60);
    });
    btnExpand.addEventListener('click', () => {
      panel.classList.remove('is-collapsed');
      btnExpand.hidden = true;
      if (state.mapController) window.setTimeout(() => state.mapController.invalidateSize(), 60);
    });
  }

  if (sheetHandle && panel) {
    sheetHandle.addEventListener('click', () => {
      const expanded = panel.classList.toggle('is-expanded');
      sheetHandle.setAttribute('aria-expanded', String(expanded));
      if (state.mapController) window.setTimeout(() => state.mapController.invalidateSize(), 120);
    });
  }

  // Nome da missao, Salvar e Guia DJI Fly
  const nameInput = $('input-mission-name');
  if (nameInput) {
    nameInput.addEventListener('input', () => {
      state.missionName = nameInput.value;
      markMissionDirty();
    });
  }

  const btnSave = $('btn-save-mission');
  if (btnSave) {
    btnSave.addEventListener('click', () => handleSaveMission());
  }

  const btnGuide = $('btn-dji-guide');
  if (btnGuide) {
    btnGuide.addEventListener('click', () => openModal('modal-dji-guide'));
  }

  // Aeronave e perfil customizado
  const selectDrone = $('select-drone');
  if (selectDrone) {
    selectDrone.addEventListener('change', () => {
      state.droneKey = selectDrone.value;
      renderDroneSpecSummary(getActiveDrone());
      markMissionDirty();
      recomputeMission({ fetchElevation: true });
    });
  }

  const btnCustomDrone = $('btn-custom-drone');
  if (btnCustomDrone) {
    btnCustomDrone.addEventListener('click', () => {
      renderCustomDronesList();
      resetCustomDroneForm();
      openModal('modal-custom-drone');
    });
  }

  const formCustomDrone = $('form-custom-drone');
  if (formCustomDrone) {
    formCustomDrone.addEventListener('submit', handleSaveCustomDrone);
  }

  const btnResetCustomDrone = $('btn-custom-drone-reset');
  if (btnResetCustomDrone) {
    btnResetCustomDrone.addEventListener('click', () => resetCustomDroneForm());
  }

  const customDronesList = $('custom-drones-list');
  if (customDronesList) {
    customDronesList.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('[data-drone-action]');
      if (!btn) return;
      const action = btn.dataset.droneAction;
      const droneId = btn.dataset.droneId;
      const profile = state.customDrones.find((d) => d.id === droneId);

      if (action === 'edit' && profile) {
        populateCustomDroneForm(profile);
      } else if (action === 'delete' && droneId) {
        const confirmed = window.confirm(
          `Excluir o perfil "${profile ? profile.name : ''}"?`
        );
        if (!confirmed) return;
        try {
          await deleteCustomDrone(state.supabaseClient, state.session.user.id, droneId);
          state.customDrones = state.customDrones.filter((d) => d.id !== droneId);
          if (state.droneKey === `custom:${droneId}`) {
            state.droneKey = 'dji-mini-4-pro';
          }
          renderDroneSelector();
          renderCustomDronesList();
          recomputeMission({ fetchElevation: true });
          showToast('Perfil customizado excluido.', 'success');
        } catch (err) {
          showToast(err && err.message ? err.message : 'Falha ao excluir perfil.', 'danger');
        }
      }
    });
  }

  // Tipo de missao
  const missionTypeGroup = $('mission-type-group');
  if (missionTypeGroup) {
    missionTypeGroup.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-mission-type]');
      if (!btn) return;
      const nextType = btn.dataset.missionType;
      if (nextType === state.missionType) return;

      const prevWasCorridor = state.missionType === 'corridor';
      const nextIsCorridor = nextType === 'corridor';

      if (prevWasCorridor !== nextIsCorridor && !confirmGeometrySwitch()) {
        return;
      }

      state.missionType = nextType;
      syncMissionTypeUI();
      markMissionDirty();

      if (state.mapController && prevWasCorridor !== nextIsCorridor) {
        state.mapController.setGeometryType(nextIsCorridor ? 'line' : 'polygon', {
          clearIfChanged: true
        });
        state.mapController.setMode(nextIsCorridor ? 'draw-line' : 'draw-polygon');
      } else {
        recomputeMission({ fetchElevation: true });
      }
    });
  }

  // Sliders e inputs numericos
  bindSliderAndNumber('range-corridor-width', 'input-corridor-width', 'corridorWidthM', { min: 20, max: 1000, fetchElevation: true });
  bindSliderAndNumber('range-altitude', 'input-altitude', 'altitudeM', { min: 30, max: 200, fetchElevation: true });
  bindSliderAndNumber('range-front-overlap', 'input-front-overlap', 'frontOverlapPct', { min: 40, max: 95, fetchElevation: false });
  bindSliderAndNumber('range-side-overlap', 'input-side-overlap', 'sideOverlapPct', { min: 40, max: 95, fetchElevation: true });
  bindSliderAndNumber('range-max-speed', 'input-max-speed', 'maxSpeedMs', { min: 1, max: 15, fetchElevation: false });
  bindSliderAndNumber('range-rotation', 'input-rotation', 'rotationDeg', { min: 0, max: 359, fetchElevation: true });
  bindSliderAndNumber('range-overshoot', 'input-overshoot', 'overshootM', { min: 0, max: 100, fetchElevation: true });
  bindSliderAndNumber('range-gimbal', 'input-gimbal', 'gimbalPitchDeg', { min: -90, max: -45, fetchElevation: false });
  bindSliderAndNumber('range-oblique-pitch', 'input-oblique-pitch', 'obliquePitchDeg', { min: -75, max: -45, fetchElevation: true });

  // Dupla 3D: perfil, fachadas, comparador e filtro de grade do mapa
  const profileGroup = $('double-grid-profile-group');
  if (profileGroup) {
    profileGroup.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-profile]');
      if (!btn || btn.dataset.profile === state.params.doubleGridProfile) return;
      state.params.doubleGridProfile = btn.dataset.profile;
      markMissionDirty();
      recomputeMission({ fetchElevation: true });
    });
  }

  const facadesToggle = $('toggle-outer-facades');
  if (facadesToggle) {
    facadesToggle.addEventListener('change', () => {
      state.params.coverOuterFacades = facadesToggle.checked;
      markMissionDirty();
      recomputeMission({ fetchElevation: true });
    });
  }

  const compareDetails = $('profile-compare');
  if (compareDetails) {
    compareDetails.addEventListener('toggle', () => {
      if (compareDetails.open) renderProfileCompare();
    });
  }

  const compareBody = $('profile-compare-body');
  if (compareBody) {
    compareBody.addEventListener('click', (ev) => {
      const row = ev.target.closest('[data-compare-profile]');
      if (!row) return;
      const key = row.dataset.compareProfile;
      if (key === 'grid') {
        state.missionType = 'grid';
      } else {
        state.missionType = 'double_grid';
        state.params.doubleGridProfile = key;
      }
      syncMissionTypeUI();
      markMissionDirty();
      recomputeMission({ fetchElevation: true });
    });
  }

  const passFilterGroup = $('pass-filter-group');
  if (passFilterGroup) {
    passFilterGroup.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-pass-filter]');
      if (!btn) return;
      const raw = btn.dataset.passFilter;
      passFilterGroup.querySelectorAll('[data-pass-filter]').forEach((item) => {
        const active = item === btn;
        item.classList.toggle('is-active', active);
        item.setAttribute('aria-pressed', String(active));
      });
      if (state.mapController) state.mapController.setPassFilter(raw === 'all' ? 'all' : Number(raw));
    });
  }

  const alertsContainer = $('alerts-container');
  if (alertsContainer) {
    alertsContainer.addEventListener('click', (ev) => {
      if (ev.target.closest('[data-relief-retry]')) runReliefCheck();
    });
  }

  // Selo de validacao em campo do drone
  const btnValidate = $('btn-drone-validate');
  if (btnValidate) btnValidate.addEventListener('click', () => handleDroneValidate());
  const btnValidationRetry = $('btn-drone-validation-retry');
  if (btnValidationRetry) btnValidationRetry.addEventListener('click', () => loadDroneValidations());

  // Intervalo de disparo
  const intervalGroup = $('interval-mode-group');
  if (intervalGroup) {
    intervalGroup.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-interval]');
      if (!btn) return;
      const raw = btn.dataset.interval;
      state.params.intervalMode = raw === 'auto' ? 'auto' : Number(raw);
      markMissionDirty();
      recomputeMission({ fetchElevation: false });
    });
  }

  // Otimizar angulo
  const btnOptimize = $('btn-optimize-angle');
  if (btnOptimize) {
    btnOptimize.addEventListener('click', () => {
      if (!state.areaGeoJson || state.missionType === 'corridor') {
        showToast('Desenhe ou importe um poligono para otimizar o angulo.');
        return;
      }
      try {
        const optimal = Math.round(computeOptimalAngle(state.areaGeoJson)) % 360;
        state.params.rotationDeg = optimal;
        if ($('input-rotation')) $('input-rotation').value = String(optimal);
        if ($('range-rotation')) $('range-rotation').value = String(optimal);
        markMissionDirty();
        recomputeMission({ fetchElevation: true });
        showToast(`Angulo otimizado para ${optimal} graus.`, 'success');
      } catch (err) {
        showToast(err.message || 'Nao foi possivel otimizar o angulo.', 'danger');
      }
    });
  }

  // Toggles de geometria
  const shutterInput = $('input-shutter');
  if (shutterInput) {
    shutterInput.addEventListener('change', () => {
      const val = Math.max(60, Math.min(8000, Math.round(Number(shutterInput.value) || 500)));
      state.params.shutterDenominator = val;
      shutterInput.value = String(val);
      markMissionDirty();
      recomputeMission({ fetchElevation: false });
    });
  }

  const blurToggle = $('toggle-limit-blur');
  if (blurToggle) {
    blurToggle.addEventListener('change', () => {
      state.params.limitToBlurFree = blurToggle.checked;
      markMissionDirty();
      recomputeMission({ fetchElevation: false });
    });
  }

  const revToggle = $('toggle-reverse-direction');
  if (revToggle) {
    revToggle.addEventListener('change', () => {
      state.params.reverseDirection = revToggle.checked;
      markMissionDirty();
      recomputeMission({ fetchElevation: true });
    });
  }

  const strToggle = $('toggle-straighten-path');
  if (strToggle) {
    strToggle.addEventListener('change', () => {
      state.params.straightenFlightPath = strToggle.checked;
      markMissionDirty();
      recomputeMission({ fetchElevation: true });
    });
  }

  // Modo de altitude (Terrain Follow vs Altitude Fixa)
  const altModeGroup = $('altitude-mode-group');
  if (altModeGroup) {
    altModeGroup.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-altitude-mode]');
      if (!btn) return;
      state.params.altitudeMode = btn.dataset.altitudeMode;
      syncAltitudeModeUI();
      markMissionDirty();
      recomputeMission({ fetchElevation: true });
    });
  }

  // Acao final, modo de disparo, max waypoints, reserva
  const finishSelect = $('select-finish-action');
  if (finishSelect) {
    finishSelect.addEventListener('change', () => {
      state.params.finishAction = finishSelect.value;
      markMissionDirty();
    });
  }

  const triggerGroup = $('trigger-mode-group');
  if (triggerGroup) {
    triggerGroup.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-trigger-mode]');
      if (!btn) return;
      state.params.triggerMode = btn.dataset.triggerMode;
      syncTriggerModeUI();
      markMissionDirty();
    });
  }

  const maxWpInput = $('input-max-waypoints');
  if (maxWpInput) {
    maxWpInput.addEventListener('change', () => {
      const val = Math.max(10, Math.min(500, Math.round(Number(maxWpInput.value) || 99)));
      state.params.maxWaypointsPerPart = val;
      maxWpInput.value = String(val);
      markMissionDirty();
      recomputeSplitAndRenderMap();
    });
  }

  const reserveInput = $('input-battery-reserve');
  if (reserveInput) {
    reserveInput.addEventListener('change', () => {
      const val = Math.max(5, Math.min(50, Number(reserveInput.value) || 20));
      state.params.batteryReservePct = val;
      reserveInput.value = String(val);
      markMissionDirty();
      recomputeSplitAndRenderMap();
    });
  }

  // Modal Exportar
  const btnOpenExport = $('btn-open-export');
  if (btnOpenExport) {
    btnOpenExport.addEventListener('click', () => {
      populateExportModal();
      openModal('modal-export');
    });
  }

  const exportFormatField = $('export-format-field');
  if (exportFormatField) {
    exportFormatField.addEventListener('change', (ev) => {
      if (!ev.target.matches('input[name="export-format"]')) return;
      state.params.exportFormat = ev.target.value === 'per_battery' ? 'per_battery' : 'single';
      markMissionDirty();
      recomputeSplitAndRenderMap();
      populateExportModal({ keepFilename: true });
    });
  }

  const includeValidation = $('export-include-validation');
  if (includeValidation) {
    includeValidation.addEventListener('change', () => {
      state.params.includeValidationMission = includeValidation.checked;
      markMissionDirty();
      populateExportModal({ keepFilename: true });
    });
  }

  const btnFlightSheet = $('btn-open-flight-sheet');
  if (btnFlightSheet) {
    btnFlightSheet.addEventListener('click', () => {
      if (validateBeforeExport()) return;
      populateFlightSheet();
      openModal('modal-flight-sheet');
    });
  }
  const btnPrintSheet = $('btn-print-flight-sheet');
  if (btnPrintSheet) btnPrintSheet.addEventListener('click', () => window.print());
  const resumeSelect = $('resume-file-select');
  if (resumeSelect) resumeSelect.addEventListener('change', () => updateResumeResult());
  const resumeLast = $('resume-last-wp');
  if (resumeLast) resumeLast.addEventListener('input', () => updateResumeResult());

  const btnExportAll = $('btn-export-download-all');
  if (btnExportAll) {
    btnExportAll.addEventListener('click', () => handleExportAll());
  }
  const btnUtmTxt = $('btn-export-utm-txt');
  if (btnUtmTxt) btnUtmTxt.addEventListener('click', () => handleExportUtmTxt());
  const btnCopyUtm = $('btn-copy-utm');
  if (btnCopyUtm) {
    btnCopyUtm.addEventListener('click', () => handleCopyUtm());
  }

  const exportPartsList = $('export-parts-list');
  if (exportPartsList) {
    exportPartsList.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-export-part-index]');
      if (!btn) return;
      handleExportSinglePart(Number(btn.dataset.exportPartIndex));
    });
  }

  const btnExportGuide = $('btn-export-guide-link');
  if (btnExportGuide) {
    btnExportGuide.addEventListener('click', () => {
      closeModal('modal-export');
      openModal('modal-dji-guide');
    });
  }

  // Abas do Guia DJI Fly
  const guideTabs = $('guide-tabs');
  if (guideTabs) {
    guideTabs.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-guide-tab]');
      if (!btn) return;
      const tab = btn.dataset.guideTab;
      guideTabs.querySelectorAll('[data-guide-tab]').forEach((item) => {
        const active = item.dataset.guideTab === tab;
        item.classList.toggle('is-active', active);
        item.setAttribute('aria-selected', String(active));
      });
      ['android', 'rc', 'rc2'].forEach((key) => {
        const panelEl = $(`guide-panel-${key}`);
        if (panelEl) panelEl.hidden = key !== tab;
      });
    });
  }

  // Fechamento de modais por [data-close-modal], backdrop e Escape
  document.addEventListener('click', (ev) => {
    const closeBtn = ev.target.closest('[data-close-modal]');
    if (closeBtn) {
      closeModal(closeBtn.dataset.closeModal);
      return;
    }
    if (ev.target.classList && ev.target.classList.contains('modal-backdrop')) {
      ev.target.hidden = true;
    }
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      closePopovers();
      closeAllModals();
    }
  });
}

async function initApp(session) {
  if (state.initialized) return;

  if (!globalThis.L) {
    showFatalError(
      'Biblioteca Leaflet indisponivel',
      'Nao foi possivel carregar o mapa via CDN. Verifique sua conexao e tente novamente.'
    );
    return;
  }

  if (typeof globalThis.getSupabaseClient !== 'function') {
    showFatalError(
      'Cliente Supabase indisponivel',
      'Nao foi possivel inicializar o cliente de autenticacao.'
    );
    return;
  }

  try {
    state.supabaseClient = globalThis.getSupabaseClient();
  } catch (err) {
    showFatalError('Erro de configuracao', err.message || 'Falha ao inicializar Supabase.');
    return;
  }

  state.initialized = true;
  state.session = session;

  // Escuta mudanca de estado de autenticacao para reagir imediatamente a SIGNED_OUT
  state.supabaseClient.auth.onAuthStateChange((event) => {
    if (event === 'SIGNED_OUT') {
      clearRuntimeState();
      safeRedirectToPortal();
    }
  });

  bindStaticListenersOnce();

  // Inicializa controlador Leaflet
  state.mapController = createMapController('map', {
    maptilerKey: (globalThis.CONFIG && globalThis.CONFIG.MAPTILER_KEY) || '',
    onGeometryChange: (geojson) => {
      state.areaGeoJson = geojson;
      markMissionDirty();
      recomputeMission({ fetchElevation: true });
    },
    onTakeoffChange: (point) => {
      state.takeoffPoint = point;
      state.takeoffIsSuggested = false;
      syncTakeoffInfoUI();
      markMissionDirty();
      recomputeMission({ fetchElevation: true });
    },
    onModeChange: (mode) => {
      updateToolbarActiveState(mode);
    }
  });

  const maptilerBtn = $('btn-layer-maptiler');
  if (maptilerBtn && globalThis.CONFIG && globalThis.CONFIG.MAPTILER_KEY) {
    maptilerBtn.hidden = false;
  }

  updateToolbarActiveState('draw-polygon');

  // Carrega perfis customizados do usuario sem bloquear uso livre caso falhe
  try {
    if (session && session.user && session.user.id) {
      state.customDrones = await listCustomDrones(state.supabaseClient, session.user.id);
    }
  } catch (_err) {
    state.customDrones = [];
  }

  renderDroneSelector();
  syncAllInputsFromState();
  updateSaveStatusUI();
  recomputeMission({ fetchElevation: false });
  loadDroneValidations(); // selo em segundo plano: nunca bloqueia o uso nem a exportacao
  showFirstUseHintOnce();

  window.setTimeout(() => {
    if (state.mapController) state.mapController.invalidateSize();
  }, 150);
}

function showFirstUseHintOnce() {
  const key = 'ppr-first-use-hint-seen';
  try {
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, '1');
  } catch {
    // storage bloqueado: mostra a dica mesmo assim
  }
  showToast(
    'Primeiro passo: escolha a aeronave e a resolucao (12/50 MP) iguais as que voce vai usar no DJI Fly. Depois desenhe ou importe a area.',
    'default',
    9000
  );
}

let bootInProgress = false;
let bodyRevealObserver = null;

function disconnectRevealObserver() {
  if (bodyRevealObserver) {
    bodyRevealObserver.disconnect();
    bodyRevealObserver = null;
  }
}

async function tryBootAfterBridgeReveal() {
  if (state.initialized || bootInProgress) return;
  if (!document.body || document.body.style.display === 'none') return;

  const mapEl = $('map');
  const fallbackEl = $('app-error-fallback');
  if (!mapEl || (fallbackEl && !fallbackEl.hidden)) return;
  if (typeof globalThis.getSupabaseClient !== 'function') return;

  bootInProgress = true;
  try {
    const client = globalThis.getSupabaseClient();
    const { data, error } = await client.auth.getSession();
    if (!error && data && data.session && data.session.user && !state.initialized) {
      disconnectRevealObserver();
      await initApp(data.session);
    }
  } catch (err) {
    showFatalError('Erro de autenticacao', err && err.message ? err.message : 'Falha ao validar sessao.');
  } finally {
    bootInProgress = false;
  }
}

function setupBridgeBootstrap() {
  bindFallbackListenersOnce();

  if (typeof MutationObserver !== 'undefined' && document.body && !state.initialized) {
    bodyRevealObserver = new MutationObserver(() => {
      tryBootAfterBridgeReveal();
    });
    bodyRevealObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ['style']
    });
  }

  tryBootAfterBridgeReveal();
}

// Registra botoes da tela de fallback e observador de liberacao do App Bridge
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', setupBridgeBootstrap, { once: true });
} else {
  setupBridgeBootstrap();
}

// Aguarda evento oficial do App Bridge (quando suportado)
window.addEventListener('workbench-ready', (event) => {
  const session = event && event.detail ? event.detail.session : null;
  if (!session || !session.user) {
    safeRedirectToPortal();
    return;
  }
  disconnectRevealObserver();
  initApp(session);
});
