// Testes do exportador WPML e do planejador de baterias (Dupla 3D Hibrida). Rodar: node tests/export.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  GIMBAL_YAW_LOGIC_VERSION,
  toRcNumber,
  toWpmlHeadingAngle,
  buildTemplateKml,
  buildWaylinesWpml,
  exportMissionPackage
} from '../js/wpml-exporter.js';
import {
  YAW_RATE_DEG_S,
  splitMissionByBattery,
  planSingleMission,
  resumeFromWaypoint,
  buildValidationMission,
  estimatePhotosByPass
} from '../js/battery-splitter.js';
import { simplifyRouteWaypoints, TERRAIN_KEEP_DEVIATION_M } from '../js/geometry.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL: ${name}`);
    console.error(err);
  }
}

class MockJSZip {
  constructor() { this.entries = new Map(); }
  file(name, content) { this.entries.set(name, content); return this; }
  async generateAsync() { return new TextEncoder().encode(JSON.stringify({ entries: [...this.entries.keys()] })); }
}

const M_LAT = 111320;
const LAT0 = -15.79;
const LON0 = -47.88;
const M_LON = M_LAT * Math.cos((LAT0 * Math.PI) / 180);

/**
 * Fixture contrato 3.1: G1 linhas N/S (nadir, followWayline), G2 linhas E/W (obliqua diagonal, yaw = azimute + 45).
 * Cada linha: line_start, 2 straighten_aux, line_end. Flags de disparo como generateDoubleGrid (continuo por grade).
 */
function makeHybridRoute({ lines1 = 4, lines2 = 4, lengthM = 300, spacingM = 50, pitch2 = -60, int1 = 2, int2 = 3 } = {}) {
  const wps = [];
  const addPass = (passIndex, count, pitch, intervalS, speedMs) => {
    for (let l = 0; l < count; l += 1) {
      const forward = l % 2 === 0;
      const along = (t) => (forward ? t : 1 - t) * lengthM;
      const point = (t) => (passIndex === 1
        ? { lat: LAT0 + along(t) / M_LAT, lon: LON0 + (l * spacingM) / M_LON }
        : { lat: LAT0 + (l * spacingM) / M_LAT, lon: LON0 + along(t) / M_LON });
      const travel = passIndex === 1 ? (forward ? 0 : 180) : (forward ? 90 : 270);
      const oblique = pitch !== -90;
      const common = {
        lineIndex: l,
        passIndex,
        gimbalPitchDeg: pitch,
        headingDeg: oblique ? (travel + 45) % 360 : null,
        headingMode: oblique ? 'fixedPerPoint' : 'followWayline',
        speedMs,
        intervalS,
        executeHeightM: 100,
        turnMode: 'toPointAndStopWithDiscontinuityCurvature'
      };
      const first = l === 0;
      const last = l === count - 1;
      wps.push({ ...point(0), ...common, role: 'line_start', isMappingStart: first, isMappingEnd: false, isMappingSegment: true, isAuxiliary: false });
      wps.push({ ...point(0.1), ...common, role: 'straighten_aux', isMappingStart: false, isMappingEnd: false, isMappingSegment: true, isAuxiliary: true });
      wps.push({ ...point(0.9), ...common, role: 'straighten_aux', isMappingStart: false, isMappingEnd: false, isMappingSegment: true, isAuxiliary: true });
      wps.push({ ...point(1), ...common, role: 'line_end', isMappingStart: false, isMappingEnd: last, isMappingSegment: !last, isAuxiliary: false });
    }
  };
  addPass(1, lines1, -90, int1, 8);
  addPass(2, lines2, pitch2, int2, 7);
  return wps;
}

const placemarks = (xml) => xml.split('<Placemark>').slice(1);
const tag = (pm, name) => (pm.match(new RegExp(`<wpml:${name}>([^<]*)</wpml:${name}>`)) || [])[1];
/** Pitch comandado em cada WP: gimbalRotate no proprio ponto ou gimbalEvenlyRotate da perna anterior. */
const rotateAngle = (pm, func) => {
  const m = pm.match(new RegExp(`>${func}<[\\s\\S]*?gimbalPitchRotateAngle>([^<]*)<`));
  return m ? Number(m[1]) : null;
};
const pitchAt = (pms, i) => (i === 0 ? rotateAngle(pms[0], 'gimbalRotate') : rotateAngle(pms[i - 1], 'gimbalEvenlyRotate'));
const TAKEOFF = { lat: LAT0 - 30 / M_LAT, lon: LON0 - 30 / M_LON };
const CFG = { missionName: 'Teste', timestampMs: 1, intervalS: 3, flightSpeedMs: 8, gimbalPitchDeg: -90 };

