// Estimador de telemetria operacional e divisor automatico de missoes multi-bateria.

import { haversineDistanceM, isPassThroughWaypoint } from './geometry.js';
import { toRcNumber } from './wpml-exporter.js';

export const BATTERY_PALETTE = Object.freeze([
  '#00d992',
  '#38bdf8',
  '#f59e0b',
  '#a78bfa'
]);

function roundTo(value, decimals = 2) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/** Aceleracao/desaceleracao horizontal tipica DJI (m/s^2), calibrada em voo real (erro < 5%). */
export const DJI_ACCEL_MS2 = 4.0;

/**
 * Velocidade de giro do nariz (yaw) em graus/s usada no tempo de bateria.
 * Calibracao: medir no DJI Fly o tempo de um giro de 90 graus parado e ajustar.
 */
export const YAW_RATE_DEG_S = 45;

/** Menor arco entre dois azimutes (0..180 graus). */
function headingDeltaDeg(a, b) {
  const d = Math.abs((((b - a) % 360) + 360) % 360);
  return d > 180 ? 360 - d : d;
}

/**
 * Tempo de um segmento parado-a-parado com perfil trapezoidal (acelera, cruzeiro, desacelera).
 * Se o segmento for curto demais para atingir vMax, o perfil e triangular.
 */
export function segmentTimeS(distanceM, vMaxMs, accelMs2 = DJI_ACCEL_MS2) {
  if (!(distanceM > 0)) return 0;
  const rampM = (vMaxMs * vMaxMs) / accelMs2; // distancia de aceleracao + desaceleracao
  if (distanceM <= rampM) return 2 * Math.sqrt(distanceM / accelMs2);
  return distanceM / vMaxMs + vMaxMs / accelMs2;
}

/** Fotos de um conjunto de grupos { timeByInterval: Map, mappingTimeS, starts } (modelo unico do app). */
function photosFromGroups(groups) {
  let shots = 0;
  let mappingTimeS = 0;
  let starts = 0;
  groups.forEach((g) => {
    g.timeByInterval.forEach((t, iv) => { shots += t / Math.max(1, iv); });
    mappingTimeS += g.mappingTimeS;
    starts += g.starts;
  });
  return { shots, photos: mappingTimeS > 0 ? Math.max(1, Math.floor(shots) + Math.max(1, starts)) : 0 };
}

/**
 * Estima tempo e metricas de uma parte de missao incluindo subida, transito, paradas, retorno e descida.
 * `photoGroups` (opcional) recebe o detalhe de fotos por grade: Map passIndex => grupo.
 */
