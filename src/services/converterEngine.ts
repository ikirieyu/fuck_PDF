import { FFmpeg } from '@ffmpeg/ffmpeg';
import { fetchFile } from '@ffmpeg/util';
import pica from 'pica';
import * as mammoth from 'mammoth';
import * as XLSX from 'xlsx';
import { runIlovePdfTool } from './ilovePdfService';
import { marked } from 'marked';
import TurndownService from 'turndown';
import { jsPDF } from 'jspdf';
import { zipSync } from 'fflate';
import type {
  AudioOutputFormat,
  ConversionJob,
  ConverterOptions,
  DocumentOutputFormat,
  ImageOutputFormat,
  VideoOutputFormat,
} from '../types/workbench';
import { replaceExtension } from '../utils/format';

type ProgressCb = (progress: number, etaSeconds?: number) => void;

const picaInstance = pica();
let ffmpegInstance: FFmpeg | null = null;
let ffmpegLoadingPromise: Promise<FFmpeg> | null = null;

async function getFFmpeg(): Promise<FFmpeg> {
  if (ffmpegInstance && ffmpegInstance.loaded) return ffmpegInstance;
  if (ffmpegLoadingPromise) return ffmpegLoadingPromise;

  ffmpegLoadingPromise = (async () => {
    const ff = new FFmpeg();
    await ff.load({
      coreURL: '/wasm/ffmpeg-core.js',
      wasmURL: '/wasm/ffmpeg-core.wasm',
    });
    ffmpegInstance = ff;
    return ff;
  })();

  try {
    return await ffmpegLoadingPromise;
  } catch (err) {
    ffmpegLoadingPromise = null;
    throw err;
  }
}

export function resetFFmpegEngine(): void {
  if (ffmpegInstance) {
    try {
      ffmpegInstance.terminate();
    } catch {
      // ignore
    }
    ffmpegInstance = null;
    ffmpegLoadingPromise = null;
  }
}

function buildIcoFromPng(pngBytes: Uint8Array, width: number, height: number): Blob {
  const w = width >= 256 ? 0 : width;
  const h = height >= 256 ? 0 : height;
  const header = new ArrayBuffer(22);
  const view = new DataView(header);
  view.setUint16(0, 0, true);
  view.setUint16(2, 1, true);
  view.setUint16(4, 1, true);
  view.setUint8(6, w);
  view.setUint8(7, h);
  view.setUint8(8, 0);
  view.setUint8(9, 0);
  view.setUint16(10, 1, true);
  view.setUint16(12, 32, true);
  view.setUint32(14, pngBytes.byteLength, true);
  view.setUint32(18, 22, true);
  return new Blob([header, pngBytes.slice().buffer as ArrayBuffer], {
    type: 'image/x-icon',
  });
}

async function decodeHeicToCanvas(file: File): Promise<HTMLCanvasElement> {
  const mod = await import('libheif-js/wasm-bundle');
  const libheif = mod.default || mod;
  const decoder = new libheif.HeifDecoder();
  const data = new Uint8Array(await file.arrayBuffer());
  const images = decoder.decode(data);
  if (!images || images.length === 0) {
    throw new Error('File HEIC tidak berisi gambar yang dapat didekode.');
  }
  const image = images[0];
  const width = image.get_width();
  const height = image.get_height();
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Gagal membuat canvas untuk HEIC.');
  const imageData = ctx.createImageData(width, height);

  await new Promise<void>((resolve, reject) => {
    image.display(imageData, (displayData: ImageData | null) => {
      if (!displayData) reject(new Error('Gagal merender piksel gambar HEIC.'));
      else resolve();
    });
  });

  ctx.putImageData(imageData, 0, 0);
  return canvas;
}

