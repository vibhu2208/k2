import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BULK_PHOTOS_FILTER_DEFAULTS,
  bulkPhotosListPath,
  bulkPhotosSearchString,
  parseBulkPhotosSearch,
  serializeBulkPhotosSearch,
} from './bulkPhotosListState.js';

test('round-trips Bulk Photos filters through the URL', () => {
  const applied = {
    day: 'yesterday',
    customDate: '',
    vehicle: 'MH12AB1234',
    operator: 'Ravi',
    ticketStatus: 'CLOSED',
    syncFilter: 'pending',
    photoFilter: 'missing',
    search: '8815',
  };
  const search = bulkPhotosSearchString(applied);
  assert.equal(
    search,
    '?day=yesterday&vehicle=MH12AB1234&operator=Ravi&status=CLOSED&sync=pending&photos=missing&q=8815',
  );
  assert.deepEqual(parseBulkPhotosSearch(search), applied);
  assert.equal(bulkPhotosListPath(applied), `/bulk-photos${search}`);
});

test('defaults serialize to an empty query so sidebar /bulk-photos resets the list', () => {
  assert.equal(bulkPhotosSearchString(BULK_PHOTOS_FILTER_DEFAULTS), '');
  assert.equal(bulkPhotosListPath(BULK_PHOTOS_FILTER_DEFAULTS), '/bulk-photos');
  assert.deepEqual(parseBulkPhotosSearch(''), BULK_PHOTOS_FILTER_DEFAULTS);
});

test('preserves custom date only when day is custom', () => {
  const parsed = parseBulkPhotosSearch('day=custom&date=2026-10-21');
  assert.equal(parsed.day, 'custom');
  assert.equal(parsed.customDate, '2026-10-21');
  assert.equal(
    serializeBulkPhotosSearch({ ...BULK_PHOTOS_FILTER_DEFAULTS, day: 'today', customDate: '2026-10-21' }).toString(),
    '',
  );
  assert.equal(
    bulkPhotosListPath(parsed),
    '/bulk-photos?day=custom&date=2026-10-21',
  );
});