function evaluatePartMetrics(partWaypoints, takeoffPoint, config, photoGroups = new Map()) {
  const {
    flightSpeedMs,
    transitionSpeedMs,
    intervalS,
    altitudeAglM,
    climbSpeedMs,
    descentSpeedMs,
    turnStopTimeS
  } = config;

  const firstWp = partWaypoints[0];
  const lastWp = partWaypoints[partWaypoints.length - 1];

  const startAltM = Math.max(
    10,
    Number(firstWp.executeHeightM ?? firstWp.relativeAltM ?? firstWp.altitudeAglM ?? altitudeAglM)
  );
  const endAltM = Math.max(
    10,
    Number(lastWp.executeHeightM ?? lastWp.relativeAltM ?? lastWp.altitudeAglM ?? altitudeAglM)
  );

  const climbTimeS = startAltM / climbSpeedMs;
  const descentTimeS = endAltM / descentSpeedMs;

  const transitToStartM = haversineDistanceM(takeoffPoint, firstWp);
  const returnToHomeM = haversineDistanceM(lastWp, takeoffPoint);
  const transitToStartS = segmentTimeS(transitToStartM, transitionSpeedMs);
  const returnToHomeS = segmentTimeS(returnToHomeM, transitionSpeedMs);

  let routeDistanceM = 0;
  let mappingDistanceM = 0;
  let routeTimeS = 0;
  let turnStopCount = 0;
  let yawTimeS = 0;
  const groupOf = (wp) => {
    const key = wp.passIndex ?? 1;
    if (!photoGroups.has(key)) photoGroups.set(key, { timeByInterval: new Map(), mappingTimeS: 0, starts: 0 });
    return photoGroups.get(key);
  };

  // Trecho = tudo entre duas paradas: pontos de passagem (relevo, retomada) nao freiam o drone.
  let legStart = null;
  let legDistM = 0;

  for (let i = 0; i < partWaypoints.length; i += 1) {
    const wp = partWaypoints[i];
    if (!isPassThroughWaypoint(wp)) {
      turnStopCount += 1;
    }
    if (wp.isMappingStart) {
      groupOf(wp).starts += 1;
    }

    if (i < partWaypoints.length - 1) {
      const nextWp = partWaypoints[i + 1];
      const segDist = haversineDistanceM(wp, nextWp);
      routeDistanceM += segDist;
      if (!legStart) legStart = wp;
      legDistM += segDist;

      if (i + 1 === partWaypoints.length - 1 || !isPassThroughWaypoint(nextWp)) {
        const isMapping = legStart.isMappingSegment !== false;
        // Mesma velocidade gravada em waypointSpeed, inclusive nas pernas entre linhas.
        const legSpeed = Number.isFinite(legStart.speedMs) ? legStart.speedMs : flightSpeedMs;
        const legTime = segmentTimeS(legDistM, Math.max(0.5, legSpeed));
        routeTimeS += legTime;

        if (isMapping) {
          mappingDistanceM += legDistM;
          const legInterval = Number.isFinite(legStart.intervalS) ? legStart.intervalS : intervalS;
          const group = groupOf(legStart);
          group.mappingTimeS += legTime;
          group.timeByInterval.set(legInterval, (group.timeByInterval.get(legInterval) ?? 0) + legTime);
        }
        legStart = null;
        legDistM = 0;
      }

      // Giro de yaw so entre pontos com heading definido (grades obliquas). Pernas followWayline
      // (nadir) nao somam: o giro acompanha a curva e a transicao G1->G2 custa < 4 s.
      // ponytail: soma conservadora; no smoothTransition o giro ocorre durante a perna (max(), nao soma).
      if (Number.isFinite(wp.headingDeg) && Number.isFinite(nextWp.headingDeg)) {
        yawTimeS += headingDeltaDeg(wp.headingDeg, nextWp.headingDeg) / YAW_RATE_DEG_S;
      }
    }
  }

  // Rampas de aceleracao ja estao no perfil trapezoidal; turnStopTimeS soma apenas o tempo de pairar extra.
  // Subtrai 1 vertice pois o ultimo ponto ja entra no retorno ao ponto de decolagem
  const turnTimeS = Math.max(0, turnStopCount - 1) * turnStopTimeS;
  const durationS = climbTimeS + transitToStartS + routeTimeS + turnTimeS + yawTimeS + returnToHomeS + descentTimeS;
  const totalDistanceM = transitToStartM + routeDistanceM + returnToHomeM;

  const estimatedPhotos = photosFromGroups(photoGroups).photos;

  return {
    distanceM: roundTo(routeDistanceM, 2),
    totalDistanceM: roundTo(totalDistanceM, 2),
    mappingDistanceM: roundTo(mappingDistanceM, 2),
    transitDistanceM: roundTo(transitToStartM + returnToHomeM, 2),
    durationS: roundTo(durationS, 1),
    durationMin: roundTo(durationS / 60, 2),
    estimatedPhotos,
    waypointCount: partWaypoints.length
  };
}

const OVER_AUTONOMY_WARNING = 'Segmento minimo excede a autonomia util configurada para uma unica bateria.';

const EMPTY_TOTALS = Object.freeze({
  distanceM: 0,
  totalDistanceM: 0,
  durationS: 0,
  durationMin: 0,
  estimatedPhotos: 0,
  batteryCount: 0,
  waypointCount: 0
});

/** Autonomia, velocidades e ponto de decolagem efetivo compartilhados por todos os planejadores. */
function buildContext(waypoints, takeoffPoint, drone, options) {
  const maxFlightTimeMin = Number(drone?.max_flight_time_min ?? 22);
  const reserveRatio = Math.min(0.8, Math.max(0, Number(options.reserveRatio ?? 0.20)));
  const usableTimeMin = maxFlightTimeMin * (1 - reserveRatio);

  const flightSpeedMs = Math.max(0.5, Number(options.flightSpeedMs ?? drone?.max_safe_speed_ms ?? 8.0));
  const transitionSpeedMs = Math.max(
    flightSpeedMs,
    Number(options.transitionSpeedMs ?? Math.min(12.0, Math.max(flightSpeedMs, drone?.max_safe_speed_ms ?? 9.0)))
  );

  return {
    usableTimeMin,
    usableTimeS: usableTimeMin * 60,
    maxWaypointsPerPart: Math.max(2, Math.floor(Number(options.maxWaypointsPerPart ?? 99))),
    effectiveTakeoff: takeoffPoint && Number.isFinite(takeoffPoint.lat) && Number.isFinite(takeoffPoint.lon)
      ? { lat: takeoffPoint.lat, lon: takeoffPoint.lon }
      : { lat: waypoints[0].lat, lon: waypoints[0].lon },
    evalConfig: {
      flightSpeedMs,
      transitionSpeedMs,
      intervalS: Math.max(1, Number(options.intervalS ?? 3)),
      altitudeAglM: Math.max(10, Number(options.altitudeAglM ?? 100)),
      climbSpeedMs: Math.max(0.5, Number(options.climbSpeedMs ?? 3.0)),
      descentSpeedMs: Math.max(0.5, Number(options.descentSpeedMs ?? 2.5)),
      turnStopTimeS: Math.max(0, Number(options.turnStopTimeS ?? 0))
    }
  };
}

