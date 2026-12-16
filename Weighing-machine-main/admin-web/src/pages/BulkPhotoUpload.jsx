import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import JSZip from 'jszip';
import blankPhotoUrl from '../assets/blank-photo.png';
import { api } from '../api/client.js';
import Badge from '../components/Badge.jsx';
import CreateTripImagesButton, {
  createTripImages,
} from '../components/CreateTripImagesButton.jsx';
import RemoveRemoteTripButton from '../components/RemoveRemoteTripButton.jsx';
import RemovePhotoButton from '../components/RemovePhotoButton.jsx';
import {
  fmtDate,
  fmtKg,
  periodToRange,
  rangeForLocalDate,
  reportPdfFilename,
  ymd,
} from '../lib/format.js';
import { FILL_VEHICLES, samePlate } from '../lib/fillLists.js';
import {
  rememberBulkPhotosDraft,
  peekBulkPhotosDraft,
  clearBulkPhotosDraft,
} from '../lib/bulkPhotosDraft.js';
import {
  bulkPhotosListPath,
  parseBulkPhotosSearch,
  serializeBulkPhotosSearch,
} from '../lib/bulkPhotosListState.js';
import { reportEditPath } from '../lib/reportsListState.js';
import {
  buildPhotoAssignments,
  defaultPhotoMapping,
  destinationSlotsFor,
  expandMappedAssignments,
  expectedPhotoSlots,
  filledPhotoCount,
  isOpenTicket,
  parseVehiclePhotoName,
  photoMappingLabel,
  slotCode,
  tripPhotoFilled,
  tripPhotoUrl,
  vehicleLast4,
} from '../lib/bulkVehiclePhotos.js';

const IMAGE_RE = /^image\//;
const DAY_OPTIONS = [
  { v: 'today', l: 'Today' },
  { v: 'tomorrow', l: 'Tomorrow' },
  { v: 'yesterday', l: 'Yesterday' },
  { v: 'last_7_days', l: 'Last 7 days' },
];

function fileId(file) {
  return `${file.name}:${file.size}:${file.lastModified}`;
}

function isImageFile(file) {
  return IMAGE_RE.test(file.type || '') || /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(file.name);
}

async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i], i);
    }
  }
  const n = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRateLimitedError(err) {
  return /too many|slow down|rate limit|429/i.test(String(err?.message || err || ''));
}

async function withRateLimitRetry(fn, { tries = 6, baseMs = 1200 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isRateLimitedError(err) || attempt === tries - 1) throw err;
      await sleep(baseMs * 2 ** attempt);
    }
  }
  throw lastErr;
}

function isWaiting(row) {
  if (row?.hold_until_push) return true;
  return Boolean(row.release_at) && new Date(row.release_at).getTime() > Date.now();
}

/** Trips still held on admin and not yet visible on the on-prem PC. */
function isPushable(row) {
  if (!row?.id || row.local_id) return false;
  return isWaiting(row);
}

function syncState(row) {
  if (isWaiting(row)) return { key: 'waiting', tone: 'info', label: 'Waiting' };
  if (row.synced_to_local) return { key: 'synced', tone: 'success', label: 'Synced' };
  return { key: 'pending', tone: 'warning', label: 'Pending' };
}

function uniqueSorted(values) {
  return [...new Set(values.filter(Boolean))].sort((a, b) =>
    String(a).localeCompare(String(b), 'en-IN'),
  );
}

function toLocalYmd(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return ymd(d);
}