await test('constantes: GIMBAL_YAW_LOGIC_VERSION = 2, YAW_RATE_DEG_S = 45, toRcNumber 1-based', () => {
  assert.equal(GIMBAL_YAW_LOGIC_VERSION, 2);
  assert.equal(YAW_RATE_DEG_S, 45);
  assert.equal(toRcNumber(0), 1);
  assert.equal(toRcNumber(84), 85);
  assert.equal(toWpmlHeadingAngle(45), 45);
  assert.equal(toWpmlHeadingAngle(225), -135);
  assert.equal(toWpmlHeadingAngle(315), -45);
  assert.equal(toWpmlHeadingAngle(180), -180);
});

await test('WPML: pitch por waypoint (-90 na G1, -60 na G2)', () => {
  const route = makeHybridRoute();
  const pms = placemarks(buildWaylinesWpml({ waypoints: route }, CFG));
  assert.equal(pms.length, route.length);
  route.forEach((wp, i) => {
    const expected = wp.passIndex === 1 ? -90 : -60;
    assert.equal(pitchAt(pms, i), expected);
    // Retomada pelo RC num inicio de linha: angulo absoluto no proprio ponto.
    if (wp.role === 'line_start') assert.equal(rotateAngle(pms[i], 'gimbalRotate'), expected);
  });
});

await test('WPML: heading exportado == wp.headingDeg normalizado (paridade seta == export)', () => {
  const route = makeHybridRoute();
  const pms = placemarks(buildWaylinesWpml({ waypoints: route }, CFG));
  const seen = new Set();
  route.forEach((wp, i) => {
    if (wp.passIndex === 1) {
      assert.equal(tag(pms[i], 'waypointHeadingMode'), 'followWayline');
      assert.equal(tag(pms[i], 'waypointHeadingAngle'), '0');
    } else {
      assert.equal(tag(pms[i], 'waypointHeadingMode'), 'smoothTransition');
      assert.equal(Number(tag(pms[i], 'waypointHeadingAngle')), toWpmlHeadingAngle(wp.headingDeg));
      assert.equal(tag(pms[i], 'waypointHeadingPathMode'), 'followBadArc');
      seen.add(Number(tag(pms[i], 'waypointHeadingAngle')));
    }
  });
  assert.deepEqual([...seen].sort((a, b) => a - b), [-45, 135]); // yaw alterna linha a linha
  assert.ok(buildTemplateKml({ waypoints: route }, CFG).includes('<wpml:globalWaypointHeadingParam>'));
});

await test('WPML: grade nadir com campos novos e identica a saida antiga (followWayline intocado)', () => {
  const nadir = makeHybridRoute({ lines2: 0, int1: 3 });
  const legacy = nadir.map(({ gimbalPitchDeg, headingDeg, headingMode, intervalS, ...rest }) => rest);
  assert.equal(buildWaylinesWpml({ waypoints: nadir }, CFG), buildWaylinesWpml({ waypoints: legacy }, CFG));
  assert.equal(buildTemplateKml({ waypoints: nadir }, CFG), buildTemplateKml({ waypoints: legacy }, CFG));
  assert.equal(buildTemplateKml({ waypoints: nadir }, CFG).includes('globalWaypointHeadingParam'), false);
});