/** Indice do primeiro waypoint da Grade 2, ou -1 quando a rota nao tem as duas grades. */
function passBoundaryIndex(waypoints) {
  const idx = waypoints.findIndex((wp) => wp.passIndex === 2);
  return idx > 0 && waypoints.some((wp) => (wp.passIndex ?? 1) === 1) ? idx : -1;
}

function passIndexesOf(wps) {
  return [...new Set(wps.map((wp) => wp.passIndex ?? 1))].sort((a, b) => a - b);
}

/** Rotulo D8. Sem gimbalPitchDeg (missao antiga) conta como nadir. */
function passLabel(wps, passIndexes) {
  if (passIndexes.length > 1) return 'Grade 1 + 2';
  const p = passIndexes[0];
  const sample = wps.find((wp) => (wp.passIndex ?? 1) === p);
  return `Grade ${p} (${(sample?.gimbalPitchDeg ?? -90) === -90 ? 'Nadir' : 'Obliqua'})`;
}

/** Corte guloso original (autonomia + limite de WP). Retorna faixas [start, end] inclusivas. */
function cutBatteryRanges(waypoints, ctx) {
  const ranges = [];
  let cursor = 0;

  while (cursor < waypoints.length) {
    const currentBatch = [waypoints[cursor]];
    let endIdx = cursor;

    while (endIdx + 1 < waypoints.length && currentBatch.length < ctx.maxWaypointsPerPart) {
      const candidateBatch = currentBatch.concat([waypoints[endIdx + 1]]);
      const candidateMetrics = evaluatePartMetrics(candidateBatch, ctx.effectiveTakeoff, ctx.evalConfig);

      if (candidateMetrics.durationS <= ctx.usableTimeS || currentBatch.length < 2) {
        currentBatch.push(waypoints[endIdx + 1]);
        endIdx += 1;
        if (candidateMetrics.durationS > ctx.usableTimeS && currentBatch.length >= 2) {
          break;
        }
      } else {
        break;
      }
    }

    ranges.push([cursor, endIdx]);
    if (endIdx >= waypoints.length - 1) {
      break;
    }

    // Se o corte ocorreu no meio de um segmento de mapeamento, ou se restaria apenas 1 waypoint final,
    // retoma no ultimo waypoint da parte atual para evitar lacuna e garantir >= 2 waypoints por parte.
    const lastOriginalWp = waypoints[endIdx];
    const remainingAfter = waypoints.length - 1 - endIdx;
    const shouldOverlap = (Boolean(lastOriginalWp.isMappingSegment) || remainingAfter === 1) && endIdx > cursor;
    cursor = shouldOverlap ? endIdx : endIdx + 1;
  }
  return ranges;
}

/**
 * D8: com G1 e G2, tenta cortar cada grade independentemente; usa esse corte se nao aumentar o numero
 * de baterias, senao corte livre + aviso. `cutter(wps)` retorna { ranges, wps } (wps pode ganhar pontos de corte).
 */
function cutRespectingPasses(waypoints, cutter) {
  const free = cutter(waypoints);
  const boundary = passBoundaryIndex(waypoints);
  // Uma bateria so: nao ha fronteira a respeitar.
  if (boundary < 0 || free.ranges.length <= 1) return { ...free, warnings: [] };

  const g1 = cutter(waypoints.slice(0, boundary));
  const g2 = cutter(waypoints.slice(boundary));
  const offset = g1.wps.length;
  const bounded = {
    ranges: [...g1.ranges, ...g2.ranges.map(([a, b]) => [a + offset, b + offset])],
    wps: [...g1.wps, ...g2.wps]
  };
  return bounded.ranges.length <= free.ranges.length
    ? { ...bounded, warnings: [] }
    : { ...free, warnings: ['BATTERY_PASS_BOUNDARY_NOT_RESPECTED'] };
}

function sumTotals(items, count) {
  const totals = items.reduce(
    (acc, part) => {
      acc.distanceM += part.distanceM;
      acc.totalDistanceM += part.totalDistanceM;
      acc.durationS += part.durationS;
      acc.estimatedPhotos += part.estimatedPhotos;
      acc.waypointCount += part.waypointCount;
      return acc;
    },
    { ...EMPTY_TOTALS, batteryCount: count }
  );
  totals.distanceM = roundTo(totals.distanceM, 2);
  totals.totalDistanceM = roundTo(totals.totalDistanceM, 2);
  totals.durationS = roundTo(totals.durationS, 1);
  totals.durationMin = roundTo(totals.durationS / 60, 2);
  return totals;
}