function listDatesFromRange(range) {
  const start = new Date(range.from);
  const end = new Date(range.to);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return [];
  const out = [];
  const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const endDay = new Date(end.getFullYear(), end.getMonth(), end.getDate());
  while (cursor <= endDay) {
    out.push(ymd(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return out;
}

function selectedDatesLabel(dates) {
  if (!dates.length) return 'no dates selected';
  if (dates.length === 1) return dates[0];
  return `${dates.length} dates (${dates[0]} to ${dates[dates.length - 1]})`;
}

function zipName(dates) {
  if (!dates.length) return 'remote-reports';
  if (dates.length === 1) return `remote-reports-${dates[0]}`;
  return `remote-reports-${dates[0]}_to_${dates[dates.length - 1]}`;
}

const PHOTO_MAPPING_STORAGE_KEY = 'wb_bulk_photo_mapping';

function loadPhotoMapping() {
  try {
    const stored = localStorage.getItem(PHOTO_MAPPING_STORAGE_KEY);
    const defaults = defaultPhotoMapping();
    if (stored) {
      const raw = JSON.parse(stored);
      return Object.fromEntries(
        ['arrival', 'departure'].map((pass) => [
          pass,
          Object.fromEntries(
            [1, 2, 3].map((source) => {
              const destinations = raw?.[pass]?.[source];
              return [
                source,
                Array.isArray(destinations)
                  ? [...new Set(destinations.map(Number).filter((n) => n >= 1 && n <= 3))]
                  : defaults[pass][source],
              ];
            }),
          ),
        ]),
      );
    }

    const legacy = JSON.parse(localStorage.getItem('wb_bulk_photo_share') || 'null');
    if (legacy) {
      const group = Array.isArray(legacy.departure)
        ? [...new Set(legacy.departure.map(Number).filter((n) => n >= 1 && n <= 3))]
        : [];
      return {
        ...defaults,
        departure: Object.fromEntries(
          [1, 2, 3].map((source) => [
            source,
            group.includes(source) ? group : [source],
          ]),
        ),
      };
    }
    return defaults;
  } catch {
    return defaultPhotoMapping();
  }
}

function savePhotoMapping(mapping) {
  localStorage.setItem(PHOTO_MAPPING_STORAGE_KEY, JSON.stringify(mapping));
}

export default function BulkPhotoUpload() {
  const [searchParams, setSearchParams] = useSearchParams();
  const filters = parseBulkPhotosSearch(searchParams);
  const {
    day,
    customDate: filterCustomDate,
    vehicle,
    operator,
    ticketStatus,
    syncFilter,
    photoFilter,
    search,
  } = filters;
  const customDate = filterCustomDate || ymd();
  // Stabilize on a string key — parseBulkPhotosSearch() returns a new array each render.
  const selectedDatesKey = (filters.selectedDates || []).join(',');
  const selectedDates = useMemo(() => {
    if (selectedDatesKey) return selectedDatesKey.split(',').filter(Boolean).sort();
    if (day === 'custom' && customDate) return [customDate];
    return listDatesFromRange(periodToRange(day));
  }, [selectedDatesKey, day, customDate]);
  const [dateInput, setDateInput] = useState(customDate);
  const [searchInput, setSearchInput] = useState(search);
  const draft = peekBulkPhotosDraft();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState(() => draft.message || '');
  const [files, setFiles] = useState(() => draft.files || []);
  const [overrides, setOverrides] = useState(() => draft.overrides || {});
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(null);
  const [results, setResults] = useState(() => draft.results || null);
  const [dragOver, setDragOver] = useState(false);
  const [zipBusy, setZipBusy] = useState(false);
  const [imageBusyId, setImageBusyId] = useState('');
  const [bulkImagesBusy, setBulkImagesBusy] = useState(false);
  const [zipOpen, setZipOpen] = useState(false);
  const [zipVehicles, setZipVehicles] = useState([]);
  const [lightbox, setLightbox] = useState(null);
  const [photoMapping, setPhotoMapping] = useState(loadPhotoMapping);
  const [configOpen, setConfigOpen] = useState(false);
  const [draftMapping, setDraftMapping] = useState(loadPhotoMapping);
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [pushBusy, setPushBusy] = useState(false);
  const [removingPhotoKey, setRemovingPhotoKey] = useState('');
  const listReturnTo = bulkPhotosListPath(filters);

  function updateFilters(patch) {
    const next = {
      ...filters,
      ...patch,
    };
    if (patch.day && patch.day !== 'custom' && !('selectedDates' in patch)) {
      next.customDate = '';
      next.selectedDates = [];
    }
    if ('selectedDates' in patch) {
      next.selectedDates = [...new Set(patch.selectedDates || [])].sort();
      if (next.selectedDates.length === 1) next.customDate = next.selectedDates[0];
      if (next.selectedDates.length > 1) {
        next.day = 'custom';
        next.customDate = next.selectedDates[0];
      }
    }
    setSearchParams(serializeBulkPhotosSearch(next), { replace: true });
  }

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const orderedDates = [...selectedDates].sort();
      if (!orderedDates.length) {
        setRows([]);
        return;
      }
      const firstRange = rangeForLocalDate(orderedDates[0]);
      const lastRange = rangeForLocalDate(orderedDates[orderedDates.length - 1]);
      const range = { from: firstRange.from, to: lastRange.to };
      const data = await api.getRemoteTrips({ ...range, limit: '500' });
      const selectedSet = new Set(orderedDates);
      const list = (data.rows || []).filter((row) => {
        const key = toLocalYmd(row.timestamp_in || row.created_at);
        return key && selectedSet.has(key);
      });
      setRows(list);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [selectedDates]);

  // Depend on the stable date key so URL re-parses do not spam /remote-trips.
  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    setSearchInput(search);
  }, [search]);

  useEffect(() => {
    setDateInput(selectedDates[selectedDates.length - 1] || customDate || ymd());
  }, [selectedDates, customDate]);

  useEffect(() => {
    const next = searchInput.trim();
    const timer = setTimeout(() => {
      setSearchParams((current) => {
        const parsed = parseBulkPhotosSearch(current);
        if (next === parsed.search) return current;
        return serializeBulkPhotosSearch({ ...parsed, search: next });
      }, { replace: true });
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput, setSearchParams]);

  // Keep staged uploads across Edit navigation (do not revoke previews on unmount).
  useEffect(() => {
    rememberBulkPhotosDraft({ files, overrides, results, message });
  }, [files, overrides, results, message]);

  const vehicles = useMemo(() => {
    const fromTrips = uniqueSorted(rows.map((r) => r.truck_number));
    const extra = fromTrips.filter((plate) => !FILL_VEHICLES.some((v) => samePlate(v, plate)));
    return [...FILL_VEHICLES, ...extra];
  }, [rows]);
  const operators = useMemo(
    () => uniqueSorted(rows.map((r) => r.operator_name)),
    [rows],
  );

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((row) => {
      if (vehicle !== 'all' && row.truck_number !== vehicle) return false;
      if (operator !== 'all' && row.operator_name !== operator) return false;
      if (ticketStatus !== 'all' && String(row.ticket_status || '').toUpperCase() !== ticketStatus) {
        return false;
      }
      const sync = syncState(row).key;
      if (syncFilter !== 'all' && sync !== syncFilter) return false;
      const slots = expectedPhotoSlots(row);
      const filled = filledPhotoCount(row);
      if (photoFilter === 'missing' && filled >= slots.length) return false;
      if (photoFilter === 'complete' && filled < slots.length) return false;
      if (q) {
        const hay = `${row.slip_number} ${row.truck_number} ${vehicleLast4(row.truck_number)} ${
          row.operator_name || ''
        }`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [rows, vehicle, operator, ticketStatus, syncFilter, photoFilter, search]);

  const pushableRows = useMemo(() => filteredRows.filter(isPushable), [filteredRows]);
  const pushableIdSet = useMemo(
    () => new Set(pushableRows.map((r) => r.id)),
    [pushableRows],
  );
  const selectedPushableIds = useMemo(
    () => [...selectedIds].filter((id) => pushableIdSet.has(id)),
    [selectedIds, pushableIdSet],
  );
  const allPushableSelected =
    pushableRows.length > 0 && selectedPushableIds.length === pushableRows.length;

  // Drop selections that left the current list (filter/date change or after push).
  useEffect(() => {
    setSelectedIds((prev) => {
      if (!prev.size) return prev;
      const next = new Set([...prev].filter((id) => pushableIdSet.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [pushableIdSet]);

  const assignments = useMemo(
    () => buildPhotoAssignments(files, rows, overrides),
    [files, rows, overrides],
  );
  const assignmentTargets = useMemo(
    () =>
      assignments.flatMap((item) =>
        (item.targets || []).map((target) => ({
          ...item,
          trip: target.trip,
          replace: target.replace,
          ready: true,
          warning: '',
          error: '',
        })),
      ),
    [assignments],
  );
  const expandedAssignments = useMemo(
    () => expandMappedAssignments(assignmentTargets, photoMapping),
    [assignmentTargets, photoMapping],
  );
  const fileById = useMemo(() => new Map(files.map((f) => [f.id, f])), [files]);
  const ready = expandedAssignments.filter((a) => a.ready);
  const problemCount = assignments.filter((a) => !a.ready).length;
  const tripIds = [...new Set(ready.map((a) => a.trip.id))];
  const incomingByTrip = useMemo(() => {
    const map = new Map();
    for (const a of ready) {
      const key = `${a.trip.id}:${a.parsed.pass}:${a.parsed.slot}`;
      map.set(key, a);
    }
    return map;
  }, [ready]);

  function pickDay(value) {
    const dates = listDatesFromRange(periodToRange(value));
    const useDates = value === 'last_7_days' ? dates : dates.slice(0, 1);
    setDateInput(useDates[useDates.length - 1] || ymd());
    updateFilters({
      day: value === 'last_7_days' ? 'custom' : value,
      customDate: useDates[0] || '',
      selectedDates: useDates,
      vehicle: 'all',
      operator: 'all',
    });
  }

  function addDate(value) {
    if (!value) return;
    const next = [...new Set([...selectedDates, value])].sort();
    setDateInput(value);
    updateFilters({
      day: 'custom',
      customDate: next[0] || value,
      selectedDates: next,
      vehicle: 'all',
      operator: 'all',
    });
  }

  function removeDate(value) {
    const next = selectedDates.filter((d) => d !== value);
    const fallback = next.length ? next : [ymd()];
    updateFilters({
      day: 'custom',
      customDate: fallback[0],
      selectedDates: fallback,
    });
  }

  function isPresetActive(value) {
    const preset = listDatesFromRange(periodToRange(value));
    const picked = [...selectedDates].sort();
    if (value === 'last_7_days') {
      return preset.length === picked.length && preset.every((date, i) => date === picked[i]);
    }
    return picked.length === 1 && picked[0] === preset[0];
  }

  function addFiles(list, { directSlot = false } = {}) {
    const incoming = Array.from(list || []).filter(isImageFile);
    if (!incoming.length) return;
    setFiles((prev) => {
      const seen = new Set(prev.map((f) => f.id));
      const next = [...prev];
      for (const file of incoming) {
        const id = fileId(file);
        if (seen.has(id)) continue;
        seen.add(id);
        next.push({
          id,
          name: file.name,
          file,
          directSlot,
          preview: URL.createObjectURL(file),
        });
      }
      return next;
    });
    setResults(null);
    setMessage('');
  }

  async function addBlankPhotoForSlot(trip, slot) {
    const last4 = vehicleLast4(trip.truck_number);
    if (!last4) {
      setError(`Cannot create a camera filename for ${trip.truck_number || 'this vehicle'}.`);
      return;
    }
    try {
      setError('');
      const response = await fetch(blankPhotoUrl);
      if (!response.ok) throw new Error('Could not load the blank image');
      const file = new File(
        [await response.blob()],
        `${last4}-${slot.code}.png`,
        { type: 'image/png', lastModified: Date.now() },
      );
      const id = fileId(file);
      addFiles([file], { directSlot: true });
      setOverrides((prev) => ({ ...prev, [id]: trip.id }));
    } catch (err) {
      setError(err.message);
    }
  }

  async function removeTripPhoto(trip, slot, incoming) {
    const photoKey = `${trip.id}:${slot.pass}:${slot.slot}`;
    if (incoming?.fileId) {
      removeFile(incoming.fileId);
      setMessage(`Cleared staged ${slot.code.toUpperCase()} for ${trip.slip_number}.`);
      return;
    }
    if (!tripPhotoFilled(trip, slot.pass, slot.slot)) return;

    setRemovingPhotoKey(photoKey);
    setError('');
    setMessage('');
    try {
      const result = await api.clearRemoteTripPhotos(trip.id, [
        { pass: slot.pass, slot: slot.slot },
      ]);
      setRows((prev) =>
        prev.map((row) =>
          row.id === trip.id
            ? {
                ...row,
                [`${slot.pass}_photo_${slot.slot}`]: null,
                [`${slot.pass}_photo_${slot.slot}_url`]: null,
              }
            : row,
        ),
      );
      const cleared = Array.isArray(result?.cleared) ? result.cleared : null;
      setMessage(
        cleared && cleared.length === 0
          ? `${slot.code.toUpperCase()} on ${trip.slip_number} was already empty.`
          : `Removed ${slot.code.toUpperCase()} from ${trip.slip_number}.`,
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setRemovingPhotoKey('');
    }
  }

  function removeFile(id) {
    setFiles((prev) => {
      const hit = prev.find((f) => f.id === id);
      if (hit?.preview) URL.revokeObjectURL(hit.preview);
      return prev.filter((f) => f.id !== id);
    });
    setOverrides((prev) => {
      if (!prev[id]) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setResults(null);
  }

  function clearFiles() {
    setFiles((prev) => {
      prev.forEach((f) => {
        if (f.preview) URL.revokeObjectURL(f.preview);
      });
      return [];
    });
    setOverrides({});
    setResults(null);
    setMessage('');
    setProgress(null);
    clearBulkPhotosDraft();
  }

  function setTripOverride(fileIdValue, tripId) {
    setOverrides((prev) => {
      if (!tripId) {
        if (!(fileIdValue in prev)) return prev;
        const next = { ...prev };
        delete next[fileIdValue];
        return next;
      }
      return { ...prev, [fileIdValue]: tripId };
    });
    setResults(null);
  }

  function openPhotoMappingConfig() {
    setDraftMapping(JSON.parse(JSON.stringify(photoMapping)));
    setConfigOpen(true);
  }

  function toggleDraftDestination(pass, source, destination) {
    setDraftMapping((prev) => {
      const current = new Set(prev[pass]?.[source] || []);
      if (current.has(destination)) current.delete(destination);
      else current.add(destination);
      return {
        ...prev,
        [pass]: {
          ...prev[pass],
          [source]: [...current].sort((a, b) => a - b),
        },
      };
    });
  }

  function applyPhotoMapping() {
    setPhotoMapping(draftMapping);
    savePhotoMapping(draftMapping);
    setConfigOpen(false);
  }

  async function uploadAll() {
    if (!ready.length || busy || pushBusy) return;
    if (
      !window.confirm(
        `Upload ${ready.length} photo(s) onto ${tripIds.length} remote trip(s) across ${selectedDates.length} selected date(s)? Existing camera slots will be replaced.`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError('');
    setMessage('');
    setResults(null);
    setProgress({ done: 0, total: ready.length, name: '' });

    const uploaded = [];
    try {
      // Keep upload concurrency low so media + attach do not trip rate limits.
      await mapPool(ready, 2, async (item) => {
        const entry = fileById.get(item.fileId);
        setProgress((p) => ({
          done: p?.done || 0,
          total: ready.length,
          name: item.name,
        }));
        try {
          const uploadedPhoto = await withRateLimitRetry(() =>
            api.uploadRemoteTripPhoto(
              item.trip.slip_number,
              item.parsed.slot,
              entry.file,
              item.parsed.pass,
            ),
          );
          uploaded.push({
            ...item,
            key: uploadedPhoto.key,
            status: 'uploaded',
          });
        } catch (err) {
          uploaded.push({
            ...item,
            status: 'failed',
            error: err.message,
          });
        }
        setProgress((p) => ({
          done: (p?.done || 0) + 1,
          total: ready.length,
          name: item.name,
        }));
      });

      const byTrip = new Map();
      for (const item of uploaded) {
        if (item.status !== 'uploaded' || !item.key) continue;
        if (!byTrip.has(item.trip.id)) byTrip.set(item.trip.id, []);
        byTrip.get(item.trip.id).push({
          slot: item.parsed.slot,
          pass: item.parsed.pass,
          key: item.key,
        });
      }

      let attachDone = 0;
      for (const [tripId, photoS3Keys] of byTrip.entries()) {
        setProgress({
          done: attachDone,
          total: byTrip.size,
          name: `attach ${tripId}`,
        });
        try {
          // eslint-disable-next-line no-await-in-loop
          await withRateLimitRetry(() => api.attachRemoteTripPhotos(tripId, photoS3Keys));
          for (const item of uploaded) {
            if (item.trip.id === tripId && item.status === 'uploaded') item.status = 'attached';
          }
        } catch (err) {
          for (const item of uploaded) {
            if (item.trip.id === tripId && item.status === 'uploaded') {
              item.status = 'attach-failed';
              item.error = `Uploaded to S3 but not attached: ${err.message}`;
            }
          }
        }
        attachDone += 1;
        // eslint-disable-next-line no-await-in-loop
        await sleep(150);
      }

      const attached = uploaded.filter((r) => r.status === 'attached').length;
      const failed = uploaded.filter((r) => r.status !== 'attached').length;
      setResults(uploaded);
      setMessage(
        failed
          ? `Attached ${attached} photo(s); ${failed} failed. The weighbridge PC re-pulls attached photos on the next sync.`
          : `Attached ${attached} photo(s) to ${byTrip.size} trip(s). The weighbridge PC re-pulls them on the next sync.`,
      );
      if (attached) {
        const byFile = new Map();
        for (const row of uploaded) {
          const list = byFile.get(row.fileId) || [];
          list.push(row);
          byFile.set(row.fileId, list);
        }
        const fullyDone = new Set(
          [...byFile.entries()]
            .filter(([, rows]) => rows.length && rows.every((r) => r.status === 'attached'))
            .map(([fileId]) => fileId),
        );
        setFiles((prev) => {
          const keep = [];
          for (const f of prev) {
            if (fullyDone.has(f.id)) {
              if (f.preview) URL.revokeObjectURL(f.preview);
            } else {
              keep.push(f);
            }
          }
          return keep;
        });
        await load();
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  const zipVehicleOptions = useMemo(() => {
    const extras = uniqueSorted(filteredRows.map((r) => r.truck_number)).filter(
      (plate) => !FILL_VEHICLES.some((v) => samePlate(v, plate)),
    );
    return [...FILL_VEHICLES, ...extras].map((plate) => ({
      plate,
      count: filteredRows.filter((row) => samePlate(row.truck_number, plate)).length,
    }));
  }, [filteredRows]);

  const zipTrips = useMemo(
    () => filteredRows.filter((row) => zipVehicles.some((plate) => samePlate(row.truck_number, plate))),
    [filteredRows, zipVehicles],
  );

  function openZipModal() {
    if (!filteredRows.length || zipBusy) return;
    setZipVehicles(
      zipVehicleOptions.filter((opt) => opt.count > 0).map((opt) => opt.plate),
    );
    setZipOpen(true);
    setError('');
    setMessage('');
  }

  function toggleZipVehicle(plate, checked) {
    setZipVehicles((prev) => {
      if (checked) return prev.includes(plate) ? prev : [...prev, plate];
      return prev.filter((v) => v !== plate);
    });
  }

  function toggleSelect(id, checked) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function toggleSelectAllPushable(checked) {
    setSelectedIds(() => {
      if (!checked) return new Set();
      return new Set(pushableRows.map((r) => r.id));
    });
  }

  async function pushVehicles(ids, { label } = {}) {
    const unique = [...new Set((ids || []).filter(Boolean))];
    if (!unique.length || pushBusy || busy || zipBusy || bulkImagesBusy) return;
    const ok = window.confirm(
      `Push/Sync ${unique.length} vehicle${unique.length === 1 ? '' : 's'} to the on-prem weighbridge?\n\n` +
        'Selected slips become visible on the PC after its next pull.',
    );
    if (!ok) return;

    setPushBusy(true);
    setError('');
    setMessage('');
    try {
      const data = await api.pushRemoteTrips(unique);
      const pushed = data.summary?.pushed ?? data.pushed?.length ?? 0;
      const skipped = data.summary?.skipped ?? data.skipped?.length ?? 0;
      setSelectedIds(new Set());
      await load();
      setMessage(
        skipped
          ? `Pushed ${pushed} of ${unique.length} slip(s)${label ? ` (${label})` : ''}. ${skipped} skipped (already synced or not held).`
          : `Pushed ${pushed} slip(s) to the weighbridge${label ? ` (${label})` : ''}.`,
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setPushBusy(false);
    }
  }

  async function createImagesForAll() {
    const trips = filteredRows.filter((row) => row?.id);
    if (!trips.length || bulkImagesBusy || busy || zipBusy || imageBusyId || pushBusy) return;
    const cameraCalls = trips.length * 6;
    const ok = window.confirm(
      `Create images for all ${trips.length} vehicle${trips.length === 1 ? '' : 's'} in this list?\n\n` +
        `Runs one trip at a time (up to ~${cameraCalls} camera jobs). This can take several minutes and uses the image API quota.`,
    );
    if (!ok) return;

    setBulkImagesBusy(true);
    setError('');
    setMessage('');
    setProgress({ done: 0, total: trips.length, name: 'create images' });
    const failed = [];
    let succeeded = 0;
    try {
      for (let i = 0; i < trips.length; i += 1) {
        const row = trips[i];
        const label = `${row.slip_number || row.id} (${row.truck_number || 'vehicle'})`;
        setImageBusyId(row.id);
        setProgress({
          done: i,
          total: trips.length,
          name: label,
        });
        try {
          // eslint-disable-next-line no-await-in-loop
          const result = await createTripImages(row, {
            onStatus: (status) => {
              setProgress({
                done: i,
                total: trips.length,
                name: `${label}: ${status}`,
              });
            },
          });
          if (result.changed) succeeded += 1;
          if (result.note) failed.push(`${label}: ${result.note}`);
          if (result.fatal) {
            failed.push(`Stopped early: ${result.fatal}`);
            break;
          }
        } catch (err) {
          failed.push(`${label}: ${err.message || 'failed'}`);
        }
        setProgress({
          done: i + 1,
          total: trips.length,
          name: label,
        });
      }
      // Refresh once at the end so thumbs/keys catch up.
      await load();
      setMessage(
        failed.length
          ? `Created images for ${succeeded} of ${trips.length} trip(s). ${failed.length} note(s): ${failed.slice(0, 6).join(' · ')}${failed.length > 6 ? '…' : ''}`
          : `Created images for ${succeeded} of ${trips.length} trip(s).`,
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setImageBusyId('');
      setBulkImagesBusy(false);
      setProgress(null);
    }
  }

  async function downloadReportsZip() {
    if (!zipTrips.length || zipBusy) return;
    setZipBusy(true);
    setError('');
    setMessage('');
    setProgress({ done: 0, total: zipTrips.length, name: 'reports zip' });
    try {
      const zip = new JSZip();
      const folderName = zipName([...selectedDates].sort());
      const folder = zip.folder(folderName);
      const failed = [];
      const filenameCounts = new Map();
      // Shared Chromium pool on the API allows modest concurrency safely.
      await mapPool(zipTrips, 2, async (row) => {
        setProgress((p) => ({
          done: p?.done || 0,
          total: zipTrips.length,
          name: row.slip_number,
        }));
        try {
          const blob = await withRateLimitRetry(
            () => api.fetchRemoteTripPdfBlob(row.id, { print: 'gross' }),
            { tries: 12, baseMs: 2000 },
          );
          const baseFilename = reportPdfFilename(
            row.truck_number,
            row.timestamp_out || row.timestamp_in,
          );
          const count = (filenameCounts.get(baseFilename) || 0) + 1;
          filenameCounts.set(baseFilename, count);
          const filename =
            count === 1
              ? baseFilename
              : `${baseFilename.slice(0, -4)}-${count}.pdf`;
          folder.file(filename, blob);
        } catch (err) {
          failed.push(`${row.slip_number}: ${err.message}`);
        }
        setProgress((p) => ({
          done: (p?.done || 0) + 1,
          total: zipTrips.length,
          name: row.slip_number,
        }));
      });
      const ok = zipTrips.length - failed.length;
      if (!ok) {
        throw new Error(failed.join('; ') || 'No reports could be downloaded');
      }
      const packed = await zip.generateAsync({
        type: 'blob',
        mimeType: 'application/zip',
        compression: 'DEFLATE',
        compressionOptions: { level: 6 },
      });
      api.saveBlob(
        new Blob([packed], { type: 'application/zip' }),
        `${folderName}.zip`,
      );
      setZipOpen(false);
      setMessage(
        failed.length
          ? `Downloaded ${ok} report(s) in ${folderName}.zip with print date = gross time. ${failed.length} failed: ${failed.join('; ')}`
          : `Downloaded ${ok} report(s) in ${folderName}.zip. Print date on each slip is the gross weigh time.`,
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setZipBusy(false);
      setProgress(null);
    }
  }

  return (
    <div className="space-y-6 max-w-[90rem]">
      <div>
        <h2 className="text-xl font-semibold">Bulk vehicle photos</h2>
        <p className="text-sm text-slate-400 mt-1">
          Drop all vehicle images in one go. Files are matched by filename: last 4 digits of the
          vehicle, a hyphen, then <span className="font-mono text-slate-300">ac1–ac3</span> (arrival)
          or <span className="font-mono text-slate-300">dc1–dc3</span> (departure). Example:{' '}
          <span className="font-mono text-slate-300">8715-ac1.jpg</span>.{' '}
          <Link to="/plan-gaps/fill" className="text-brand-300 hover:underline">
            Fill blocked slips
          </Link>
          {' · '}
          <Link to="/remote-trips" className="text-brand-300 hover:underline">
            Remote trips
          </Link>
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {DAY_OPTIONS.map((opt) => (
          <button
            key={opt.v}
            type="button"
            className={isPresetActive(opt.v) ? 'btn-primary' : 'btn-ghost'}
            onClick={() => pickDay(opt.v)}
          >
            {opt.l}
          </button>
        ))}
        <input
          type="date"
          className="field-input w-auto text-xs py-1"
          value={dateInput}
          onChange={(e) => setDateInput(e.target.value)}
        />
        <button type="button" className="btn-ghost text-xs" onClick={() => addDate(dateInput)}>
          Add date
        </button>
        {selectedDates.length > 1 && (
          <button
            type="button"
            className="btn-ghost text-xs text-red-300 hover:text-red-200"
            onClick={() =>
              updateFilters({
                day: 'today',
                customDate: ymd(),
                selectedDates: [ymd()],
              })
            }
          >
            Reset to today
          </button>
        )}
        <button type="button" className="btn-ghost text-xs" onClick={load} disabled={loading}>
          {loading ? 'Loading…' : 'Refresh'}
        </button>
        <button
          type="button"
          className="btn-ghost text-xs"
          disabled={!filteredRows.length || zipBusy || busy || bulkImagesBusy}
          onClick={openZipModal}
        >
          {zipBusy
            ? 'Zipping reports…'
            : `Download ${filteredRows.length} report${filteredRows.length === 1 ? '' : 's'} zip`}
        </button>
        <button
          type="button"
          className="btn-primary text-xs"
          disabled={
            !filteredRows.length ||
            busy ||
            zipBusy ||
            bulkImagesBusy ||
            pushBusy ||
            Boolean(imageBusyId)
          }
          onClick={createImagesForAll}
          title="Runs Create images for every trip in the current filtered list, one after another"
        >
          {bulkImagesBusy
            ? `Creating images… ${progress?.done ?? 0}/${progress?.total ?? filteredRows.length}`
            : `Create images for all (${filteredRows.length})`}
        </button>
        <button
          type="button"
          className="btn-primary text-xs"
          disabled={
            !selectedPushableIds.length ||
            busy ||
            zipBusy ||
            bulkImagesBusy ||
            pushBusy ||
            Boolean(imageBusyId)
          }
          onClick={() => pushVehicles(selectedPushableIds, { label: 'selected' })}
          title="Push only the checked Waiting slips to the on-prem weighbridge"
        >
          {pushBusy
            ? 'Pushing…'
            : `Push/Sync vehicles (${selectedPushableIds.length})`}
        </button>
        <button
          type="button"
          className="btn-ghost text-xs"
          disabled={
            !pushableRows.length ||
            busy ||
            zipBusy ||
            bulkImagesBusy ||
            pushBusy ||
            Boolean(imageBusyId)
          }
          onClick={() =>
            pushVehicles(
              pushableRows.map((r) => r.id),
              { label: 'all waiting in list' },
            )
          }
          title="Push every Waiting slip in the current filtered list"
        >
          Sync all ({pushableRows.length})
        </button>
        <span className="text-xs text-slate-500">
          {filteredRows.length} of {rows.length} trip{rows.length === 1 ? '' : 's'} ·{' '}
          {pushableRows.length} waiting · {selectedDatesLabel(selectedDates)}
        </span>
      </div>
      <div className="flex flex-wrap gap-2">
        {selectedDates.map((date) => (
          <button
            key={date}
            type="button"
            className="text-xs rounded border border-slate-700 px-2 py-1 text-slate-300 hover:border-slate-500"
            onClick={() => removeDate(date)}
            title="Remove date"
          >
            {date} ×
          </button>
        ))}
      </div>

      <div className="card p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3">
        <select
          className="field-input text-sm"
          value={vehicle}
          onChange={(e) => updateFilters({ vehicle: e.target.value })}
        >
          <option value="all">All vehicles</option>
          {vehicles.map((v) => (
            <option key={v} value={v}>
              {v}
            </option>
          ))}
        </select>
        <select
          className="field-input text-sm"
          value={operator}
          onChange={(e) => updateFilters({ operator: e.target.value })}
        >
          <option value="all">All operators</option>
          {operators.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
        <select
          className="field-input text-sm"
          value={ticketStatus}
          onChange={(e) => updateFilters({ ticketStatus: e.target.value })}
        >
          <option value="all">All tickets</option>
          <option value="CLOSED">Closed</option>
          <option value="OPEN">Open</option>
        </select>
        <select
          className="field-input text-sm"
          value={syncFilter}
          onChange={(e) => updateFilters({ syncFilter: e.target.value })}
        >
          <option value="all">All sync</option>
          <option value="synced">Synced</option>
          <option value="pending">Pending</option>
          <option value="waiting">Waiting</option>
        </select>
        <select
          className="field-input text-sm"
          value={photoFilter}
          onChange={(e) => updateFilters({ photoFilter: e.target.value })}
        >
          <option value="all">All photos</option>
          <option value="missing">Missing photos</option>
          <option value="complete">All cameras filled</option>
        </select>
        <input
          className="field-input text-sm"
          placeholder="Search slip, vehicle, last 4…"
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
        />
      </div>

      <div className="card overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-slate-400 border-b border-slate-800">
              <th className="p-3 w-10">
                <input
                  type="checkbox"
                  className="align-middle"
                  checked={allPushableSelected}
                  disabled={!pushableRows.length || pushBusy}
                  onChange={(e) => toggleSelectAllPushable(e.target.checked)}
                  title={
                    pushableRows.length
                      ? 'Select all waiting slips in this list'
                      : 'No waiting slips to select'
                  }
                  aria-label="Select all waiting slips"
                />
              </th>
              <th className="p-3">Slip</th>
              <th className="p-3">Vehicle</th>
              <th className="p-3">Operator</th>
              <th className="p-3">In / Out</th>
              <th className="p-3">Sync</th>
              <th className="p-3">Images</th>
              <th className="p-3">Photos</th>
              <th className="p-3" />
            </tr>
          </thead>
          <tbody>
            {filteredRows.map((row) => {
              const slots = expectedPhotoSlots(row);
              const filled = filledPhotoCount(row);
              const sync = syncState(row);
              const canPush = isPushable(row);
              const checked = selectedIds.has(row.id);
              return (
                <tr key={row.id} className="border-b border-slate-800/60 align-top">
                  <td className="p-3">
                    <input
                      type="checkbox"
                      className="align-middle"
                      checked={checked}
                      disabled={!canPush || pushBusy}
                      onChange={(e) => toggleSelect(row.id, e.target.checked)}
                      title={
                        canPush
                          ? `Select ${row.slip_number} for Push/Sync`
                          : 'Only waiting slips can be pushed'
                      }
                      aria-label={`Select ${row.slip_number || row.id}`}
                    />
                  </td>
                  <td className="p-3 font-mono text-xs whitespace-nowrap">
                    {row.slip_number}
                    <div className="text-slate-500 mt-1">
                      {isOpenTicket(row.ticket_status) ? 'Open' : 'Closed'}
                    </div>
                  </td>
                  <td className="p-3">
                    {row.truck_number}
                    <div className="text-xs text-slate-500">
                      {vehicleLast4(row.truck_number) || '—'} · {row.vehicle_type || ''}
                    </div>
                    <div className="text-xs text-slate-500">{fmtKg(row.net_weight)}</div>
                  </td>
                  <td className="p-3 text-xs">{row.operator_name || '—'}</td>
                  <td className="p-3 text-xs text-slate-400 whitespace-nowrap">
                    <div>{fmtDate(row.timestamp_in)}</div>
                    <div>
                      {isOpenTicket(row.ticket_status) ? 'Open ticket' : fmtDate(row.timestamp_out)}
                    </div>
                  </td>
                  <td className="p-3">
                    <Badge tone={sync.tone}>{sync.label}</Badge>
                    {isWaiting(row) && (
                      <div className="text-[11px] text-slate-500 mt-1 whitespace-nowrap">
                        {row.hold_until_push
                          ? 'held — push to sync'
                          : `until ${fmtDate(row.release_at)}`}
                      </div>
                    )}
                    {row.synced_at && !isWaiting(row) && (
                      <div className="text-[11px] text-slate-500 mt-1 whitespace-nowrap">
                        {fmtDate(row.synced_at)}
                      </div>
                    )}
                    <RemoveRemoteTripButton
                      tripId={row.id}
                      disabled={busy || pushBusy || Boolean(imageBusyId)}
                      onDone={load}
                      onError={(err) => setError(err.message)}
                    />
                  </td>
                  <td className="p-3">
                    <CreateTripImagesButton
                      trip={row}
                      disabled={
                        busy ||
                        pushBusy ||
                        bulkImagesBusy ||
                        (Boolean(imageBusyId) && imageBusyId !== row.id)
                      }
                      onBusy={(active) => setImageBusyId(active ? row.id : '')}
                      onDone={load}
                    />
                  </td>
                  <td className="p-3">
                    <div className="text-[11px] text-slate-500 mb-1">
                      {filled}/{slots.length} cameras
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {slots.map((slot) => {
                        const incoming = incomingByTrip.get(`${row.id}:${slot.pass}:${slot.slot}`);
                        const local = incoming && fileById.get(incoming.fileId);
                        const url = local?.preview || tripPhotoUrl(row, slot.pass, slot.slot);
                        const photoKey = `${row.id}:${slot.pass}:${slot.slot}`;
                        return (
                          <div key={slot.code} className="text-left">
                            <div className="text-[10px] text-slate-500 mb-0.5 flex items-center gap-1">
                              {slot.code.toUpperCase()}
                              {incoming ? (
                                <span className="text-brand-300">
                                  {incoming.copiedFrom ? 'copy' : 'new'}
                                </span>
                              ) : null}
                            </div>
                            {url ? (
                              <div>
                                <button
                                  type="button"
                                  className="block"
                                  onClick={() =>
                                    setLightbox({
                                      url,
                                      label: `${row.slip_number} ${slot.code.toUpperCase()}`,
                                    })
                                  }
                                >
                                  <img
                                    src={url}
                                    alt=""
                                    className="h-16 w-[4.5rem] rounded object-cover bg-slate-800 border border-slate-700"
                                  />
                                </button>
                                <RemovePhotoButton
                                  disabled={
                                    busy ||
                                    pushBusy ||
                                    bulkImagesBusy ||
                                    Boolean(imageBusyId) ||
                                    Boolean(removingPhotoKey)
                                  }
                                  busy={removingPhotoKey === photoKey}
                                  onConfirm={() => removeTripPhoto(row, slot, incoming)}
                                />
                              </div>
                            ) : (
                              <div className="flex flex-col items-center gap-1">
                                <div className="h-16 w-[4.5rem] rounded bg-slate-800/80 border border-dashed border-slate-700" />
                                <button
                                  type="button"
                                  className="text-[10px] text-brand-300 hover:text-brand-200 whitespace-nowrap"
                                  disabled={busy || Boolean(removingPhotoKey)}
                                  onClick={() => addBlankPhotoForSlot(row, slot)}
                                >
                                  Use blank
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </td>
                  <td className="p-3 whitespace-nowrap">
                    {row.slip_number ? (
                      <Link
                        to={reportEditPath(row.slip_number, { returnTo: listReturnTo })}
                        className="text-brand-400 hover:underline text-xs"
                      >
                        Edit
                      </Link>
                    ) : null}
                  </td>
                </tr>
              );
            })}
            {!loading && filteredRows.length === 0 && (
              <tr>
                <td colSpan={9} className="p-6 text-center text-slate-500">
                  No remote trips for {selectedDatesLabel(selectedDates)}
                  {rows.length ? ' with these filters' : ''}.{' '}
                  <Link to="/plan-gaps/fill" className="text-brand-300 hover:underline">
                    Fill blocked slips
                  </Link>
                  {rows.length ? ' or clear filters.' : ' first.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div
        className={`card p-5 space-y-3 ${dragOver ? 'border-brand-500 bg-brand-900/20' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          addFiles(e.dataTransfer.files);
        }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <label className="btn-primary cursor-pointer">
            Choose images
            <input
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              disabled={busy}
              onChange={(e) => {
                addFiles(e.target.files);
                e.target.value = '';
              }}
            />
          </label>
          <label className="btn-ghost cursor-pointer">
            Choose folder
            <input
              type="file"
              accept="image/*"
              multiple
              webkitdirectory=""
              className="hidden"
              disabled={busy}
              onChange={(e) => {
                addFiles(e.target.files);
                e.target.value = '';
              }}
            />
          </label>
          <button
            type="button"
            className="btn-ghost text-xs"
            disabled={busy}
            onClick={openPhotoMappingConfig}
          >
            Configuration
          </button>
          {files.length > 0 && (
            <button
              type="button"
              className="btn-ghost text-xs text-red-300 hover:text-red-200"
              onClick={clearFiles}
              disabled={busy}
            >
              Clear all
            </button>
          )}
          <span className="text-xs text-slate-500">
            Drop images here · names like 8715-ac1.jpg / 4968-dc2.jpg
            {' · '}
            {photoMappingLabel(photoMapping)}
          </span>
        </div>
        {!files.length && (
          <p className="text-xs text-slate-500">
            ac = arrival cameras 1–3, dc = departure cameras 1–3. The last 4 digits must match the
            vehicle on a trip in the list above.
          </p>
        )}
      </div>

      {files.length > 0 && (
        <div className="card overflow-x-auto">
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 pt-3">
            <p className="text-xs text-slate-400">
              {files.length} selected image{files.length === 1 ? '' : 's'}
              {ready.length !== assignments.filter((a) => a.ready).length
                ? ` · ${ready.length} destination slot(s) after mapping`
                : ''}
            </p>
            <button
              type="button"
              className="btn-ghost text-xs text-red-300 hover:text-red-200"
              onClick={clearFiles}
              disabled={busy}
            >
              Clear all
            </button>
          </div>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-slate-400 border-b border-slate-800">
                <th className="p-3">Image</th>
                <th className="p-3">File</th>
                <th className="p-3">Slot</th>
                <th className="p-3">Ticket</th>
                <th className="p-3">Status</th>
                <th className="p-3" />
              </tr>
            </thead>
            <tbody>
              {assignments.map((item) => {
                const entry = fileById.get(item.fileId);
                const parsed = item.parsed || parseVehiclePhotoName(item.name);
                const options = item.matches.length ? item.matches : rows;
                const destinationCodes = parsed
                  ? entry?.directSlot
                    ? [parsed.slot].map((slot) => slotCode(parsed.pass, slot).toUpperCase())
                    : destinationSlotsFor(parsed.pass, parsed.slot, photoMapping)
                      .map((slot) => slotCode(parsed.pass, slot).toUpperCase())
                  : [];
                return (
                  <tr key={item.fileId} className="border-b border-slate-800/60 align-top">
                    <td className="p-3">
                      {entry?.preview ? (
                        <img
                          src={entry.preview}
                          alt=""
                          className="h-14 w-20 rounded object-cover bg-slate-800"
                        />
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="p-3 font-mono text-xs break-all">{item.name}</td>
                    <td className="p-3 text-xs whitespace-nowrap">
                      {parsed ? (
                        <>
                          <span className="font-mono">{parsed.code.toUpperCase()}</span>
                          <div className="text-slate-500">
                            {parsed.pass} cam {parsed.slot}
                          </div>
                          {item.ready &&
                            (destinationCodes.length !== 1 || destinationCodes[0] !== parsed.code.toUpperCase()) && (
                              <div className="text-brand-300">
                                uploads to {destinationCodes.join(', ') || 'no slots'}
                              </div>
                          )}
                        </>
                      ) : (
                        <span className="text-slate-500">—</span>
                      )}
                    </td>
                    <td className="p-3">
                      <div className="text-xs text-slate-300 mb-1">
                        {item.targets?.length || 0} trip{(item.targets?.length || 0) === 1 ? '' : 's'}
                      </div>
                      <select
                        className="field-input text-xs py-1 min-w-[11rem]"
                        value={overrides[item.fileId] || ''}
                        disabled={busy || !options.length}
                        onChange={(e) => setTripOverride(item.fileId, e.target.value)}
                      >
                        <option value="">
                          {options.length > 1 ? `All matched trips (${options.length})` : 'Matched trip'}
                        </option>
                        {options.map((trip) => (
                          <option key={trip.id} value={trip.id}>
                            Only {trip.slip_number} · {trip.truck_number}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="p-3 text-xs space-y-1">
                      {item.ready && (
                        <Badge tone={item.replace ? 'warning' : 'success'}>
                          {item.replace ? 'Replace existing' : 'Ready'}
                        </Badge>
                      )}
                      {!item.ready && <Badge tone="danger">Fix</Badge>}
                      {item.warning && <p className="text-amber-300">{item.warning}</p>}
                      {item.error && <p className="text-red-300">{item.error}</p>}
                    </td>
                    <td className="p-3">
                      <button
                        type="button"
                        className="text-xs text-slate-400 hover:text-slate-200"
                        disabled={busy}
                        onClick={() => removeFile(item.fileId)}
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {message && <p className="text-sm text-emerald-400">{message}</p>}
      {error && <p className="text-sm text-red-400">{error}</p>}
      {progress && (
        <p className="text-sm text-slate-400">
          {zipBusy ? 'Reports' : bulkImagesBusy ? 'Creating images' : 'Uploading'}{' '}
          {progress.done}/{progress.total}
          {progress.name ? ` · ${progress.name}` : ''}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="btn-primary"
          disabled={!ready.length || busy || zipBusy || bulkImagesBusy}
          onClick={uploadAll}
        >
          {busy
            ? 'Uploading…'
            : `Upload ${ready.length} photo(s) to ${tripIds.length} trip(s)`}
        </button>
        {problemCount > 0 && (
          <span className="text-xs text-red-300">
            {problemCount} file{problemCount === 1 ? '' : 's'} need a valid name or ticket.
          </span>
        )}
      </div>

      {results && (
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-slate-400 border-b border-slate-800">
                <th className="p-3">File</th>
                <th className="p-3">Slip</th>
                <th className="p-3">Slot</th>
                <th className="p-3">Result</th>
              </tr>
            </thead>
            <tbody>
              {results.map((r) => (
                <tr
                  key={`${r.fileId}:${r.parsed?.pass || ''}:${r.parsed?.slot || ''}`}
                  className="border-b border-slate-800/60"
                >
                  <td className="p-3 font-mono text-xs">{r.name}</td>
                  <td className="p-3 font-mono text-xs">{r.trip?.slip_number}</td>
                  <td className="p-3 text-xs">
                    {r.parsed?.code?.toUpperCase()}
                    {r.copiedFrom ? (
                      <span className="text-slate-500"> · copy of {r.copiedFrom.toUpperCase()}</span>
                    ) : null}
                  </td>
                  <td className="p-3 text-xs">
                    {r.status === 'attached' ? (
                      <span className="text-emerald-400">Attached</span>
                    ) : (
                      <span className="text-red-300">{r.error || r.status}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {zipOpen && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className="card max-w-lg w-full p-5 space-y-4 max-h-[90vh] overflow-auto">
            <div>
              <h3 className="text-base font-semibold">Download reports zip</h3>
              <p className="text-xs text-slate-400 mt-1">
                Choose vehicles from the Fill Blocked Slips list. Each slip&apos;s Print Date will be
                the gross weigh time, not the time you download.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="btn-ghost text-xs"
                onClick={() =>
                  setZipVehicles(zipVehicleOptions.filter((opt) => opt.count > 0).map((opt) => opt.plate))
                }
              >
                Select trips on this page
              </button>
              <button type="button" className="btn-ghost text-xs" onClick={() => setZipVehicles([])}>
                Clear
              </button>
            </div>
            <div className="space-y-1 max-h-72 overflow-auto rounded-lg border border-slate-800 p-2">
              {zipVehicleOptions.map((opt, i) => {
                const checked = zipVehicles.some((v) => samePlate(v, opt.plate));
                return (
                  <label
                    key={opt.plate}
                    className={`flex items-center gap-2 rounded px-2 py-1.5 text-sm ${
                      opt.count ? 'hover:bg-slate-800/80' : 'opacity-50'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!opt.count || zipBusy}
                      onChange={(e) => toggleZipVehicle(opt.plate, e.target.checked)}
                    />
                    <span className="font-mono text-xs">
                      {i + 1}. {opt.plate}
                    </span>
                    <span className="ml-auto text-xs text-slate-500">
                      {opt.count} trip{opt.count === 1 ? '' : 's'}
                    </span>
                  </label>
                );
              })}
            </div>
            <p className="text-xs text-slate-400">
              {zipTrips.length} report{zipTrips.length === 1 ? '' : 's'} · print date = gross time
            </p>
            {progress && zipBusy && (
              <p className="text-sm text-slate-400">
                Reports {progress.done}/{progress.total}
                {progress.name ? ` · ${progress.name}` : ''}
              </p>
            )}
            {error && zipOpen && <p className="text-sm text-red-400">{error}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                className="btn-ghost"
                disabled={zipBusy}
                onClick={() => setZipOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={!zipTrips.length || zipBusy}
                onClick={downloadReportsZip}
              >
                {zipBusy
                  ? 'Zipping…'
                  : `Download ${zipTrips.length} report${zipTrips.length === 1 ? '' : 's'} zip`}
              </button>
            </div>
          </div>
        </div>
      )}

      {configOpen && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className="card max-w-lg w-full p-5 space-y-4 max-h-[90vh] overflow-auto">
            <div>
              <h3 className="text-base font-semibold">Photo slot mapping</h3>
              <p className="text-xs text-slate-400 mt-1">
                Choose which destination slots each named source image fills. Arrival and departure
                are configured separately. A directly uploaded image takes precedence for its slot.
              </p>
            </div>
            {[
              { pass: 'arrival', title: 'Arrival (AC)', prefix: 'AC' },
              { pass: 'departure', title: 'Departure (DC)', prefix: 'DC' },
            ].map((group) => (
              <div key={group.pass} className="space-y-3">
                <p className="text-sm font-medium">{group.title}</p>
                {[1, 2, 3].map((source) => (
                  <div key={source} className="grid grid-cols-[5rem_1fr] items-center gap-2">
                    <span className="text-xs text-slate-300">
                      {group.prefix}{source} image
                    </span>
                    <div className="flex flex-wrap gap-2">
                      {[1, 2, 3].map((destination) => {
                        const checked = (draftMapping[group.pass]?.[source] || []).includes(
                          destination,
                        );
                        return (
                          <label
                            key={destination}
                            className={`inline-flex items-center gap-2 rounded border px-2 py-1.5 text-xs cursor-pointer ${
                              checked
                                ? 'border-brand-500 bg-brand-900/30 text-brand-100'
                                : 'border-slate-700 text-slate-300'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                toggleDraftDestination(group.pass, source, destination)
                              }
                            />
                            {group.prefix}{destination}
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            ))}
            <p className="text-xs text-slate-400">
              Default: an AC1 image fills AC1 and AC2; an AC2 image fills AC3. Unchecked source
              images are not uploaded to any slot.
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" className="btn-ghost" onClick={() => setConfigOpen(false)}>
                Cancel
              </button>
              <button type="button" className="btn-primary" onClick={applyPhotoMapping}>
                Save
              </button>
            </div>
          </div>
        </div>
      )}

      {lightbox && (
        <button
          type="button"
          className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-6"
          onClick={() => setLightbox(null)}
        >
          <img
            src={lightbox.url}
            alt={lightbox.label}
            className="max-h-[90vh] max-w-[90vw] rounded object-contain"
          />
        </button>
      )}
    </div>
  );
}
