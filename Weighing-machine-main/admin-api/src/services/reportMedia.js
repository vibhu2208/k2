'use strict';

const { query, getSiteId } = require('../db');
const {
  isConfigured,
  objectExists,
  listKeys,
  inferPhotoFieldFromKey,
  presignGet,
} = require('./s3Presign');
const { siteIdAliases } = require('../siteId');

const PHOTO_FIELDS = [
  'arrival_photo_1',
  'arrival_photo_2',
  'arrival_photo_3',
  'departure_photo_1',
  'departure_photo_2',
  'departure_photo_3',
];

/**
 * attachPhotos owns replacements. Prefer admin remote-trips/ keys over stale
 * sites/mirror camera keys the weighbridge keeps re-pushing.
 */
function preferRemotePhotoKey(mirrorKey, remoteKey) {
  if (!remoteKey) return mirrorKey || null;
  if (!mirrorKey) return remoteKey;
  if (
    String(remoteKey).startsWith('remote-trips/') &&
    String(mirrorKey).startsWith('sites/')
  ) {
    return remoteKey;
  }
  if (String(remoteKey).startsWith('remote-trips/') && remoteKey !== mirrorKey) {
    return remoteKey;
  }
  return mirrorKey;
}

/**
 * Resolve usable S3 photo keys for a trip row.
 * Fills from remote_trips + S3 listings when mirror columns are empty or point
 * at missing objects — same logic the edit UI uses for previews.
 */
async function hydratePhotoKeys(row) {
  if (!row) return row;
  const out = { ...row };

  try {
    const remote = await query(
      `SELECT arrival_photo_1, arrival_photo_2, arrival_photo_3,
              departure_photo_1, departure_photo_2, departure_photo_3,
              report_s3_key
       FROM remote_trips WHERE UPPER(slip_number) = UPPER($1) LIMIT 1`,
      [row.slip_number],
    );
    const remoteRow = remote.rows[0];
    if (remoteRow) {
      for (const field of PHOTO_FIELDS) {
        out[field] = preferRemotePhotoKey(out[field], remoteRow[field]);
      }
      if (!out.report_s3_key && remoteRow.report_s3_key) {
        out.report_s3_key = remoteRow.report_s3_key;
      }
    }
  } catch (_e) {
    /* remote_trips fallback is best-effort */
  }

  if (isConfigured()) {
    for (const field of PHOTO_FIELDS) {
      const key = out[field];
      if (!key) continue;
      try {
        if (!(await objectExists(key))) out[field] = null;
      } catch {
        out[field] = null;
      }
    }
  }

  const stillMissing = PHOTO_FIELDS.filter((field) => !out[field]);
  if (stillMissing.length && isConfigured() && out.slip_number) {
    const prefixes = [`remote-trips/${out.slip_number}/`];
    for (const siteId of siteIdAliases(getSiteId())) {
      prefixes.push(`sites/${siteId}/mirror/${out.slip_number}/`);
    }
    for (const prefix of prefixes) {
      // eslint-disable-next-line no-await-in-loop
      const listed = await listKeys(prefix, 40);
      for (const key of listed) {
        if (!/\.(jpe?g|png|webp|gif)$/i.test(key)) continue;
        const field = inferPhotoFieldFromKey(key);
        if (field && !out[field]) out[field] = key;
      }
    }
  }

  return out;
}

async function attachMediaUrls(row, options = {}) {
  // List callers should skip hydrate (S3 Head/List). Detail/PDF keep full resolve.
  const hydrated =
    options.hydrate === false ? { ...row } : await hydratePhotoKeys(row);
  if (!hydrated || !isConfigured()) return hydrated;
  const out = { ...hydrated };
  const tasks = [];
  for (const field of PHOTO_FIELDS) {
    const key = out[field];
    if (!key) continue;
    tasks.push(
      presignGet(key)
        .then((url) => {
          out[`${field}_url`] = url;
        })
        .catch(() => {
          out[`${field}_url`] = null;
        }),
    );
  }
  if (out.report_s3_key) {
    tasks.push(
      presignGet(out.report_s3_key)
        .then((url) => {
          out.report_url = url;
        })
        .catch(() => {
          out.report_url = null;
        }),
    );
  }
  if (tasks.length) await Promise.all(tasks);
  return out;
}

module.exports = {
  PHOTO_FIELDS,
  preferRemotePhotoKey,
  hydratePhotoKeys,
  attachMediaUrls,
};
