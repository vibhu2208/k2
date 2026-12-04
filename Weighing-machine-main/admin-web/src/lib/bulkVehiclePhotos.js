/** Last 4 digits of a vehicle registration, e.g. HR58D8715 → 8715. */
export function vehicleLast4(truckNumber) {
  const compact = String(truckNumber || '')
    .toUpperCase()
    .replace(/[\s-]/g, '');
  const match = compact.match(/(\d{4})$/);
  return match ? match[1] : '';
}

export function isOpenTicket(status) {
  return String(status || '').toUpperCase() === 'OPEN';
}

/**
 * Parse `8715-ac1.jpg` / `4968-dc3.png` (last 4 digits, hyphen, ac/dc + slot 1-3).
 * Also accepts 8715_ac1, 8715-ac-1, and a full plate prefix like HR58D8715-ac1.
 */
export function parseVehiclePhotoName(filename) {
  const base = String(filename || '')
    .replace(/^.*[\\/]/, '')
    .replace(/\.[^.]+$/, '');
  const match = base.match(/(\d{4})\s*[-_]\s*(a|d)\s*c\s*[-_]?\s*([1-3])\b/i);
  if (!match) return null;
  const arrival = match[2].toLowerCase() === 'a';
  const slot = Number(match[3]);
  return {
    last4: match[1],
    pass: arrival ? 'arrival' : 'departure',
    slot,
    code: `${arrival ? 'ac' : 'dc'}${slot}`,
  };
}

export function tripPhotoKey(trip, pass, slot) {
  return String(trip?.[`${pass}_photo_${slot}`] || '').trim();
}

export function tripPhotoFilled(trip, pass, slot) {
  return Boolean(tripPhotoKey(trip, pass, slot));
}

export function tripPhotoUrl(trip, pass, slot) {
  return trip?.[`${pass}_photo_${slot}_url`] || '';
}

export function expectedPhotoSlots(trip) {
  const arrival = [1, 2, 3].map((slot) => ({
    pass: 'arrival',
    slot,
    code: `ac${slot}`,
  }));
  if (isOpenTicket(trip?.ticket_status)) return arrival;
  return [
    ...arrival,
    ...[1, 2, 3].map((slot) => ({
      pass: 'departure',
      slot,
      code: `dc${slot}`,
    })),
  ];
}

export function filledPhotoCount(trip) {
  return expectedPhotoSlots(trip).filter((s) => tripPhotoFilled(trip, s.pass, s.slot)).length;
}

const SLOT_NUMS = [1, 2, 3];

function normalizeSlots(slots) {
  return [...new Set((slots || []).map(Number).filter((n) => SLOT_NUMS.includes(n)))].sort(
    (a, b) => a - b,
  );
}

export function defaultPhotoMapping() {
  return {
    // AC1 fills AC1+AC2 (same image); AC2 fills AC3. Same pattern for DC.
    arrival: { 1: [1, 2], 2: [3], 3: [3] },
    departure: { 1: [1, 2], 2: [3], 3: [3] },
  };
}

export function slotCode(pass, slot) {
  return `${pass === 'departure' ? 'dc' : 'ac'}${slot}`;
}

/** Destination slots for an uploaded source camera; missing mappings keep the source slot. */
export function destinationSlotsFor(pass, slot, photoMapping) {
  const destinations = photoMapping?.[pass]?.[slot];
  return Array.isArray(destinations) ? normalizeSlots(destinations) : [Number(slot)];
}

export function photoMappingLabel(photoMapping) {
  const parts = [];
  for (const pass of ['arrival', 'departure']) {
    for (const source of SLOT_NUMS) {
      const destinations = destinationSlotsFor(pass, source, photoMapping);
      if (destinations.length === 1 && destinations[0] === source) continue;
      if (destinations.length) {
        parts.push(
          `${slotCode(pass, source).toUpperCase()} -> ${destinations
            .map((slot) => slotCode(pass, slot).toUpperCase())
            .join('+')}`,
        );
      }
    }
  }
  return parts.join(' · ') || 'Cameras mapped to themselves';
}

