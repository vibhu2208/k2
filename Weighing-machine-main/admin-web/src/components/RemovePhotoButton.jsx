import React, { useEffect, useRef, useState } from 'react';

const CONFIRM_MS = 5000;

/**
 * Inline two-step confirm for removing a single photo slot.
 * Remove → Confirm remove? → onConfirm().
 */
export default function RemovePhotoButton({
  disabled = false,
  busy = false,
  onConfirm,
  label = 'Remove',
  confirmLabel = 'Confirm remove?',
  busyLabel = 'Removing…',
}) {
  const [armed, setArmed] = useState(false);
  const timerRef = useRef(null);

  useEffect(() => () => clearTimeout(timerRef.current), []);

  useEffect(() => {
    if (disabled || busy) {
      clearTimeout(timerRef.current);
      setArmed(false);
    }
  }, [disabled, busy]);

  function resetArm() {
    clearTimeout(timerRef.current);
    setArmed(false);
  }

  async function handleClick(e) {
    e.preventDefault();
    e.stopPropagation();
    if (busy || disabled) return;
    if (!armed) {
      setArmed(true);
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setArmed(false), CONFIRM_MS);
      return;
    }

    resetArm();
    await onConfirm?.();
  }

  return (
    <button
      type="button"
      className={`mt-1 block text-[10px] leading-tight disabled:opacity-50 ${
        armed ? 'text-red-300 font-medium hover:underline' : 'text-red-400/80 hover:underline'
      }`}
      disabled={busy || disabled}
      onClick={handleClick}
    >
      {busy ? busyLabel : armed ? confirmLabel : label}
    </button>
  );
}
