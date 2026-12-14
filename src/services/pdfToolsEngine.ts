/**
 * pdfToolsEngine.ts
 * Local-first engines for the extended iLovePDF-equivalent toolset:
 * - PDF to JPG / PNG (rendered locally via pdfjs-dist, bundled as ZIP if multi-page)
 * - PDF to Markdown (.md)
 * - PDF to Word (.doc HTML-Word)
 * - PDF to Excel (.xlsx via SheetJS)
 * - Images / Scans to PDF (via pdf-lib)
 * - Compare Two PDFs (visual page previews + line-by-line text diff)
 */
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { PDFDocument } from 'pdf-lib';
import * as XLSX from 'xlsx';
import { bundleFilesAsZip } from './archiveEngine';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export async function pdfToImagesResult(
  file: File,
  format: 'jpg' | 'png' = 'jpg',
  scale = 2.0
): Promise<{ blob: Blob; filename: string; pageCount: number }> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjsLib.getDocument({ data: bytes }).promise;
  const baseName = file.name.replace(/\.pdf$/i, '');
  const mime = format === 'png' ? 'image/png' : 'image/jpeg';
  const ext = format === 'png' ? 'png' : 'jpg';

  const rendered: { path: string; data: Uint8Array }[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const vp = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(vp.width));
    canvas.height = Math.max(1, Math.floor(vp.height));
    const ctx = canvas.getContext('2d');
    if (ctx) {
      if (format === 'jpg') {
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
      await page.render({ canvasContext: ctx, viewport: vp, canvas }).promise;
    }
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Gagal merender halaman PDF'))),
        mime,
        0.92
      );
    });
    rendered.push({
      path: `${baseName}_page_${String(i).padStart(3, '0')}.${ext}`,
      data: new Uint8Array(await blob.arrayBuffer()),
    });
  }

  const pageCount = doc.numPages;
  await doc.cleanup().catch(() => {});

  if (rendered.length === 1) {
    return {
      blob: new Blob([rendered[0].data.slice().buffer as ArrayBuffer], { type: mime }),
      filename: rendered[0].path,
      pageCount,
    };
  }

  return {
    blob: bundleFilesAsZip(rendered),
    filename: `${baseName}_${ext}_pages.zip`,
    pageCount,
  };
}

interface StyledRun {
  x: number;
  w: number;
  str: string;
  h: number;
  bold: boolean;
  italic: boolean;
  fontFamily: 'serif' | 'monospace' | 'sans-serif';
  color?: string;
  bgColor?: string;
}

interface ExtractedLine {
  y: number;
  text: string;
  maxHeight: number;
  runs: StyledRun[];
  align: 'left' | 'center' | 'right';
}

interface ExtractedPageLines {
  pageNum: number;
  pageWidth: number;
  pageHeight: number;
  lines: ExtractedLine[];
  sampleCellBg?: (xPt: number, yPdf: number, wPt: number, hPt: number) => string | undefined;
}

function detectFontStyle(
  page: pdfjsLib.PDFPageProxy,
  styles: Record<string, { fontFamily?: string }>,
  fontName?: string
): { bold: boolean; italic: boolean; fontFamily: 'serif' | 'monospace' | 'sans-serif' } {
  let rawName = fontName || '';
  try {
    if (fontName && page.commonObjs.has(fontName)) {
      const obj = page.commonObjs.get(fontName) as { name?: string } | undefined;
      if (obj?.name) rawName += ' ' + obj.name;
    }
  } catch {
    // ignore
  }
  const styleFamily = (fontName && styles[fontName]?.fontFamily) || '';
  const combined = `${rawName} ${styleFamily}`;
  const bold = /bold|black|heavy|semibold|demibold|demi|medi/i.test(combined);
  const italic = /italic|oblique|slant/i.test(combined);
  const fontFamily: 'serif' | 'monospace' | 'sans-serif' = /mono|courier|consolas/i.test(combined)
    ? 'monospace'
    : /serif|times|georgia|garamond/i.test(combined) && !/sans/i.test(combined)
      ? 'serif'
      : 'sans-serif';
  return { bold, italic, fontFamily };
}

