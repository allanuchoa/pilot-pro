import assert from 'node:assert/strict';

import { getDroneByKey } from '../js/drones.js';
import { calculatePhotogrammetry } from '../js/photogrammetry.js';
import { generateDoubleGrid } from '../js/geometry.js';
import { buildYawArrows } from '../js/map-controller.js';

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

function rect(centerLat, centerLon, widthM, heightM) {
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

function route(profile) {
  const drone = getDroneByKey('dji-mini-4-pro');
  const p1 = calculatePhotogrammetry(drone, { altitudeM: 80, gimbalPitchDeg: profile === 'full_oblique' ? -60 : -90 });
  const p2 = calculatePhotogrammetry(drone, { altitudeM: 80, gimbalPitchDeg: profile === 'cross_nadir' ? -90 : -60 });
  const pass = (p) => ({ lineSpacingM: p.lineSpacingM, speedMs: p.flightSpeedMs, intervalS: p.intervalS });
  return generateDoubleGrid(rect(-3.96, -38.37, 300, 200), {
    profile, obliquePitchDeg: -60, coverOuterFacades: true, altitudeM: 80, angleDeg: 0,
    pass1: pass(p1), pass2: pass(p2)
  });
}

const angleDiff = (a, b) => {
  const d = Math.abs((((a - b) % 360) + 360) % 360);
  return d > 180 ? 360 - d : d;
};

await test('Setas de yaw usam o mesmo headingDeg dos waypoints (fonte do WPML), uma por linha obliqua', () => {
  const r = route('hybrid');
  const arrows = buildYawArrows(r.lines, r.waypoints);
  const g2Lines = r.lines.filter((l) => l.passIndex === 2);
  assert.equal(arrows.length, g2Lines.length);
  for (const arrow of arrows) {
    assert.equal(arrow.passIndex, 2);
    r.waypoints.filter((wp) => wp.lineIndex === arrow.lineIndex).forEach((wp) => {
      assert.equal(wp.headingDeg, arrow.rotationDeg);
    });
  }
});

await test('Hibrido: setas da G2 a +-45 do eixo da linha, alternando ida/volta', () => {
  const r = route('hybrid');
  const arrows = buildYawArrows(r.lines, r.waypoints);
  const lineByIdx = new Map(r.lines.map((l) => [l.lineIndex, l]));
  arrows.forEach((a) => assert.equal(angleDiff(a.rotationDeg, lineByIdx.get(a.lineIndex).travelAzimuthDeg), 45));
  for (let i = 1; i < arrows.length; i += 1) {
    assert.ok(Math.abs(angleDiff(arrows[i].rotationDeg, arrows[i - 1].rotationDeg) - 180) < 1);
  }
});

await test('Obliquo Completo: setas nas duas grades olhando para frente; Cruzado: nenhuma seta', () => {
  const full = route('full_oblique');
  const arrows = buildYawArrows(full.lines, full.waypoints);
  assert.equal(arrows.length, full.lines.length);
  const lineByIdx = new Map(full.lines.map((l) => [l.lineIndex, l]));
  arrows.forEach((a) => assert.ok(angleDiff(a.rotationDeg, lineByIdx.get(a.lineIndex).travelAzimuthDeg) < 0.5));

  const cross = route('cross_nadir');
  assert.equal(buildYawArrows(cross.lines, cross.waypoints).length, 0);
});

console.log(`\nResumo: ${passed} passou, ${failed} falhou.`);
if (failed > 0) {
  process.exit(1);
}
