import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { editBackLabel, editBackPath } from '../lib/reportsListState.js';
import { api } from '../api/client.js';
import { fmtDate, fmtKg, toDatetimeLocalValue } from '../lib/format.js';
import RemovePhotoButton from '../components/RemovePhotoButton.jsx';
import blankPhotoUrl from '../assets/blank-photo.png';

const PHOTO_SLOTS = [1, 2, 3];

const PHOTO_PASSES = [
  {
    pass: 'arrival',
    title: 'Arrival (tare) photos',
    hint: 'Used on tare / arrival side of the report',
    columnPrefix: 'arrival_photo',
  },
  {
    pass: 'departure',
    title: 'Departure (gross) photos',
    hint: 'Used on gross / departure side of the report',
    columnPrefix: 'departure_photo',
  },
];

function photoKey(pass, slot) {
  return `${pass}:${slot}`;
}

function PhotoSlot({
  pass,
  slot,
  title,
  existingUrl,
  previewUrl,
  onFileChange,
  onUseBlankImage,
  onRemove,
  removing,
  disabled,
}) {
  const hasImage = Boolean(previewUrl || existingUrl);
  return (
    <div>
      <label className="text-xs text-slate-500">{title}</label>
      <input
        type="file"
        accept="image/*"
        className="field-input mt-1 text-xs"
        disabled={disabled}
        onChange={(e) => onFileChange(pass, slot, e.target.files?.[0] || null)}
      />
      <div className="mt-2 h-24 rounded border border-slate-700 bg-slate-900/50 overflow-hidden flex items-center justify-center">
        {previewUrl ? (
          <img src={previewUrl} alt={title} className="h-full w-full object-cover" />
        ) : existingUrl ? (
          <img src={existingUrl} alt={title} className="h-full w-full object-cover" />
        ) : (
          <div className="flex flex-col items-center gap-2">
            <span className="text-[10px] text-slate-500 px-2 text-center">No photo</span>
            <button
              type="button"
              className="btn-ghost text-xs"
              disabled={disabled}
              onClick={() => onUseBlankImage(pass, slot)}
            >
              Use blank image
            </button>
          </div>
        )}
      </div>
      {hasImage ? (
        <RemovePhotoButton
          disabled={disabled}
          busy={removing}
          onConfirm={() => onRemove(pass, slot)}
        />
      ) : null}
    </div>
  );
}

