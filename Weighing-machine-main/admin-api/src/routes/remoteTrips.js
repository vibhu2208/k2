'use strict';

const express = require('express');
const { query, getSiteId } = require('../db');
const { authMiddleware, requireRole } = require('../auth');
const { sendError } = require('../security/httpErrors');
const rateLimit = require('express-rate-limit');

const pdfLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.PDF_RATE_LIMIT_PER_MIN) || 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Too many PDF requests — slow down' },
});

const generatePhotoLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.GENERATE_PHOTO_RATE_LIMIT_PER_MIN) || 180,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Too many image generation requests — slow down' },
});

const pushLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.PUSH_REMOTE_TRIPS_RATE_LIMIT_PER_MIN) || 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Too many push/sync requests — slow down' },
});

const photosLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.REMOTE_TRIP_PHOTOS_RATE_LIMIT_PER_MIN) || 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Too many photo attach/clear requests — slow down' },
});
const {
  createRemoteTrip,
  updateRemoteTrip,
  importRemoteTrips,
  listRemoteTrips,
  getRemoteTrip,
  attachPhotos,
  clearPhotos,
  normalizePhotoSlotList,
  resyncRemoteTrip,
  pushRemoteTrips,
  cancelRemoteTrip,
  deleteRemoteTrip,
} = require('../services/remoteTripService');
const { createCommand } = require('../services/commandService');
const { generateTripPdf } = require('../services/reportPdfService');
const { generateRemoteTripPhoto } = require('../services/tripImageService');
const { grossWeightTimestamp } = require('../services/vehicleReportHtml');
const { isConfigured, presignGet } = require('../services/s3Presign');

const router = express.Router();
router.use(authMiddleware);

const PHOTO_COLS = [
  'arrival_photo_1',
  'arrival_photo_2',
  'arrival_photo_3',
  'departure_photo_1',
  'departure_photo_2',
  'departure_photo_3',
];

async function attachTripMedia(row) {
  if (!row) return row;
  const out = { ...row };
  out.has_photos = PHOTO_COLS.some((c) => Boolean(out[c]));
  if (!isConfigured()) return out;

  const tasks = [];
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
  for (const col of PHOTO_COLS) {
    if (!out[col]) continue;
    tasks.push(
      presignGet(out[col])
        .then((url) => {
          out[`${col}_url`] = url;
        })
        .catch(() => {
          out[`${col}_url`] = null;
        }),
    );
  }
  if (tasks.length) await Promise.all(tasks);
  return out;
}

router.get('/', async (req, res) => {
  try {
    const filters = req.query || {};
    const rows = await listRemoteTrips(query, filters);
    // Presign is local/cheap; keep by default for bulk-photo thumbs.
    // Pass media=0 to skip when only keys/metadata are needed.
    const skipMedia =
      filters.media === '0' || filters.media === 'false' || filters.media === false;
    const withMedia = skipMedia
      ? rows.map((row) => ({
          ...row,
          has_photos: [
            'arrival_photo_1',
            'arrival_photo_2',
            'arrival_photo_3',
            'departure_photo_1',
            'departure_photo_2',
            'departure_photo_3',
          ].some((c) => Boolean(row[c])),
        }))
      : await Promise.all(rows.map(attachTripMedia));
    return res.json({ ok: true, rows: withMedia });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/:id/pdf', pdfLimiter, async (req, res) => {
  try {
    const trip = await getRemoteTrip(query, req.params.id);
    if (!trip) return res.status(404).json({ ok: false, error: 'Not found' });

    const siteId = getSiteId();
    const filename = `${trip.slip_number}_report.pdf`;
    // Match Reports PDF + weighbridge export: always rebuild so Print Date / layout
    // match the PC slip. ?print=gross keeps bulk-zip behaviour (print date = gross time).
    const printGross = String(req.query.print || '') === 'gross';
    const built = await generateTripPdf(trip, {
      siteId,
      upload: true,
      printAt: printGross ? grossWeightTimestamp(trip) : undefined,
    });
    if (built.report_s3_key) {
      await query(`UPDATE remote_trips SET report_s3_key = $2 WHERE id = $1`, [
        trip.id,
        built.report_s3_key,
      ]);
      await query(
        `UPDATE transactions_mirror
         SET report_s3_key = $3, updated_at = now()
         WHERE site_id = $1 AND UPPER(slip_number) = UPPER($2)`,
        [siteId, trip.slip_number, built.report_s3_key],
      );
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(built.pdf);
  } catch (err) {
    return sendError(res, err);
  }
});

router.get('/:id', async (req, res) => {
  try {
    const row = await getRemoteTrip(query, req.params.id);
    if (!row) return res.status(404).json({ ok: false, error: 'Not found' });
    return res.json({ ok: true, trip: await attachTripMedia(row) });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/bulk', requireRole('admin'), async (req, res) => {
  try {
    const body = req.body || {};
    const trips = Array.isArray(body) ? body : body.trips;
    const dryRun = body.dry_run === true || body.dry_run === 'true';
    const result = await importRemoteTrips(query, trips, { dryRun });
    return res.json({ ok: true, ...result });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message });
  }
});

/** Release held trips so the on-prem weighbridge can import them. */
router.post('/push', requireRole('admin'), pushLimiter, async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const result = await pushRemoteTrips(query, ids);
    return res.json({ ok: true, ...result });
  } catch (err) {
    const status = err.status || 400;
    return res.status(status).json({ ok: false, error: err.message });
  }
});

