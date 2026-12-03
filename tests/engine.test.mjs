import assert from 'node:assert/strict';

import { getDroneByKey } from '../js/drones.js';
import { calculatePhotogrammetry } from '../js/photogrammetry.js';
import { generateSimpleGrid, generateDoubleGrid, OBLIQUE_EDGE_FACTOR } from '../js/geometry.js';
import {
  densifyWaypointsForTerrain,
  computeLookPoints,
  evaluateObliqueRelief,
  RELIEF_ALERT_RATIO
} from '../js/elevation.js';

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

function makeRectPolygon(centerLat, centerLon, widthM, heightM) {
  const dLat = (heightM / 2) / 111320;
  const dLon = (widthM / 2) / (111320 * Math.cos((centerLat * Math.PI) / 180));
  return {
    type: 'Feature',
    properties: {},
    geometry: {
      type: 'Polygon',
      coordinates: [[
        [centerLon - dLon, centerLat - dLat],
        [centerLon + dLon, centerLat - dLat],
        [centerLon + dLon, centerLat + dLat],
        [centerLon - dLon, centerLat + dLat],
        [centerLon - dLon, centerLat - dLat]
      ]]
    }
  };
}

function pointInRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

const angleDiff = (a, b) => Math.abs((((a - b) % 360) + 540) % 360 - 180);
const mini4 = getDroneByKey('dji-mini-4-pro');
const poly = makeRectPolygon(-15.79, -47.88, 300, 250);
const base = { lineSpacingM: 40, angleDeg: 0, overshootM: 10, altitudeM: 80, straightenFlightPath: true };

await test('photogrammetry: pitch -90 identico ao padrao', () => {
  const p = { altitudeM: 80, frontOverlapPct: 80, sideOverlapPct: 70 };
  const a = calculatePhotogrammetry(mini4, p);
  const b = calculatePhotogrammetry(mini4, { ...p, gimbalPitchDeg: -90 });
  assert.deepEqual(a, b);
  assert.equal(a.slantFactor, 1);
  assert.equal(a.thetaDeg, 0);
  assert.equal(a.gsdCenterCm, a.gsdCm);
});

await test('photogrammetry: -60 => slant 1.1547, espacamento +15.5%, GSD nadir no blur', () => {
  const p = { altitudeM: 80, frontOverlapPct: 80, sideOverlapPct: 70 };
  const n = calculatePhotogrammetry(mini4, p);
  const o = calculatePhotogrammetry(mini4, { ...p, gimbalPitchDeg: -60 });
  assert.ok(Math.abs(o.slantFactor - 1.1547) < 1e-4);
  assert.equal(o.thetaDeg, 30);
  assert.ok(Math.abs(o.lineSpacingM / n.lineSpacingM - 1.1547) < 1e-3);
  assert.ok(Math.abs(o.photoDistanceM / n.photoDistanceM - 1.1547) < 1e-3);
  assert.equal(o.gsdCm, n.gsdCm);
  assert.equal(o.blurFreeSpeedMs, n.blurFreeSpeedMs);
  assert.ok(Math.abs(o.gsdCenterCm - n.gsdCm * 1.1547) < 1e-3);
});

await test('geometry: cross_nadir (padrao) preserva malha antiga e marca -90 sem heading', () => {
  const old = generateDoubleGrid(poly, base);
  const explicit = generateDoubleGrid(poly, { ...base, profile: 'cross_nadir' });
  assert.deepEqual(old, explicit);
  assert.equal(old.stats.profile, 'cross_nadir');
  const simple = generateSimpleGrid(poly, base);
  const p1 = old.waypoints.filter((w) => w.passIndex === 1);
  assert.deepEqual(p1.map((w) => [w.lat, w.lon]), simple.waypoints.map((w) => [w.lat, w.lon]));
  assert.ok(old.waypoints.every((w) => w.gimbalPitchDeg === -90 && w.headingDeg === null && w.headingMode === 'followWayline'));
  assert.ok(old.passes.every((p) => p.extensionM === 0 && p.extendedAreaGeoJson === null && p.overshootM === 10));
});