async function extractStructuredLines(file: File): Promise<ExtractedPageLines[]> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjsLib.getDocument({ data: bytes }).promise;
  const pages: ExtractedPageLines[] = [];

  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const styles = (content.styles || {}) as Record<string, { fontFamily?: string }>;

    // Render page at 1x onto offscreen canvas to sample exact text & background colors
    let pageCtx: CanvasRenderingContext2D | null = null;
    if (typeof document !== 'undefined') {
      try {
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.floor(vp.width));
        c.height = Math.max(1, Math.floor(vp.height));
        pageCtx = c.getContext('2d', { willReadFrequently: true });
        if (pageCtx) {
          pageCtx.fillStyle = '#ffffff';
          pageCtx.fillRect(0, 0, c.width, c.height);
          await page.render({ canvasContext: pageCtx, viewport: vp, canvas: c }).promise;
        }
      } catch {
        pageCtx = null;
      }
    }

    const toHex = (r: number, g: number, b: number) =>
      `#${[r, g, b].map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('')}`;

    const sampleRunColors = (xPt: number, yBasePdf: number, wPt: number, hPt: number) => {
      if (!pageCtx) return {};
      try {
        const sx = Math.max(0, Math.floor(xPt));
        const sy = Math.max(0, Math.floor(vp.height - yBasePdf - hPt * 0.85));
        const sw = Math.max(2, Math.min(Math.floor(vp.width) - sx, Math.ceil(wPt)));
        const sh = Math.max(2, Math.min(Math.floor(vp.height) - sy, Math.ceil(hPt)));
        const data = pageCtx.getImageData(sx, sy, sw, sh).data;
        const bgR = data[0];
        const bgG = data[1];
        const bgB = data[2];
        let bestDist = 0;
        let bestR = 20;
        let bestG = 20;
        let bestB = 19;
        for (let k = 0; k < data.length; k += 4) {
          const dr = data[k] - bgR;
          const dg = data[k + 1] - bgG;
          const db = data[k + 2] - bgB;
          const d = dr * dr + dg * dg + db * db;
          if (d > bestDist) {
            bestDist = d;
            bestR = data[k];
            bestG = data[k + 1];
            bestB = data[k + 2];
          }
        }
        const bgHex = bgR < 245 || bgG < 245 || bgB < 245 ? toHex(bgR, bgG, bgB) : undefined;
        const color = bestDist > 900 ? toHex(bestR, bestG, bestB) : undefined;
        return { color, bgColor: bgHex };
      } catch {
        return {};
      }
    };

    // Group text items by rounded Y coordinate (same line)
    const rowMap = new Map<number, StyledRun[]>();
    for (const item of content.items) {
      if (!('str' in item)) continue;
      const str = item.str;
      if (!str.trim()) continue;
      const y = Math.round(item.transform[5] / 5) * 5;
      const x = item.transform[4];
      const h = Math.max(7, Math.round(Math.hypot(item.transform[2], item.transform[3]) || item.height || 10));
      const w = item.width || str.length * h * 0.5;
      const { bold, italic, fontFamily } = detectFontStyle(page, styles, item.fontName);
      const { color, bgColor } = sampleRunColors(x, item.transform[5], w, h);
      const list = rowMap.get(y) ?? [];
      list.push({ x, w, str, h, bold, italic, fontFamily, color, bgColor });
      rowMap.set(y, list);
    }

    const sortedYs = Array.from(rowMap.keys()).sort((a, b) => b - a);
    const lines: ExtractedLine[] = sortedYs.map((y) => {
      const items = rowMap.get(y)!.sort((a, b) => a.x - b.x);
      // Merge consecutive runs with identical style and small horizontal gap
      const merged: StyledRun[] = [];
      for (const it of items) {
        const prev = merged[merged.length - 1];
        const gap = prev ? it.x - (prev.x + prev.w) : 999;
        if (
          prev &&
          prev.bold === it.bold &&
          prev.italic === it.italic &&
          prev.fontFamily === it.fontFamily &&
          Math.abs(prev.h - it.h) <= 1 &&
          gap >= -4 &&
          gap <= 14
        ) {
          prev.str = gap > 2 ? `${prev.str} ${it.str}` : `${prev.str}${it.str}`;
          prev.w = Math.max(prev.w, it.x + it.w - prev.x);
        } else {
          merged.push({ ...it });
        }
      }

      const text = merged.map((it) => it.str).join(' ').replace(/\s+/g, ' ').trim();
      const maxHeight = Math.max(...merged.map((it) => it.h));
      const firstX = merged[0]?.x ?? 0;
      const lastEnd = merged[merged.length - 1]
        ? merged[merged.length - 1].x + merged[merged.length - 1].w
        : firstX;
      const mid = (firstX + lastEnd) / 2;
      let align: 'left' | 'center' | 'right' = 'left';
      if (firstX > vp.width * 0.18 && Math.abs(mid - vp.width / 2) < vp.width * 0.09) {
        align = 'center';
      } else if (firstX > vp.width * 0.58 && lastEnd > vp.width * 0.78) {
        align = 'right';
      }

      return { y, text, maxHeight, runs: merged, align };
    });

    const sampleCellBg = (xPt: number, yPdf: number, wPt: number, hPt: number): string | undefined => {
      if (!pageCtx) return undefined;
      try {
        // Sample strictly inside the cell interior (avoid top/bottom border lines)
        const midY = Math.max(0, Math.min(Math.floor(vp.height) - 1, Math.floor(vp.height - yPdf - hPt * 0.45)));
        const lowY = Math.max(0, Math.min(Math.floor(vp.height) - 1, Math.floor(vp.height - yPdf - hPt * 0.25)));
        const xs = [
          Math.floor(xPt + Math.max(4, wPt * 0.2)),
          Math.floor(xPt + Math.max(6, wPt * 0.5)),
          Math.floor(xPt + Math.max(8, wPt * 0.8)),
        ].map((vx) => Math.max(0, Math.min(Math.floor(vp.width) - 1, vx)));

        const counts = new Map<string, { count: number; lum: number }>();
        for (const sy of [midY, lowY]) {
          for (const sx of xs) {
            const d = pageCtx.getImageData(sx, sy, 1, 1).data;
            // Ignore neutral dark/mid-gray pixels from text anti-aliasing or thin borders
            const isNeutralGray = Math.abs(d[0] - d[1]) < 8 && Math.abs(d[1] - d[2]) < 8 && d[0] < 210;
            if (isNeutralGray) continue;
            const lum = d[0] * 0.299 + d[1] * 0.587 + d[2] * 0.114;
            const hex = toHex(d[0], d[1], d[2]);
            const cur = counts.get(hex) ?? { count: 0, lum };
            cur.count += 1;
            counts.set(hex, cur);
          }
        }

        let bestHex = '#ffffff';
        let bestScore = -1;
        for (const [hex, info] of counts.entries()) {
          const score = info.count * 1000 + info.lum;
          if (score > bestScore) {
            bestScore = score;
            bestHex = hex;
          }
        }
        return bestHex === '#ffffff' ? undefined : bestHex;
      } catch {
        return undefined;
      }
    };

    pages.push({ pageNum: i, pageWidth: vp.width, pageHeight: vp.height, lines, sampleCellBg });
  }

  await doc.cleanup().catch(() => {});
  return pages;
}

