import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PNG } from 'pngjs';

const DEFAULT_TIMEOUT_MS = 7500;
let cachedBobBinaryPath: string | null = null;

function resolveRepoRoot(): string {
  return process.cwd();
}

export function resolveBobBinary(): string {
  if (cachedBobBinaryPath && fs.existsSync(cachedBobBinaryPath)) {
    return cachedBobBinaryPath;
  }

  const envBob = String(process.env.BOB || '').trim();
  if (envBob && fs.existsSync(envBob)) {
    cachedBobBinaryPath = envBob;
    return envBob;
  }

  const candidates = [
    path.join(resolveRepoRoot(), 'dist', 'bob-linux-x86_64'),
    path.join('/var/task', 'dist', 'bob-linux-x86_64'),
  ];

  const sourceBin = candidates.find((p) => fs.existsSync(p));
  if (!sourceBin) {
    throw new Error(
      `Bob binary not found. Checked: ${candidates.join(', ')}`
    );
  }

  if (process.platform === 'linux') {
    const tmpBin = path.join(os.tmpdir(), 'bob-linux-x86_64');
    try {
      const srcStat = fs.statSync(sourceBin);
      let needCopy = true;
      if (fs.existsSync(tmpBin)) {
        const dstStat = fs.statSync(tmpBin);
        if (dstStat.size === srcStat.size) needCopy = false;
      }
      if (needCopy) {
        fs.copyFileSync(sourceBin, tmpBin);
      }
      fs.chmodSync(tmpBin, 0o755);
      cachedBobBinaryPath = tmpBin;
      return tmpBin;
    } catch {
      try {
        fs.chmodSync(sourceBin, 0o755);
      } catch {
        // ignore read-only fs
      }
    }
  }

  cachedBobBinaryPath = sourceBin;
  return sourceBin;
}

export interface ExecBobResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  elapsedMs: number;
}

function execBob(
  args: string[],
  opts: { cwd: string; stdin?: string; timeoutMs?: number }
): Promise<ExecBobResult> {
  const bin = resolveBobBinary();
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, 500), 8500);
  const started = Date.now();

  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code: typeof code === 'number' ? code : 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        elapsedMs: Date.now() - started,
      });
    });

    if (opts.stdin !== undefined) {
      child.stdin.write(opts.stdin, 'utf8');
    }
    child.stdin.end();
  });
}