export default function ReportEdit() {
  const { slip } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const backTo = editBackPath(searchParams);
  const backLabel = editBackLabel(backTo);
  const [report, setReport] = useState(null);
  const [form, setForm] = useState({});
  const [photos, setPhotos] = useState({});
  const [previews, setPreviews] = useState({});
  const [lists, setLists] = useState({
    materials: [],
    customers: [],
    destinations: [],
    operators: [],
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [pdfBusy, setPdfBusy] = useState(false);
  const [removingPhotoKey, setRemovingPhotoKey] = useState('');
  const isOpen = String(report?.ticket_status || '').toUpperCase() === 'OPEN';

  useEffect(() => {
    async function load() {
      setLoading(true);
      try {
        const [reportRes, materials, customers, destinations, operators] = await Promise.all([
          api.getReport(slip),
          api.getList('materials'),
          api.getList('customers'),
          api.getList('destinations'),
          api.getList('operators'),
        ]);
        const r = reportRes.report;
        setReport(r);
        setForm({
          slip_number: r.slip_number || slip,
          truck_number: r.truck_number || '',
          gross_weight: r.gross_weight ?? '',
          tare_weight: r.tare_weight ?? '',
          timestamp_in: toDatetimeLocalValue(r.timestamp_in),
          timestamp_out: toDatetimeLocalValue(r.timestamp_out),
          material: r.material || '',
          customer_name: r.customer_name || '',
          destination: r.destination || '',
          operator_name: r.operator_name || '',
        });
        setLists({
          materials: materials.items || [],
          customers: customers.items || [],
          destinations: destinations.items || [],
          operators: operators.items || [],
        });
      } catch (err) {
        setError(err.message);
      } finally {
        setLoading(false);
      }
    }
    load();
  }, [slip]);

  function updateField(key, value) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  function onPhotoFileChange(pass, slot, file) {
    const key = photoKey(pass, slot);
    setPhotos((prev) => {
      const next = { ...prev };
      if (file) next[key] = file;
      else delete next[key];
      return next;
    });
    setPreviews((prev) => {
      const next = { ...prev };
      if (next[key]) URL.revokeObjectURL(next[key]);
      if (file) next[key] = URL.createObjectURL(file);
      else delete next[key];
      return next;
    });
  }

  async function onUseBlankImage(pass, slot) {
    setError('');
    try {
      const response = await fetch(blankPhotoUrl);
      if (!response.ok) throw new Error('Could not load the blank image');
      const file = new File([await response.blob()], 'blank-photo.png', { type: 'image/png' });
      onPhotoFileChange(pass, slot, file);
    } catch (err) {
      setError(err.message);
    }
  }

  async function onRemovePhoto(pass, slot) {
    const key = photoKey(pass, slot);
    const hasPending = Boolean(photos[key] || previews[key]);
    const columnPrefix = pass === 'arrival' ? 'arrival_photo' : 'departure_photo';
    const hasExisting = Boolean(report?.[`${columnPrefix}_${slot}`] || report?.[`${columnPrefix}_${slot}_url`]);

    // Pending local pick — just discard the selection.
    if (hasPending && !hasExisting) {
      onPhotoFileChange(pass, slot, null);
      setMessage(`Cleared pending ${pass} camera ${slot} selection.`);
      return;
    }
    if (hasPending) {
      onPhotoFileChange(pass, slot, null);
    }
    if (!hasExisting) return;

    setRemovingPhotoKey(key);
    setError('');
    setMessage('');
    try {
      const result = await api.clearReportPhoto(slip, { pass, slot });
      setReport((prev) =>
        prev
          ? {
              ...prev,
              [`${columnPrefix}_${slot}`]: null,
              [`${columnPrefix}_${slot}_url`]: null,
            }
          : prev,
      );
      setMessage(
        result.alreadyCleared
          ? `${pass} camera ${slot} was already empty.`
          : `Removed ${pass} camera ${slot}. Queued for weighbridge PC (command ${result.command?.id?.slice(0, 8)}…).`,
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setRemovingPhotoKey('');
    }
  }

  async function uploadPhoto(pass, slot, file) {
    if (!file) return null;
    const uploaded = await api.uploadMirrorPhoto(slip, slot, file, pass);
    return { slot, key: uploaded.key, pass };
  }

  async function onSave(e) {
    e.preventDefault();
    if (!String(form.slip_number || '').trim()) {
      setError('Slip number is required');
      return;
    }
    if (!String(form.truck_number || '').trim()) {
      setError('Vehicle number is required');
      return;
    }
    if (isOpen) {
      const gross = Number(form.gross_weight);
      const tare = Number(form.tare_weight);
      if (!(gross > 0) || !(tare > 0)) {
        setError('Enter both gross and tare weight to close the ticket');
        return;
      }
      if (gross < tare) {
        setError('Gross weight must be greater than tare weight');
        return;
      }
      if (
        !window.confirm(
          `Close open ticket ${slip}? Gross ${gross} kg, tare ${tare} kg, net ${gross - tare} kg. The weighbridge PC closes it and generates the report.`,
        )
      ) {
        return;
      }
    }
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const uploadJobs = [];
      for (const { pass } of PHOTO_PASSES) {
        for (const slot of PHOTO_SLOTS) {
          const file = photos[photoKey(pass, slot)];
          if (file) uploadJobs.push(uploadPhoto(pass, slot, file));
        }
      }
      const photoS3Keys = (await Promise.all(uploadJobs)).filter(Boolean);

      const { destination: _destinationIgnored, ...formWithoutDestination } = form;
      const payload = {
        ...formWithoutDestination,
        timestamp_in: form.timestamp_in ? new Date(form.timestamp_in).toISOString() : undefined,
        timestamp_out: form.timestamp_out ? new Date(form.timestamp_out).toISOString() : undefined,
        photoS3Keys,
      };

      const result = isOpen
        ? await api.closeReport(slip, payload)
        : await api.editReport(slip, payload);
      const savedSlip = result.slip_number || form.slip_number || slip;
      setPhotos({});
      setPreviews((prev) => {
        Object.values(prev).forEach((url) => {
          if (url) URL.revokeObjectURL(url);
        });
        return {};
      });
      // Reload so optimistic mirror photo keys show immediately (admin does not
      // need to wait for the weighbridge PC). PDF on the PC still regenerates after sync.
      try {
        const refreshed = await api.getReport(savedSlip);
        const r = refreshed.report;
        if (r) {
          setReport(r);
          setForm({
            slip_number: r.slip_number || savedSlip,
            truck_number: r.truck_number || '',
            gross_weight: r.gross_weight ?? '',
            tare_weight: r.tare_weight ?? '',
            timestamp_in: toDatetimeLocalValue(r.timestamp_in),
            timestamp_out: toDatetimeLocalValue(r.timestamp_out),
            material: r.material || '',
            customer_name: r.customer_name || '',
            destination: r.destination || '',
            operator_name: r.operator_name || '',
          });
        }
      } catch {
        // Keep the form values if refresh fails; save already succeeded.
      }
      setMessage(
        `${isOpen ? 'Ticket closed on admin' : 'Saved on admin'}${photoS3Keys.length ? ' (photos updated)' : ''}. Queued for weighbridge PC (command ${result.command?.id?.slice(0, 8)}…). Status: ${result.command?.status}. PDF regenerates on the PC after sync.`,
      );
      if (savedSlip && savedSlip !== slip) {
        navigate(`/reports/${encodeURIComponent(savedSlip)}/edit${searchParams.toString() ? `?${searchParams.toString()}` : ''}`, { replace: true });
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function onDelete() {
    if (!window.confirm(`Delete report ${slip}? This removes the ticket on the weighbridge PC.`)) {
      return;
    }
    setSaving(true);
    setError('');
    try {
      const result = await api.deleteReport(slip);
      setMessage(`Delete queued (command ${result.command?.id?.slice(0, 8)}…)`);
      setTimeout(() => navigate(backTo), 1500);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function onCancelTicket() {
    const already = String(report?.ticket_status || '').toUpperCase() === 'CANCELLED';
    if (
      !window.confirm(
        already
          ? `Re-queue cancel for ${slip} on the weighbridge PC?`
          : `Cancel report ${slip}? Sets fields to CANCEL / 0 kg (same as void slips) on cloud and the weighbridge PC.`,
      )
    ) {
      return;
    }
    if (!already && !window.confirm(`Confirm cancel ${slip}? This cannot be undone from here.`)) {
      return;
    }
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const result = await api.cancelReport(slip);
      setMessage(
        `${result.requeued ? 'Cancel re-queued' : 'Cancel queued'} for weighbridge PC (command ${result.command?.id?.slice(0, 8)}…). Status: ${result.command?.status}.`,
      );
      const refreshed = await api.getReport(slip);
      const r = refreshed.report;
      if (r) {
        setReport(r);
        setForm((prev) => ({
          ...prev,
          material: r.material || 'CANCEL',
          customer_name: r.customer_name || 'CANCEL',
          destination: r.destination || 'CANCEL',
          operator_name: r.operator_name || 'CANCEL',
          truck_number: r.truck_number || prev.truck_number,
          gross_weight: r.gross_weight ?? 0,
          tare_weight: r.tare_weight ?? 0,
          timestamp_in: toDatetimeLocalValue(r.timestamp_in),
          timestamp_out: toDatetimeLocalValue(r.timestamp_out || r.timestamp_in),
        }));
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  if (loading) return <p className="text-slate-400">Loading report…</p>;
  if (error && !report) {
    return (
      <div>
        <p className="text-red-400">{error}</p>
        <Link to={backTo} className="text-brand-400 text-sm mt-2 inline-block">
          {backLabel.replace(/^←\s*/, 'Back to ')}
        </Link>
      </div>
    );
  }

  const pendingPhotoCount = Object.keys(photos).length;
  const statusLabel = {
    OPEN: 'Open',
    CLOSED: 'Closed',
    CANCELLED: 'Cancelled',
    DELETED: 'Deleted',
  }[String(report?.ticket_status || '').toUpperCase()] || 'Closed';

  return (
    <div className="space-y-4 max-w-3xl">
      <div className="flex items-center justify-between">
        <div>
          <Link to={backTo} className="text-xs text-brand-400 hover:underline">
            {backLabel}
          </Link>
          <h2 className="text-xl font-semibold mt-1">
            {isOpen ? 'Close open ticket' : 'Edit report'} {slip}
          </h2>
          <p className="text-sm text-slate-400">
            {form.truck_number || report?.truck_number} · Net {fmtKg(report?.net_weight)} ·{' '}
            {statusLabel} {fmtDate(isOpen ? report?.timestamp_in : report?.timestamp_out)}
          </p>
        </div>
        {report && (
          <button
            type="button"
            className="btn-ghost text-xs"
            disabled={pdfBusy}
            onClick={async () => {
              setPdfBusy(true);
              setError('');
              try {
                await api.downloadReportPdf(
                  report.slip_number || slip,
                  report.truck_number,
                  report.timestamp_out || report.timestamp_in,
                );
              } catch (err) {
                setError(err.message);
              } finally {
                setPdfBusy(false);
              }
            }}
          >
            {pdfBusy ? 'Building PDF…' : 'Download PDF'}
          </button>
        )}
      </div>

      <form onSubmit={onSave} className="card p-5 space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <label className="text-xs text-slate-400">Slip number</label>
            <input
              type="text"
              className="field-input mt-1 font-mono"
              value={form.slip_number || ''}
              onChange={(e) => updateField('slip_number', e.target.value.toUpperCase())}
              placeholder="e.g. WB0015 or 15"
            />
            <p className="text-[11px] text-slate-500 mt-1">
              Changing this updates the ticket slip. The next new ticket still follows the existing
              counter. PDF regenerates on the weighbridge PC after sync.
            </p>
          </div>
          <div>
            <label className="text-xs text-slate-400">Vehicle number</label>
            <input
              type="text"
              className="field-input mt-1 font-mono uppercase"
              value={form.truck_number || ''}
              onChange={(e) => updateField('truck_number', e.target.value.toUpperCase())}
              placeholder="e.g. HR38AH6118"
              required
            />
            <p className="text-[11px] text-slate-500 mt-1">
              Updates the vehicle on the report and regenerates the PDF on the weighbridge PC after
              sync.
            </p>
          </div>
          <div>
            <label className="text-xs text-slate-400">Gross weight (kg)</label>
            <input
              type="number"
              className="field-input mt-1"
              value={form.gross_weight}
              onChange={(e) => updateField('gross_weight', e.target.value)}
            />
          </div>
          <div>
            <label className="text-xs text-slate-400">Tare weight (kg)</label>
            <input
              type="number"
              className="field-input mt-1"
              value={form.tare_weight}
              onChange={(e) => updateField('tare_weight', e.target.value)}
            />
          </div>
          <div>
            <label className="text-xs text-slate-400">Arrival time</label>
            <input
              type="datetime-local"
              step="1"
              className="field-input mt-1"
              value={form.timestamp_in}
              onChange={(e) => updateField('timestamp_in', e.target.value)}
            />
          </div>
          <div>
            <label className="text-xs text-slate-400">Close time</label>
            <input
              type="datetime-local"
              step="1"
              className="field-input mt-1"
              value={form.timestamp_out}
              onChange={(e) => updateField('timestamp_out', e.target.value)}
            />
            {isOpen && (
              <p className="text-[11px] text-slate-500 mt-1">
                Leave empty to close with the current time.
              </p>
            )}
          </div>
        </div>

        {[
          { key: 'material', label: 'Material', list: lists.materials },
          { key: 'customer_name', label: 'Customer', list: lists.customers },
          {
            key: 'destination',
            label: 'Destination (weighbridge)',
            list: lists.destinations,
            readOnly: true,
          },
          { key: 'operator_name', label: 'Operator', list: lists.operators },
        ].map(({ key, label, list, readOnly }) => (
          <div key={key}>
            <label className="text-xs text-slate-400">{label}</label>
            <input
              className="field-input mt-1"
              list={readOnly ? undefined : `${key}-list`}
              value={form[key]}
              readOnly={Boolean(readOnly)}
              onChange={(e) => {
                if (readOnly) return;
                updateField(key, e.target.value);
              }}
            />
            {!readOnly && (
              <datalist id={`${key}-list`}>
                {list.map((item) => (
                  <option key={item} value={item} />
                ))}
              </datalist>
            )}
            {readOnly ? (
              <p className="mt-1 text-[11px] text-slate-500">
                Destination is set on the weighbridge PC and is not changed from admin.
              </p>
            ) : null}
          </div>
        ))}

        <div className="space-y-4 border-t border-slate-800 pt-4">
          <div>
            <p className="text-sm font-medium text-slate-200">Report photos</p>
            <p className="text-xs text-slate-400 mt-1">
              Add or replace missing photos — same as Closed Report Manage on the weighbridge PC.
              {pendingPhotoCount > 0 && (
                <span className="text-brand-300"> {pendingPhotoCount} new photo(s) selected.</span>
              )}
            </p>
          </div>

          {PHOTO_PASSES.map(({ pass, title, hint, columnPrefix }) => (
            <div key={pass} className="space-y-2">
              <div>
                <p className="text-xs font-medium uppercase tracking-wide text-slate-400">{title}</p>
                <p className="text-[10px] text-slate-500">{hint}</p>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {PHOTO_SLOTS.map((slot) => (
                  <PhotoSlot
                    key={photoKey(pass, slot)}
                    pass={pass}
                    slot={slot}
                    title={`Camera ${slot}`}
                    existingUrl={report?.[`${columnPrefix}_${slot}_url`]}
                    previewUrl={previews[photoKey(pass, slot)]}
                    onFileChange={onPhotoFileChange}
                    onUseBlankImage={onUseBlankImage}
                    onRemove={onRemovePhoto}
                    removing={removingPhotoKey === photoKey(pass, slot)}
                    disabled={saving || Boolean(removingPhotoKey)}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>

        {message && <p className="text-sm text-emerald-400">{message}</p>}
        {error && <p className="text-sm text-red-400">{error}</p>}

        <div className="flex flex-wrap gap-2 pt-2">
          <button type="submit" className="btn-primary" disabled={saving}>
            {saving
              ? 'Saving…'
              : isOpen
                ? 'Close ticket on weighbridge'
                : 'Save & regenerate on weighbridge'}
          </button>
          <button
            type="button"
            className="btn-ghost text-amber-300 border border-amber-700/50"
            disabled={saving}
            onClick={onCancelTicket}
          >
            {String(report?.ticket_status || '').toUpperCase() === 'CANCELLED'
              ? 'Re-queue cancel on PC'
              : 'Cancel ticket (CANCEL / 0 kg)'}
          </button>
          <button type="button" className="btn-danger" disabled={saving} onClick={onDelete}>
            Delete report
          </button>
        </div>
      </form>
    </div>
  );
}