await test('WPML: acoes e tags do Placemark identicas ao arquivo gravado pelo DJI Fly', () => {
  const native = readFileSync(new URL('./fixtures/dji-fly-native.wpml', import.meta.url), 'utf8');
  const ours = buildWaylinesWpml({ waypoints: simplifyRouteWaypoints(makeHybridRoute()) }, CFG);
  const tagsOf = (xml) => new Set(placemarks(xml).flatMap((pm) => [...pm.matchAll(/<wpml:(\w+)/g)].map((m) => m[1])));
  const nativeTags = tagsOf(native);
  tagsOf(ours).forEach((name) => assert.ok(nativeTags.has(name), `tag desconhecida do DJI Fly: ${name}`));

  const paramsOf = (xml) => Object.fromEntries([...xml.matchAll(/<wpml:actionActuatorFunc>(\w+)<[\s\S]*?<wpml:actionActuatorFuncParam>([\s\S]*?)<\/wpml:actionActuatorFuncParam>/g)]
    .map(([, func, body]) => [func, [...body.matchAll(/<wpml:(\w+)>/g)].map((m) => m[1])]));
  const nativeParams = paramsOf(native);
  const oursParams = paramsOf(ours);
  assert.deepEqual(Object.keys(oursParams).sort(), ['gimbalEvenlyRotate', 'gimbalRotate']);
  Object.entries(oursParams).forEach(([func, params]) => assert.deepEqual(params, nativeParams[func], func));

  const ns = (xml) => xml.match(/xmlns:wpml="([^"]+)"/)[1];
  assert.equal(ns(ours), ns(native));
  const ids = [...ours.matchAll(/<wpml:actionId>(\d+)</g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length);
});

await test('rota enxuta: sem auxiliares, relevo so quando necessario, sem camera, parada so nas pontas', () => {
  const [start, , , end, nextStart, , , nextEnd] = makeHybridRoute({ lines1: 2, lines2: 0 });
  const mid = (a, b, t, h) => ({ ...a, lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t, role: 'terrain_sample', isTerrainSample: true, executeHeightM: h });
  const heights = [101, 101.5, 130, 101, 100.5];
  const samples = heights.map((h, i) => mid(start, end, (i + 1) / 6, h));
  const route = [start, ...samples, end, mid(end, nextStart, 0.5, 101), nextStart, nextEnd];
  const slim = simplifyRouteWaypoints(route);
  assert.ok(slim.length < route.length);
  assert.ok(slim.some((wp) => wp.executeHeightM === 130));
  assert.equal(slim.filter((wp) => wp.lineIndex === 0 && wp.executeHeightM === 101 && wp.lon !== start.lon).length, 0); // transito plano
  // Nenhuma amostra descartada desvia mais que a tolerancia do perfil final.
  const line = slim.slice(0, slim.findIndex((wp) => wp.role === 'line_end') + 1);
  samples.forEach((s) => {
    const k = line.findIndex((wp) => wp.lat >= s.lat - 1e-12);
    const [a, b] = [line[k - 1], line[k]];
    const h = a.executeHeightM + ((b.executeHeightM - a.executeHeightM) * (s.lat - a.lat)) / (b.lat - a.lat);
    assert.ok(Math.abs(h - s.executeHeightM) <= TERRAIN_KEEP_DEVIATION_M + 0.01, `${h} vs ${s.executeHeightM}`);
  });

  const xml = buildWaylinesWpml({ waypoints: slim }, CFG);
  assert.equal(/takePhoto|startRecord|TimeIntervalShot/.test(xml), false);
  placemarks(xml).forEach((pm, i) => assert.equal(tag(pm, 'waypointTurnMode'), slim[i].role === 'terrain_sample'
    ? 'toPointAndPassWithContinuityCurvature'
    : 'toPointAndStopWithDiscontinuityCurvature'));

  // Terreno plano: 2 waypoints por linha. Pontos de passagem nao somam frenagem.
  const flat = makeHybridRoute();
  assert.equal(simplifyRouteWaypoints(flat).length, 16);
  const time = (wps) => splitMissionByBattery(wps, TAKEOFF, { max_flight_time_min: 200 }).totals.durationS;
  assert.ok(Math.abs(time(flat) - time(simplifyRouteWaypoints(flat))) < 0.5);
});

await test('bateria: tempo de giro de yaw |delta| / YAW_RATE_DEG_S somado', () => {
  const route = makeHybridRoute({ lines1: 0, lines2: 2 });
  const big = { max_flight_time_min: 200 };
  const withYaw = splitMissionByBattery(route, TAKEOFF, big).totals.durationS;
  const noYaw = splitMissionByBattery(route.map((wp) => ({ ...wp, headingDeg: null })), TAKEOFF, big).totals.durationS;
  // linha 0 yaw 135 -> linha 1 yaw 315: giro de 180 graus
  assert.ok(Math.abs(withYaw - noYaw - 180 / YAW_RATE_DEG_S) < 0.11, `${withYaw} - ${noYaw}`);
});