function makeTempWorkDir(): string {
  const dir = path.join(os.tmpdir(), `bob-${crypto.randomBytes(6).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanupTempWorkDir(dir: string) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup failure
  }
}

function writeAssetsToDir(dir: string, assets?: Record<string, string>) {
  if (!assets || typeof assets !== 'object') return;
  for (const [rawName, b64] of Object.entries(assets)) {
    if (typeof b64 !== 'string' || !b64) continue;
    const safeName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!/\.(png|jpg|jpeg|obj)$/i.test(safeName)) continue;
    const buf = Buffer.from(b64, 'base64');
    if (buf.length > 6 * 1024 * 1024) continue;
    fs.writeFileSync(path.join(dir, safeName), buf);
  }
}

export async function runBobSpec(topic?: string): Promise<{ ok: boolean; text: string; elapsedMs: number }> {
  const workDir = makeTempWorkDir();
  try {
    const words = String(topic || '')
      .trim()
      .split(/\s+/)
      .filter((w) => /^[a-zA-Z0-9_-]+$/.test(w))
      .slice(0, 6);

    const res = await execBob(['spec', ...words], { cwd: workDir, timeoutMs: 5000 });
    const text = [res.stderr.trim(), res.stdout.trim()].filter(Boolean).join('\n');
    return { ok: res.code === 0 && !res.timedOut, text: text || '(no output)', elapsedMs: res.elapsedMs };
  } finally {
    cleanupTempWorkDir(workDir);
  }
}

export type BobExportFormat = 'glb' | 'stl' | 'obj' | '3mf';

export interface BobEvalResult {
  ok: boolean;
  report: string;
  format: BobExportFormat;
  outputBuffer: Buffer | null;
  outputBytes: number;
  elapsedMs: number;
  timedOut: boolean;
}

export async function runBobEval(
  script: string,
  opts: {
    format?: BobExportFormat;
    scene?: boolean;
    merge?: boolean;
    timeoutMs?: number;
    assets?: Record<string, string>;
  } = {}
): Promise<BobEvalResult> {
  const format: BobExportFormat = opts.format || 'glb';
  const workDir = makeTempWorkDir();
  const outFile = path.join(workDir, `model.${format}`);
  try {
    writeAssetsToDir(workDir, opts.assets);
    const argv = ['eval', '--out', outFile];
    if (opts.scene !== false && format === 'glb') {
      argv.push('--scene');
    }
    if (opts.merge && format === 'glb') {
      argv.push('--merge');
    }
    argv.push('-');

    const res = await execBob(argv, {
      cwd: workDir,
      stdin: script,
      timeoutMs: opts.timeoutMs ?? 7500,
    });

    const filteredLines = res.stdout
      .split(/\r?\n/)
      .filter((l) => !l.startsWith('OK [') && !l.startsWith('wrote '));
    const report = [res.stderr.trim(), ...filteredLines]
      .filter(Boolean)
      .join('\n')
      .trim();

    let outputBuffer: Buffer | null = null;
    if (res.code === 0 && !res.timedOut && fs.existsSync(outFile)) {
      outputBuffer = fs.readFileSync(outFile);
    }

    return {
      ok: res.code === 0 && !res.timedOut,
      report: res.timedOut
        ? 'Bob evaluation timed out (Vercel Hobby 10s limit). Try lowering segment counts or simplifying CSG.'
        : report || `(exit code ${res.code})`,
      format,
      outputBuffer,
      outputBytes: outputBuffer ? outputBuffer.length : 0,
      elapsedMs: res.elapsedMs,
      timedOut: res.timedOut,
    };
  } finally {
    cleanupTempWorkDir(workDir);
  }
}

export interface BobRenderResult {
  ok: boolean;
  report: string;
  pngBuffer: Buffer | null;
  pngBytes: number;
  elapsedMs: number;
  timedOut: boolean;
}

export async function runBobRender(
  script: string,
  opts: {
    size?: string;
    spp?: number;
    fast?: boolean;
    preview?: boolean;
    timeoutMs?: number;
    assets?: Record<string, string>;
  } = {}
): Promise<BobRenderResult> {
  const workDir = makeTempWorkDir();
  const outFile = path.join(workDir, 'render.png');
  try {
    writeAssetsToDir(workDir, opts.assets);
    const argv = ['eval', '--json', '--render', outFile];
    const size = String(opts.size || '512x384').trim();
    if (/^\d{2,4}x\d{2,4}$/.test(size)) {
      const [w, h] = size.split('x').map(Number);
      // Cap resolution for Vercel Hobby 10s limit
      const cw = Math.min(Math.max(w, 128), 1024);
      const ch = Math.min(Math.max(h, 128), 1024);
      argv.push('--size', `${cw}x${ch}`);
    }

    const useFast = opts.fast ?? !opts.preview;
    if (useFast) {
      argv.push('--fast');
    } else if (opts.preview) {
      argv.push('--preview');
    }

    if (typeof opts.spp === 'number' && Number.isFinite(opts.spp) && !useFast) {
      const clampedSpp = Math.min(Math.max(Math.round(opts.spp), 1), 32);
      argv.push('--spp', String(clampedSpp));
    }

    argv.push('-');

    const res = await execBob(argv, {
      cwd: workDir,
      stdin: script,
      timeoutMs: opts.timeoutMs ?? 8000,
    });

    let reportLines: string[] = [];
    let parsedOk = res.code === 0;
    try {
      const parsed = JSON.parse(res.stdout);
      if (parsed && typeof parsed === 'object') {
        if (parsed.ok === false) parsedOk = false;
        if (Array.isArray(parsed.errors) && parsed.errors.length) {
          reportLines.push(...parsed.errors.map(String));
        }
        if (Array.isArray(parsed.warnings) && parsed.warnings.length) {
          reportLines.push(...parsed.warnings.map((w: any) => `warning: ${w}`));
        }
        if (Array.isArray(parsed.parts)) {
          for (const p of parsed.parts) {
            const wt = p.watertight ? 'ok' : 'LEAK';
            reportLines.push(`- ${p.name || 'part'}: F=${p.faces ?? '?'} WT=${wt} vol=${p.volume ?? '?'}`);
          }
        }
      }
    } catch {
      if (res.stdout.trim()) reportLines.push(res.stdout.trim());
    }

    if (res.stderr.trim()) {
      reportLines.unshift(res.stderr.trim());
    }

    let pngBuffer: Buffer | null = null;
    if (parsedOk && !res.timedOut && fs.existsSync(outFile)) {
      pngBuffer = fs.readFileSync(outFile);
    }

    return {
      ok: parsedOk && !res.timedOut && pngBuffer !== null,
      report: res.timedOut
        ? 'Bob render timed out (Vercel Hobby 10s limit). Use fast=true or smaller size/spp.'
        : reportLines.join('\n').trim() || `(exit code ${res.code})`,
      pngBuffer,
      pngBytes: pngBuffer ? pngBuffer.length : 0,
      elapsedMs: res.elapsedMs,
      timedOut: res.timedOut,
    };
  } finally {
    cleanupTempWorkDir(workDir);
  }
}

function resolveExamplesDir(): string | null {
  const candidates = [
    path.join(resolveRepoRoot(), 'examples'),
    path.join('/var/task', 'examples'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

export function listBobExamples(): string[] {
  const dir = resolveExamplesDir();
  if (!dir) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.pipe'))
    .map((f) => f.replace(/\.pipe$/, ''))
    .sort();
}

export function readBobExample(name: string): { name: string; script: string } | null {
  const dir = resolveExamplesDir();
  if (!dir) return null;
  const clean = name.replace(/\.pipe$/, '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!clean) return null;
  const full = path.join(dir, `${clean}.pipe`);
  if (!fs.existsSync(full)) return null;
  return { name: clean, script: fs.readFileSync(full, 'utf8') };
}

export function compressScriptToHash(script: string): string {
  const deflated = zlib.deflateRawSync(Buffer.from(script, 'utf8'), { level: 9 });
  return deflated.toString('base64url');
}

export function buildViewerUrl(appOrigin: string, script: string, title?: string): string {
  const base = appOrigin.replace(/\/+$/, '');
  const hash = compressScriptToHash(script);
  const titleParam = title ? `?title=${encodeURIComponent(title)}` : '';
  return `${base}/${titleParam}#s=${hash}`;
}

export interface BobQaSheetResult {
  ok: boolean;
  report: string;
  pngBuffer: Buffer | null;
  pngBytes: number;
  elapsedMs: number;
  angles: string[];
  width: number;
  height: number;
}

function stripCameraAndRender(script: string): string {
  return script
    .split(/\r?\n/)
    .filter((line) => !/^\s*(camera|render)\s*\(/.test(line))
    .join('\n');
}

function makeSilhouettePng(src: PNG, bgTol = 20): PNG {
  const out = new PNG({ width: src.width, height: src.height });
  // Prefer exact alpha channel when rendered with transparent=true
  let hasTransparency = false;
  for (let i = 3; i < src.data.length; i += 16) {
    if (src.data[i] < 250) {
      hasTransparency = true;
      break;
    }
  }
  const bgR = src.data[0];
  const bgG = src.data[1];
  const bgB = src.data[2];
  for (let i = 0; i < src.data.length; i += 4) {
    let fg = false;
    if (hasTransparency) {
      fg = src.data[i + 3] > 128;
    } else {
      const dr = src.data[i] - bgR;
      const dg = src.data[i + 1] - bgG;
      const db = src.data[i + 2] - bgB;
      fg = Math.sqrt(dr * dr + dg * dg + db * db) > bgTol;
    }
    const val = fg ? 255 : 0;
    out.data[i] = val;
    out.data[i + 1] = val;
    out.data[i + 2] = val;
    out.data[i + 3] = 255;
  }
  return out;
}

function blitPng(dst: PNG, src: PNG, dx: number, dy: number) {
  for (let y = 0; y < src.height; y++) {
    const ty = dy + y;
    if (ty < 0 || ty >= dst.height) continue;
    for (let x = 0; x < src.width; x++) {
      const tx = dx + x;
      if (tx < 0 || tx >= dst.width) continue;
      const si = (y * src.width + x) * 4;
      const di = (ty * dst.width + tx) * 4;
      const a = src.data[si + 3] / 255;
      dst.data[di] = Math.round(src.data[si] * a + dst.data[di] * (1 - a));
      dst.data[di + 1] = Math.round(src.data[si + 1] * a + dst.data[di + 1] * (1 - a));
      dst.data[di + 2] = Math.round(src.data[si + 2] * a + dst.data[di + 2] * (1 - a));
      dst.data[di + 3] = 255;
    }
  }
}

/**
 * Renders 4 fixed orthographic-style turnaround angles (Front 0°, 3/4 45°, Side 90°, Back 180°)
 * in parallel using Bob --fast and stitches them into ONE compact QA contact sheet PNG
 * (optionally side-by-side with B&W silhouette masks for character/proportion verification).
 */
export async function runBobQaSheet(
  script: string,
  opts: {
    distance?: number;
    targetZ?: number;
    camZ?: number;
    tileSize?: number;
    includeSilhouette?: boolean;
  } = {}
): Promise<BobQaSheetResult> {
  const started = Date.now();
  const tile = Math.min(Math.max(Math.round(opts.tileSize ?? 256), 128), 384);
  const dist = Math.min(Math.max(opts.distance ?? 2.8, 0.3), 80);
  const tz = opts.targetZ ?? 0.85;
  const cz = opts.camZ ?? tz + dist * 0.18;
  const includeSil = opts.includeSilhouette !== false;

  const baseScript = stripCameraAndRender(script);
  // 0° = Front (-Y), 45° = 3/4 (+X,-Y), 90° = Side (+X), 180° = Back (+Y)
  const views = [
    { label: 'Front (0°)', deg: 0 },
    { label: '3/4 (45°)', deg: 45 },
    { label: 'Side (90°)', deg: 90 },
    { label: 'Back (180°)', deg: 180 },
  ];

  const renders = await Promise.all(
    views.map((v) => {
      const rad = (v.deg * Math.PI) / 180;
      const ax = +(Math.sin(rad) * dist).toFixed(4);
      const ay = +(-Math.cos(rad) * dist).toFixed(4);
      const az = +cz.toFixed(4);
      const viewScript = `${baseScript}\ncamera((${ax}, ${ay}, ${az}), (0, 0, ${tz}), fov=38)\nrender(ground=false, transparent=true)\n`;
      return runBobRender(viewScript, {
        size: `${tile}x${tile}`,
        fast: true,
        timeoutMs: 6500,
      });
    })
  );

  const failed = renders.find((r) => !r.ok || !r.pngBuffer);
  if (failed) {
    return {
      ok: false,
      report: failed.report || 'QA turnaround render failed',
      pngBuffer: null,
      pngBytes: 0,
      elapsedMs: Date.now() - started,
      angles: views.map((v) => v.label),
      width: 0,
      height: 0,
    };
  }

  const decoded = renders.map((r) => PNG.sync.read(r.pngBuffer!));
  const outW = includeSil ? tile * 4 : tile * 2;
  const outH = tile * 2;
  const sheet = new PNG({ width: outW, height: outH });

  // Fill subtle divider background
  for (let i = 0; i < sheet.data.length; i += 4) {
    sheet.data[i] = 28;
    sheet.data[i + 1] = 32;
    sheet.data[i + 2] = 40;
    sheet.data[i + 3] = 255;
  }

  // Left 2x2: Beauty turnaround (Front, 3/4, Side, Back)
  const offsets = [
    [0, 0],
    [tile, 0],
    [0, tile],
    [tile, tile],
  ];
  for (let i = 0; i < 4; i++) {
    blitPng(sheet, decoded[i], offsets[i][0], offsets[i][1]);
    if (includeSil) {
      const sil = makeSilhouettePng(decoded[i]);
      blitPng(sheet, sil, tile * 2 + offsets[i][0], offsets[i][1]);
    }
  }

  const pngBuffer = PNG.sync.write(sheet);
  return {
    ok: true,
    report: renders[0].report,
    pngBuffer,
    pngBytes: pngBuffer.length,
    elapsedMs: Date.now() - started,
    angles: views.map((v) => v.label),
    width: outW,
    height: outH,
  };
}
