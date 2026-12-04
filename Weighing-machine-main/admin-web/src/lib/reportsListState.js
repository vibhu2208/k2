/**
 * Reports list filters live in the URL so Edit → Back restores them,
 * while a sidebar click on /reports (no query) returns to defaults.
 *
 * Edit pages may also carry `returnTo` (a same-app path) so Back returns
 * to Bulk Photos / Remote trips / etc. instead of always landing on Reports.
 */

export const REPORTS_FILTER_DEFAULTS = {
  period: 'last_7_days',
  customDate: '',
  ticketStatus: 'all',
  operator: 'all',
  material: 'all',
  search: '',
  page: 0,
};

export const EDIT_RETURN_TO_PARAM = 'returnTo';

function readSearchParams(search) {
  if (search instanceof URLSearchParams) return search;
  const text = String(search || '');
  return new URLSearchParams(text.startsWith('?') ? text.slice(1) : text);
}

/** Same-app relative path only — blocks open redirects. */
export function safeAppPath(value) {
  const text = String(value || '').trim();
  if (!text.startsWith('/') || text.startsWith('//')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return null;
  // Restrict return targets to known admin sections (path only, query allowed).
  const pathOnly = text.split(/[?#]/)[0];
  const allowed =
    pathOnly === '/reports' ||
    pathOnly === '/bulk-photos' ||
    pathOnly === '/remote-trips' ||
    pathOnly === '/plan-gaps' ||
    pathOnly === '/plan-gaps/fill' ||
    /^\/reports\/[^/]+\/edit$/.test(pathOnly);
  if (!allowed) return null;
  return text;
}

/**
 * Where Edit should send Back / post-delete navigation.
 * Prefers `returnTo` when present; otherwise restores the Reports list filters.
 */
export function editBackPath(searchOrParams) {
  const params = readSearchParams(searchOrParams);
  const fromReturn = safeAppPath(params.get(EDIT_RETURN_TO_PARAM));
  if (fromReturn) return fromReturn;
  const cleaned = new URLSearchParams(params);
  cleaned.delete(EDIT_RETURN_TO_PARAM);
  return reportsListPath(cleaned);
}

export function editBackLabel(path) {
  const target = String(path || '');
  if (target.startsWith('/bulk-photos')) return '← Bulk photos';
  if (target.startsWith('/remote-trips')) return '← Remote trips';
  if (target.startsWith('/plan-gaps')) return '← Plan gaps';
  return '← Reports';
}

/** Build `/reports/:slip/edit?...` keeping optional list filters and a return path. */
export function reportEditPath(slip, { listSearch = '', returnTo = '' } = {}) {
  const params = readSearchParams(listSearch);
  const safeReturn = safeAppPath(returnTo);
  if (safeReturn) params.set(EDIT_RETURN_TO_PARAM, safeReturn);
  else params.delete(EDIT_RETURN_TO_PARAM);
  const qs = params.toString();
  return `/reports/${encodeURIComponent(slip)}/edit${qs ? `?${qs}` : ''}`;
}

export function parseReportsSearch(search) {
  const params = readSearchParams(search);
  const pageRaw = Number.parseInt(params.get('page') || '0', 10);
  return {
    period: params.get('period') || REPORTS_FILTER_DEFAULTS.period,
    customDate: params.get('date') || REPORTS_FILTER_DEFAULTS.customDate,
    ticketStatus: params.get('status') || REPORTS_FILTER_DEFAULTS.ticketStatus,
    operator: params.get('operator') || REPORTS_FILTER_DEFAULTS.operator,
    material: params.get('material') || REPORTS_FILTER_DEFAULTS.material,
    search: params.get('q') || REPORTS_FILTER_DEFAULTS.search,
    page: Number.isFinite(pageRaw) && pageRaw > 0 ? pageRaw : 0,
  };
}

export function serializeReportsSearch(state) {
  const params = new URLSearchParams();
  const period = state.period || REPORTS_FILTER_DEFAULTS.period;
  if (period !== REPORTS_FILTER_DEFAULTS.period) params.set('period', period);
  if (state.customDate) params.set('date', state.customDate);
  if (state.ticketStatus && state.ticketStatus !== REPORTS_FILTER_DEFAULTS.ticketStatus) {
    params.set('status', state.ticketStatus);
  }
  if (state.operator && state.operator !== REPORTS_FILTER_DEFAULTS.operator) {
    params.set('operator', state.operator);
  }
  if (state.material && state.material !== REPORTS_FILTER_DEFAULTS.material) {
    params.set('material', state.material);
  }
  const query = String(state.search || '').trim();
  if (query) params.set('q', query);
  if (Number(state.page) > 0) params.set('page', String(state.page));
  return params;
}

export function reportsSearchString(state) {
  const params = serializeReportsSearch(state);
  const text = params.toString();
  return text ? `?${text}` : '';
}

export function reportsListPath(searchOrState) {
  if (searchOrState && typeof searchOrState === 'object' && !(searchOrState instanceof URLSearchParams) && !('get' in searchOrState)) {
    return `/reports${reportsSearchString(searchOrState)}`;
  }
  const params = readSearchParams(searchOrState);
  const text = params.toString();
  return text ? `/reports?${text}` : '/reports';
}

export function isDefaultReportsState(state) {
  return reportsSearchString(state) === '';
}

export function reportsTableView({ loading, rows }) {
  const hasRows = Array.isArray(rows) && rows.length > 0;
  return {
    showSkeleton: Boolean(loading) && !hasRows,
    showEmpty: !loading && !hasRows,
    showRows: hasRows,
    summaryPending: Boolean(loading) && !hasRows,
  };
}
