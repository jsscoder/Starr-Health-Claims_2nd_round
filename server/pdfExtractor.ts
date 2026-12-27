import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface PreparedDocument {
  localPath: string;
  imagePath: string;
  mimeType: string;
  sha256: string;
  imageSha256: string;
  embeddedText?: string;
}

export function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Extracts the largest embedded JPEG stream from a scanned PDF (pure Node, no native binaries).
 */
export function extractJpegFromPdf(pdfBuf: Buffer): Buffer | null {
  const soi = Buffer.from([0xff, 0xd8, 0xff]);
  const eoi = Buffer.from([0xff, 0xd9]);
  let best: Buffer | null = null;
  let searchFrom = 0;

  while (searchFrom < pdfBuf.length) {
    const start = pdfBuf.indexOf(soi, searchFrom);
    if (start === -1) break;
    // Find the last EOI before the next 'endstream' or next SOI
    const endStream = pdfBuf.indexOf('endstream', start);
    const limit = endStream !== -1 ? Math.min(endStream, pdfBuf.length) : pdfBuf.length;
    let end = -1;
    let cursor = start + 3;
    while (cursor < limit) {
      const idx = pdfBuf.indexOf(eoi, cursor);
      if (idx === -1 || idx >= limit) break;
      end = idx + 2;
      cursor = idx + 2;
    }
    if (end > start + 100) {
      const candidate = pdfBuf.subarray(start, end);
      if (!best || candidate.length > best.length) {
        best = candidate;
      }
      searchFrom = end;
    } else {
      searchFrom = start + 3;
    }
  }
  return best;
}

/**
 * Prepares a claim file (PDF or image) for OCR and browser viewing.
 * If it is a scanned PDF with an embedded JPEG, extracts the JPEG to disk.
 */
export function prepareDocumentForOcr(localPath: string, outDir: string, docId: string): PreparedDocument {
  const buf = fs.readFileSync(localPath);
  const sha256 = sha256Buffer(buf);
  const ext = path.extname(localPath).toLowerCase();

  if (ext === '.pdf') {
    const jpeg = extractJpegFromPdf(buf);
    if (jpeg) {
      fs.mkdirSync(outDir, { recursive: true });
      const imagePath = path.join(outDir, `${docId}_page1.jpg`);
      fs.writeFileSync(imagePath, jpeg);
      return {
        localPath,
        imagePath,
        mimeType: 'application/pdf',
        sha256,
        imageSha256: sha256Buffer(jpeg),
      };
    }
    // Fallback: extract printable ASCII strings from uncompressed PDF text
    const textMatches = buf.toString('latin1').match(/\(([^()]{2,})\)/g) || [];
    const embeddedText = textMatches.map((m) => m.slice(1, -1)).join(' ');
    return {
      localPath,
      imagePath: localPath,
      mimeType: 'application/pdf',
      sha256,
      imageSha256: sha256,
      embeddedText,
    };
  }

  const mimeMap: Record<string, string> = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
  };

  return {
    localPath,
    imagePath: localPath,
    mimeType: mimeMap[ext] || 'image/jpeg',
    sha256,
    imageSha256: sha256,
  };
}
