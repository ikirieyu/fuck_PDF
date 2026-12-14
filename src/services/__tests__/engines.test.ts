import { describe, expect, it, vi } from 'vitest';
import { parsePageRanges } from '../pdfEditorEngine';
import { bundleFilesAsZip, inspectArchive, extractArchiveFiles } from '../archiveEngine';
import {
  generateFilenamePasswordCandidates,
  hasPdfEncryptDictionary,
} from '../pdfSecurityEngine';
import { memoryManager } from '../../utils/memoryManager';

describe('PDF page range parser & archive ZIP roundtrip', () => {
  it('parses and clamps split page ranges accurately', () => {
    expect(parsePageRanges('1-3, 5', 8)).toEqual([1, 2, 3, 5]);
    expect(parsePageRanges('4-2, 10, 0', 6)).toEqual([2, 3, 4]);
    expect(parsePageRanges('invalid', 5)).toEqual([]);
  });

  it('bundles files into a ZIP and inspects/extracts them locally', async () => {
    const payload = new TextEncoder().encode('Data rahasia lokal 100%');
    const zipBlob = bundleFilesAsZip([
      { path: 'folder/catatan.txt', data: payload },
    ]);
    const zipFile = new File([zipBlob], 'test.zip', { type: 'application/zip' });

    const inspected = await inspectArchive(zipFile, 'zip');
    expect(inspected.format).toBe('zip');
    expect(inspected.requiresPassword).toBe(false);
    expect(inspected.entries.some((e) => e.path === 'folder/catatan.txt')).toBe(true);

    const extracted = await extractArchiveFiles(zipFile, 'zip', ['folder/catatan.txt']);
    expect(extracted).toHaveLength(1);
    expect(new TextDecoder().decode(extracted[0].data)).toBe('Data rahasia lokal 100%');
  });

  it('tracks and purges managed Object URLs and cleanup callbacks', () => {
    const spy = vi.fn();
    const unsub = memoryManager.registerCleanupCallback(spy);
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:mock-1');
    URL.revokeObjectURL = vi.fn();

    try {
      const url = memoryManager.createManagedUrl(new Blob(['abc']));
      expect(url).toBe('blob:mock-1');
      expect(memoryManager.getActiveUrlCount()).toBe(1);

      const purged = memoryManager.purgeAllMemory();
      expect(purged).toBe(1);
      expect(memoryManager.getActiveUrlCount()).toBe(0);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      unsub();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('extracts up to 15 smart password candidates from filename and detects /Encrypt dict', () => {
    const candidates = generateFilenamePasswordCandidates('E_Payslip_202601_19950817.pdf');
    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates.length).toBeLessThanOrEqual(15);
    expect(candidates).toContain('202601');
    expect(candidates).toContain('19950817');
    expect(candidates).toContain('17081995');

    const encryptedHeader = new TextEncoder().encode('%PDF-1.7\n1 0 obj << /Encrypt 2 0 R >> endobj');
    const plainHeader = new TextEncoder().encode('%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj');
    expect(hasPdfEncryptDictionary(encryptedHeader)).toBe(true);
    expect(hasPdfEncryptDictionary(plainHeader)).toBe(false);
  });

  it('exports edited PDF with uniform-size crop, watermark, and page numbers via pdf-lib', async () => {
    const { PDFDocument } = await import('pdf-lib');
    const { exportEditedPdf } = await import('../pdfEditorEngine');

    const src = await PDFDocument.create();
    src.addPage([400, 600]);
    src.addPage([800, 1000]);
    const srcBytes = await src.save();

    const docId = 'doc-test-1';
    const sourceDocs = new Map([[docId, { id: docId, name: 'test.pdf', bytes: srcBytes }]]);
    const pages = [
      { id: 'p1', sourceDocId: docId, sourcePageIndex: 0, rotation: 0 as const, thumbnailUrl: '', width: 400, height: 600 },
      { id: 'p2', sourceDocId: docId, sourcePageIndex: 1, rotation: 0 as const, thumbnailUrl: '', width: 800, height: 1000 },
    ];

    const outBlob = await exportEditedPdf({
      sourceDocs,
      pdfjsDocs: new Map(),
      pages,
      annotations: [],
      compression: 'none',
      crop: {
        enabled: true,
        scope: 'all',
        mode: 'uniform-size',
        topPt: 0,
        rightPt: 0,
        bottomPt: 0,
        leftPt: 0,
        targetPreset: 'a4-portrait',
      },
      watermark: {
        enabled: true,
        text: 'DRAFT',
        opacity: 0.3,
        fontSize: 36,
        color: '#C83E2B',
        diagonal: true,
      },
      pageNumbers: {
        enabled: true,
        position: 'bottom-center',
        format: 'page-of-total',
        fontSize: 10,
      },
    });

    const outBuf = await new Promise<ArrayBuffer>((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result as ArrayBuffer);
      fr.onerror = () => reject(fr.error);
      fr.readAsArrayBuffer(outBlob);
    });
    const outDoc = await PDFDocument.load(outBuf);
    expect(outDoc.getPageCount()).toBe(2);
    expect(outDoc.getPage(0).getSize()).toEqual({ width: 595, height: 842 });
    expect(outDoc.getPage(1).getSize()).toEqual({ width: 595, height: 842 });
  });
});