router.post('/', async (req, res) => {
  try {
    const trip = await createRemoteTrip(query, req.body || {});
    return res.status(201).json({ ok: true, trip });
  } catch (err) {
    const status = err.message.includes('duplicate') || err.message.includes('unique') ? 409 : 400;
    return res.status(status).json({ ok: false, error: err.message });
  }
});

router.patch('/:id', async (req, res) => {
  try {
    const result = await updateRemoteTrip(query, req.params.id, req.body || {});
    let localEditQueued = false;
    if (result.needsLocalEdit && result.slip_number) {
      const trip = result.trip;
      await createCommand({
        type: 'edit_report',
        payload: {
          slipNumber: result.slip_number,
          slip_number: result.slip_number,
          truck_number: trip.truck_number,
          truckNumber: trip.truck_number,
          gross_weight: trip.gross_weight,
          tare_weight: trip.tare_weight,
          timestamp_in: trip.timestamp_in,
          timestamp_out: trip.timestamp_out,
          material: trip.material,
          customer_name: trip.customer_name,
          // Destination is weighbridge source of truth — never push from admin edit.
          operator_name: trip.operator_name,
          ticket_status: trip.ticket_status,
          vehicle_type: trip.vehicle_type,
          transporter: trip.transporter,
          rfid_tag: trip.rfid_tag,
        },
        createdBy: req.user?.email,
      });
      localEditQueued = true;
    }
    return res.json({
      ok: true,
      trip: await attachTripMedia(result.trip),
      localEditQueued,
    });
  } catch (err) {
    const status = err.status || (/not found/i.test(err.message) ? 404 : 400);
    return res.status(status).json({ ok: false, error: err.message });
  }
});

function publicGeneratePhotoError(message) {
  const raw = String(message || '').trim() || 'Could not create image';
  if (/GEMINI_API_KEY/i.test(raw)) return 'Image generation is not configured';
  if (/S3 not configured/i.test(raw)) return 'Photo storage is not configured';
  if (/free tier|Enable billing/i.test(raw)) return 'Image generation quota exceeded';
  if (/mflux-generate-kontext not found/i.test(raw)) {
    return 'Local image editor is not installed';
  }
  if (/Local FLUX Kontext failed|Local FLUX Kontext timed out/i.test(raw)) {
    return 'Local image edit failed — try again';
  }
  return raw;
}

router.post('/:id/generate-photo', requireRole('admin'), generatePhotoLimiter, async (req, res) => {
  try {
    const result = await generateRemoteTripPhoto(query, req.params.id, req.body || {});
    return res.json({
      ok: true,
      trip: await attachTripMedia(result.trip),
      slot: result.slot,
      pass: result.pass,
      key: result.key,
      provider: result.provider,
    });
  } catch (err) {
    const status = /Gemini image edit failed|Local FLUX Kontext|timed out/i.test(err.message)
      ? 502
      : 400;
    return res.status(status).json({ ok: false, error: publicGeneratePhotoError(err.message) });
  }
});

