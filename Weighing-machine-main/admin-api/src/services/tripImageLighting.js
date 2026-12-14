'use strict';

const { isNightInKolkata } = require('./tripImagePrompt');

let sharp = null;
try {
  sharp = require('sharp');
} catch {
  sharp = null;
}

/**
 * Lighting-only still edit — no AI, no timestamp rewrite.
 * Night trips are darkened; day trips get a mild daylight lift.
 */
async function editImageLightingOnly({ imageBuffer, at } = {}) {
  if (!sharp) throw new Error('sharp is not installed — cannot adjust lighting');
  if (!imageBuffer || !imageBuffer.length) throw new Error('Source image is empty');

  const night = isNightInKolkata(at);
  let pipeline = sharp(imageBuffer, { failOn: 'none' }).rotate();

  if (night) {
    // Dark CCTV night look without inventing light sources.
    pipeline = pipeline.modulate({ brightness: 0.52, saturation: 0.8 }).gamma(1.35);
  } else {
    // Gentle daylight lift; keep the original dull CCTV feel.
    pipeline = pipeline.modulate({ brightness: 1.06, saturation: 1.02 });
  }

  const buffer = await pipeline.jpeg({ quality: 92, mozjpeg: true }).toBuffer();
  if (!buffer.length) throw new Error('Lighting edit returned an empty image');
  return { buffer, mimeType: 'image/jpeg', mode: night ? 'night' : 'day' };
}

module.exports = {
  editImageLightingOnly,
};