await test('bateria: velocidade/intervalo por waypoint mudam tempo e fotos', () => {
  const route = makeHybridRoute({ lines1: 2, lines2: 0 });
  const big = { max_flight_time_min: 200 };
  const base = splitMissionByBattery(route, TAKEOFF, big, { flightSpeedMs: 8, intervalS: 2 }).totals;
  const slow = splitMissionByBattery(route.map((wp) => ({ ...wp, speedMs: 4, intervalS: 4 })), TAKEOFF, big, { flightSpeedMs: 8, intervalS: 2 }).totals;
  assert.ok(slow.durationS > base.durationS);
  assert.ok(slow.estimatedPhotos < base.estimatedPhotos);
});

function usableFor(route, ratio) {
  const s = splitMissionByBattery(route, TAKEOFF, { max_flight_time_min: 500 }, { reserveRatio: 0 });
  return { max_flight_time_min: (s.totals.durationS * ratio) / 60 };
}

await test('D8: fronteira G1/G2 respeitada quando nao aumenta baterias + rotulos', () => {
  const route = makeHybridRoute({ lines1: 6, lines2: 6 });
  const p1 = route.filter((wp) => wp.passIndex === 1);
  const drone = usableFor(p1, 1.15); // cada grade cabe em 1 bateria
  const split = splitMissionByBattery(route, TAKEOFF, drone, { reserveRatio: 0 });
  assert.deepEqual(split.warnings, []);
  assert.equal(split.parts.length, 2);
  assert.deepEqual(split.parts.map((p) => p.passIndexes), [[1], [2]]);
  assert.deepEqual(split.parts.map((p) => p.label), ['Bateria 1 - Grade 1 (Nadir)', 'Bateria 2 - Grade 2 (Obliqua)']);
});

await test('D8: corte livre + BATTERY_PASS_BOUNDARY_NOT_RESPECTED quando a fronteira custaria bateria', () => {
  const route = makeHybridRoute({ lines1: 6, lines2: 6 });
  const drone = usableFor(route.filter((wp) => wp.passIndex === 1), 0.9); // fronteira => 4 baterias, livre => 3
  const split = splitMissionByBattery(route, TAKEOFF, drone, { reserveRatio: 0 });
  assert.deepEqual(split.warnings, ['BATTERY_PASS_BOUNDARY_NOT_RESPECTED']);
  assert.ok(split.parts.some((p) => p.label.endsWith('Grade 1 + 2')));
});

await test('missao unica: arquivos so por limite de WP, baterias sempre retomam em line_start', () => {
  const route = makeHybridRoute({ lines1: 10, lines2: 10 });
  const drone = usableFor(route, 0.35);
  const plan = planSingleMission(route, TAKEOFF, drone, { reserveRatio: 0, maxWaypointsPerPart: 30 });
  assert.ok(plan.files.length >= 3);
  plan.files.forEach((f) => {
    assert.ok(f.waypoints.length <= 30);
    assert.equal(f.waypoints[0].role, 'line_start');
  });
  assert.ok(plan.batteryMarks.length >= 4);
  plan.batteryMarks.forEach((m, i) => {
    const wp = plan.files[m.fileIndex].waypoints[m.resumeRcNumber - 1];
    assert.equal(wp.role, 'line_start', `bateria ${m.batteryIndex}`);
    assert.equal(m.lineIndex, wp.lineIndex);
    assert.equal(m.passIndex, wp.passIndex);
    assert.equal(m.expectedGimbalPitchDeg, wp.passIndex === 1 ? -90 : -60);
    assert.ok(m.estDurationS > 0 && m.estDurationS <= drone.max_flight_time_min * 60 + 1e-6);
    assert.equal(m.batteryIndex, i + 1);
  });
  assert.equal(plan.totals.batteryCount, plan.batteryMarks.length);
  assert.equal(plan.totals.fileCount, plan.files.length);
});