/**
 * Map each ready source image onto its configured destination slots. A direct
 * image for a destination takes precedence over an image routed into that slot.
 */
export function expandMappedAssignments(assignments, photoMapping = {}) {
  const list = assignments || [];
  const ready = list.filter((a) => a.ready && a.trip && a.parsed);
  const candidates = new Map();
  for (const source of ready) {
    const destinations = source.directSlot
      ? [source.parsed.slot]
      : destinationSlotsFor(source.parsed.pass, source.parsed.slot, photoMapping);
    for (const slot of destinations) {
      if (isOpenTicket(source.trip.ticket_status) && source.parsed.pass === 'departure') continue;
      const key = `${source.trip.id}:${source.parsed.pass}:${slot}`;
      const bucket = candidates.get(key) || [];
      bucket.push({ source, slot });
      candidates.set(key, bucket);
    }
  }

  const mapped = [];
  for (const bucket of candidates.values()) {
    bucket.sort(
      (a, b) =>
        Number(b.source.parsed.slot === b.slot) -
          Number(a.source.parsed.slot === a.slot) ||
        a.source.parsed.slot - b.source.parsed.slot,
    );
    const { source, slot } = bucket[0];
    if (source.parsed.slot === slot) {
      mapped.push(source);
      continue;
    }
    mapped.push({
      ...source,
      copiedFrom: source.parsed.code,
      parsed: {
        ...source.parsed,
        slot,
        code: slotCode(source.parsed.pass, slot),
      },
      replace: tripPhotoFilled(source.trip, source.parsed.pass, slot),
      warning: `Mapped from ${source.parsed.code.toUpperCase()}`,
      error: '',
      ready: true,
    });
  }

  return [...list.filter((item) => !item.ready), ...mapped];
}

/**
 * Re-apply slot mapping onto trips that already have source photos attached.
 * Destination keys are copied from source S3 keys; a direct source for a slot
 * wins when multiple sources map into it. Unchanged slots are omitted.
 */
export function planMappedPhotoSync(trips, photoMapping = {}) {
  const plans = [];
  for (const trip of trips || []) {
    const photoS3Keys = [];
    for (const pass of ['arrival', 'departure']) {
      if (isOpenTicket(trip.ticket_status) && pass === 'departure') continue;
      const candidates = new Map();
      for (const source of SLOT_NUMS) {
        const key = tripPhotoKey(trip, pass, source);
        if (!key) continue;
        for (const destination of destinationSlotsFor(pass, source, photoMapping)) {
          const bucket = candidates.get(destination) || [];
          bucket.push({ source, key });
          candidates.set(destination, bucket);
        }
      }
      for (const [destination, bucket] of candidates.entries()) {
        bucket.sort(
          (a, b) =>
            Number(b.source === destination) - Number(a.source === destination) ||
            a.source - b.source,
        );
        const winner = bucket[0];
        if (tripPhotoKey(trip, pass, destination) === winner.key) continue;
        photoS3Keys.push({
          pass,
          slot: destination,
          key: winner.key,
          copiedFrom: winner.source === destination ? '' : slotCode(pass, winner.source),
        });
      }
    }
    if (photoS3Keys.length) {
      plans.push({ trip, photoS3Keys });
    }
  }
  return plans;
}

function tripTime(trip) {
  const t = new Date(trip?.timestamp_in || trip?.created_at || 0).getTime();
  return Number.isFinite(t) ? t : 0;
}

export function tripsMatchingLast4(trips, last4) {
  const needle = String(last4 || '');
  return (trips || [])
    .filter((trip) => vehicleLast4(trip.truck_number) === needle)
    .sort((a, b) => tripTime(a) - tripTime(b));
}