/**
 * Divide automaticamente uma sequencia de waypoints em partes compativeis com autonomia util e limite de waypoints.
 * Com Grade 1 e Grade 2 aplica a regra D8 (corte na fronteira quando nao custa bateria extra).
 * @param {Array<object>} waypoints Lista ordenada de waypoints da missao
 * @param {{lat: number, lon: number}|null} takeoffPoint Ponto de decolagem (Home)
 * @param {object} drone Perfil da aeronave
 * @param {object} [options={}]
 * @param {number} [options.flightSpeedMs] Velocidade de voo nas linhas de mapeamento (m/s), fallback de wp.speedMs
 * @param {number} [options.transitionSpeedMs] Velocidade de transito e retorno (m/s)
 * @param {number} [options.intervalS=3] Intervalo entre disparos (s), fallback de wp.intervalS
 * @param {number} [options.altitudeAglM=100] Altitude padrao (m)
 * @param {number} [options.reserveRatio=0.20] Reserva de bateria (0 a 0.8)
 * @param {number} [options.maxWaypointsPerPart=99] Limite maximo de waypoints por arquivo KMZ
 * @returns {{ parts: Array<object>, totals: object, warnings: Array<string> }}
 *   parts[i] ganha `passIndexes` e, em rota de 2 grades, `label` "Bateria N - Grade 2 (Obliqua)".
 */
export function splitMissionByBattery(waypoints, takeoffPoint, drone, options = {}) {
  if (!Array.isArray(waypoints) || waypoints.length === 0) {
    return { parts: [], totals: { ...EMPTY_TOTALS }, warnings: [] };
  }

  const ctx = buildContext(waypoints, takeoffPoint, drone, options);
  const { ranges, warnings } = cutRespectingPasses(waypoints, (wps) => ({ ranges: cutBatteryRanges(wps, ctx), wps }));
  const isDoublePass = passBoundaryIndex(waypoints) >= 0;

  const parts = ranges.map(([start, end], i) => {
    const partIndex = i + 1;
    const currentBatch = waypoints.slice(start, end + 1);
    // Garante fechamento limpo do disparo no ultimo waypoint da parte
    const normalizedBatch = currentBatch.map((wp, idx) => ({
      ...wp,
      partIndex,
      partWaypointIndex: idx,
      isMappingStart: idx === 0 ? true : Boolean(wp.isMappingStart),
      isMappingEnd: idx === currentBatch.length - 1 ? true : Boolean(wp.isMappingEnd)
    }));

    const metrics = evaluatePartMetrics(normalizedBatch, ctx.effectiveTakeoff, ctx.evalConfig);
    const partWarnings = [];
    if (metrics.durationS > ctx.usableTimeS) {
      partWarnings.push(OVER_AUTONOMY_WARNING);
    }
    const passIndexes = passIndexesOf(currentBatch);

    return {
      partIndex,
      label: isDoublePass ? `Bateria ${partIndex} - ${passLabel(currentBatch, passIndexes)}` : `Parte ${partIndex}`,
      color: BATTERY_PALETTE[(partIndex - 1) % BATTERY_PALETTE.length],
      waypoints: normalizedBatch,
      ...metrics,
      usableTimeMin: roundTo(ctx.usableTimeMin, 2),
      batteryUsagePct: roundTo((metrics.durationS / ctx.usableTimeS) * 100, 1),
      passIndexes,
      warnings: partWarnings
    };
  });

  return { parts, totals: sumTotals(parts, parts.length), warnings };
}

/**
 * Fotos estimadas por grade com o MESMO modelo de evaluatePartMetrics (tempo de mapeamento por segmento,
 * intervalo do segmento, inicios de disparo). `total` == estimatedPhotos da rota inteira como parte unica;
 * a G2 recebe o arredondamento para que 1 + 2 == total.
 * @param {Array<object>} waypoints
 * @param {object} [options={}] Mesmas opcoes de splitMissionByBattery (+ `drone` opcional para velocidade padrao)
 * @returns {{ 1: number, 2: number, total: number }}
 */
export function estimatePhotosByPass(waypoints, options = {}) {
  if (!Array.isArray(waypoints) || waypoints.length === 0) return { 1: 0, 2: 0, total: 0 };
  const ctx = buildContext(waypoints, null, options.drone, options);
  const groups = new Map();
  const total = evaluatePartMetrics(waypoints, ctx.effectiveTakeoff, ctx.evalConfig, groups).estimatedPhotos;
  const g1 = groups.get(1);
  const p1 = g1 && g1.mappingTimeS > 0 ? Math.min(total, photosFromGroups([g1]).photos) : 0;
  return { 1: p1, 2: total - p1, total };
}

// ============================================================================
// Formato "Missao unica + plano de retomada" (D9)
// ============================================================================