await test('resumeFromWaypoint: meio da linha, line_end, fim do arquivo, fim da missao', () => {
  const route = makeHybridRoute({ lines1: 4, lines2: 4 });
  const plan = planSingleMission(route, TAKEOFF, usableFor(route, 0.5), { reserveRatio: 0, maxWaypointsPerPart: 16 });
  assert.equal(plan.files.length, 2); // 32 WPs, 16 por arquivo, cortes em line_start
  const f0 = plan.files[0].waypoints;
  const roleAt = (r) => plan.files[r.fileIndex].waypoints[r.resumeRcNumber - 1].role;

  const midLine = resumeFromWaypoint(plan, 0, 7); // WP RC 7 = aux da linha 1 (RC 5..8)
  assert.deepEqual([midLine.fileIndex, midLine.resumeRcNumber], [0, 5]);
  assert.equal(roleAt(midLine), 'line_start');
  assert.ok(midLine.remainingBatteries >= 1 && midLine.remainingDurationS > 0);

  assert.equal(f0[7].role, 'line_end');
  const atEnd = resumeFromWaypoint(plan, 0, 8);
  assert.deepEqual([atEnd.fileIndex, atEnd.resumeRcNumber], [0, 9]);

  const atStart = resumeFromWaypoint(plan, 0, 9);
  assert.deepEqual([atStart.fileIndex, atStart.resumeRcNumber], [0, 9]);

  const endOfFile = resumeFromWaypoint(plan, 0, f0.length);
  assert.deepEqual([endOfFile.fileIndex, endOfFile.resumeRcNumber], [1, 1]);
  assert.ok(endOfFile.remainingDurationS < midLine.remainingDurationS);

  const done = resumeFromWaypoint(plan, 1, plan.files[1].waypoints.length);
  assert.deepEqual(done, { fileIndex: null, resumeRcNumber: null, remainingDurationS: 0, remainingBatteries: 0 });
  assert.throws(() => resumeFromWaypoint(plan, 0, 0), RangeError);
});

await test('missao de validacao: <= 180 s, 2 linhas G1 + 2 linhas G2, -90 e -60, exporta 00-validacao.kmz', async () => {
  const route = makeHybridRoute({ lines1: 8, lines2: 8, lengthM: 1200 });
  const v = buildValidationMission({ waypoints: route }, TAKEOFF, { max_flight_time_min: 30 }, {});
  assert.ok(v.durationS <= 180, `${v.durationS}`);
  assert.ok(v.lineFraction < 1);
  assert.deepEqual(v.warnings, []);
  assert.deepEqual(v.passIndexes, [1, 2]);
  assert.equal(v.waypoints.filter((wp) => wp.role === 'line_start').length, 4);
  assert.deepEqual([...new Set(v.waypoints.map((wp) => wp.gimbalPitchDeg))], [-90, -60]);
  const pms = placemarks(buildWaylinesWpml(v, CFG));
  v.waypoints.forEach((wp, i) => {
    assert.equal(pitchAt(pms, i), wp.gimbalPitchDeg);
    if (wp.headingMode === 'fixedPerPoint') {
      assert.equal(Number(tag(pms[i], 'waypointHeadingAngle')), toWpmlHeadingAngle(wp.headingDeg));
    }
  });

  const plan = planSingleMission(route, TAKEOFF, { max_flight_time_min: 30 }, { maxWaypointsPerPart: 40 });
  const pkg = await exportMissionPackage(plan.files, { ...CFG, exportFormat: 'single', validationPart: v }, MockJSZip);
  const entries = JSON.parse(new TextDecoder().decode(pkg.data)).entries;
  assert.equal(entries[0], '00-validacao.kmz');
  assert.ok(entries.slice(1).every((n) => /^teste_arquivo\d+\.kmz$/.test(n)), entries.join());

  const single = await exportMissionPackage([plan.files[0]], { ...CFG, validationPart: v }, MockJSZip);
  assert.equal(single.isMultiPart, true);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(single.data)).entries, ['00-validacao.kmz', 'teste_parte1.kmz']);
});

await test('regressao: missao 2 grades em 1 bateria nao gera aviso D8', () => {
  const route = makeHybridRoute({ lines1: 2, lines2: 2 });
  const split = splitMissionByBattery(route, TAKEOFF, { max_flight_time_min: 60 });
  assert.equal(split.parts.length, 1);
  assert.deepEqual(split.warnings, []);
  assert.deepEqual(planSingleMission(route, TAKEOFF, { max_flight_time_min: 60 }).warnings, []);
});

await test('regressao: retomada no meio de linha longa reposiciona o gimbal + RESUME_MID_LINE', () => {
  const route = makeHybridRoute({ lines1: 2, lines2: 0, lengthM: 2500 });
  const plan = planSingleMission(route, TAKEOFF, { max_flight_time_min: 3 }, { reserveRatio: 0 });
  const mid = plan.batteryMarks.filter((m) => m.warnings.includes('RESUME_MID_LINE'));
  assert.ok(mid.length >= 1);
  mid.forEach((m) => {
    const file = plan.files[m.fileIndex];
    const i = m.resumeRcNumber - 1;
    assert.notEqual(file.waypoints[i].role, 'line_start');
    const pms = placemarks(buildWaylinesWpml(file, CFG));
    assert.equal(rotateAngle(pms[i], 'gimbalRotate'), -90, `RC ${m.resumeRcNumber}`);
  });
});

