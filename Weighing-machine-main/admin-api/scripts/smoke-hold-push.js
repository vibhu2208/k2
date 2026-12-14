'use strict';

/**
 * Live DB smoke for hold-until-push.
 * Creates a disposable remote trip, attaches photo keys, verifies PC filter,
 * pushes, verifies eligibility + no re-park, then deletes the trip + mirror.
 *
 * Usage (from admin-api): node scripts/smoke-hold-push.js
 */

const { query, getSiteId } = require('../src/db');
const {
  buildCreatePayload,
  createRemoteTrip,
  attachPhotos,
  pushRemoteTrips,
  runOutTimeRelease,
  deleteRemoteTrip,
  isHeldFromSync,
} = require('../src/services/remoteTripService');
const { getList } = require('../src/services/settingsService');

const SMOKE_SLIP = 'WB9998';

function pcWouldImport(row) {
  if (!row) return false;
  if (row.hold_until_push) return false;
  const releaseOk = !row.release_at || new Date(row.release_at).getTime() <= Date.now();
  if (!releaseOk) return false;
  const outOk =
    !row.timestamp_out ||
    new Date(row.timestamp_out).getTime() <= Date.now() ||
    Boolean(row.sync_released_at);
  if (!outOk) return false;
  return row.synced_to_local === false;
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

async function fetchTrip(id) {
  const res = await query(`SELECT * FROM remote_trips WHERE id = $1`, [id]);
  return res.rows[0] || null;
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function main() {
  const report = [];
  const step = (name, ok, detail = '') => {
    report.push({ name, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  };

  console.log(`[smoke-hold-push] site=${getSiteId()} slip=${SMOKE_SLIP}`);

  // Schema
  const cols = await query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'remote_trips'
       AND column_name IN ('hold_until_push', 'sync_released_at', 'release_at')`,
  );
  const colSet = new Set(cols.rows.map((r) => r.column_name));
  step('schema has hold_until_push', colSet.has('hold_until_push'));
  step('schema has sync_released_at', colSet.has('sync_released_at'));
  step('schema has release_at', colSet.has('release_at'));

  await cleanup();

  const lists = await loadLists();
  const material = lists.materials[0] || 'RDF';
  const customer = lists.customers[0] || 'MCG';
  const destination = lists.destinations[0] || 'PALI';
  const operator = lists.operators[0] || 'MANISH';

  const body = {
    slip_number: SMOKE_SLIP,
    truck_number: 'HR38SM9998',
    customer_name: customer,
    destination,
    material,
    operator_name: operator,
    vehicle_type: 'HYWA',
    ticket_status: 'CLOSED',
    tare_weight: 12100,
    gross_weight: 28100,
    timestamp_in: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    timestamp_out: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(),
    replace_existing: true,
  };

  const payload = buildCreatePayload(body, lists);
  step(
    'buildCreatePayload holds closed trip',
    payload.hold_until_push === true &&
      payload.synced_to_local === true &&
      payload.mcg_status === 'waiting',
    JSON.stringify({
      hold_until_push: payload.hold_until_push,
      synced_to_local: payload.synced_to_local,
      mcg_status: payload.mcg_status,
    }),
  );

  let trip;
  try {
    trip = await createRemoteTrip(query, body, { lists, skipReconcile: true });
  } catch (err) {
    step('createRemoteTrip', false, err.message);
    throw err;
  }
  step(
    'createRemoteTrip sets hold flags',
    Boolean(trip?.id) &&
      trip.hold_until_push === true &&
      trip.synced_to_local === true &&
      isHeldFromSync(trip),
    `id=${trip?.id} slip=${trip?.slip_number}`,
  );
  step('PC filter ignores held trip', pcWouldImport(trip) === false);

  // Mirror visibility (admin reports) — should exist while held
  const mirror = await query(
    `SELECT slip_number, truck_number, tare_weight, gross_weight
     FROM transactions_mirror
     WHERE site_id = $1 AND UPPER(slip_number) = $2`,
    [getSiteId(), SMOKE_SLIP],
  );
  step(
    'mirror row present while held (admin still sees trip)',
    mirror.rows.length === 1 && mirror.rows[0].truck_number === 'HR38SM9998',
    `rows=${mirror.rows.length}`,
  );

  const photoKeys = [
    { slot: 1, pass: 'arrival', key: `remote-trips/${SMOKE_SLIP}/arrival_1.jpg` },
    { slot: 2, pass: 'arrival', key: `remote-trips/${SMOKE_SLIP}/arrival_2.jpg` },
    { slot: 1, pass: 'departure', key: `remote-trips/${SMOKE_SLIP}/departure_1.jpg` },
  ];
  const withPhotos = await attachPhotos(query, trip.id, photoKeys);
  step(
    'attachPhotos keeps hold + stores keys (no early release)',
    withPhotos.hold_until_push === true &&
      withPhotos.synced_to_local === true &&
      withPhotos.arrival_photo_1 === photoKeys[0].key &&
      withPhotos.arrival_photo_2 === photoKeys[1].key &&
      withPhotos.departure_photo_1 === photoKeys[2].key,
  );
  step('PC still ignores after photos', pcWouldImport(withPhotos) === false);

  // Snapshot fields that must survive push
  const before = await fetchTrip(trip.id);
  const snapshot = {
    truck_number: before.truck_number,
    tare_weight: Number(before.tare_weight),
    gross_weight: Number(before.gross_weight),
    material: before.material,
    arrival_photo_1: before.arrival_photo_1,
    arrival_photo_2: before.arrival_photo_2,
    departure_photo_1: before.departure_photo_1,
    timestamp_in: new Date(before.timestamp_in).toISOString(),
    timestamp_out: new Date(before.timestamp_out).toISOString(),
  };

  const push = await pushRemoteTrips(query, [trip.id]);
  step(
    'pushRemoteTrips releases held trip',
    push.summary.pushed === 1 && push.summary.skipped === 0,
    JSON.stringify(push.summary),
  );

  const afterPush = await fetchTrip(trip.id);
  step(
    'after push: flags cleared, photos/weights intact',
    afterPush.hold_until_push === false &&
      afterPush.synced_to_local === false &&
      afterPush.sync_released_at != null &&
      afterPush.arrival_photo_1 === snapshot.arrival_photo_1 &&
      afterPush.arrival_photo_2 === snapshot.arrival_photo_2 &&
      afterPush.departure_photo_1 === snapshot.departure_photo_1 &&
      afterPush.truck_number === snapshot.truck_number &&
      Number(afterPush.tare_weight) === snapshot.tare_weight &&
      Number(afterPush.gross_weight) === snapshot.gross_weight &&
      afterPush.material === snapshot.material,
  );
  step(
    'PC filter accepts pushed trip even with future timestamp_out',
    pcWouldImport(afterPush) === true,
    `out=${afterPush.timestamp_out} released=${afterPush.sync_released_at}`,
  );

  // Collision: already-on-PC skip
  await query(`UPDATE remote_trips SET local_id = 'smoke-local' WHERE id = $1`, [trip.id]);
  // re-hold artificially to see if push would wipe local_id
  await query(
    `UPDATE remote_trips
     SET hold_until_push = true, synced_to_local = true, mcg_status = 'waiting'
     WHERE id = $1`,
    [trip.id],
  );
  const skipPush = await pushRemoteTrips(query, [trip.id]);
  const afterSkip = await fetchTrip(trip.id);
  step(
    'push skips local_id rows without wiping local_id/photos',
    skipPush.summary.pushed === 0 &&
      afterSkip.local_id === 'smoke-local' &&
      afterSkip.arrival_photo_1 === snapshot.arrival_photo_1,
    JSON.stringify(skipPush.summary),
  );

  // Restore to pushed-but-not-imported for re-park check
  await query(
    `UPDATE remote_trips
     SET local_id = NULL,
         hold_until_push = false,
         synced_to_local = false,
         sync_released_at = now(),
         mcg_status = 'pending'
     WHERE id = $1`,
    [trip.id],
  );

  await runOutTimeRelease(query);
  const afterWorker = await fetchTrip(trip.id);
  step(
    'out-time worker does not re-park manually pushed trip',
    afterWorker.synced_to_local === false &&
      afterWorker.hold_until_push === false &&
      afterWorker.sync_released_at != null &&
      afterWorker.arrival_photo_1 === snapshot.arrival_photo_1,
  );

  // Idempotent push
  const again = await pushRemoteTrips(query, [trip.id]);
  step('second push is idempotent (skipped)', again.summary.pushed === 0);

  // Selective: ensure unrelated held trip not touched — create sibling briefly
  const siblingBody = {
    ...body,
    slip_number: 'WB9997',
    truck_number: 'HR38SM9997',
    replace_existing: true,
  };
  await query(`DELETE FROM remote_trips WHERE UPPER(slip_number) = 'WB9997'`);
  await query(
    `DELETE FROM transactions_mirror WHERE site_id = $1 AND UPPER(slip_number) = 'WB9997'`,
    [getSiteId()],
  );
  const sibling = await createRemoteTrip(query, siblingBody, { lists, skipReconcile: true });
  const selective = await pushRemoteTrips(query, [trip.id]); // trip not held anymore
  const siblingAfter = await fetchTrip(sibling.id);
  step(
    'selective push leaves other held trips untouched',
    siblingAfter.hold_until_push === true && selective.summary.pushed === 0,
  );

  // Cleanup both
  await deleteRemoteTrip(query, sibling.id);
  await deleteRemoteTrip(query, trip.id);
  const gone = await query(
    `SELECT slip_number FROM remote_trips WHERE UPPER(slip_number) = ANY($1::text[])`,
    [[SMOKE_SLIP, 'WB9997']],
  );
  step('cleanup removed smoke trips', gone.rows.length === 0);

  const failed = report.filter((r) => !r.ok);
  console.log('\n---');
  console.log(`Results: ${report.length - failed.length}/${report.length} passed`);
  if (failed.length) {
    console.error('Failed steps:', failed.map((f) => f.name).join(', '));
    process.exitCode = 1;
  } else {
    console.log('Live hold/push smoke OK — no data loss detected on disposable slips.');
  }
}

main().catch((err) => {
  console.error('smoke-hold-push crashed:', err);
  cleanup().finally(() => {
    process.exitCode = 1;
  });
});