async function decodeDomImageToCanvas(file: File): Promise<HTMLCanvasElement> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(`Gagal memuat gambar "${file.name}".`));
      el.src = url;
    });
    const w = img.naturalWidth || 1024;
    const h = img.naturalHeight || 1024;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Gagal membuat canvas 2D.');
    ctx.drawImage(img, 0, 0, w, h);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function convertImageOnMainThread(
  file: File,
  ext: string,
  targetFormat: ImageOutputFormat,
  options: ConverterOptions,
  onProgress: ProgressCb
): Promise<Blob> {
  onProgress(20);
  const srcCanvas =
    ext === 'heic' || ext === 'heif'
      ? await decodeHeicToCanvas(file)
      : await decodeDomImageToCanvas(file);

  onProgress(55);
  let targetW =
    options.imageWidth && options.imageWidth > 0 ? Math.round(options.imageWidth) : srcCanvas.width;
  let targetH =
    options.imageHeight && options.imageHeight > 0
      ? Math.round(options.imageHeight)
      : srcCanvas.height;

  if (options.imageWidth && !options.imageHeight) {
    targetH = Math.max(1, Math.round((srcCanvas.height / srcCanvas.width) * targetW));
  } else if (!options.imageWidth && options.imageHeight) {
    targetW = Math.max(1, Math.round((srcCanvas.width / srcCanvas.height) * targetH));
  }

  if (targetFormat === 'ico') {
    const side = Math.min(256, Math.max(16, Math.min(targetW, targetH)));
    targetW = side;
    targetH = side;
  }

  const outCanvas = document.createElement('canvas');
  outCanvas.width = targetW;
  outCanvas.height = targetH;

  if (targetW !== srcCanvas.width || targetH !== srcCanvas.height) {
    await picaInstance.resize(srcCanvas, outCanvas);
  } else {
    const ctx = outCanvas.getContext('2d');
    if (!ctx) throw new Error('Gagal membuat konteks canvas output.');
    if (targetFormat === 'jpg') {
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, targetW, targetH);
    }
    ctx.drawImage(srcCanvas, 0, 0);
  }

  if (targetFormat === 'jpg') {
    // Ensure opaque white backdrop if source had transparency
    const opaqueCanvas = document.createElement('canvas');
    opaqueCanvas.width = targetW;
    opaqueCanvas.height = targetH;
    const octx = opaqueCanvas.getContext('2d');
    if (octx) {
      octx.fillStyle = '#FFFFFF';
      octx.fillRect(0, 0, targetW, targetH);
      octx.drawImage(outCanvas, 0, 0);
      outCanvas.getContext('2d')?.drawImage(opaqueCanvas, 0, 0);
    }
  }

  onProgress(85);
  const mimeMap: Record<ImageOutputFormat, string> = {
    jpg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    avif: 'image/avif',
    ico: 'image/png',
  };

  const q = Math.min(1, Math.max(0.1, options.imageQuality / 100));
  const blob = await new Promise<Blob>((resolve, reject) => {
    outCanvas.toBlob(
      (b) => {
        if (!b) reject(new Error(`Browser tidak mendukung encoding ke format ${targetFormat.toUpperCase()}.`));
        else resolve(b);
      },
      mimeMap[targetFormat],
      targetFormat === 'png' || targetFormat === 'ico' ? undefined : q
    );
  });

  if (targetFormat === 'ico') {
    const pngBytes = new Uint8Array(await blob.arrayBuffer());
    return buildIcoFromPng(pngBytes, targetW, targetH);
  }

  return blob;
}