/**
 * Retomada volta ao inicio da linha so se o trecho de linha descartado custar ate esta fracao da autonomia;
 * senao a bateria vai ate o fim do que cabe e retoma no meio da linha (RESUME_MID_LINE, disparo reiniciado).
 * Calibracao: 0 = sempre meio de linha (mesmas baterias do corte livre); 1 = sempre inicio de linha.
 */
export const RESUME_SNAP_MAX_RATIO = 0.1;

/** Ponto onde a retomada inicia o disparo: inicio de linha ou ponto de corte de bateria no meio da linha. */
function isResumeAnchor(wp) {
  return wp.role === 'line_start' || wp.resumeShotStart === true;
}

/** Inicio (indice) da linha em andamento no indice i, sem passar de `floor`. */
function lineStartAtOrBefore(waypoints, i, floor = 0) {
  for (let k = i; k >= floor; k -= 1) {
    if (isResumeAnchor(waypoints[k])) return k;
  }
  return floor;
}

/**
 * Ponto de corte no segmento de mapeamento end -> end+1, o mais longe que ainda cabe na bateria iniciada em start.
 * Interpolacao linear (lat/lon/altura): fica sobre a trajetoria original. null se nao couber nem 1 m.
 */
function splitSegmentPoint(wps, start, end, fits) {
  const a = wps[end];
  const b = wps[end + 1];
  if (a.isMappingSegment === false) return null;
  const at = (t) => {
    const p = { ...a, lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t };
    for (const key of ['executeHeightM', 'relativeAltM', 'altitudeAglM']) {
      if (Number.isFinite(a[key]) && Number.isFinite(b[key])) p[key] = a[key] + (b[key] - a[key]) * t;
    }
    return {
      ...p,
      role: 'resume_point',
      isAuxiliary: true,
      isTerrainSample: false,
      isMappingStart: true,
      isMappingEnd: false,
      isMappingSegment: true,
      resumeShotStart: true
    };
  };
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 25; i += 1) {
    const mid = (lo + hi) / 2;
    if (fits(start, end, at(mid))) lo = mid; else hi = mid;
  }
  return haversineDistanceM(a, b) * lo >= 1 ? at(lo) : null;
}

/**
 * Baterias do formato missao unica: so autonomia (sem limite de WP), cada bateria comeca num line_start.
 * Ao estourar a autonomia, a proxima bateria recomeca a linha em andamento. Linha maior que uma bateria:
 * insere um ponto de corte (resume_point) para nenhuma bateria passar da autonomia.
 * @returns {{ ranges: Array<[number, number]>, wps: Array<object> }} wps com os pontos inseridos
 */
function cutResumeRanges(input, ctx) {
  const wps = input.slice();
  const durationOf = (a, b, extra) => evaluatePartMetrics(
    extra ? [...wps.slice(a, b + 1), extra] : wps.slice(a, b + 1), ctx.effectiveTakeoff, ctx.evalConfig
  ).durationS;
  const fits = (a, b, extra) => durationOf(a, b, extra) <= ctx.usableTimeS;
  if (wps.length < 2) return { ranges: [[0, wps.length - 1]], wps };

  const ranges = [];
  let start = 0;
  while (start < wps.length - 1) {
    let end = start;
    while (end + 1 < wps.length && fits(start, end + 1)) end += 1;
    if (end === wps.length - 1) {
      ranges.push([start, end]);
      break;
    }
    const resume = lineStartAtOrBefore(wps, end + 1, start + 1);
    const lastLineEnd = Math.max(start, resume - 1);
    if (end > start && isResumeAnchor(wps[resume])
      && durationOf(start, end) - durationOf(start, lastLineEnd) <= RESUME_SNAP_MAX_RATIO * ctx.usableTimeS) {
      // Termina no fim da ultima linha completa: o trecho parcial seria refeito na proxima bateria
      // (todo prefixo ate `end` ja cabe, entao o corte mais curto tambem cabe).
      ranges.push([start, lastLineEnd]);
      start = resume;
      continue;
    }
    const split = splitSegmentPoint(wps, start, end, fits);
    if (split) {
      wps.splice(end + 1, 0, split);
      ranges.push([start, end + 1]);
      start = end + 1;
    } else if (end === start) {
      // Segmento minimo ja excede a autonomia (ex.: decolagem distante): mantem o aviso por excesso.
      ranges.push([start, start + 1]);
      start += 1;
      if (!isResumeAnchor(wps[start])) wps[start] = { ...wps[start], isMappingStart: true, resumeShotStart: true };
    } else {
      wps[end] = { ...wps[end], isMappingStart: true, resumeShotStart: true };
      ranges.push([start, end]);
      start = end;
    }
  }
  return { ranges, wps };
}