await test('estimatePhotosByPass: mesmo modelo do planejador, 1 + 2 == total da parte unica', () => {
  const route = makeHybridRoute({ lines1: 5, lines2: 4, int1: 2, int2: 3 });
  const opts = { flightSpeedMs: 8, intervalS: 3 };
  const byPass = estimatePhotosByPass(route, opts);
  const single = splitMissionByBattery(route, TAKEOFF, { max_flight_time_min: 500 }, opts);
  assert.equal(single.parts.length, 1);
  assert.equal(byPass.total, single.totals.estimatedPhotos);
  assert.equal(byPass[1] + byPass[2], byPass.total);
  assert.ok(byPass[1] > 0 && byPass[2] > 0);
  // Cada grade isolada bate com a avaliacao da propria grade.
  const g1 = route.filter((wp) => wp.passIndex === 1);
  assert.equal(byPass[1], splitMissionByBattery(g1, TAKEOFF, { max_flight_time_min: 500 }, opts).totals.estimatedPhotos);
  assert.deepEqual(estimatePhotosByPass(makeHybridRoute({ lines2: 0 }), opts)[2], 0);
});

await test('regressao: missao unica nunca passa da autonomia (linha maior que a bateria)', () => {
  // Linha de 8 km (> 1 bateria) com decolagem no meio da linha: extremos alcancaveis.
  const route = makeHybridRoute({ lines1: 3, lines2: 0, lengthM: 8000 });
  const plan = planSingleMission(route, { lat: LAT0 + 4000 / M_LAT, lon: LON0 }, { max_flight_time_min: 25 });
  const usable = plan.context.usableTimeS;
  assert.ok(plan.batteryMarks.some((m) => m.warnings.includes('RESUME_MID_LINE')));
  plan.batteryMarks.forEach((m) => assert.ok(m.estDurationS <= usable, `bateria ${m.batteryIndex}: ${m.estDurationS} > ${usable}`));
  // Cada retomada reposiciona o gimbal no WPML.
  plan.batteryMarks.forEach((m) => {
    const pms = placemarks(buildWaylinesWpml(plan.files[m.fileIndex], CFG));
    assert.equal(rotateAngle(pms[m.resumeRcNumber - 1], 'gimbalRotate'), -90, `bateria ${m.batteryIndex}`);
  });
  // Excecao: segmento minimo ja excede (decolagem distante) => aviso mantido.
  const far = planSingleMission(route, { lat: LAT0 - 0.05, lon: LON0 }, { max_flight_time_min: 3 }, { reserveRatio: 0 });
  far.batteryMarks
    .filter((m) => m.estDurationS > far.context.usableTimeS)
    .forEach((m) => assert.ok(m.warnings.some((w) => w.startsWith('Segmento minimo excede'))));
});

