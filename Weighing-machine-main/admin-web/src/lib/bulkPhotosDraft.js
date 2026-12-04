/**
 * In-memory draft for the Bulk Photos upload queue so navigating to Edit
 * and back does not wipe staged files / overrides within the SPA session.
 */

let draft = {
  files: [],
  overrides: {},
  results: null,
  message: '',
};

export function peekBulkPhotosDraft() {
  return draft;
}

export function rememberBulkPhotosDraft(next) {
  draft = {
    files: Array.isArray(next.files) ? next.files : draft.files,
    overrides: next.overrides && typeof next.overrides === 'object' ? next.overrides : draft.overrides,
    results: next.results !== undefined ? next.results : draft.results,
    message: next.message !== undefined ? String(next.message || '') : draft.message,
  };
  return draft;
}

export function clearBulkPhotosDraft() {
  draft = {
    files: [],
    overrides: {},
    results: null,
    message: '',
  };
  return draft;
}