/** Arquivos KMZ cortados so pelo limite de WP, preferindo iniciar cada arquivo num line_start. */
function cutFileRanges(waypoints, maxWp) {
  const ranges = [];
  let start = 0;
  while (start < waypoints.length) {
    if (waypoints.length - start <= maxWp) {
      ranges.push([start, waypoints.length - 1]);
      break;
    }
    const next = lineStartAtOrBefore(waypoints, start + maxWp, start + 2);
    // Corte em inicio de linha so quando nao aumenta o numero de arquivos (menor numero possivel, D9).
    const filesLeft = (from) => Math.ceil((waypoints.length - from) / maxWp);
    if (isResumeAnchor(waypoints[next]) && filesLeft(next) <= filesLeft(start) - 1) {
      ranges.push([start, next - 1]);
      start = next;
    } else {
      // Sem inicio de linha no alcance: corta no limite e repete o ultimo WP (sem lacuna).
      ranges.push([start, start + maxWp - 1]);
      start = start + maxWp - 1;
    }
  }
  return ranges;
}

/** Inicia/para o disparo em cada line_start/line_end: retomar num line_start volta a fotografar. */
function perLineShootingFlags(wps) {
  return wps.map((wp, idx) => ({
    ...wp,
    isMappingStart: idx === 0 || wp.role === 'line_start' || Boolean(wp.isMappingStart),
    isMappingEnd: idx === wps.length - 1 || wp.role === 'line_end' || Boolean(wp.isMappingEnd)
  }));
}

function locateInFiles(files, globalIdx) {
  // Prefere o arquivo onde o indice nao e o ultimo WP (corte com repeticao).
  let idx = files.findIndex((f) => globalIdx >= f.globalStartIndex && globalIdx < f.globalEndIndex);
  if (idx < 0) idx = files.findIndex((f) => globalIdx === f.globalEndIndex);
  return { fileIndex: idx, fileWaypointIndex: globalIdx - files[idx].globalStartIndex };
}

function planBatteries(waypoints, ctx, offset = 0) {
  const { ranges, warnings, wps } = cutRespectingPasses(waypoints, (list) => cutResumeRanges(list, ctx));
  const batteries = ranges.map(([a, b]) => ({
    start: a + offset,
    end: b + offset,
    metrics: evaluatePartMetrics(wps.slice(a, b + 1), ctx.effectiveTakeoff, ctx.evalConfig)
  }));
  return { batteries, warnings, wps };
}

/**
 * Plano "Missao unica + plano de retomada" (D9).
 * @param {Array<object>} waypoints Rota completa (contrato 3.1)
 * @param {{lat:number, lon:number}|null} takeoffPoint
 * @param {object} drone
 * @param {object} [options={}] Mesmas opcoes de splitMissionByBattery
 * @returns {{ files: Array<object>, batteryMarks: Array<{batteryIndex:number, fileIndex:number, resumeRcNumber:number,
 *   lineIndex:number|null, passIndex:number, expectedGimbalPitchDeg:number, estDurationS:number}>,
 *   totals: object, warnings: Array<string>, waypoints: Array<object>, context: object }}
 *   files[i] = parte pronta para exportMissionPackage (partIndex 1-based, globalStartIndex/globalEndIndex).
 *   batteryIndex 1-based; fileIndex 0-based (indice em files).
 */
export function planSingleMission(waypoints, takeoffPoint, drone, options = {}) {
  if (!Array.isArray(waypoints) || waypoints.length === 0) {
    return { files: [], batteryMarks: [], totals: { ...EMPTY_TOTALS, fileCount: 0 }, warnings: [], waypoints: [], context: null };
  }
  const ctx = buildContext(waypoints, takeoffPoint, drone, options);
  // Fotos sao da rota (mesmo modelo de estimatePhotosByPass), nao da soma das baterias.
  const routePhotos = evaluatePartMetrics(waypoints, ctx.effectiveTakeoff, ctx.evalConfig).estimatedPhotos;
  // Baterias primeiro: podem inserir pontos de corte (resume_point) que entram nos arquivos.
  const { batteries, warnings, wps: planWps } = planBatteries(waypoints, ctx);
  waypoints = planWps;

  const fileRanges = cutFileRanges(waypoints, ctx.maxWaypointsPerPart);
  const fileCount = fileRanges.length;
  const files = fileRanges.map(([start, end], i) => {
    const fileWps = perLineShootingFlags(waypoints.slice(start, end + 1)).map((wp, idx) => ({
      ...wp,
      partIndex: i + 1,
      partWaypointIndex: idx,
      rcNumber: toRcNumber(idx)
    }));
    return {
      partIndex: i + 1,
      label: `Arquivo ${i + 1}`,
      color: BATTERY_PALETTE[i % BATTERY_PALETTE.length],
      globalStartIndex: start,
      globalEndIndex: end,
      waypoints: fileWps,
      ...evaluatePartMetrics(fileWps, ctx.effectiveTakeoff, ctx.evalConfig),
      passIndexes: passIndexesOf(fileWps),
      // Arquivo termina com bateria em voo: o drone paira no ultimo WP (finishAction noAction no
      // formato 'single') e o piloto carrega o arquivo seguinte; troca modelada como perna normal.
      endsInFlight: i < fileCount - 1 && !batteries.some((bat) => bat.end === end)
    };
  });

  const batteryMarks = batteries.map((bat, i) => {
    const wp = waypoints[bat.start];
    const { fileIndex, fileWaypointIndex } = locateInFiles(files, bat.start);
    // Linha maior que uma bateria: retomada no meio da linha (o WP ja (re)inicia o disparo).
    const markWarnings = bat.start > 0 && wp.role !== 'line_start' ? ['RESUME_MID_LINE'] : [];
    if (bat.metrics.durationS > ctx.usableTimeS) markWarnings.push(OVER_AUTONOMY_WARNING);
    const batWps = waypoints.slice(bat.start, bat.end + 1);
    const passIndexes = passIndexesOf(batWps);
    return {
      batteryIndex: i + 1,
      fileIndex,
      resumeRcNumber: toRcNumber(fileWaypointIndex),
      lineIndex: wp.lineIndex ?? null,
      passIndex: wp.passIndex ?? 1,
      expectedGimbalPitchDeg: wp.gimbalPitchDeg ?? Number(options.gimbalPitchDeg ?? -90),
      estDurationS: bat.metrics.durationS,
      passIndexes,
      label: `Bateria ${i + 1} - ${passLabel(batWps, passIndexes)}`,
      warnings: markWarnings
    };
  });

  const totals = {
    ...sumTotals(batteries.map((b) => b.metrics), batteries.length),
    estimatedPhotos: routePhotos,
    fileCount: files.length
  };
  return { files, batteryMarks, totals, warnings, waypoints, context: ctx };
}