async function convertImage(
  file: File,
  ext: string,
  targetFormat: ImageOutputFormat,
  options: ConverterOptions,
  onProgress: ProgressCb
): Promise<Blob> {
  // SVG and HEIC require DOM or libheif decoder; raster formats without custom resize run in OffscreenCanvas worker
  const canUseWorker =
    ext !== 'heic' &&
    ext !== 'heif' &&
    ext !== 'svg' &&
    typeof Worker !== 'undefined' &&
    typeof OffscreenCanvas !== 'undefined';

  if (canUseWorker) {
    try {
      onProgress(20);
      const blob = await new Promise<Blob>((resolve, reject) => {
        const worker = new Worker(new URL('../workers/imageWorker.ts', import.meta.url), {
          type: 'module',
        });
        const id = crypto.randomUUID();
        worker.onmessage = (e) => {
          worker.terminate();
          if (e.data.ok) resolve(e.data.blob);
          else reject(new Error(e.data.error));
        };
        worker.onerror = (err) => {
          worker.terminate();
          reject(new Error(err.message || 'Worker error'));
        };
        worker.postMessage({
          id,
          file,
          targetFormat,
          quality: options.imageQuality,
          width: options.imageWidth,
          height: options.imageHeight,
        });
      });
      onProgress(100, 0);
      return blob;
    } catch {
      // Fallback seamlessly to main-thread canvas + pica
    }
  }

  const blob = await convertImageOnMainThread(file, ext, targetFormat, options, onProgress);
  onProgress(100, 0);
  return blob;
}

async function convertMediaWithFFmpeg(
  file: File,
  inputExt: string,
  category: 'video' | 'audio',
  targetFormat: VideoOutputFormat | AudioOutputFormat,
  options: ConverterOptions,
  onProgress: ProgressCb
): Promise<Blob> {
  onProgress(5);
  const ff = await getFFmpeg();
  const startedAt = Date.now();
  const uid = Math.random().toString(36).slice(2, 8);
  const inName = `in_${uid}.${inputExt || 'bin'}`;
  const outName = `out_${uid}.${targetFormat}`;

  const progressHandler = ({ progress }: { progress: number }) => {
    const pct = Math.min(98, Math.max(8, Math.round(progress * 100)));
    const elapsedSec = (Date.now() - startedAt) / 1000;
    const eta = progress > 0.05 ? (elapsedSec / progress) * (1 - progress) : undefined;
    onProgress(pct, eta);
  };

  ff.on('progress', progressHandler);

  try {
    await ff.writeFile(inName, await fetchFile(file));

    const args: string[] = [];
    if (options.trimStartSec !== undefined && options.trimStartSec > 0) {
      args.push('-ss', String(options.trimStartSec));
    }
    args.push('-i', inName);
    if (
      options.trimEndSec !== undefined &&
      options.trimEndSec > (options.trimStartSec || 0)
    ) {
      const duration = options.trimEndSec - (options.trimStartSec || 0);
      args.push('-t', String(duration));
    }

    if (category === 'video') {
      const vfParts: string[] = [];
      if (options.videoResolution === '1080p') vfParts.push('scale=-2:1080');
      else if (options.videoResolution === '720p') vfParts.push('scale=-2:720');
      else if (options.videoResolution === '480p') vfParts.push('scale=-2:480');

      if (targetFormat === 'gif') {
        const gifFps = options.videoFps !== 'original' ? options.videoFps : '12';
        vfParts.push(`fps=${gifFps}`);
        if (options.videoResolution === 'original') {
          vfParts.push('scale=min(640\\,iw):-2:flags=lanczos');
        }
        args.push('-vf', vfParts.join(','), '-loop', '0');
      } else {
        if (vfParts.length > 0) {
          args.push('-vf', vfParts.join(','));
        }
        if (options.videoFps !== 'original') {
          args.push('-r', options.videoFps);
        }
        if (options.muteAudio) {
          args.push('-an');
        }
        if (targetFormat === 'mp4') {
          args.push('-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p');
          if (!options.muteAudio) args.push('-c:a', 'aac', '-b:a', '128k');
          args.push('-movflags', '+faststart');
        } else if (targetFormat === 'webm') {
          args.push('-c:v', 'libvpx', '-b:v', '1M', '-deadline', 'realtime');
          if (!options.muteAudio) args.push('-c:a', 'libvorbis');
        }
      }
    } else {
      // Audio
      args.push('-vn');
      if (targetFormat === 'mp3') {
        args.push('-c:a', 'libmp3lame', '-b:a', options.audioBitrate);
      } else if (targetFormat === 'wav') {
        args.push('-c:a', 'pcm_s16le');
      } else if (targetFormat === 'ogg') {
        args.push('-c:a', 'libvorbis', '-b:a', options.audioBitrate);
      } else if (targetFormat === 'm4a') {
        args.push('-c:a', 'aac', '-b:a', options.audioBitrate);
      }
    }

    args.push(outName);
    const code = await ff.exec(args);
    if (code !== 0) {
      throw new Error(`FFmpeg berhenti dengan kode keluar ${code}.`);
    }

    const outData = await ff.readFile(outName);
    const mimeMap: Record<string, string> = {
      mp4: 'video/mp4',
      webm: 'video/webm',
      gif: 'image/gif',
      mp3: 'audio/mpeg',
      wav: 'audio/wav',
      ogg: 'audio/ogg',
      m4a: 'audio/mp4',
    };
    const uint8 = outData instanceof Uint8Array ? outData : new TextEncoder().encode(outData);
    onProgress(100, 0);
    return new Blob([uint8.slice().buffer as ArrayBuffer], {
      type: mimeMap[targetFormat] || 'application/octet-stream',
    });
  } finally {
    ff.off('progress', progressHandler);
    await ff.deleteFile(inName).catch(() => {});
    await ff.deleteFile(outName).catch(() => {});
  }
}

