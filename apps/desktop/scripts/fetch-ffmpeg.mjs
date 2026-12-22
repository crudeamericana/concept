import { chmod, copyFile, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { promisify } from 'node:util';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '..');

const FFMPEG_STATIC_TAG = 'b6.1.1';
const FFMPEG_STATIC_BASE = `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_STATIC_TAG}`;
const BTBN_WIN64_LGPL_URL =
  'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-lgpl.zip';

async function downloadFile(url, destPath) {
  console.log(`Downloading ${url} -> ${destPath}`);
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120_000) });
  if (!res.ok || !res.body) {
    throw new Error(`Download failed (${res.status} ${res.statusText}): ${url}`);
  }
  await pipeline(res.body, createWriteStream(destPath));
}

async function fetchDarwin(arch) {
  const targetDir = path.join(desktopRoot, 'resources', 'bin', `darwin-${arch}`);
  await mkdir(targetDir, { recursive: true });
  const binPath = path.join(targetDir, 'ffmpeg');
  const licensePath = path.join(targetDir, 'FFMPEG.LICENSE');

  if (existsSync(binPath)) {
    const info = await stat(binPath);
    if (info.size > 1_000_000) {
      console.log(`FFmpeg already present for darwin-${arch} (${Math.round(info.size / 1e6)} MB)`);
      return;
    }
  }

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const gzPath = path.join(os.tmpdir(), `ffmpeg-darwin-${arch}-${stamp}.gz`);
  const tmpBin = `${binPath}.${stamp}.tmp`;
  try {
    await downloadFile(`${FFMPEG_STATIC_BASE}/ffmpeg-darwin-${arch}.gz`, gzPath);
    await pipeline(createReadStream(gzPath), createGunzip(), createWriteStream(tmpBin));
    await chmod(tmpBin, 0o755);
    await rename(tmpBin, binPath);
    await downloadFile(`${FFMPEG_STATIC_BASE}/darwin-${arch}.LICENSE`, licensePath);
  } finally {
    await rm(gzPath, { force: true }).catch(() => undefined);
    await rm(tmpBin, { force: true }).catch(() => undefined);
  }

  const info = await stat(binPath);
  console.log(`Bundled darwin-${arch} ffmpeg (${Math.round(info.size / 1e6)} MB)`);
}

async function findFileRecursive(dir, filename) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = await findFileRecursive(full, filename);
      if (hit) return hit;
    } else if (entry.name.toLowerCase() === filename.toLowerCase()) {
      return full;
    }
  }
  return null;
}

async function fetchWin32X64() {
  const targetDir = path.join(desktopRoot, 'resources', 'bin', 'win32-x64');
  await mkdir(targetDir, { recursive: true });
  const binPath = path.join(targetDir, 'ffmpeg.exe');
  const licensePath = path.join(targetDir, 'FFMPEG.LICENSE');

  if (existsSync(binPath)) {
    const info = await stat(binPath);
    if (info.size > 1_000_000) {
      console.log(`FFmpeg already present for win32-x64 (${Math.round(info.size / 1e6)} MB)`);
      return;
    }
  }

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const zipPath = path.join(os.tmpdir(), `ffmpeg-win64-lgpl-${stamp}.zip`);
  const extractDir = path.join(os.tmpdir(), `ffmpeg-win64-extract-${stamp}`);
  const tmpBin = `${binPath}.${stamp}.tmp`;

  try {
    await mkdir(extractDir, { recursive: true });
    await downloadFile(BTBN_WIN64_LGPL_URL, zipPath);

    const zipStat = await stat(zipPath);
    console.log(`Downloaded win64 LGPL zip (${Math.round(zipStat.size / 1e6)} MB)`);

    if (process.platform === 'win32') {
      // Explicitly invoke Windows bsdtar in System32 so Git GNU tar.exe on PATH cannot hijack .zip extraction
      const sysRoot = process.env.SystemRoot || 'C:\\Windows';
      const systemTar = path.join(sysRoot, 'System32', 'tar.exe');
      const tarBin = existsSync(systemTar) ? systemTar : 'tar.exe';
      await execFileAsync(tarBin, ['-xf', zipPath, '-C', extractDir]);
    } else {
      await execFileAsync('unzip', ['-q', '-o', zipPath, '-d', extractDir]);
    }

    const foundExe = await findFileRecursive(extractDir, 'ffmpeg.exe');
    if (!foundExe) {
      const top = await readdir(extractDir);
      throw new Error(`ffmpeg.exe not found inside ${zipPath} (top-level entries: ${top.join(', ')})`);
    }

    await copyFile(foundExe, tmpBin);
    await rename(tmpBin, binPath);

    const srcLicense = await findFileRecursive(extractDir, 'LICENSE.txt');
    if (srcLicense) {
      await copyFile(srcLicense, licensePath);
    } else {
      await writeFile(licensePath, 'FFmpeg LGPL build from https://github.com/BtbN/FFmpeg-Builds\n');
    }
  } finally {
    await rm(zipPath, { force: true }).catch(() => undefined);
    await rm(extractDir, { recursive: true, force: true }).catch(() => undefined);
    await rm(tmpBin, { force: true }).catch(() => undefined);
  }

  const info = await stat(binPath);
  console.log(`Bundled win32-x64 ffmpeg.exe (${Math.round(info.size / 1e6)} MB)`);
}

const targets = process.argv.slice(2);
if (targets.length === 0) {
  console.error('Usage: node scripts/fetch-ffmpeg.mjs <darwin-arm64|darwin-x64|win32-x64> [...]');
  process.exit(1);
}

for (const t of targets) {
  if (t === 'darwin-arm64') await fetchDarwin('arm64');
  else if (t === 'darwin-x64') await fetchDarwin('x64');
  else if (t === 'win32-x64') await fetchWin32X64();
  else throw new Error(`Unsupported target: ${t}`);
}