/**
 * Calculadora de retomada: ultimo WP concluido (numeracao RC 2) => WP de retomada sempre num line_start.
 * Meio da linha => inicio da mesma linha; line_end => inicio da proxima linha; fim do arquivo => 1o WP do proximo.
 * @param {object} plan Retorno de planSingleMission
 * @param {number} fileIndex Indice 0-based do arquivo em plan.files
 * @param {number} lastCompletedRcNumber Numero RC 2 (1-based) do ultimo WP concluido
 * @returns {{ fileIndex: number|null, resumeRcNumber: number|null, remainingDurationS: number, remainingBatteries: number }}
 */
export function resumeFromWaypoint(plan, fileIndex, lastCompletedRcNumber) {
  const file = plan?.files?.[fileIndex];
  const rc = Math.floor(Number(lastCompletedRcNumber));
  if (!file || !(rc >= 1 && rc <= file.waypoints.length)) {
    throw new RangeError('Arquivo ou numero de waypoint fora do plano.');
  }
  const all = plan.waypoints;
  const g = file.globalStartIndex + rc - 1;

  let resume;
  if (g === file.globalEndIndex) {
    const nextFile = plan.files[fileIndex + 1];
    resume = nextFile ? nextFile.globalStartIndex : -1;
  } else if (all[g].role === 'line_end' || all[g].isMappingSegment === false) {
    // Linha concluida (inclui amostras de terreno na perna de transito): proxima linha.
    resume = all.findIndex((wp, k) => k > g && isResumeAnchor(wp));
  } else {
    resume = lineStartAtOrBefore(all, g, file.globalStartIndex);
  }

  if (resume < 0) {
    return { fileIndex: null, resumeRcNumber: null, remainingDurationS: 0, remainingBatteries: 0 };
  }
  const { batteries } = planBatteries(all.slice(resume), plan.context, resume);
  const loc = locateInFiles(plan.files, resume);
  return {
    fileIndex: loc.fileIndex,
    resumeRcNumber: toRcNumber(loc.fileWaypointIndex),
    remainingDurationS: roundTo(batteries.reduce((acc, b) => acc + b.metrics.durationS, 0), 1),
    remainingBatteries: batteries.length
  };
}

// ============================================================================
// Missao de validacao (D7b)
// ============================================================================

/** Alvo de duracao da missao de validacao (s). */
export const VALIDATION_TARGET_S = 180;

function groupLines(waypoints) {
  const lines = [];
  waypoints.forEach((wp) => {
    const last = lines[lines.length - 1];
    if (last && last.passIndex === (wp.passIndex ?? 1) && last.lineIndex === wp.lineIndex) {
      last.wps.push(wp);
    } else {
      lines.push({ passIndex: wp.passIndex ?? 1, lineIndex: wp.lineIndex, wps: [wp] });
    }
  });
  return lines.filter((l) => l.wps.length >= 2);
}

