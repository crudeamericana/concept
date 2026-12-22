import { chmod, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';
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
  const res = await fetch(url, { redirect: 'follow' });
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

  const gzPath = path.join(os.tmpdir(), `ffmpeg-darwin-${arch}.gz`);
  await downloadFile(`${FFMPEG_STATIC_BASE}/ffmpeg-darwin-${arch}.gz`, gzPath);

  const { createReadStream } = await import('node:fs');
  await pipeline(createReadStream(gzPath), createGunzip(), createWriteStream(binPath));
  await chmod(binPath, 0o755);
  await rm(gzPath, { force: true });

  await downloadFile(`${FFMPEG_STATIC_BASE}/darwin-${arch}.LICENSE`, licensePath);
  const info = await stat(binPath);
  console.log(`Bundled darwin-${arch} ffmpeg (${Math.round(info.size / 1e6)} MB)`);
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

  const zipPath = path.join(os.tmpdir(), 'ffmpeg-win64-lgpl.zip');
  const extractDir = path.join(os.tmpdir(), `ffmpeg-win64-extract-${Date.now()}`);
  await mkdir(extractDir, { recursive: true });
  await downloadFile(BTBN_WIN64_LGPL_URL, zipPath);

  if (process.platform === 'win32') {
    await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-Command',
      `Expand-Archive -Force -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}'`,
    ]);
  } else {
    await execFileAsync('unzip', ['-q', '-o', zipPath, '-d', extractDir]);
  }

  const { readdir, copyFile } = await import('node:fs/promises');
  const entries = await readdir(extractDir);
  const rootFolder = entries.find((e) => e.toLowerCase().startsWith('ffmpeg'));
  if (!rootFolder) {
    throw new Error(`Unexpected archive layout in ${zipPath}: ${entries.join(', ')}`);
  }

  await copyFile(path.join(extractDir, rootFolder, 'bin', 'ffmpeg.exe'), binPath);
  const srcLicense = path.join(extractDir, rootFolder, 'LICENSE.txt');
  if (existsSync(srcLicense)) {
    await copyFile(srcLicense, licensePath);
  } else {
    await writeFile(licensePath, 'FFmpeg LGPL build from https://github.com/BtbN/FFmpeg-Builds\n');
  }

  await rm(zipPath, { force: true });
  await rm(extractDir, { recursive: true, force: true });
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
