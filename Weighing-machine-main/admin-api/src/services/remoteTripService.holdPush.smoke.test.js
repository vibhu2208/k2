'use strict';

/**
 * In-depth smoke test for hold-until-push → attach photos → push → no re-park.
 * Uses an in-memory remote_trips store that understands the SQL shapes this
 * feature issues, so we can assert state transitions without RDS.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildCreatePayload,
  pushRemoteTrips,
  runOutTimeRelease,
  attachPhotos,
  resyncRemoteTrip,
  isHeldFromSync,
} = require('./remoteTripService');

const LISTS = {
  materials: ['RDF'],
  customers: ['MCG'],
  destinations: ['PALI'],
  operators: ['MANISH'],
};

function futureIso(msAhead) {
  return new Date(Date.now() + msAhead).toISOString();
}

function pastIso(msAgo) {
  return new Date(Date.now() - msAgo).toISOString();
}

function closedBody(overrides = {}) {
  return {
    truck_number: 'HR38AL9999',
    customer_name: 'MCG',
    destination: 'PALI',
    material: 'RDF',
    operator_name: 'MANISH',
    vehicle_type: 'HYWA',
    ticket_status: 'CLOSED',
    tare_weight: 12000,
    gross_weight: 28000,
    timestamp_in: pastIso(2 * 60 * 60 * 1000),
    timestamp_out: futureIso(3 * 60 * 60 * 1000), // still in the future
    slip_number: 'WB9991',
    ...overrides,
  };
}

/** Minimal SQL-aware store covering the hold/push/out-time/photo paths. */
function makeStore(seedRows = []) {
  const trips = new Map(seedRows.map((r) => [r.id, { ...r }]));
  const notifies = [];
  const mirrorUpserts = [];

  const queryFn = async (sql, params = []) => {
    const text = String(sql);

    if (/information_schema\.columns/.test(text)) {
      return {
        rows: [
          { column_name: 'release_at', is_nullable: 'YES' },
          { column_name: 'hold_until_push', is_nullable: 'NO' },
          { column_name: 'sync_released_at', is_nullable: 'YES' },
          { column_name: 'ticket_status', is_nullable: 'NO' },
          { column_name: 'tare_weight', is_nullable: 'YES' },
          { column_name: 'gross_weight', is_nullable: 'YES' },
          { column_name: 'timestamp_out', is_nullable: 'YES' },
          { column_name: 'company', is_nullable: 'NO' },
        ],
      };
    }

    if (/ALTER TABLE|CREATE INDEX/.test(text)) return { rows: [] };

    if (/SELECT \* FROM remote_trips WHERE id/.test(text)) {
      const row = trips.get(params[0]);
      return { rows: row ? [{ ...row }] : [] };
    }

    // Out-time park (legacy only)
    if (/SET synced_to_local = true,\s*release_at = timestamp_out/i.test(text)) {
      let n = 0;
      for (const row of trips.values()) {
        const outMs = row.timestamp_out ? new Date(row.timestamp_out).getTime() : NaN;
        if (
          row.synced_to_local === false &&
          !row.local_id &&
          Number.isFinite(outMs) &&
          outMs > Date.now() &&
          !row.hold_until_push &&
          !row.sync_released_at
        ) {
          row.synced_to_local = true;
          row.release_at = row.timestamp_out;
          if (!row.mcg_status || row.mcg_status === 'pending') row.mcg_status = 'waiting';
          n += 1;
        }
      }
      return { rows: [], rowCount: n };
    }

    // Out-time release due
    if (
      /SET synced_to_local = false,\s*release_at = NULL/i.test(text) &&
      /release_at <= now\(\)/i.test(text) &&
      /hold_until_push/i.test(text) &&
      !/sync_released_at = now\(\)/i.test(text)
    ) {
      const released = [];
      for (const row of trips.values()) {
        const rel = row.release_at ? new Date(row.release_at).getTime() : NaN;
        if (
          Number.isFinite(rel) &&
          rel <= Date.now() &&
          !row.local_id &&
          !row.hold_until_push
        ) {
          row.synced_to_local = false;
          row.release_at = null;
          if (row.mcg_status === 'waiting') row.mcg_status = 'pending';
          released.push({ id: row.id, slip_number: row.slip_number });
        }
      }
      return { rows: released };
    }

    // Push release
    if (/sync_released_at = now\(\)/i.test(text) && /hold_until_push = false/i.test(text)) {
      const ids = params[0] || [];
      const pushed = [];
      for (const id of ids) {
        const row = trips.get(id);
        if (!row || row.local_id) continue;
        const held =
          row.hold_until_push ||
          (row.release_at && new Date(row.release_at).getTime() > Date.now()) ||
          (row.synced_to_local && row.mcg_status === 'waiting');
        if (!held) continue;
        row.synced_to_local = false;
        row.release_at = null;
        row.hold_until_push = false;
        row.sync_released_at = new Date().toISOString();
        row.synced_at = null;
        if (!row.mcg_status || row.mcg_status === 'waiting') row.mcg_status = 'pending';
        pushed.push({
          id: row.id,
          slip_number: row.slip_number,
          truck_number: row.truck_number,
        });
      }
      return { rows: pushed };
    }

    // Photo attach UPDATE ... RETURNING *
    if (/UPDATE remote_trips SET/.test(text) && /RETURNING \*/.test(text)) {
      const id = params[0];
      const row = trips.get(id);
      if (!row) return { rows: [] };
      // Parse "col = $n" assignments from SET clause (best-effort for smoke).
      const setChunk = text.split(/SET/i)[1].split(/WHERE/i)[0];
      const assigns = [...setChunk.matchAll(/(\w+)\s*=\s*\$(\d+)/g)];
      for (const [, col, idx] of assigns) {
        if (col === 'synced_to_local') {
          row.synced_to_local = false;
          continue;
        }
        const val = params[Number(idx) - 1];
        row[col] = val;
      }
      return { rows: [{ ...row }] };
    }

    if (/pg_notify/.test(text)) {
      notifies.push(String(params[0]));
      return { rows: [] };
    }

    // Mirror / photo force helpers used by attachPhotos — no-op for smoke.
    if (
      /transactions_mirror|DELETE FROM|INSERT INTO transactions_mirror|forceMirror|sites\//i.test(
        text,
      ) ||
      /UPDATE transactions_mirror/i.test(text)
    ) {
      mirrorUpserts.push(text.slice(0, 80));
      return { rows: [] };
    }

    throw new Error(`smoke store unexpected sql: ${text.slice(0, 180)}`);
  };

  return {
    trips,
    notifies,
    mirrorUpserts,
    queryFn,
    seed(row) {
      trips.set(row.id, { ...row });
    },
    get(id) {
      return trips.get(id);
    },
  };
}

