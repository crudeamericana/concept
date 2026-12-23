import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  renderGuideHtml,
  renderGuideMarkdown,
  type GuideDocument,
  type GuideExportFormat,
  type GuideExportResult,
  type GuideStep,
} from '@yarn/shared';
import { resolveFfmpegBinary } from './ffmpeg.js';

const execFileAsync = promisify(execFile);

function mimeForExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case '.webp':
      return 'image/webp';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.png':
    default:
      return 'image/png';
  }
}

export interface ExportGuideOptions {
  guide: GuideDocument;
  guideDir: string;
  format: GuideExportFormat;
  resourcesRoot?: string;
  /** Optional Electron PDF renderer injected by main process */
  renderPdfFromHtml?: (html: string, outputPath: string) => Promise<void>;
}

/**
 * Builds an FFmpeg video filter graph that destructively crops, applies solid
 * redaction blocks (so redacted pixels cannot be recovered), and optionally draws
 * the amber highlight outline around the clicked element.
 */
export function buildGuideImageFilter(step: GuideStep): {
  filter: string | null;
  redactionCount: number;
} {
  const shot = step.screenshot;
  if (!shot) return { filter: null, redactionCount: 0 };

  const filters: string[] = [];
  let redactionCount = 0;

  // Destructively opaque-fill enabled redaction boxes on the full frame first
  for (const r of shot.redactions) {
    if (!r.enabled) continue;
    const x = Math.max(0, Math.round(r.rect.x * shot.width));
    const y = Math.max(0, Math.round(r.rect.y * shot.height));
    const w = Math.max(2, Math.round(r.rect.w * shot.width));
    const h = Math.max(2, Math.round(r.rect.h * shot.height));
    filters.push(`drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=#1C1C1E@1.0:t=fill`);
    redactionCount += 1;
  }

  // Highlight outline (warm honey-amber)
  if (shot.highlight) {
    const hx = Math.max(0, Math.round(shot.highlight.x * shot.width));
    const hy = Math.max(0, Math.round(shot.highlight.y * shot.height));
    const hw = Math.max(4, Math.round(shot.highlight.w * shot.width));
    const hh = Math.max(4, Math.round(shot.highlight.h * shot.height));
    filters.push(`drawbox=x=${hx}:y=${hy}:w=${hw}:h=${hh}:color=#C88A16@0.95:t=4`);
  }

  // Apply crop last so redaction/highlight coordinates stay in full-frame space
  const isCropped =
    shot.crop.x > 0.001 ||
    shot.crop.y > 0.001 ||
    shot.crop.w < 0.999 ||
    shot.crop.h < 0.999;

  if (isCropped) {
    const cx = Math.max(0, Math.round(shot.crop.x * shot.width));
    const cy = Math.max(0, Math.round(shot.crop.y * shot.height));
    const cw = Math.max(2, Math.round(shot.crop.w * shot.width));
    const ch = Math.max(2, Math.round(shot.crop.h * shot.height));
    filters.push(`crop=${cw}:${ch}:${cx}:${cy}`);
  }

  return {
    filter: filters.length > 0 ? filters.join(',') : null,
    redactionCount,
  };
}

/**
 * Generates export-safe (redacted, highlighted, cropped) step images in
 * `<guideDir>/exports/assets/` and never mutates the local originals.
 */
export async function prepareExportImages(
  guide: GuideDocument,
  guideDir: string,
  resourcesRoot?: string
): Promise<{
  dataUriMap: Record<string, string>;
  relPathMap: Record<string, string>;
  filePathMap: Record<string, string>;
  redactionsApplied: number;
}> {
  const assetsDir = path.join(guideDir, 'exports', 'assets');
  await rm(assetsDir, { recursive: true, force: true });
  await mkdir(assetsDir, { recursive: true });

  const ffmpegBin = resolveFfmpegBinary(resourcesRoot);
  const dataUriMap: Record<string, string> = {};
  const relPathMap: Record<string, string> = {};
  const filePathMap: Record<string, string> = {};
  let redactionsApplied = 0;

  let stepNum = 0;
  for (const step of guide.steps) {
    if (step.hiddenAsLowConfidence || step.kind === 'heading') continue;
    stepNum += 1;

    const shot = step.screenshot;
    if (!shot) continue;

    const srcAbs = path.join(guideDir, shot.localPath);
    if (!existsSync(srcAbs)) continue;

    const { filter, redactionCount } = buildGuideImageFilter(step);
    redactionsApplied += redactionCount;

    const outName = `step-${String(stepNum).padStart(4, '0')}.png`;
    const outAbs = path.join(assetsDir, outName);

    let chosenAbs = srcAbs;
    if (filter && ffmpegBin) {
      await execFileAsync(
        ffmpegBin,
        ['-y', '-i', srcAbs, '-vf', filter, '-frames:v', '1', outAbs],
        { timeout: 15000 }
      );
      if (existsSync(outAbs)) {
        chosenAbs = outAbs;
      }
    } else if (redactionCount > 0 && !ffmpegBin) {
      // Fail closed: never export an unredacted screenshot if redaction baking cannot run
      throw new Error(
        `Cannot export step ${stepNum}: redaction renderer (FFmpeg) is unavailable.`
      );
    }

    const bytes = await readFile(chosenAbs);
    const mime = mimeForExt(path.extname(chosenAbs));
    dataUriMap[step.id] = `data:${mime};base64,${bytes.toString('base64')}`;
    relPathMap[step.id] = `assets/${path.basename(chosenAbs)}`;
    filePathMap[step.id] = chosenAbs;
  }

  return { dataUriMap, relPathMap, filePathMap, redactionsApplied };
}

export async function exportGuideDocument(
  options: ExportGuideOptions
): Promise<GuideExportResult> {
  const { guide, guideDir, format, resourcesRoot, renderPdfFromHtml } = options;
  const exportsDir = path.join(guideDir, 'exports');
  await mkdir(exportsDir, { recursive: true });

  const { dataUriMap, relPathMap, redactionsApplied } = await prepareExportImages(
    guide,
    guideDir,
    resourcesRoot
  );

  if (format === 'markdown') {
    const outPath = path.join(exportsDir, 'guide.md');
    const md = renderGuideMarkdown(guide, { imagePathMap: relPathMap });
    await writeFile(outPath, md, 'utf8');
    const info = await stat(outPath);
    return { format, outputPath: outPath, sizeBytes: info.size, redactionsApplied };
  }

  const html = renderGuideHtml(guide, dataUriMap);
  if (format === 'html') {
    const outPath = path.join(exportsDir, 'guide.html');
    await writeFile(outPath, html, 'utf8');
    const info = await stat(outPath);
    return { format, outputPath: outPath, sizeBytes: info.size, redactionsApplied };
  }

  // PDF via Electron webContents.printToPDF()
  const outPath = path.join(exportsDir, 'guide.pdf');
  if (!renderPdfFromHtml) {
    throw new Error('PDF export requires the Electron print renderer.');
  }
  await renderPdfFromHtml(html, outPath);
  const info = await stat(outPath);
  return { format, outputPath: outPath, sizeBytes: info.size, redactionsApplied };
}
