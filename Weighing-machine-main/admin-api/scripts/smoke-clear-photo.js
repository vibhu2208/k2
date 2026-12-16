'use strict';

/**
 * Live DB smoke for clearPhotos.
 * Creates a disposable remote trip with photo keys, clears one slot, verifies
 * other slots remain, then deletes the trip + mirror.
 *
 * Usage (from admin-api): node scripts/smoke-clear-photo.js
 */

const { query, getSiteId } = require('../src/db');
const {
  createRemoteTrip,
  attachPhotos,
  clearPhotos,
  deleteRemoteTrip,
  getRemoteTrip,
} = require('../src/services/remoteTripService');
const { getList } = require('../src/services/settingsService');

const SMOKE_SLIP = 'WB9997';

function step(ok, label, detail) {
  const mark = ok ? 'PASS' : 'FAIL';
  console.log(`${mark}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) throw new Error(label);
}

async function loadLists() {
  const [materials, customers, destinations, operators] = await Promise.all([
    getList('materials'),
    getList('customers'),
    getList('destinations'),
    getList('operators'),
  ]);
  return { materials, customers, destinations, operators };
}

async function cleanup() {
  await query(`DELETE FROM remote_trips WHERE UPPER(slip_number) = $1`, [SMOKE_SLIP]);
  await query(
    `DELETE FROM transactions_mirror WHERE site_id = $1 AND UPPER(slip_number) = $2`,
    [getSiteId(), SMOKE_SLIP],
  );
}

async function main() {
  console.log(`[smoke-clear-photo] site=${getSiteId()} slip=${SMOKE_SLIP}`);
  await cleanup();

  const lists = await loadLists();
  const material = lists.materials[0] || 'STONE';
  const customer = lists.customers[0] || 'TEST CUSTOMER';
  const destination = lists.destinations[0] || 'TEST DEST';
  const operator = lists.operators[0] || 'TEST OP';

  const trip = await createRemoteTrip(query, {
    slip_number: SMOKE_SLIP,
    truck_number: 'HR38AH9997',
    vehicle_type: 'TRUCK',
    material,
    customer_name: customer,
    destination,
    operator_name: operator,
    tare_weight: 10000,
    gross_weight: 25000,
    timestamp_in: new Date(Date.now() - 3600000).toISOString(),
    timestamp_out: new Date().toISOString(),
    ticket_status: 'CLOSED',
  });
  step(Boolean(trip?.id), 'createRemoteTrip', `id=${trip.id}`);

  const keys = [
    { pass: 'arrival', slot: 1, key: `remote-trips/${SMOKE_SLIP}/arrival_1.jpg` },
    { pass: 'arrival', slot: 2, key: `remote-trips/${SMOKE_SLIP}/arrival_2.jpg` },
    { pass: 'departure', slot: 1, key: `remote-trips/${SMOKE_SLIP}/departure_1.jpg` },
  ];
  const withPhotos = await attachPhotos(query, trip.id, keys);
  step(
    withPhotos.arrival_photo_1 === keys[0].key &&
      withPhotos.arrival_photo_2 === keys[1].key &&
      withPhotos.departure_photo_1 === keys[2].key,
    'attachPhotos stores all three keys',
  );

  const cleared = await clearPhotos(query, trip.id, [{ pass: 'arrival', slot: 2 }]);
  step(cleared.cleared.includes('arrival_photo_2'), 'clearPhotos reports cleared col');
  step(cleared.trip.arrival_photo_2 == null, 'clearPhotos nulls arrival_photo_2');
  step(
    cleared.trip.arrival_photo_1 === keys[0].key && cleared.trip.departure_photo_1 === keys[2].key,
    'clearPhotos keeps other slots',
  );

  const mirror = await query(
    `SELECT arrival_photo_1, arrival_photo_2, departure_photo_1
     FROM transactions_mirror
     WHERE site_id = $1 AND UPPER(slip_number) = UPPER($2)
     LIMIT 1`,
    [getSiteId(), SMOKE_SLIP],
  );
  const m = mirror.rows[0];
  step(Boolean(m), 'mirror row exists after clear');
  step(m.arrival_photo_2 == null, 'mirror arrival_photo_2 cleared');
  step(
    m.arrival_photo_1 === keys[0].key && m.departure_photo_1 === keys[2].key,
    'mirror keeps other photo keys',
  );

  const noop = await clearPhotos(query, trip.id, [{ pass: 'arrival', slot: 2 }]);
  step(noop.cleared.length === 0, 'second clear reports no-op');
  step(noop.trip.arrival_photo_2 == null, 'second clear is idempotent');

  const reloaded = await getRemoteTrip(query, trip.id);
  step(reloaded.arrival_photo_2 == null, 'reload still shows cleared slot');

  await deleteRemoteTrip(query, trip.id, { siteId: getSiteId() });
  step(true, 'cleanup deleteRemoteTrip');
  console.log('[smoke-clear-photo] OK');
}

main().catch(async (err) => {
  console.error('[smoke-clear-photo] FAILED', err.message);
  try {
    await cleanup();
  } catch (_) {
    /* ignore */
  }
  process.exit(1);
});