await test('regressao: missao unica (rota densificada) mantem fotos e baterias do corte por bateria', async () => {
  const { BUILTIN_DRONES } = await import('../js/drones.js');
  const { calculatePhotogrammetry } = await import('../js/photogrammetry.js');
  const { generateDoubleGrid } = await import('../js/geometry.js');
  const { densifyWaypointsForTerrain } = await import('../js/elevation.js');
  const drone = BUILTIN_DRONES[0];
  const rect = (lat, lon, w, h) => {
    const dy = h / 2 / 111320;
    const dx = w / 2 / (111320 * Math.cos((lat * Math.PI) / 180));
    return { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[[lon - dx, lat - dy], [lon + dx, lat - dy], [lon + dx, lat + dy], [lon - dx, lat + dy], [lon - dx, lat - dy]]] } };
  };
  for (const [w, h] of [[800, 600], [1500, 1000]]) {
    const p1 = calculatePhotogrammetry(drone, { altitudeM: 80, frontOverlapPct: 75, sideOverlapPct: 65 });
    const p2 = calculatePhotogrammetry(drone, { altitudeM: 80, frontOverlapPct: 75, sideOverlapPct: 65, gimbalPitchDeg: -60 });
    const route = generateDoubleGrid(rect(-3.96, -38.38, w, h), {
      profile: 'hybrid',
      altitudeM: 80,
      pass1: { lineSpacingM: p1.lineSpacingM, speedMs: p1.flightSpeedMs, intervalS: p1.intervalS },
      pass2: { lineSpacingM: p2.lineSpacingM, speedMs: p2.flightSpeedMs, intervalS: p2.intervalS }
    });
    const wps = simplifyRouteWaypoints(
      densifyWaypointsForTerrain(route.waypoints, 50).map((wp) => ({ ...wp, executeHeightM: 80 }))
    );
    const takeoff = { lat: -3.96, lon: -38.38 };
    const opts = { flightSpeedMs: p1.flightSpeedMs, intervalS: p1.intervalS, altitudeAglM: 80 };
    const est = estimatePhotosByPass(wps, { ...opts, drone }).total;
    const plan = planSingleMission(wps, takeoff, drone, opts);
    // Sem o limite de WP por arquivo: compara so a autonomia.
    const split = splitMissionByBattery(wps, takeoff, drone, { ...opts, maxWaypointsPerPart: 100000 });
    assert.ok(Math.abs(plan.totals.estimatedPhotos - est) <= est * 0.01, `${w}x${h} fotos ${plan.totals.estimatedPhotos} vs ${est}`);
    assert.ok(Math.abs(plan.batteryMarks.length - split.parts.length) <= 1, `${w}x${h} baterias ${plan.batteryMarks.length} vs ${split.parts.length}`);
    plan.batteryMarks.forEach((m) => assert.ok(m.estDurationS <= plan.context.usableTimeS));
    // Arquivos: menor numero possivel (+1 de folga para cortes com repeticao de WP).
    assert.ok(plan.files.length <= Math.ceil(plan.waypoints.length / 99) + 1, `${w}x${h} arquivos ${plan.files.length}`);
  }
});

await test('missao unica: arquivo que termina em voo paira (noAction); ultimo mantem finishAction; por bateria inalterado', async () => {
  const route = makeHybridRoute({ lines1: 10, lines2: 10 });
  const plan = planSingleMission(route, TAKEOFF, { max_flight_time_min: 500 }, { maxWaypointsPerPart: 30 });
  assert.equal(plan.batteryMarks.length, 1);
  assert.ok(plan.files.length >= 3);
  plan.files.forEach((f, i) => assert.equal(f.endsInFlight, i < plan.files.length - 1));
  const finish = (pkg) => pkg.files.map((f) => tag(f.templateKml, 'finishAction'));
  const single = await exportMissionPackage(plan.files, { ...CFG, exportFormat: 'single', finishAction: 'goHome' }, MockJSZip);
  assert.deepEqual(finish(single), [...plan.files.slice(1).map(() => 'noAction'), 'goHome']);
  const perBattery = await exportMissionPackage(plan.files, { ...CFG, finishAction: 'goHome' }, MockJSZip);
  assert.ok(finish(perBattery).every((a) => a === 'goHome'));
  // Arquivo que termina junto com a bateria nao paira.
  const files = plan.files.map((f, i) => ({ ...f, endsInFlight: i !== 0 && f.endsInFlight }));
  assert.equal(finish(await exportMissionPackage(files, { ...CFG, exportFormat: 'single' }, MockJSZip))[0], 'goHome');
});

await test('regressao: amostra de terreno na perna de transito retoma na proxima linha', () => {
  const route = makeHybridRoute({ lines1: 3, lines2: 0 });
  const endIdx = route.findIndex((wp) => wp.lineIndex === 0 && wp.role === 'line_end');
  route.splice(endIdx + 1, 0, { ...route[endIdx], role: 'terrain_sample', isTerrainSample: true, isMappingEnd: false, isMappingSegment: false });
  const plan = planSingleMission(route, TAKEOFF, { max_flight_time_min: 60 });
  const r = resumeFromWaypoint(plan, 0, toRcNumber(endIdx + 1));
  assert.equal(r.resumeRcNumber, toRcNumber(endIdx + 2));
  assert.equal(plan.files[0].waypoints[r.resumeRcNumber - 1].role, 'line_start');
  assert.equal(plan.files[0].waypoints[r.resumeRcNumber - 1].lineIndex, 1);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