export async function pdfToMarkdownResult(file: File): Promise<{ blob: Blob; filename: string }> {
  const pages = await extractStructuredLines(file);
  const baseName = file.name.replace(/\.pdf$/i, '');
  const parts: string[] = [`# ${baseName}\n`];

  for (const p of pages) {
    parts.push(`\n<!-- Page ${p.pageNum} -->\n`);
    for (const line of p.lines) {
      const formatted = line.runs
        .map((r) => {
          let t = r.str.trim();
          if (!t) return '';
          if (r.bold && r.italic) t = `***${t}***`;
          else if (r.bold) t = `**${t}**`;
          else if (r.italic) t = `*${t}*`;
          return t;
        })
        .filter(Boolean)
        .join(' ');
      if (line.maxHeight >= 18) {
        parts.push(`## ${line.text}`);
      } else if (line.maxHeight >= 14) {
        parts.push(`### ${line.text}`);
      } else {
        parts.push(formatted || line.text);
      }
    }
  }

  return {
    blob: new Blob([parts.join('\n')], { type: 'text/markdown;charset=utf-8' }),
    filename: `${baseName}.md`,
  };
}

export async function pdfToWordResult(file: File): Promise<{ blob: Blob; filename: string }> {
  const pages = await extractStructuredLines(file);
  const baseName = file.name.replace(/\.pdf$/i, '');
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  const renderRun = (r: StyledRun, inTableCell = false) => {
    const ff =
      r.fontFamily === 'serif'
        ? "'Times New Roman', serif"
        : r.fontFamily === 'monospace'
          ? "'Courier New', monospace"
          : 'Calibri, Arial, sans-serif';
    let inner = esc(r.str);
    if (r.bold) inner = `<strong>${inner}</strong>`;
    if (r.italic) inner = `<em>${inner}</em>`;
    const colorCss = r.color ? `color:${r.color};` : '';
    const bgCss = !inTableCell && r.bgColor ? `background-color:${r.bgColor};padding:1px 3px;` : '';
    return `<span style="font-family:${ff};font-size:${r.h}pt;${colorCss}${bgCss}">${inner}</span>`;
  };

  const body = pages
    .map((p, pageIdx) => {
      const blocks: string[] = [];
      const isTableRow = (l: ExtractedLine) =>
        l.runs.length >= 2 &&
        l.runs.some((r, idx) => idx > 0 && r.x - (l.runs[idx - 1].x + l.runs[idx - 1].w) > 18);

      let idx = 0;
      while (idx < p.lines.length) {
        const line = p.lines[idx];
        if (!isTableRow(line)) {
          const content = line.runs.map((r) => renderRun(r)).join(' ');
          blocks.push(
            `<p style="margin:0 0 4pt 0;text-align:${line.align};line-height:1.35;">${content}</p>`
          );
          idx++;
          continue;
        }

        // Collect contiguous table rows (keep going across 1-2 single-run lines if table continues within 45pt)
        const tableRows: ExtractedLine[] = [];
        while (idx < p.lines.length) {
          const cur = p.lines[idx];
          if (isTableRow(cur)) {
            tableRows.push(cur);
            idx++;
          } else if (tableRows.length > 0) {
            // Look ahead up to 3 lines for another table row within 45pt
            let foundNext = false;
            for (let ahead = 1; ahead <= 3 && idx + ahead < p.lines.length; ahead++) {
              if (
                isTableRow(p.lines[idx + ahead]) &&
                Math.abs(tableRows[tableRows.length - 1].y - p.lines[idx + ahead].y) < 48
              ) {
                foundNext = true;
                break;
              }
            }
            if (foundNext) {
              tableRows.push(cur);
              idx++;
            } else {
              break;
            }
          } else {
            break;
          }
        }

        // Cluster global column X positions across all rows in this table (34pt tolerance prevents right-aligned numbers splitting from headers)
        const allStarts = tableRows
          .flatMap((r) => r.runs.map((run) => run.x))
          .sort((a, b) => a - b);
        const colStarts: number[] = [];
        for (const sx of allStarts) {
          if (colStarts.length === 0 || sx - colStarts[colStarts.length - 1] > 34) {
            colStarts.push(sx);
          }
        }

        const tableMinX = colStarts[0] ?? 28;
        const tableMaxX = Math.max(
          ...tableRows.flatMap((r) => r.runs.map((run) => run.x + run.w)),
          tableMinX + 200
        );
        const colBounds = colStarts.map((start, cIdx) => {
          const end = cIdx + 1 < colStarts.length ? colStarts[cIdx + 1] : tableMaxX + 8;
          return { start, end, width: Math.max(20, end - start) };
        });
        const totalTableW = colBounds.reduce((acc, c) => acc + c.width, 0);

        const colgroup = `<colgroup>${colBounds
          .map((c) => `<col style="width:${((c.width / totalTableW) * 100).toFixed(1)}%;" />`)
          .join('')}</colgroup>`;

        const rowsHtml = tableRows
          .map((row) => {
            const cellRuns = new Map<number, StyledRun[]>();
            for (const run of row.runs) {
              // Find closest column start <= run.x + 12
              let bestCol = 0;
              let bestDist = Infinity;
              for (let c = 0; c < colBounds.length; c++) {
                const dist = Math.abs(run.x - colBounds[c].start);
                if (dist < bestDist) {
                  bestDist = dist;
                  bestCol = c;
                }
              }
              const arr = cellRuns.get(bestCol) ?? [];
              arr.push(run);
              cellRuns.set(bestCol, arr);
            }

            const tds = colBounds
              .map((col, cIdx) => {
                const runs = cellRuns.get(cIdx) || [];
                const runBg = runs.find((r) => r.bgColor)?.bgColor;
                const sampledBg = runBg || p.sampleCellBg?.(col.start, row.y, col.width, row.maxHeight);
                const bgStyle = sampledBg ? `background-color:${sampledBg};` : '';
                const isRightNum =
                  runs.length === 1 && /^-?[\d,.]+%?$/.test(runs[0].str.trim());
                const alignStyle = isRightNum ? 'text-align:right;' : '';
                const inner =
                  runs.length > 0
                    ? runs.map((r) => renderRun(r, true)).join(' ')
                    : `<span style="font-size:${row.maxHeight}pt;">&nbsp;</span>`;
                return `<td style="border:1px solid #cbd5e1;padding:2pt 4pt;vertical-align:middle;${bgStyle}${alignStyle}">${inner}</td>`;
              })
              .join('');
            return `<tr>${tds}</tr>`;
          })
          .join('\n');

        blocks.push(
          `<table style="width:100%;border-collapse:collapse;table-layout:fixed;margin:4pt 0;">${colgroup}${rowsHtml}</table>`
        );
      }

      const br = pageIdx > 0 ? '<br clear="all" style="page-break-before:always;" />' : '';
      return `${br}<div class="pdf-page">${blocks.join('\n')}</div>`;
    })
    .join('\n');

  const html = `<!DOCTYPE html>
<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">
<head>
<meta charset="utf-8">
<title>${esc(baseName)}</title>
<style>
  @page { size: A4; margin: 2cm; }
  body { font-family: Calibri, Arial, sans-serif; color: #141413; line-height: 1.35; }
</style>
</head>
<body>${body}</body>
</html>`;

  return {
    blob: new Blob([html], { type: 'application/msword;charset=utf-8' }),
    filename: `${baseName}.doc`,
  };
}