router.patch('/:id/photos', photosLimiter, async (req, res) => {
  try {
    const clearList = normalizePhotoSlotList(req.body?.clearPhotos || []).slice(0, 6);
    const photoS3Keys = Array.isArray(req.body?.photoS3Keys)
      ? req.body.photoS3Keys.slice(0, 6)
      : [];
    if (!clearList.length && !photoS3Keys.length) {
      return res.status(400).json({ ok: false, error: 'Provide photoS3Keys and/or clearPhotos' });
    }

    let trip = null;
    let clearedSlots = [];
    if (clearList.length) {
      const result = await clearPhotos(query, req.params.id, clearList);
      trip = result.trip;
      clearedSlots = result.cleared || [];
    }
    if (photoS3Keys.length) {
      trip = await attachPhotos(query, req.params.id, photoS3Keys);
    }
    if (!trip) {
      trip = await getRemoteTrip(query, req.params.id);
      if (!trip) {
        return res.status(404).json({ ok: false, error: 'Remote trip not found' });
      }
    }

    let localEditQueued = false;
    // Queue PC edit only when a slot actually changed (skip no-op clears).
    if (clearedSlots.length && trip.slip_number) {
      await createCommand({
        type: 'edit_report',
        payload: {
          slipNumber: trip.slip_number,
          slip_number: trip.slip_number,
          clearPhotos: clearedSlots.map((col) => {
            const match = /^(arrival|departure)_photo_([1-3])$/.exec(col);
            return { pass: match[1], slot: Number(match[2]) };
          }),
        },
        createdBy: req.user?.email,
      });
      localEditQueued = true;
    }

    return res.json({
      ok: true,
      trip: await attachTripMedia(trip),
      localEditQueued,
      cleared: clearedSlots,
    });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message });
  }
});

router.post('/:id/resync', async (req, res) => {
  try {
    const trip = await resyncRemoteTrip(query, req.params.id);
    return res.json({ ok: true, trip: await attachTripMedia(trip) });
  } catch (err) {
    const status = err.status || (/not found/i.test(err.message) ? 404 : 400);
    return res.status(status).json({ ok: false, error: err.message });
  }
});

router.post('/:id/cancel', requireRole('admin'), async (req, res) => {
  try {
    const result = await cancelRemoteTrip(query, req.params.id, {
      allowAlreadyCancelled: true,
    });
    let localEditQueued = false;
    // Always queue PC cancel when we have a slip — including re-queue after a
    // failed/stuck prior command (cloud may already be CANCELLED).
    if (result.slip_number) {
      await createCommand({
        // Dedicated type so PC never runs cancel voids through weight validation.
        type: 'cancel_report',
        payload: {
          slipNumber: result.slip_number,
          cancel: true,
          ticket_status: 'CANCELLED',
          material: 'CANCEL',
          customer_name: 'CANCEL',
          destination: 'CANCEL',
          operator_name: 'CANCEL',
          company: 'CANCEL',
          gross_weight: 0,
          tare_weight: 0,
          truck_number: result.trip?.truck_number || 'CANCEL',
          timestamp_in: result.trip?.timestamp_in,
          timestamp_out: result.trip?.timestamp_out,
        },
        createdBy: req.user?.email,
      });
      localEditQueued = true;
    }
    return res.json({
      ok: true,
      trip: await attachTripMedia(result.trip),
      localEditQueued,
      requeued: Boolean(result.alreadyCancelled),
    });
  } catch (err) {
    const status = err.status || (/not found/i.test(err.message) ? 404 : 400);
    return res.status(status).json({ ok: false, error: err.message });
  }
});

router.delete('/:id', requireRole('admin'), async (req, res) => {
  try {
    const result = await deleteRemoteTrip(query, req.params.id);
    let localDeleteQueued = false;
    // Always ask the PC to purge any local copy — even if cloud said Pending
    // (e.g. after Resync). Soft-delete alone can leave remote_pg_id linked and
    // a later sync pass can make the ticket look active again.
    if (result.slip_number) {
      await createCommand({
        type: 'delete_report',
        payload: { slipNumber: result.slip_number, purge: true },
        createdBy: req.user?.email,
      });
      localDeleteQueued = true;
    }
    return res.json({
      ok: true,
      deleted: true,
      slip_number: result.slip_number,
      localDeleteQueued,
      wasSynced: result.wasSynced,
    });
  } catch (err) {
    const status = err.status || (/not found/i.test(err.message) ? 404 : 500);
    return res.status(status).json({ ok: false, error: err.message });
  }
});

module.exports = router;
