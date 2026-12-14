'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { pushRemoteTrips, buildCreatePayload } = require('./remoteTripService');

const LISTS = {
  materials: ['RDF'],
  customers: ['MCG'],
  destinations: ['PALI'],
  operators: ['MANISH'],
};

test('buildCreatePayload holds closed trips until Push/Sync', () => {
  const pastIn = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const pastOut = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const payload = buildCreatePayload(
    {
      truck_number: 'HR38AL1111',
      customer_name: 'MCG',
      destination: 'PALI',
      material: 'RDF',
      operator_name: 'MANISH',
      vehicle_type: 'HYWA',
      ticket_status: 'CLOSED',
      tare_weight: 12000,
      gross_weight: 28000,
      timestamp_in: pastIn,
      timestamp_out: pastOut,
    },
    LISTS,
  );
  assert.equal(payload.hold_until_push, true);
  assert.equal(payload.synced_to_local, true);
  assert.equal(payload.mcg_status, 'waiting');
  assert.equal(payload.release_at, null);
});

test('pushRemoteTrips rejects empty selection', async () => {
  await assert.rejects(() => pushRemoteTrips(async () => ({ rows: [] }), []), /at least one/i);
});

test('pushRemoteTrips releases held rows and notifies', async () => {
  const calls = [];
  const queryFn = async (sql, params) => {
    calls.push({ sql, params });
    if (/information_schema\.columns/.test(sql)) {
      return {
        rows: [
          { column_name: 'release_at', is_nullable: 'YES' },
          { column_name: 'hold_until_push', is_nullable: 'NO' },
          { column_name: 'sync_released_at', is_nullable: 'YES' },
        ],
      };
    }
    if (/ALTER TABLE/.test(sql)) return { rows: [] };
    if (/UPDATE remote_trips[\s\S]*hold_until_push = false/.test(sql)) {
      return {
        rows: [
          { id: 'rt-1', slip_number: 'WB4001', truck_number: 'HR38AL1111' },
          { id: 'rt-2', slip_number: 'WB4002', truck_number: 'HR38AL2222' },
        ],
      };
    }
    if (/pg_notify/.test(sql)) return { rows: [] };
    throw new Error(`unexpected sql: ${sql.slice(0, 160)}`);
  };

  const out = await pushRemoteTrips(queryFn, ['rt-1', 'rt-2', 'rt-1', 'rt-missing']);
  assert.equal(out.summary.requested, 3);
  assert.equal(out.summary.pushed, 2);
  assert.equal(out.summary.skipped, 1);
  assert.equal(out.skipped[0].id, 'rt-missing');
  assert.equal(calls.filter((c) => /pg_notify/.test(c.sql)).length, 2);
});