/** Mirrors RemoteTripSyncService.loadPendingRows filter (new schema). */
function pcWouldImport(row) {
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

test('smoke: create payload holds closed trip (even with past or future out)', () => {
  const future = buildCreatePayload(closedBody(), LISTS);
  assert.equal(future.hold_until_push, true);
  assert.equal(future.synced_to_local, true);
  assert.equal(future.mcg_status, 'waiting');
  assert.equal(future.release_at, null);
  assert.ok(isHeldFromSync(future));

  const past = buildCreatePayload(
    closedBody({
      timestamp_in: pastIso(4 * 60 * 60 * 1000),
      timestamp_out: pastIso(60 * 60 * 1000),
    }),
    LISTS,
  );
  assert.equal(past.hold_until_push, true);
  assert.equal(past.synced_to_local, true);
});

test('smoke: open + cancelled tickets are not held for push', () => {
  const open = buildCreatePayload(
    {
      truck_number: 'HR38AL9999',
      customer_name: 'MCG',
      destination: 'PALI',
      material: 'RDF',
      operator_name: 'MANISH',
      vehicle_type: 'HYWA',
      ticket_status: 'OPEN',
      // Open HYWA: gross only, no tare / out time.
      gross_weight: 28000,
      timestamp_in: pastIso(60_000),
    },
    LISTS,
  );
  assert.notEqual(open.hold_until_push, true);
  assert.equal(open.mcg_status, 'skipped');

  const cancelled = buildCreatePayload(
    {
      truck_number: 'CANCEL',
      customer_name: 'CANCEL',
      destination: 'CANCEL',
      material: 'CANCEL',
      operator_name: 'CANCEL',
      vehicle_type: 'HYWA',
      ticket_status: 'CANCELLED',
      tare_weight: 0,
      gross_weight: 0,
      timestamp_in: pastIso(60_000),
      timestamp_out: pastIso(60_000),
    },
    LISTS,
  );
  assert.notEqual(cancelled.hold_until_push, true);
  assert.equal(cancelled.mcg_status, 'skipped');
});

test('smoke: hold → attach photos (keys kept, no PC notify) → push → PC eligible → no re-park', async () => {
  const payload = buildCreatePayload(closedBody({ slip_number: 'WB9991' }), LISTS);
  const store = makeStore();
  store.seed({
    id: 'rt-smoke-1',
    slip_number: 'WB9991',
    truck_number: payload.truck_number,
    ...payload,
    local_id: null,
    synced_at: null,
    sync_released_at: null,
    arrival_photo_1: null,
    arrival_photo_2: null,
    departure_photo_1: null,
    departure_photo_2: null,
    created_at: new Date().toISOString(),
  });

  // 1) Held: PC must not import
  assert.equal(pcWouldImport(store.get('rt-smoke-1')), false);
  assert.ok(isHeldFromSync(store.get('rt-smoke-1')));

  // 2) Attach photos while held — keys must persist, no notify
  const photoKey = 'remote-trips/WB9991/arrival_1.jpg';
  const afterPhotos = await attachPhotos(store.queryFn, 'rt-smoke-1', [
    { slot: 1, pass: 'arrival', key: photoKey },
    { slot: 1, pass: 'departure', key: 'remote-trips/WB9991/departure_1.jpg' },
  ]);
  assert.equal(afterPhotos.arrival_photo_1, photoKey);
  assert.equal(afterPhotos.departure_photo_1, 'remote-trips/WB9991/departure_1.jpg');
  assert.equal(afterPhotos.hold_until_push, true);
  assert.equal(afterPhotos.synced_to_local, true);
  assert.equal(store.notifies.length, 0, 'must not notify PC while held');
  assert.equal(pcWouldImport(store.get('rt-smoke-1')), false);

  // Photo keys must still be present after later push (no data loss)
  const beforePushPhotos = {
    a1: store.get('rt-smoke-1').arrival_photo_1,
    d1: store.get('rt-smoke-1').departure_photo_1,
    truck: store.get('rt-smoke-1').truck_number,
    slip: store.get('rt-smoke-1').slip_number,
    tare: store.get('rt-smoke-1').tare_weight,
    gross: store.get('rt-smoke-1').gross_weight,
    tin: store.get('rt-smoke-1').timestamp_in,
    tout: store.get('rt-smoke-1').timestamp_out,
  };

  // 3) Resync while held must refuse (collision guard)
  await assert.rejects(() => resyncRemoteTrip(store.queryFn, 'rt-smoke-1'), /held|push/i);

  // 4) Push selected slip
  const pushed = await pushRemoteTrips(store.queryFn, ['rt-smoke-1']);
  assert.equal(pushed.summary.pushed, 1);
  assert.equal(store.notifies.includes('rt-smoke-1'), true);

  const afterPush = store.get('rt-smoke-1');
  assert.equal(afterPush.hold_until_push, false);
  assert.equal(afterPush.synced_to_local, false);
  assert.ok(afterPush.sync_released_at);
  assert.equal(afterPush.arrival_photo_1, beforePushPhotos.a1);
  assert.equal(afterPush.departure_photo_1, beforePushPhotos.d1);
  assert.equal(afterPush.truck_number, beforePushPhotos.truck);
  assert.equal(afterPush.slip_number, beforePushPhotos.slip);
  assert.equal(afterPush.tare_weight, beforePushPhotos.tare);
  assert.equal(afterPush.gross_weight, beforePushPhotos.gross);
  assert.equal(afterPush.timestamp_in, beforePushPhotos.tin);
  assert.equal(afterPush.timestamp_out, beforePushPhotos.tout);
  assert.equal(pcWouldImport(afterPush), true, 'PC must import after push even if out is future');

  // 5) Out-time worker must NOT re-park a manually pushed trip
  await runOutTimeRelease(store.queryFn);
  const afterWorker = store.get('rt-smoke-1');
  assert.equal(afterWorker.synced_to_local, false, 'must not re-park after push');
  assert.equal(afterWorker.hold_until_push, false);
  assert.ok(afterWorker.sync_released_at);
  assert.equal(afterWorker.arrival_photo_1, photoKey, 'photos must survive out-time tick');
  assert.equal(pcWouldImport(afterWorker), true);

  // 6) Idempotent second push → skipped, photos intact
  store.notifies.length = 0;
  const again = await pushRemoteTrips(store.queryFn, ['rt-smoke-1']);
  assert.equal(again.summary.pushed, 0);
  assert.equal(again.summary.skipped, 1);
  assert.equal(store.notifies.length, 0);
  assert.equal(store.get('rt-smoke-1').arrival_photo_1, photoKey);
});

test('smoke: push skips already-on-PC rows (local_id set) without wiping data', async () => {
  const store = makeStore();
  store.seed({
    id: 'rt-on-pc',
    slip_number: 'WB9992',
    truck_number: 'HR38AL8888',
    hold_until_push: true,
    synced_to_local: true,
    mcg_status: 'waiting',
    local_id: 'local-42',
    release_at: null,
    sync_released_at: null,
    arrival_photo_1: 'remote-trips/WB9992/a1.jpg',
    timestamp_out: futureIso(60_000),
  });

  const out = await pushRemoteTrips(store.queryFn, ['rt-on-pc']);
  assert.equal(out.summary.pushed, 0);
  assert.equal(out.skipped[0].id, 'rt-on-pc');
  const row = store.get('rt-on-pc');
  assert.equal(row.local_id, 'local-42');
  assert.equal(row.hold_until_push, true);
  assert.equal(row.arrival_photo_1, 'remote-trips/WB9992/a1.jpg');
});

test('smoke: selective push only releases chosen ids', async () => {
  const store = makeStore();
  for (const [id, slip] of [
    ['rt-a', 'WB9993'],
    ['rt-b', 'WB9994'],
    ['rt-c', 'WB9995'],
  ]) {
    store.seed({
      id,
      slip_number: slip,
      truck_number: 'HR38AL7777',
      hold_until_push: true,
      synced_to_local: true,
      mcg_status: 'waiting',
      local_id: null,
      release_at: null,
      sync_released_at: null,
      timestamp_out: futureIso(120_000),
    });
  }

  const out = await pushRemoteTrips(store.queryFn, ['rt-a', 'rt-c']);
  assert.equal(out.summary.pushed, 2);
  assert.equal(store.get('rt-a').hold_until_push, false);
  assert.equal(store.get('rt-c').hold_until_push, false);
  assert.equal(store.get('rt-b').hold_until_push, true);
  assert.equal(pcWouldImport(store.get('rt-b')), false);
  assert.equal(pcWouldImport(store.get('rt-a')), true);
});

test('smoke: legacy release_at waiting trip can still be pushed early', async () => {
  const store = makeStore();
  const releaseAt = futureIso(2 * 60 * 60 * 1000);
  store.seed({
    id: 'rt-legacy',
    slip_number: 'WB9996',
    truck_number: 'HR38AL6666',
    hold_until_push: false,
    synced_to_local: true,
    mcg_status: 'waiting',
    local_id: null,
    release_at: releaseAt,
    sync_released_at: null,
    timestamp_out: releaseAt,
  });
  assert.equal(pcWouldImport(store.get('rt-legacy')), false);

  const out = await pushRemoteTrips(store.queryFn, ['rt-legacy']);
  assert.equal(out.summary.pushed, 1);
  assert.equal(store.get('rt-legacy').release_at, null);
  assert.equal(pcWouldImport(store.get('rt-legacy')), true);
});