/** Par de linhas consecutivas da grade mais perto da decolagem (distancia ao ponto medio). */
function nearestLinePair(lines, takeoff) {
  if (lines.length <= 2) return lines;
  const dist = (l) => {
    const a = l.wps[0];
    const b = l.wps[l.wps.length - 1];
    return haversineDistanceM(takeoff, { lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2 });
  };
  let best = 0;
  for (let i = 1; i < lines.length - 1; i += 1) {
    if (dist(lines[i]) + dist(lines[i + 1]) < dist(lines[best]) + dist(lines[best + 1])) best = i;
  }
  return lines.slice(best, best + 2);
}

/**
 * Linha reduzida a um trecho de fracao f em torno do ponto mais perto da decolagem: 2 WPs (line_start/line_end)
 * com a maior altura da linha (conservador contra o terreno) e o mesmo pitch/heading/velocidade/intervalo.
 */
function trimLine(line, f, takeoff) {
  if (f >= 1) return line.wps;
  const a = line.wps[0];
  const b = line.wps[line.wps.length - 1];
  // Projecao plana local da decolagem sobre a linha (t em [0, 1]).
  const k = Math.cos((a.lat * Math.PI) / 180);
  const dx = (b.lon - a.lon) * k;
  const dy = b.lat - a.lat;
  const len2 = dx * dx + dy * dy || 1;
  const tNear = Math.max(0, Math.min(1, (((takeoff.lon - a.lon) * k) * dx + (takeoff.lat - a.lat) * dy) / len2));
  const t0 = Math.max(0, Math.min(1 - f, tNear - f / 2));
  const heights = line.wps
    .map((wp) => Number(wp.executeHeightM ?? wp.relativeAltM ?? wp.altitudeAglM))
    .filter(Number.isFinite);
  const heightField = heights.length ? { executeHeightM: Math.max(...heights) } : {};
  const at = (t) => ({ lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t });
  return [
    { ...a, ...at(t0), ...heightField, role: 'line_start', isAuxiliary: false, isTerrainSample: false },
    { ...b, ...at(t0 + f), ...heightField, role: 'line_end', isAuxiliary: false, isTerrainSample: false }
  ];
}

/**
 * Missao curta de validacao (D7b): 2 linhas da G1, a transicao e 2 linhas da G2 mais perto da decolagem,
 * aparadas em torno do ponto mais perto da decolagem ate a duracao estimada caber em ~180 s.
 * @param {object|Array<object>} routeOrWaypoints Rota de generateDoubleGrid ou lista de waypoints
 * @param {{lat:number, lon:number}|null} takeoffPoint
 * @param {object} drone
 * @param {object} [config={}] Mesmas opcoes de splitMissionByBattery + targetDurationS
 * @returns {object} Parte para exportSinglePartKmz: { fileSlug:'00-validacao', name, label, waypoints, ...metricas,
 *   lineFraction, passIndexes, warnings }
 */
export function buildValidationMission(routeOrWaypoints, takeoffPoint, drone, config = {}) {
  const waypoints = Array.isArray(routeOrWaypoints) ? routeOrWaypoints : routeOrWaypoints?.waypoints;
  if (!Array.isArray(waypoints) || waypoints.length < 2) {
    throw new Error('Rota sem waypoints para a missao de validacao.');
  }
  const ctx = buildContext(waypoints, takeoffPoint, drone, config);
  const targetS = Number(config.targetDurationS ?? VALIDATION_TARGET_S);
  const lines = groupLines(waypoints);
  const chosen = [1, 2].flatMap((p) => nearestLinePair(lines.filter((l) => l.passIndex === p), ctx.effectiveTakeoff));

  const build = (f) => {
    const wps = perLineShootingFlags(chosen.flatMap((l) => trimLine(l, f, ctx.effectiveTakeoff))).map((wp, idx) => ({
      ...wp,
      isMappingSegment: wp.role !== 'line_end',
      partWaypointIndex: idx,
      rcNumber: toRcNumber(idx)
    }));
    return { wps, metrics: evaluatePartMetrics(wps, ctx.effectiveTakeoff, ctx.evalConfig) };
  };

  let fraction = 1;
  let result = build(1);
  if (result.metrics.durationS > targetS) {
    // Busca binaria da fracao de linha que cabe no alvo.
    let lo = 0.02;
    let hi = 1;
    for (let i = 0; i < 20; i += 1) {
      const mid = (lo + hi) / 2;
      if (build(mid).metrics.durationS <= targetS) lo = mid; else hi = mid;
    }
    fraction = lo;
    result = build(lo);
  }

  const warnings = [];
  if (result.metrics.durationS > targetS) {
    warnings.push('Missao de validacao excede o alvo de duracao (decolagem distante da area).');
  }
  return {
    fileSlug: '00-validacao',
    name: '00-validacao',
    label: 'Missao de validacao',
    waypoints: result.wps,
    ...result.metrics,
    lineFraction: roundTo(fraction, 3),
    passIndexes: passIndexesOf(result.wps),
    warnings
  };
}