await test('geometry: hybrid => G1 -90 sem heading, G2 -60 diagonal (travel + 45), alternando 180', () => {
  const r = generateDoubleGrid(poly, {
    ...base,
    profile: 'hybrid',
    pass1: { lineSpacingM: 40, speedMs: 7, intervalS: 2 },
    pass2: { lineSpacingM: 46, speedMs: 8, intervalS: 3 }
  });
  const p1 = r.waypoints.filter((w) => w.passIndex === 1);
  const p2 = r.waypoints.filter((w) => w.passIndex === 2);
  assert.ok(p1.length && p2.length);
  assert.ok(p1.every((w) => w.gimbalPitchDeg === -90 && w.headingDeg === null && w.speedMs === 7 && w.intervalS === 2));
  assert.ok(p2.every((w) => w.gimbalPitchDeg === -60 && w.headingMode === 'fixedPerPoint' && w.speedMs === 8 && w.intervalS === 3));
  const l2 = r.lines.filter((l) => l.passIndex === 2);
  assert.ok(l2.length >= 2);
  for (const l of l2) {
    assert.ok(angleDiff(l.headingDeg, l.travelAzimuthDeg + 45) < 0.01);
    assert.ok(l.midpoint && Number.isFinite(l.midpoint.lat));
    assert.ok(p2.filter((w) => w.lineIndex === l.lineIndex).every((w) => w.headingDeg === l.headingDeg));
  }
  for (let i = 1; i < l2.length; i += 1) {
    assert.ok(angleDiff(l2[i].headingDeg, l2[i - 1].headingDeg) > 179);
  }
  const [m1, m2] = r.passes;
  assert.equal(m1.cameraMode, 'nadir');
  assert.equal(m2.cameraMode, 'diagonal');
  assert.equal(m2.lineSpacingM, 46);
  assert.equal(m2.overshootM, 10);
  // Pontas da diagonal: base overshoot + 0.71*d alem do poligono original (via expansao, sem somar de novo)
  const [west, south] = poly.geometry.coordinates[0][0];
  const [east, north] = poly.geometry.coordinates[0][2];
  const mPerDegLon = 111320 * Math.cos((-15.79 * Math.PI) / 180);
  const expected = 10 + 0.71 * m2.extensionM;
  // So linhas que cruzam o poligono original (as da margem lateral batem nos cantos chanfrados)
  const inner = l2.filter((l) => l.start.lat > south && l.start.lat < north);
  assert.ok(inner.length >= 2);
  for (const l of inner) {
    const minLon = Math.min(l.start.lon, l.end.lon);
    const maxLon = Math.max(l.start.lon, l.end.lon);
    assert.ok(Math.abs((west - minLon) * mPerDegLon - expected) < 1, `oeste ${(west - minLon) * mPerDegLon}`);
    assert.ok(Math.abs((maxLon - east) * mPerDegLon - expected) < 1, `leste ${(maxLon - east) * mPerDegLon}`);
  }
  // Margem lateral: mais linhas que a G2 sem extensao
  const noExt = generateDoubleGrid(poly, { ...base, profile: 'hybrid', coverOuterFacades: false, pass2: { lineSpacingM: 46 } });
  assert.ok(l2.length > noExt.lines.filter((l) => l.passIndex === 2).length);
});

await test('geometry: full_oblique => duas grades obliquas, heading = azimute de deslocamento', () => {
  const r = generateDoubleGrid(poly, { ...base, profile: 'full_oblique', obliquePitchDeg: -60 });
  assert.ok(r.waypoints.every((w) => w.gimbalPitchDeg === -60 && w.headingMode === 'followWayline'));
  for (const l of r.lines) {
    assert.ok(angleDiff(l.headingDeg, l.travelAzimuthDeg) < 0.01);
  }
  assert.ok(r.passes.every((p) => p.cameraMode === 'forward' && Math.abs(p.overshootM - (10 + p.extensionM)) < 0.02));
});