export async function pdfToExcelResult(file: File): Promise<{ blob: Blob; filename: string }> {
  const pages = await extractStructuredLines(file);
  const baseName = file.name.replace(/\.pdf$/i, '');
  const wb = XLSX.utils.book_new();

  for (const p of pages) {
    const rows = p.lines.map((l) => l.text.split(/\s{2,}|\t/).map((cell) => cell.trim()));
    const ws = XLSX.utils.aoa_to_sheet(rows.length > 0 ? rows : [['']]);
    XLSX.utils.book_append_sheet(wb, ws, `Page_${p.pageNum}`);
  }

  const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  return {
    blob: new Blob([out], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }),
    filename: `${baseName}.xlsx`,
  };
}

export async function imagesToPdfResult(files: File[]): Promise<{ blob: Blob; filename: string }> {
  if (files.length === 0) throw new Error('Pilih minimal 1 gambar.');
  const pdfDoc = await PDFDocument.create();

  for (const f of files) {
    const bytes = new Uint8Array(await f.arrayBuffer());
    const lower = f.name.toLowerCase();
    let img;
    try {
      if (lower.endsWith('.png') || f.type === 'image/png') {
        img = await pdfDoc.embedPng(bytes);
      } else if (lower.endsWith('.jpg') || lower.endsWith('.jpeg') || f.type === 'image/jpeg') {
        img = await pdfDoc.embedJpg(bytes);
      }
    } catch {
      img = undefined;
    }
    if (!img) {
      // Fallback: convert via canvas to PNG
      const url = URL.createObjectURL(f);
      const bmp = await new Promise<HTMLImageElement>((res, rej) => {
        const el = new Image();
        el.onload = () => res(el);
        el.onerror = () => rej(new Error(`Gagal memuat gambar ${f.name}`));
        el.src = url;
      });
      URL.revokeObjectURL(url);
      const c = document.createElement('canvas');
      c.width = bmp.naturalWidth;
      c.height = bmp.naturalHeight;
      c.getContext('2d')?.drawImage(bmp, 0, 0);
      const pngBlob = await new Promise<Blob>((res, rej) =>
        c.toBlob((b) => (b ? res(b) : rej(new Error('Canvas encode failed'))), 'image/png')
      );
      img = await pdfDoc.embedPng(new Uint8Array(await pngBlob.arrayBuffer()));
    }

    const page = pdfDoc.addPage([img.width, img.height]);
    page.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
  }

  const outBytes = await pdfDoc.save({ useObjectStreams: true });
  const baseName = files[0].name.replace(/\.[^.]+$/, '');
  return {
    blob: new Blob([outBytes.slice().buffer as ArrayBuffer], { type: 'application/pdf' }),
    filename: files.length > 1 ? `scanned_${files.length}_pages.pdf` : `${baseName}.pdf`,
  };
}