function htmlToPlainText(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return doc.body.textContent?.trim() || '';
}

function argbToCssHex(rgb?: string): string | null {
  if (!rgb) return null;
  const clean = rgb.replace(/^#/, '');
  if (clean.length === 8) return `#${clean.slice(2)}`;
  if (clean.length === 6) return `#${clean}`;
  return null;
}

function sheetToStyledHtml(sheet: XLSX.WorkSheet, showGridlines = true): string {
  const ref = sheet['!ref'];
  if (!ref) return '<table></table>';
  const range = XLSX.utils.decode_range(ref);
  const merges = sheet['!merges'] || [];
  const cols = sheet['!cols'] || [];

  const skipMap = new Set<string>();
  const spanMap = new Map<string, { rowspan: number; colspan: number }>();
  for (const m of merges) {
    spanMap.set(`${m.s.r},${m.s.c}`, {
      rowspan: m.e.r - m.s.r + 1,
      colspan: m.e.c - m.s.c + 1,
    });
    for (let r = m.s.r; r <= m.e.r; r++) {
      for (let c = m.s.c; c <= m.e.c; c++) {
        if (r !== m.s.r || c !== m.s.c) skipMap.add(`${r},${c}`);
      }
    }
  }

  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  const rowsHtml: string[] = [];
  const maxRows = Math.min(range.e.r, range.s.r + 500);
  const maxCols = Math.min(range.e.c, range.s.c + 40);

  for (let r = range.s.r; r <= maxRows; r++) {
    const cellsHtml: string[] = [];
    for (let c = range.s.c; c <= maxCols; c++) {
      const key = `${r},${c}`;
      if (skipMap.has(key)) continue;

      const addr = XLSX.utils.encode_cell({ r, c });
      const cell = sheet[addr] as
        | (XLSX.CellObject & {
            s?: {
              fgColor?: { rgb?: string };
              fill?: { fgColor?: { rgb?: string }; bgColor?: { rgb?: string } };
              font?: { bold?: boolean; italic?: boolean; sz?: number; color?: { rgb?: string } };
              alignment?: { horizontal?: string; vertical?: string };
              border?: Record<string, { style?: string; color?: { rgb?: string } }>;
            };
          })
        | undefined;

      const text = cell ? XLSX.utils.format_cell(cell) : '';
      const s = cell?.s;
      const styles: string[] = [];

      const bgHex = argbToCssHex(s?.fill?.fgColor?.rgb || s?.fgColor?.rgb);
      if (bgHex && bgHex.toLowerCase() !== '#000000') {
        styles.push(`background-color:${bgHex}`);
      }
      const fgHex = argbToCssHex(s?.font?.color?.rgb);
      if (fgHex) styles.push(`color:${fgHex}`);
      if (s?.font?.bold) styles.push('font-weight:bold');
      if (s?.font?.italic) styles.push('font-style:italic');
      if (s?.font?.sz) styles.push(`font-size:${s.font.sz}pt`);
      if (s?.alignment?.horizontal) styles.push(`text-align:${s.alignment.horizontal}`);
      if (s?.alignment?.vertical) styles.push(`vertical-align:${s.alignment.vertical}`);
      if (showGridlines) {
        styles.push('border:1px solid #d1d5db');
      } else if (s?.border) {
        styles.push('border:1px solid #9ca3af');
      }
      const colInfo = cols[c] as { wpx?: number; wch?: number } | undefined;
      if (colInfo?.wpx) styles.push(`min-width:${Math.min(260, colInfo.wpx)}px`);
      else if (colInfo?.wch) styles.push(`min-width:${Math.min(260, colInfo.wch * 7)}px`);
      styles.push('padding:4px 6px');

      const span = spanMap.get(key);
      const spanAttrs = span
        ? `${span.rowspan > 1 ? ` rowspan="${span.rowspan}"` : ''}${span.colspan > 1 ? ` colspan="${span.colspan}"` : ''}`
        : '';

      cellsHtml.push(`<td${spanAttrs} style="${styles.join(';')}">${esc(text)}</td>`);
    }
    rowsHtml.push(`<tr>${cellsHtml.join('')}</tr>`);
  }

  return `<table style="border-collapse:collapse;">${rowsHtml.join('')}</table>`;
}

export async function inspectExcelWorkbook(file: File): Promise<{
  sheetNames: string[];
  previewHtmlBySheet: Record<string, string>;
}> {
  const ab = await file.arrayBuffer();
  const wb = XLSX.read(ab, { type: 'array', cellStyles: true, cellNF: true, cellDates: true });
  const previewHtmlBySheet: Record<string, string> = {};
  for (const name of wb.SheetNames) {
    previewHtmlBySheet[name] = sheetToStyledHtml(wb.Sheets[name], true);
  }
  return { sheetNames: wb.SheetNames, previewHtmlBySheet };
}

async function convertDocument(
  file: File,
  inputExt: string,
  targetFormat: DocumentOutputFormat,
  options: ConverterOptions,
  onProgress: ProgressCb
): Promise<Blob> {
  onProgress(15);

  const isOfficeExt =
    inputExt === 'xlsx' ||
    inputExt === 'xls' ||
    inputExt === 'docx' ||
    inputExt === 'doc' ||
    inputExt === 'pptx' ||
    inputExt === 'ppt';

  // For Office -> PDF: use native Cloud Office renderer first so layout matches Excel/Word/PPT 1:1
  if (targetFormat === 'pdf' && isOfficeExt && typeof navigator !== 'undefined' && navigator.onLine) {
    try {
      onProgress(30);
      let fileToSend = file;

      // If user selected a subset of Excel sheets, build a filtered workbook first
      if (
        (inputExt === 'xlsx' || inputExt === 'xls') &&
        options.selectedSheets &&
        options.selectedSheets.length > 0 &&
        options.excelSheets &&
        options.selectedSheets.length < options.excelSheets.length
      ) {
        const ab = await file.arrayBuffer();
        const wb = XLSX.read(ab, { type: 'array' });
        const filteredWb = XLSX.utils.book_new();
        for (const name of options.selectedSheets) {
          if (wb.Sheets[name]) {
            XLSX.utils.book_append_sheet(filteredWb, wb.Sheets[name], name);
          }
        }
        const outArr = XLSX.write(filteredWb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
        fileToSend = new File([outArr], file.name.replace(/\.xls$/i, '.xlsx'), {
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        });
      }

      const { blob } = await runIlovePdfTool('officepdf', [fileToSend], undefined, undefined, (p) => {
        onProgress(Math.min(95, 30 + Math.round(p.pct * 0.65)));
      });
      onProgress(100, 0);
      return blob;
    } catch {
      // Fall through to local HTML-table / styled document PDF renderer
      if (inputExt === 'doc' || inputExt === 'ppt' || inputExt === 'pptx') {
        throw new Error(
          `Konversi .${inputExt} ke PDF membutuhkan koneksi ke Cloud Engine (atau simpan sebagai .docx/.xlsx terlebih dahulu).`
        );
      }
    }
  }

  let plainText = '';
  let htmlContent = '';
  let csvContent = '';

  if (inputExt === 'docx') {
    const ab = await file.arrayBuffer();
    const res = await mammoth.convertToHtml({ arrayBuffer: ab });
    htmlContent = res.value;
    plainText = htmlToPlainText(htmlContent);
  } else if (inputExt === 'xlsx' || inputExt === 'xls' || inputExt === 'csv') {
    const ab = await file.arrayBuffer();
    const wb = XLSX.read(ab, { type: 'array', cellStyles: true, cellNF: true, cellDates: true });
    const targetSheets =
      options.selectedSheets && options.selectedSheets.length > 0
        ? options.selectedSheets.filter((n) => wb.Sheets[n])
        : wb.SheetNames;
    const sheetsToRender = targetSheets.length > 0 ? targetSheets : wb.SheetNames;

    csvContent = sheetsToRender.map((name) => XLSX.utils.sheet_to_csv(wb.Sheets[name])).join('\n\n');
    htmlContent = sheetsToRender
      .map((name) => {
        const tableHtml = sheetToStyledHtml(wb.Sheets[name], options.excelShowGridlines !== false);
        return `<div class="sheet-block">${sheetsToRender.length > 1 ? `<h3>${name}</h3>` : ''}${tableHtml}</div>`;
      })
      .join('<div style="page-break-after:always"></div>');
    plainText = csvContent;
  } else if (inputExt === 'md' || inputExt === 'markdown') {
    const raw = await file.text();
    htmlContent = await marked.parse(raw);
    plainText = raw;
  } else if (inputExt === 'html' || inputExt === 'htm') {
    htmlContent = await file.text();
    plainText = htmlToPlainText(htmlContent);
  } else {
    // txt or fallback
    plainText = await file.text();
    const escaped = plainText
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    htmlContent = `<pre style="font-family:monospace;white-space:pre-wrap">${escaped}</pre>`;
  }

  onProgress(65);

  if (targetFormat === 'txt') {
    onProgress(100, 0);
    return new Blob([plainText], { type: 'text/plain;charset=utf-8' });
  }

  if (targetFormat === 'html') {
    const fullHtml = `<!doctype html>\n<html lang="id">\n<head><meta charset="utf-8"><title>${file.name}</title><style>body{font-family:system-ui,sans-serif;max-width:820px;margin:40px auto;padding:0 20px;line-height:1.6;color:#141413}table{border-collapse:collapse;width:100%}th,td{border:1px solid #d5d2ca;padding:6px 10px;text-align:left}</style></head>\n<body>\n${htmlContent}\n</body>\n</html>`;
    onProgress(100, 0);
    return new Blob([fullHtml], { type: 'text/html;charset=utf-8' });
  }

  if (targetFormat === 'md') {
    const td = new TurndownService({ headingStyle: 'atx' });
    const md = inputExt === 'md' ? plainText : td.turndown(htmlContent || plainText);
    onProgress(100, 0);
    return new Blob([md], { type: 'text/markdown;charset=utf-8' });
  }

  if (targetFormat === 'csv') {
    const csv =
      csvContent ||
      plainText
        .split(/\r?\n/)
        .map((line) => `"${line.replace(/"/g, '""')}"`)
        .join('\n');
    onProgress(100, 0);
    return new Blob([csv], { type: 'text/csv;charset=utf-8' });
  }

  // Output PDF via jsPDF rich HTML rendering (preserves tables, headings, formatting)
  const doc = new jsPDF({
    orientation: options.paperOrientation,
    unit: 'pt',
    format: options.paperSize,
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 28;
  const maxWidth = pageWidth - margin * 2;

  if (htmlContent && typeof document !== 'undefined') {
    const container = document.createElement('div');
    container.style.position = 'fixed';
    container.style.left = '-99999px';
    container.style.top = '0';
    container.style.width = `${Math.round(maxWidth)}px`;
    container.style.backgroundColor = '#ffffff';
    container.style.color = '#141413';
    container.style.fontFamily = 'Arial, Helvetica, sans-serif';
    container.style.fontSize = '10pt';
    container.style.lineHeight = '1.4';
    container.innerHTML = `<style>
      table{border-collapse:collapse;width:${options.excelFitToWidth === false ? 'auto' : '100%'};margin-bottom:12px;font-size:8.5pt}
      th,td{vertical-align:top;word-break:break-word}
      h1,h2,h3{margin:8px 0 6px;color:#141413}
      p{margin:0 0 6px}
      ul,ol{margin:0 0 8px 18px}
    </style>${htmlContent}`;
    document.body.appendChild(container);
    try {
      await doc.html(container, {
        x: margin,
        y: margin,
        width: maxWidth,
        windowWidth: Math.round(maxWidth * 1.25),
        autoPaging: 'text',
      });
      onProgress(100, 0);
      return doc.output('blob');
    } catch {
      // Fall back to plain-text jsPDF if HTML canvas fails
    } finally {
      container.remove();
    }
  }

  const lineHeight = 15;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10.5);

  const lines = doc.splitTextToSize(plainText || '(Dokumen kosong)', maxWidth) as string[];
  let cursorY = margin;

  for (const line of lines) {
    if (cursorY + lineHeight > pageHeight - margin) {
      doc.addPage();
      cursorY = margin;
    }
    doc.text(line, margin, cursorY);
    cursorY += lineHeight;
  }

  onProgress(100, 0);
  return doc.output('blob');
}

export async function runConversionJob(
  job: ConversionJob,
  onProgress: ProgressCb
): Promise<{ blob: Blob; outputName: string }> {
  const { file, category, inputExt, targetFormat, options } = job;
  let blob: Blob;

  if (category === 'image') {
    blob = await convertImage(
      file,
      inputExt,
      targetFormat as ImageOutputFormat,
      options,
      onProgress
    );
  } else if (category === 'video' || category === 'audio') {
    blob = await convertMediaWithFFmpeg(
      file,
      inputExt,
      category,
      targetFormat as VideoOutputFormat | AudioOutputFormat,
      options,
      onProgress
    );
  } else {
    blob = await convertDocument(
      file,
      inputExt,
      targetFormat as DocumentOutputFormat,
      options,
      onProgress
    );
  }

  return {
    blob,
    outputName: replaceExtension(file.name, targetFormat),
  };
}

export async function createBatchDownloadZip(jobs: ConversionJob[]): Promise<Blob> {
  const filesMap: Record<string, Uint8Array> = {};
  const usedNames = new Map<string, number>();

  for (const job of jobs) {
    if (job.status !== 'done' || !job.outputBlob || !job.outputName) continue;
    let name = job.outputName;
    const count = usedNames.get(name) || 0;
    usedNames.set(name, count + 1);
    if (count > 0) {
      const dot = name.lastIndexOf('.');
      name = dot > 0 ? `${name.slice(0, dot)} (${count})${name.slice(dot)}` : `${name} (${count})`;
    }
    filesMap[name] = new Uint8Array(await job.outputBlob.arrayBuffer());
  }

  const zipped = zipSync(filesMap, { level: 6 });
  return new Blob([zipped.slice().buffer as ArrayBuffer], { type: 'application/zip' });
}
