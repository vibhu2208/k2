'use strict';

const NIGHT_LIGHTING_RULE =
  'Adjust the lighting only so the scene looks realistically dark for nighttime CCTV. Do not add artificial light sources.';

const DAY_LIGHTING_RULE =
  'Adjust the lighting only so the scene looks like natural daytime CCTV under daylight. Do not beautify or add light sources.';

const NIGHT_ENVIRONMENT =
  'Keep the environment genuinely dark, consistent with nighttime CCTV. Do not simulate sunrise, dawn, or brightly illuminated ground.';

const DAY_ENVIRONMENT =
  'Keep the environment as genuine daytime CCTV under natural daylight. Keep the original dull, low-resolution look.';

/** Lighting-only edit — no timestamp rewrite, no other scene changes. */
const DEFAULT_TRIP_IMAGE_PROMPT = `Edit the attached weighbridge CCTV still with ONE change only:

{{LIGHTING_RULE}}

{{ENVIRONMENT}}

Preserve everything else exactly: truck, plate, people, ground, structures, camera angle, resolution, compression, and any on-screen timestamp / date / time text. Do not add, rewrite, restamp, crop, or remove a timestamp. Do not change composition.

Trip time is for lighting guidance only (do not burn this text into the image):
{{TIMESTAMP}}`;

function kolkataParts(date) {
  const value = new Date(date);
  if (Number.isNaN(value.getTime())) throw new Error('Invalid trip time');
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(value);
  const map = {};
  for (const part of parts) map[part.type] = part.value;
  return map;
}

function formatCctvTimestamp(date) {
  const map = kolkataParts(date);
  const hour = String(map.hour || '').padStart(2, '0');
  const minute = String(map.minute || '').padStart(2, '0');
  const second = String(map.second || '').padStart(2, '0');
  return `${Number(map.day)}/${Number(map.month)}/${map.year} ${hour}:${minute}:${second}`;
}

function isNightInKolkata(date) {
  const hour = Number(kolkataParts(date).hour);
  return hour >= 18 || hour < 6;
}

function buildTripImagePrompt({ template, at } = {}) {
  const night = isNightInKolkata(at);
  const stamp = formatCctvTimestamp(at);
  let text = String(template || '').trim() || DEFAULT_TRIP_IMAGE_PROMPT;

  text = text
    .replaceAll('{{LIGHTING_RULE}}', night ? NIGHT_LIGHTING_RULE : DAY_LIGHTING_RULE)
    .replaceAll('{{ENVIRONMENT}}', night ? NIGHT_ENVIRONMENT : DAY_ENVIRONMENT)
    .replaceAll(NIGHT_LIGHTING_RULE, night ? NIGHT_LIGHTING_RULE : DAY_LIGHTING_RULE)
    .replaceAll(NIGHT_ENVIRONMENT, night ? NIGHT_ENVIRONMENT : DAY_ENVIRONMENT)
    .replaceAll(
      'Adjust the lighting strictly according to the trip time. Nighttime must be realistically dark, without introducing artificial light sources.',
      night ? NIGHT_LIGHTING_RULE : DAY_LIGHTING_RULE,
    )
    .replaceAll(
      'The environment must appear genuinely dark, consistent with nighttime CCTV footage. Do not simulate sunrise, dawn, or brightly illuminated ground.',
      night ? NIGHT_ENVIRONMENT : DAY_ENVIRONMENT,
    );

  text = text.replaceAll('{{TIMESTAMP}}', stamp);
  text = text.replace(
    /(\*\*Timestamp to display:\*\*\s*\n+)[^\n]+/g,
    'Trip time is for lighting guidance only (do not burn this text into the image):\n' + stamp,
  );
  if (!text.includes(stamp)) {
    text = `${text.trim()}\n\nTrip time is for lighting guidance only (do not burn this text into the image):\n${stamp}`;
  }
  if (!/do not (add|rewrite|restamp|change).*timestamp/i.test(text)) {
    text = `${text.trim()}\n\nDo not add, rewrite, restamp, or change any on-screen timestamp / date / time text.`;
  }
  return text;
}

module.exports = {
  DEFAULT_TRIP_IMAGE_PROMPT,
  NIGHT_LIGHTING_RULE,
  DAY_LIGHTING_RULE,
  NIGHT_ENVIRONMENT,
  DAY_ENVIRONMENT,
  formatCctvTimestamp,
  isNightInKolkata,
  buildTripImagePrompt,
};
