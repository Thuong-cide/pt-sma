'use strict';
/**
 * PT SMA PDF export.
 * Renders every spread with the shared export engine (src/export-engine.js)
 * and assembles a print PDF with pdf-lib: one page per spread, page size
 * equal to the physical spread size (plus optional bleed on all sides).
 * The JPEG for each spread is embedded as-is (DCT stream, no recompression)
 * and drawn to fill the whole page.
 */
const { PDFDocument } = require('pdf-lib');
const { renderSpread } = require('./export-engine');

/**
 * @param project      parsed .ptsma.json
 * @param resolvePath  (assetId) => absolute file path | null
 * @param opts { bleedCm = 0, onProgress = null }  onProgress(done, total)
 * @returns Buffer containing the PDF
 */
async function exportPdf(project, resolvePath, opts = {}) {
  const bleedCm = opts.bleedCm || 0;
  const onProgress = opts.onProgress || null;
  const a = project.album;

  const widthPt = ((2 * a.pageWidth + 2 * bleedCm) / 2.54) * 72;
  const heightPt = ((a.pageHeight + 2 * bleedCm) / 2.54) * 72;

  const pdf = await PDFDocument.create();
  pdf.setTitle(project.name || 'PT SMA album');
  pdf.setProducer('PT SMA');
  pdf.setCreator('PT SMA');

  const total = project.spreads.length;
  let done = 0;
  for (const spread of project.spreads) {
    const { buffer } = await renderSpread(project, spread, resolvePath, { bleedCm });
    const img = await pdf.embedJpg(buffer);
    const page = pdf.addPage([widthPt, heightPt]);
    page.drawImage(img, { x: 0, y: 0, width: widthPt, height: heightPt });
    done += 1;
    if (onProgress) onProgress(done, total);
  }

  const bytes = await pdf.save();
  return Buffer.from(bytes);
}

module.exports = { exportPdf };