export interface PdfComparisonResult {
  pagesA: number;
  pagesB: number;
  previewA?: string;
  previewB?: string;
  addedLines: string[];
  removedLines: string[];
  identical: boolean;
}

export async function compareTwoPdfs(
  fileA: File,
  fileB: File,
  pageToPreview = 1
): Promise<PdfComparisonResult> {
  const [structA, structB] = await Promise.all([
    extractStructuredLines(fileA),
    extractStructuredLines(fileB),
  ]);

  const linesA = structA.flatMap((p) => p.lines.map((l) => l.text));
  const linesB = structB.flatMap((p) => p.lines.map((l) => l.text));
  const setA = new Set(linesA);
  const setB = new Set(linesB);

  const removedLines = linesA.filter((l) => !setB.has(l)).slice(0, 100);
  const addedLines = linesB.filter((l) => !setA.has(l)).slice(0, 100);

  const renderThumb = async (file: File, pageNum: number) => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const doc = await pdfjsLib.getDocument({ data: bytes }).promise;
    const clamped = Math.min(Math.max(1, pageNum), doc.numPages);
    const page = await doc.getPage(clamped);
    const vp = page.getViewport({ scale: 1.0 });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(vp.width));
    canvas.height = Math.max(1, Math.floor(vp.height));
    const ctx = canvas.getContext('2d');
    if (ctx) {
      await page.render({ canvasContext: ctx, viewport: vp, canvas }).promise;
    }
    const url = canvas.toDataURL('image/png');
    await doc.cleanup().catch(() => {});
    return url;
  };

  const [previewA, previewB] = await Promise.all([
    renderThumb(fileA, pageToPreview),
    renderThumb(fileB, pageToPreview),
  ]);

  return {
    pagesA: structA.length,
    pagesB: structB.length,
    previewA,
    previewB,
    addedLines,
    removedLines,
    identical:
      structA.length === structB.length &&
      addedLines.length === 0 &&
      removedLines.length === 0,
  };
}
