'use strict';
/**
 * Background signature of a photo, used to tell photo SETS apart
 * (different backdrops / locations in one job: outdoor vs plain
 * backdrop vs fabric backdrop). Computed from a small raw copy
 * (48x48): the mean colour of five border zones — four corners and
 * the top-centre, where the backdrop dominates and the (usually
 * centred) subject rarely reaches — plus a texture measure over the
 * top and bottom bands (mean absolute neighbour difference), which
 * separates a flat backdrop from a textured one of a similar colour.
 *
 * Pure function over raw pixels so it can be unit-tested.
 * Returns { zones: [[r,g,b] x5], tex } with tex in [0, 1].
 */
const ZONES = [
  [0.0, 0.0, 0.3, 0.3],   // top-left
  [0.7, 0.0, 0.3, 0.3],   // top-right
  [0.0, 0.7, 0.3, 0.3],   // bottom-left
  [0.7, 0.7, 0.3, 0.3],   // bottom-right
  [0.35, 0.0, 0.3, 0.22], // top-centre
];

function computeBgSignature(data, w, h, channels) {
  const zones = ZONES.map(([fx, fy, fw, fh]) => {
    const x0 = Math.floor(fx * w), x1 = Math.max(x0 + 1, Math.floor((fx + fw) * w));
    const y0 = Math.floor(fy * h), y1 = Math.max(y0 + 1, Math.floor((fy + fh) * h));
    let r = 0, g = 0, b = 0, count = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = (y * w + x) * channels;
        r += data[i]; g += data[i + 1]; b += data[i + 2];
        count++;
      }
    }
    return [Math.round(r / count), Math.round(g / count), Math.round(b / count)];
  });
  // Texture: mean absolute horizontal neighbour difference inside the
  // top and bottom bands (backdrop territory), normalised to [0, 1].
  let diff = 0, samples = 0;
  const band = Math.max(2, Math.floor(h * 0.3));
  for (const y0 of [0, h - band]) {
    for (let y = y0; y < y0 + band; y++) {
      for (let x = 0; x < w - 1; x++) {
        const i = (y * w + x) * channels;
        diff += Math.abs(data[i] - data[i + channels])
          + Math.abs(data[i + 1] - data[i + 1 + channels])
          + Math.abs(data[i + 2] - data[i + 2 + channels]);
        samples += 3;
      }
    }
  }
  const tex = samples ? Math.min(1, (diff / samples) / 64) : 0;
  return { zones, tex: Math.round(tex * 1000) / 1000 };
}

module.exports = { computeBgSignature };
