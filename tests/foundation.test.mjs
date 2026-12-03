import assert from 'node:assert/strict';

import { BUILTIN_DRONES, getAvgPhotoMb, getDroneByKey, validateCustomDrone } from '../js/drones.js';
import {
  listDroneValidations,
  saveDroneValidation,
  saveCustomDrone,
  saveMission
} from '../js/storage.js';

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

// Fake minimo do supabase-js: registra cada chamada do builder e resolve com `result`.
function fakeClient(result = { data: null, error: null }) {
  const calls = [];
  const builder = {
    then(resolve, reject) {
      return Promise.resolve(result).then(resolve, reject);
    }
  };
  for (const method of ['select', 'eq', 'order', 'insert', 'update', 'upsert', 'delete', 'single']) {
    builder[method] = (...args) => {
      calls.push([method, ...args]);
      return builder;
    };
  }
  return {
    calls,
    from(table) {
      calls.push(['from', table]);
      return builder;
    }
  };
}

const BASE_CUSTOM = {
  name: 'Custom X',
  sensor_width_mm: 13.2,
  sensor_height_mm: 8.8,
  focal_length_mm: 8.8,
  image_width_px: 5472,
  image_height_px: 3648,
  max_flight_time_min: 25,
  max_safe_speed_ms: 10
};

await test('builtins trazem avg_photo_mb = megapixels * 0.5 (0.1)', () => {
  for (const drone of BUILTIN_DRONES) {
    const expected = Math.round((drone.image_width_px * drone.image_height_px / 1e6) * 0.5 * 10) / 10;
    assert.equal(drone.avg_photo_mb, expected, drone.drone_key);
  }
  assert.equal(getDroneByKey('dji-mini-4-pro').avg_photo_mb, 6.1);
});

await test('getAvgPhotoMb usa o campo ou cai na heuristica', () => {
  assert.equal(getAvgPhotoMb({ avg_photo_mb: 9.5, image_width_px: 4000, image_height_px: 3000 }), 9.5);
  assert.equal(getAvgPhotoMb({ avg_photo_mb: null, image_width_px: 4000, image_height_px: 3000 }), 6);
  assert.equal(getAvgPhotoMb({ avg_photo_mb: 0, image_width_px: 4000, image_height_px: 3000 }), 6);
  assert.equal(getAvgPhotoMb({ image_width_px: 4000, image_height_px: 3000 }), 6);
});

await test('validateCustomDrone aceita avg_photo_mb opcional e valida faixa', () => {
  const without = validateCustomDrone(BASE_CUSTOM);
  assert.equal(without.valid, true);
  assert.equal(without.normalized.avg_photo_mb, null);
  assert.ok(Math.abs(getAvgPhotoMb(without.normalized) - 9.98) < 0.01);

  const withMb = validateCustomDrone({ ...BASE_CUSTOM, avg_photo_mb: '8.5' });
  assert.equal(withMb.valid, true);
  assert.equal(withMb.normalized.avg_photo_mb, 8.5);

  assert.equal(validateCustomDrone({ ...BASE_CUSTOM, avg_photo_mb: '' }).valid, true);
  assert.equal(validateCustomDrone({ ...BASE_CUSTOM, avg_photo_mb: 0.05 }).valid, false);
  assert.equal(validateCustomDrone({ ...BASE_CUSTOM, avg_photo_mb: 500 }).valid, false);
  assert.equal(validateCustomDrone({ ...BASE_CUSTOM, avg_photo_mb: 'abc' }).valid, false);
});

await test('listDroneValidations filtra por user_id', async () => {
  const client = fakeClient({ data: [{ drone_key: 'dji-mini-4-pro', logic_version: 1 }], error: null });
  const rows = await listDroneValidations(client, 'user-1');
  assert.equal(rows.length, 1);
  assert.deepEqual(client.calls[0], ['from', 'ppr_drone_validations']);
  assert.ok(client.calls.some((c) => c[0] === 'eq' && c[1] === 'user_id' && c[2] === 'user-1'));
  await assert.rejects(() => listDroneValidations(client, ''));
});

await test('saveDroneValidation faz upsert na chave unica com user_id', async () => {
  const client = fakeClient({ data: { id: 'v1' }, error: null });
  const saved = await saveDroneValidation(client, 'user-1', {
    drone_key: ' dji-mini-4-pro ',
    logic_version: 1,
    note: '  ok no campo '
  });
  assert.deepEqual(saved, { id: 'v1' });
  const upsert = client.calls.find((c) => c[0] === 'upsert');
  assert.equal(upsert[1].user_id, 'user-1');
  assert.equal(upsert[1].drone_key, 'dji-mini-4-pro');
  assert.equal(upsert[1].logic_version, 1);
  assert.equal(upsert[1].note, 'ok no campo');
  assert.ok(typeof upsert[1].validated_at === 'string');
  assert.deepEqual(upsert[2], { onConflict: 'user_id,drone_key,logic_version' });

  await saveDroneValidation(client, 'user-1', { drone_key: 'x', logic_version: 2 });
  assert.equal(client.calls.filter((c) => c[0] === 'upsert')[1][1].note, null);

  await assert.rejects(() => saveDroneValidation(client, 'user-1', { drone_key: '', logic_version: 1 }));
  await assert.rejects(() => saveDroneValidation(client, 'user-1', { drone_key: 'x', logic_version: 0 }));
  await assert.rejects(() => saveDroneValidation({}, 'user-1', { drone_key: 'x', logic_version: 1 }));
});

await test('saveCustomDrone envia avg_photo_mb (numero ou null)', async () => {
  const client = fakeClient({ data: {}, error: null });
  await saveCustomDrone(client, 'user-1', { ...BASE_CUSTOM, avg_photo_mb: 7.25 });
  await saveCustomDrone(client, 'user-1', BASE_CUSTOM);
  const inserts = client.calls.filter((c) => c[0] === 'insert');
  assert.equal(inserts[0][1].avg_photo_mb, 7.25);
  assert.equal(inserts[1][1].avg_photo_mb, null);
  await assert.rejects(() => saveCustomDrone(client, 'user-1', { ...BASE_CUSTOM, avg_photo_mb: -1 }));

  await saveCustomDrone(client, 'user-1', { ...BASE_CUSTOM, id: 'p1' });
  assert.ok(client.calls.some((c) => c[0] === 'eq' && c[1] === 'user_id' && c[2] === 'user-1'));
});

await test('saveMission preserva as novas chaves de flight_params', async () => {
  const client = fakeClient({ data: {}, error: null });
  const flightParams = {
    doubleGridProfile: 'hybrid',
    obliquePitchDeg: -60,
    coverOuterFacades: true,
    exportFormat: 'single',
    includeValidationMission: true
  };
  await saveMission(client, 'user-1', {
    name: 'M',
    mission_type: 'double_grid',
    drone_key: 'dji-mini-4-pro',
    area_geojson: {},
    flight_params: flightParams,
    summary_metrics: {}
  });
  const insert = client.calls.find((c) => c[0] === 'insert');
  assert.deepEqual(insert[1].flight_params, flightParams);
});

console.log(`\nResumo: ${passed} passou, ${failed} falhou.`);
if (failed > 0) {
  process.exit(1);
}
