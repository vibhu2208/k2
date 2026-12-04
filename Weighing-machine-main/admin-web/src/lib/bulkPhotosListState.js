/**
 * Bulk Photos list filters live in the URL so Edit → Back restores them,
 * while a sidebar click on /bulk-photos (no query) returns to defaults.
 */

const EMPTY_DATES = Object.freeze([]);

export const BULK_PHOTOS_FILTER_DEFAULTS = {
  day: 'today',
  customDate: '',
  selectedDates: EMPTY_DATES,
  vehicle: 'all',
  operator: 'all',
  ticketStatus: 'all',
  syncFilter: 'all',
  photoFilter: 'all',
  search: '',
};

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

function readSearchParams(search) {
  if (search instanceof URLSearchParams) return search;
  const text = String(search || '');
  return new URLSearchParams(text.startsWith('?') ? text.slice(1) : text);
}

function normalizeDates(values) {
  return [
    ...new Set(
      (Array.isArray(values) ? values : String(values || '').split(','))
        .map((value) => String(value || '').trim())
        .filter((value) => YMD_RE.test(value)),
    ),
  ].sort();
}

export function parseBulkPhotosSearch(search) {
  const params = readSearchParams(search);
  const day = params.get('day') || BULK_PHOTOS_FILTER_DEFAULTS.day;
  const customDate = params.get('date') || BULK_PHOTOS_FILTER_DEFAULTS.customDate;
  const selectedDates = normalizeDates(params.get('dates') || '');
  return {
    day,
    customDate,
    selectedDates:
      selectedDates.length > 0
        ? selectedDates
        : day === 'custom' && customDate
          ? [customDate]
          : EMPTY_DATES,
    vehicle: params.get('vehicle') || BULK_PHOTOS_FILTER_DEFAULTS.vehicle,
    operator: params.get('operator') || BULK_PHOTOS_FILTER_DEFAULTS.operator,
    ticketStatus: params.get('status') || BULK_PHOTOS_FILTER_DEFAULTS.ticketStatus,
    syncFilter: params.get('sync') || BULK_PHOTOS_FILTER_DEFAULTS.syncFilter,
    photoFilter: params.get('photos') || BULK_PHOTOS_FILTER_DEFAULTS.photoFilter,
    search: params.get('q') || BULK_PHOTOS_FILTER_DEFAULTS.search,
  };
}

export function serializeBulkPhotosSearch(state) {
  const params = new URLSearchParams();
  const day = state.day || BULK_PHOTOS_FILTER_DEFAULTS.day;
  const selectedDates = normalizeDates(state.selectedDates || []);
  if (selectedDates.length > 1) {
    params.set('day', 'custom');
    params.set('dates', selectedDates.join(','));
  } else if (day !== BULK_PHOTOS_FILTER_DEFAULTS.day) {
    params.set('day', day);
  }
  if (day === 'custom' && selectedDates.length <= 1) {
    const single = selectedDates[0] || state.customDate;
    if (single) params.set('date', single);
  }
  if (state.vehicle && state.vehicle !== BULK_PHOTOS_FILTER_DEFAULTS.vehicle) {
    params.set('vehicle', state.vehicle);
  }
  if (state.operator && state.operator !== BULK_PHOTOS_FILTER_DEFAULTS.operator) {
    params.set('operator', state.operator);
  }
  if (state.ticketStatus && state.ticketStatus !== BULK_PHOTOS_FILTER_DEFAULTS.ticketStatus) {
    params.set('status', state.ticketStatus);
  }
  if (state.syncFilter && state.syncFilter !== BULK_PHOTOS_FILTER_DEFAULTS.syncFilter) {
    params.set('sync', state.syncFilter);
  }
  if (state.photoFilter && state.photoFilter !== BULK_PHOTOS_FILTER_DEFAULTS.photoFilter) {
    params.set('photos', state.photoFilter);
  }
  const query = String(state.search || '').trim();
  if (query) params.set('q', query);
  return params;
}

export function bulkPhotosSearchString(state) {
  const text = serializeBulkPhotosSearch(state).toString();
  return text ? `?${text}` : '';
}

export function bulkPhotosListPath(searchOrState) {
  if (
    searchOrState &&
    typeof searchOrState === 'object' &&
    !(searchOrState instanceof URLSearchParams) &&
    !('get' in searchOrState)
  ) {
    return `/bulk-photos${bulkPhotosSearchString(searchOrState)}`;
  }
  const params = readSearchParams(searchOrState);
  const text = params.toString();
  return text ? `/bulk-photos?${text}` : '/bulk-photos';
}