function pickTrip(parsed, trips) {
  const matches = tripsMatchingLast4(trips, parsed.last4);
  if (!matches.length) return { trip: null, matches, reason: 'no-vehicle' };
  if (matches.length === 1) return { trip: matches[0], matches, reason: 'unique' };
  const missing = matches.filter((trip) => !tripPhotoFilled(trip, parsed.pass, parsed.slot));
  const pool = missing.length ? missing : matches;
  return { trip: pool[0], matches, reason: 'ambiguous' };
}

/**
 * Map selected image files onto remote trips using the last4-ac/dc filename rule.
 * `overrides[fileId]` forces a trip id (manual pick when the last 4 is shared).
 */
export function buildPhotoAssignments(files, trips, overrides = {}) {
  const used = new Map();
  return (files || []).map((file) => {
    const parsed = parseVehiclePhotoName(file.name);
    if (!parsed) {
      return {
        fileId: file.id,
        name: file.name,
        parsed: null,
        trip: null,
        matches: [],
        ready: false,
        replace: false,
        error: 'Name must be last 4 digits, hyphen, then ac1–ac3 or dc1–dc3 (e.g. 8715-ac1.jpg)',
      };
    }

    const overrideId = String(overrides[file.id] || '');
    const allMatches = tripsMatchingLast4(trips, parsed.last4);
    const selectedMatches = overrideId
      ? allMatches.filter((row) => String(row.id) === overrideId)
      : allMatches;
    if (!allMatches.length || !selectedMatches.length) {
      return {
        fileId: file.id,
        name: file.name,
        parsed,
        trip: null,
        targets: [],
        matches: allMatches,
        ready: false,
        replace: false,
        error: `No remote trip with a vehicle ending ${parsed.last4}`,
      };
    }
    const openOnly =
      parsed.pass === 'departure' &&
      selectedMatches.every((trip) => isOpenTicket(trip.ticket_status));
    if (openOnly) {
      return {
        fileId: file.id,
        name: file.name,
        directSlot: Boolean(file.directSlot),
        parsed,
        trip: selectedMatches[0] || null,
        targets: [],
        matches: selectedMatches,
        ready: false,
        replace: false,
        error: `${selectedMatches[0]?.slip_number || 'Selected trip'} is an open ticket — only arrival (ac) photos`,
      };
    }
    const targets = [];
    let duplicateCount = 0;
    for (const trip of selectedMatches) {
      if (isOpenTicket(trip.ticket_status) && parsed.pass === 'departure') continue;
      const slotKey = `${trip.id}:${parsed.pass}:${parsed.slot}`;
      if (used.has(slotKey)) {
        duplicateCount += 1;
        continue;
      }
      used.set(slotKey, file.name);
      targets.push({
        trip,
        replace: tripPhotoFilled(trip, parsed.pass, parsed.slot),
      });
    }
    if (!targets.length) {
      return {
        fileId: file.id,
        name: file.name,
        parsed,
        trip: selectedMatches[0] || null,
        targets: [],
        matches: selectedMatches,
        ready: false,
        replace: false,
        error: `No eligible trips left for ${parsed.code.toUpperCase()} (already assigned or open tickets)`,
      };
    }
    const replace = targets.some((target) => target.replace);
    const selectedCount = selectedMatches.filter(
      (trip) => !(isOpenTicket(trip.ticket_status) && parsed.pass === 'departure'),
    ).length;
    const skippedCount = Math.max(0, selectedCount - targets.length);
    const warnings = [];
    if (targets.length > 1) warnings.push(`Applies to ${targets.length} trips`);
    if (skippedCount > 0 || duplicateCount > 0) {
      warnings.push(`Skipped ${Math.max(skippedCount, duplicateCount)} duplicate/open target(s)`);
    }
    return {
      fileId: file.id,
      name: file.name,
      directSlot: Boolean(file.directSlot),
      parsed,
      trip: targets[0].trip,
      targets,
      matches: allMatches,
      ready: targets.length > 0,
      replace,
      warning: warnings.join(' · '),
      error: '',
    };
  });
}