await test('geometry: extensao d = 23.09 m (H=80, -60), zero sem fachadas; contorno contem o poligono', () => {
  assert.equal(OBLIQUE_EDGE_FACTOR, 0.5);
  const r = generateDoubleGrid(poly, { ...base, profile: 'hybrid' });
  assert.equal(r.passes[0].extensionM, 0);
  assert.equal(r.passes[0].extendedAreaGeoJson, null);
  assert.ok(Math.abs(r.passes[1].extensionM - 23.09) < 0.01);
  const ring = r.passes[1].extendedAreaGeoJson.geometry.coordinates[0];
  for (const pt of poly.geometry.coordinates[0]) assert.ok(pointInRing(pt, ring));

  const off = generateDoubleGrid(poly, { ...base, profile: 'hybrid', coverOuterFacades: false });
  assert.equal(off.passes[1].extensionM, 0);
  assert.equal(off.passes[1].extendedAreaGeoJson, null);
  assert.equal(off.passes[1].overshootM, 10);
});

await test('geometry: obliquePitchDeg limitado a [-75, -45], invalido => -60', () => {
  const pitchOf = (v) => generateDoubleGrid(poly, { ...base, profile: 'hybrid', obliquePitchDeg: v }).passes[1];
  for (const [v, want] of [[0, -45], ['', -60], [undefined, -60], ['abc', -60], [60, -45], [-90, -75], [-50, -50]]) {
    const p = pitchOf(v);
    assert.equal(p.gimbalPitchDeg, want, `entrada ${v}`);
    assert.ok(Number.isFinite(p.extensionM) && p.extensionM < 50, `extensao ${p.extensionM}`);
  }
});

await test('elevation: densify herda pitch/heading/speed/interval da linha', () => {
  const r = generateDoubleGrid(poly, { ...base, profile: 'hybrid', pass2: { lineSpacingM: 46, speedMs: 8, intervalS: 3 } });
  const dense = densifyWaypointsForTerrain(r.waypoints, 20);
  const samples = dense.filter((w) => w.isTerrainSample && w.passIndex === 2);
  assert.ok(samples.length > 0);
  for (const s of samples) {
    const src = r.waypoints.find((w) => w.lineIndex === s.lineIndex);
    assert.equal(s.gimbalPitchDeg, -60);
    assert.equal(s.headingDeg, src.headingDeg);
    assert.equal(s.headingMode, 'fixedPerPoint');
    assert.equal(s.speedMs, 8);
    assert.equal(s.intervalS, 3);
  }
});

await test('elevation: ponto de mira a H*tan(theta) e alerta de relevo > 15%', () => {
  const wps = [
    { lat: -15.79, lon: -47.88, gimbalPitchDeg: -90, headingDeg: null },
    { lat: -15.79, lon: -47.88, gimbalPitchDeg: -60, headingDeg: 0 },
    { lat: -15.79, lon: -47.88, gimbalPitchDeg: -60, headingDeg: 90 }
  ];
  const look = computeLookPoints(wps, 80);
  assert.deepEqual(look.map((l) => l.index), [1, 2]);
  assert.ok(Math.abs(look[0].distanceM - 46.188) < 0.01);
  assert.ok(look[0].lookLat > -15.79 && Math.abs(look[0].lookLon - -47.88) < 1e-9);
  assert.ok(look[1].lookLon > -47.88);

  assert.equal(RELIEF_ALERT_RATIO, 0.15);
  const ok = evaluateObliqueRelief([{ index: 1, droneGroundM: 100, lookGroundM: 111 }], 80);
  assert.equal(ok.alert, null);
  const bad = evaluateObliqueRelief([
    { index: 1, droneGroundM: 100, lookGroundM: 111 },
    { index: 2, droneGroundM: 100, lookGroundM: 85 }
  ], 80);
  assert.deepEqual(bad.flaggedWaypointIndexes, [2]);
  assert.equal(bad.maxDeltaM, 15);
  assert.equal(bad.maxDeltaPct, 18.8);
  assert.equal(bad.alert.code, 'OBLIQUE_RELIEF');
});

console.log(`\nResumo: ${passed} passou, ${failed} falhou.`);
if (failed > 0) {
  process.exit(1);
}
