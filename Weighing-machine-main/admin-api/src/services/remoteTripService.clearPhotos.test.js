'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { clearPhotos, normalizePhotoSlotList } = require('./remoteTripService');

test('normalizePhotoSlotList dedupes and validates slots', () => {
  assert.deepEqual(
    normalizePhotoSlotList([
      { pass: 'arrival', slot: 1 },
      { pass: 'arrival', slot: 1 },
      { pass: 'departure', slot: 9 },
      { pass: 'bogus', slot: 2 },
    ]),
    [
      { pass: 'arrival', slot: 1, col: 'arrival_photo_1' },
      { pass: 'departure', slot: 2, col: 'departure_photo_2' },
    ],
  );
});

function mockStore(row) {
  const store = new Map(row ? [[row.id, { ...row }]] : []);
  const calls = [];
  const queryFn = async (sql, params) => {
    calls.push({ sql, params });
    if (/SELECT \* FROM remote_trips WHERE id/.test(sql)) {
      const hit = store.get(params[0]);
      return { rows: hit ? [hit] : [] };
    }
    if (/UPDATE remote_trips SET/.test(sql)) {
      const id = params[0];
      const hit = store.get(id);
      if (!hit) return { rows: [] };
      // Rough parse: SET col = $2, col2 = $3 ... WHERE id = $1
      const setMatch = sql.match(/SET\s+(.+?)\s+WHERE/i);
      const assignments = (setMatch?.[1] || '').split(',').map((s) => s.trim());
      let valueIdx = 1;
      for (const assignment of assignments) {
        const col = assignment.split('=')[0].trim();
        if (col === 'synced_to_local') {
          hit.synced_to_local = false;
          continue;
        }
        if (col === 'synced_at') {
          hit.synced_at = params[valueIdx];
          valueIdx += 1;
          continue;
        }
        hit[col] = params[valueIdx];
        valueIdx += 1;
      }
      store.set(id, hit);
      return { rows: [{ ...hit }] };
    }
    if (/UPDATE transactions_mirror/.test(sql)) {
      return { rows: [], rowCount: 1 };
    }
    if (/SELECT pg_notify/.test(sql)) {
      return { rows: [] };
    }
    // upsertMirrorFromRemoteTrip / other helpers may fire — ignore safely.
    return { rows: [] };
  };
  return { queryFn, calls, store };
}

test('clearPhotos nulls only requested slots and re-queues synced trips', async () => {
  const row = {
    id: 'rt-clear-1',
    slip_number: 'WB8801',
    ticket_status: 'CLOSED',
    synced_to_local: true,
    hold_until_push: false,
    arrival_photo_1: 'remote-trips/WB8801/a1.jpg',
    arrival_photo_2: 'remote-trips/WB8801/a2.jpg',
    departure_photo_1: 'remote-trips/WB8801/d1.jpg',
  };
  const { queryFn, store } = mockStore(row);
  const out = await clearPhotos(queryFn, 'rt-clear-1', [{ pass: 'arrival', slot: 2 }]);
  assert.deepEqual(out.cleared, ['arrival_photo_2']);
  assert.equal(out.trip.arrival_photo_1, 'remote-trips/WB8801/a1.jpg');
  assert.equal(out.trip.arrival_photo_2, null);
  assert.equal(out.trip.departure_photo_1, 'remote-trips/WB8801/d1.jpg');
  assert.equal(store.get('rt-clear-1').synced_to_local, false);
});

test('clearPhotos is a no-op when slot already empty', async () => {
  const row = {
    id: 'rt-clear-2',
    slip_number: 'WB8802',
    synced_to_local: true,
    arrival_photo_1: null,
  };
  const { queryFn, calls } = mockStore(row);
  const out = await clearPhotos(queryFn, 'rt-clear-2', [{ pass: 'arrival', slot: 1 }]);
  assert.deepEqual(out.cleared, []);
  assert.equal(out.trip.arrival_photo_1, null);
  assert.ok(!calls.some((c) => /UPDATE remote_trips SET/.test(c.sql)));
});

test('clearPhotos rejects missing trip', async () => {
  const { queryFn } = mockStore(null);
  await assert.rejects(() => clearPhotos(queryFn, 'missing', [{ pass: 'arrival', slot: 1 }]), /not found/i);
});
