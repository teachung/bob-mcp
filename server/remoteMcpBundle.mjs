// server/remoteMcpServer.ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

// server/bobRunner.ts
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { PNG } from "pngjs";
var DEFAULT_TIMEOUT_MS = 7500;
var cachedBobBinaryPath = null;
function resolveRepoRoot() {
  return process.cwd();
}
function resolveBobBinary() {
  if (cachedBobBinaryPath && fs.existsSync(cachedBobBinaryPath)) {
    return cachedBobBinaryPath;
  }
  const envBob = String(process.env.BOB || "").trim();
  if (envBob && fs.existsSync(envBob)) {
    cachedBobBinaryPath = envBob;
    return envBob;
  }
  const candidates = [
    path.join(resolveRepoRoot(), "dist", "bob-linux-x86_64"),
    path.join("/var/task", "dist", "bob-linux-x86_64")
  ];
  const sourceBin = candidates.find((p) => fs.existsSync(p));
  if (!sourceBin) {
    throw new Error(
      `Bob binary not found. Checked: ${candidates.join(", ")}`
    );
  }
  if (process.platform === "linux") {
    const tmpBin = path.join(os.tmpdir(), "bob-linux-x86_64");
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
      fs.chmodSync(tmpBin, 493);
      cachedBobBinaryPath = tmpBin;
      return tmpBin;
    } catch {
      try {
        fs.chmodSync(sourceBin, 493);
      } catch {
      }
    }
  }
  cachedBobBinaryPath = sourceBin;
  return sourceBin;
}
function execBob(args, opts) {
  const bin = resolveBobBinary();
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, 500), 8500);
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
      }
    }, timeoutMs);
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code: typeof code === "number" ? code : 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        elapsedMs: Date.now() - started
      });
    });
    if (opts.stdin !== void 0) {
      child.stdin.write(opts.stdin, "utf8");
    }
    child.stdin.end();
  });
}
function makeTempWorkDir() {
  const dir = path.join(os.tmpdir(), `bob-${crypto.randomBytes(6).toString("hex")}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function cleanupTempWorkDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
  }
}
function writeAssetsToDir(dir, assets) {
  if (!assets || typeof assets !== "object") return;
  for (const [rawName, b64] of Object.entries(assets)) {
    if (typeof b64 !== "string" || !b64) continue;
    const safeName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, "_");
    if (!/\.(png|jpg|jpeg|obj)$/i.test(safeName)) continue;
    const buf = Buffer.from(b64, "base64");
    if (buf.length > 6 * 1024 * 1024) continue;
    fs.writeFileSync(path.join(dir, safeName), buf);
  }
}
async function runBobSpec(topic) {
  const workDir = makeTempWorkDir();
  try {
    const words = String(topic || "").trim().split(/\s+/).filter((w) => /^[a-zA-Z0-9_-]+$/.test(w)).slice(0, 6);
    const res = await execBob(["spec", ...words], { cwd: workDir, timeoutMs: 5e3 });
    const text = [res.stderr.trim(), res.stdout.trim()].filter(Boolean).join("\n");
    return { ok: res.code === 0 && !res.timedOut, text: text || "(no output)", elapsedMs: res.elapsedMs };
  } finally {
    cleanupTempWorkDir(workDir);
  }
}
async function runBobEval(script, opts = {}) {
  const format = opts.format || "glb";
  const workDir = makeTempWorkDir();
  const outFile = path.join(workDir, `model.${format}`);
  try {
    writeAssetsToDir(workDir, opts.assets);
    const argv = ["eval", "--out", outFile];
    if (opts.scene !== false && format === "glb") {
      argv.push("--scene");
    }
    if (opts.merge && format === "glb") {
      argv.push("--merge");
    }
    argv.push("-");
    const res = await execBob(argv, {
      cwd: workDir,
      stdin: script,
      timeoutMs: opts.timeoutMs ?? 7500
    });
    const filteredLines = res.stdout.split(/\r?\n/).filter((l) => !l.startsWith("OK [") && !l.startsWith("wrote "));
    const report = [res.stderr.trim(), ...filteredLines].filter(Boolean).join("\n").trim();
    let outputBuffer = null;
    if (res.code === 0 && !res.timedOut && fs.existsSync(outFile)) {
      outputBuffer = fs.readFileSync(outFile);
    }
    return {
      ok: res.code === 0 && !res.timedOut,
      report: res.timedOut ? "Bob evaluation timed out (Vercel Hobby 10s limit). Try lowering segment counts or simplifying CSG." : report || `(exit code ${res.code})`,
      format,
      outputBuffer,
      outputBytes: outputBuffer ? outputBuffer.length : 0,
      elapsedMs: res.elapsedMs,
      timedOut: res.timedOut
    };
  } finally {
    cleanupTempWorkDir(workDir);
  }
}
async function runBobRender(script, opts = {}) {
  const workDir = makeTempWorkDir();
  const outFile = path.join(workDir, "render.png");
  try {
    writeAssetsToDir(workDir, opts.assets);
    const argv = ["eval", "--json", "--render", outFile];
    const size = String(opts.size || "512x384").trim();
    if (/^\d{2,4}x\d{2,4}$/.test(size)) {
      const [w, h] = size.split("x").map(Number);
      const cw = Math.min(Math.max(w, 128), 1024);
      const ch = Math.min(Math.max(h, 128), 1024);
      argv.push("--size", `${cw}x${ch}`);
    }
    const useFast = opts.fast ?? !opts.preview;
    if (useFast) {
      argv.push("--fast");
    } else if (opts.preview) {
      argv.push("--preview");
    }
    if (typeof opts.spp === "number" && Number.isFinite(opts.spp) && !useFast) {
      const clampedSpp = Math.min(Math.max(Math.round(opts.spp), 1), 32);
      argv.push("--spp", String(clampedSpp));
    }
    argv.push("-");
    const res = await execBob(argv, {
      cwd: workDir,
      stdin: script,
      timeoutMs: opts.timeoutMs ?? 8e3
    });
    let reportLines = [];
    let parsedOk = res.code === 0;
    try {
      const parsed = JSON.parse(res.stdout);
      if (parsed && typeof parsed === "object") {
        if (parsed.ok === false) parsedOk = false;
        if (Array.isArray(parsed.errors) && parsed.errors.length) {
          reportLines.push(...parsed.errors.map(String));
        }
        if (Array.isArray(parsed.warnings) && parsed.warnings.length) {
          reportLines.push(...parsed.warnings.map((w) => `warning: ${w}`));
        }
        if (Array.isArray(parsed.parts)) {
          for (const p of parsed.parts) {
            const wt = p.watertight ? "ok" : "LEAK";
            reportLines.push(`- ${p.name || "part"}: F=${p.faces ?? "?"} WT=${wt} vol=${p.volume ?? "?"}`);
          }
        }
      }
    } catch {
      if (res.stdout.trim()) reportLines.push(res.stdout.trim());
    }
    if (res.stderr.trim()) {
      reportLines.unshift(res.stderr.trim());
    }
    let pngBuffer = null;
    if (parsedOk && !res.timedOut && fs.existsSync(outFile)) {
      pngBuffer = fs.readFileSync(outFile);
    }
    return {
      ok: parsedOk && !res.timedOut && pngBuffer !== null,
      report: res.timedOut ? "Bob render timed out (Vercel Hobby 10s limit). Use fast=true or smaller size/spp." : reportLines.join("\n").trim() || `(exit code ${res.code})`,
      pngBuffer,
      pngBytes: pngBuffer ? pngBuffer.length : 0,
      elapsedMs: res.elapsedMs,
      timedOut: res.timedOut
    };
  } finally {
    cleanupTempWorkDir(workDir);
  }
}
function resolveExamplesDir() {
  const candidates = [
    path.join(resolveRepoRoot(), "examples"),
    path.join("/var/task", "examples")
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}
function listBobExamples() {
  const dir = resolveExamplesDir();
  if (!dir) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".pipe")).map((f) => f.replace(/\.pipe$/, "")).sort();
}
function readBobExample(name) {
  const dir = resolveExamplesDir();
  if (!dir) return null;
  const clean = name.replace(/\.pipe$/, "").replace(/[^a-zA-Z0-9_-]/g, "");
  if (!clean) return null;
  const full = path.join(dir, `${clean}.pipe`);
  if (!fs.existsSync(full)) return null;
  return { name: clean, script: fs.readFileSync(full, "utf8") };
}
function compressScriptToHash(script) {
  const deflated = zlib.deflateRawSync(Buffer.from(script, "utf8"), { level: 9 });
  return deflated.toString("base64url");
}
function buildViewerUrl(appOrigin, script, title) {
  const base = appOrigin.replace(/\/+$/, "");
  const hash = compressScriptToHash(script);
  const titleParam = title ? `?title=${encodeURIComponent(title)}` : "";
  return `${base}/${titleParam}#s=${hash}`;
}
function stripCameraAndRender(script) {
  return script.split(/\r?\n/).filter((line) => !/^\s*(camera|render)\s*\(/.test(line)).join("\n");
}
function makeSilhouettePng(src, bgTol = 20) {
  const out = new PNG({ width: src.width, height: src.height });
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
function blitPng(dst, src, dx, dy) {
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
async function runBobQaSheet(script, opts = {}) {
  const started = Date.now();
  const tile = Math.min(Math.max(Math.round(opts.tileSize ?? 256), 128), 384);
  const dist = Math.min(Math.max(opts.distance ?? 2.8, 0.3), 80);
  const tz = opts.targetZ ?? 0.85;
  const cz = opts.camZ ?? tz + dist * 0.18;
  const includeSil = opts.includeSilhouette !== false;
  const baseScript = stripCameraAndRender(script);
  const views = [
    { label: "Front (0\xB0)", deg: 0 },
    { label: "3/4 (45\xB0)", deg: 45 },
    { label: "Side (90\xB0)", deg: 90 },
    { label: "Back (180\xB0)", deg: 180 }
  ];
  const renders = await Promise.all(
    views.map((v) => {
      const rad = v.deg * Math.PI / 180;
      const ax = +(Math.sin(rad) * dist).toFixed(4);
      const ay = +(-Math.cos(rad) * dist).toFixed(4);
      const az = +cz.toFixed(4);
      const viewScript = `${baseScript}
camera((${ax}, ${ay}, ${az}), (0, 0, ${tz}), fov=38)
render(ground=false, transparent=true)
`;
      return runBobRender(viewScript, {
        size: `${tile}x${tile}`,
        fast: true,
        timeoutMs: 6500
      });
    })
  );
  const failed = renders.find((r) => !r.ok || !r.pngBuffer);
  if (failed) {
    return {
      ok: false,
      report: failed.report || "QA turnaround render failed",
      pngBuffer: null,
      pngBytes: 0,
      elapsedMs: Date.now() - started,
      angles: views.map((v) => v.label),
      width: 0,
      height: 0
    };
  }
  const decoded = renders.map((r) => PNG.sync.read(r.pngBuffer));
  const outW = includeSil ? tile * 4 : tile * 2;
  const outH = tile * 2;
  const sheet = new PNG({ width: outW, height: outH });
  for (let i = 0; i < sheet.data.length; i += 4) {
    sheet.data[i] = 28;
    sheet.data[i + 1] = 32;
    sheet.data[i + 2] = 40;
    sheet.data[i + 3] = 255;
  }
  const offsets = [
    [0, 0],
    [tile, 0],
    [0, tile],
    [tile, tile]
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
    height: outH
  };
}

// server/pbrApi.ts
async function generateWithGemini(engineeredPrompt, rawPrompt, apiKey, timeoutMs, started) {
  const models = [
    "gemini-2.5-flash-image-preview",
    "gemini-2.0-flash-exp-image-generation"
  ];
  let lastError = "Gemini image generation failed";
  for (const model of models) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: engineeredPrompt }] }],
          generationConfig: {
            responseModalities: ["IMAGE", "TEXT"]
          }
        }),
        signal: ctrl.signal
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => "");
        lastError = `Gemini (${model}) HTTP ${resp.status}: ${errText.slice(0, 200)}`;
        continue;
      }
      const data = await resp.json();
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const imgPart = parts.find((p) => p?.inlineData?.data || p?.inline_data?.data);
      const inline = imgPart?.inlineData || imgPart?.inline_data;
      if (inline?.data) {
        return {
          ok: true,
          provider: "gemini",
          prompt: rawPrompt,
          albedoBase64: inline.data,
          contentType: inline.mimeType || inline.mime_type || "image/png",
          elapsedMs: Date.now() - started
        };
      }
      lastError = `Gemini (${model}) returned no image data`;
    } catch (err) {
      lastError = err?.name === "AbortError" ? "Gemini \u751F\u5716\u8D85\u6642\uFF08\u8D85\u904E Vercel 10 \u79D2\u9650\u5236\uFF09\uFF0C\u8ACB\u518D\u8A66\u4E00\u6B21\u3002" : err?.message || String(err);
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    ok: false,
    provider: "gemini",
    prompt: rawPrompt,
    elapsedMs: Date.now() - started,
    error: lastError
  };
}
async function generateAiPbrAlbedo(opts) {
  const started = Date.now();
  const rawPrompt = String(opts.prompt || "").trim();
  if (!rawPrompt) {
    return { ok: false, prompt: "", elapsedMs: 0, error: "Missing texture prompt" };
  }
  const geminiKey = String(opts.geminiKey || process.env.GEMINI_API_KEY || "").trim();
  const falKey = String(opts.falKey || process.env.FAL_KEY || "").trim();
  if (!geminiKey && !falKey) {
    return {
      ok: false,
      prompt: rawPrompt,
      elapsedMs: Date.now() - started,
      error: "\u5C1A\u672A\u8A2D\u5B9A GEMINI_API_KEY\uFF08\u6216 FAL_KEY\uFF09\u3002\u8ACB\u5230 https://aistudio.google.com/apikey \u514D\u8CBB\u5EFA\u7ACB API Key\uFF0C\u52A0\u5165 Vercel \u74B0\u5883\u8B8A\u6578 GEMINI_API_KEY\uFF0C\u6216\u5728\u4E0B\u65B9\u6B04\u4F4D\u66AB\u6642\u8CBC\u4E0A\u5373\u53EF\u4F7F\u7528\u3002"
    };
  }
  const engineeredPrompt = [
    `Generate a seamless tileable square PBR albedo texture map of ${rawPrompt}`,
    "strictly top-down orthographic 90-degree flat view, even diffuse studio lighting, zero cast shadows, zero perspective distortion, architectural material surface, no borders or frames"
  ].join(", ");
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 7600, 2e3), 8200);
  if (geminiKey) {
    return await generateWithGemini(engineeredPrompt, rawPrompt, geminiKey, timeoutMs, started);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch("https://fal.run/fal-ai/flux/schnell", {
      method: "POST",
      headers: {
        Authorization: `Key ${falKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        prompt: engineeredPrompt,
        image_size: opts.imageSize || "square",
        num_inference_steps: 4,
        num_images: 1,
        enable_safety_checker: false,
        output_format: "png"
      }),
      signal: ctrl.signal
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      return {
        ok: false,
        provider: "fal",
        prompt: rawPrompt,
        elapsedMs: Date.now() - started,
        error: `fal.ai API error (${resp.status}): ${errText.slice(0, 220)}`
      };
    }
    const data = await resp.json();
    const imgUrl = data?.images?.[0]?.url;
    if (!imgUrl) {
      return {
        ok: false,
        provider: "fal",
        prompt: rawPrompt,
        elapsedMs: Date.now() - started,
        error: "fal.ai returned no image URL"
      };
    }
    const imgResp = await fetch(imgUrl, { signal: ctrl.signal });
    if (!imgResp.ok) {
      return {
        ok: true,
        provider: "fal",
        prompt: rawPrompt,
        albedoUrl: imgUrl,
        elapsedMs: Date.now() - started
      };
    }
    const arrayBuf = await imgResp.arrayBuffer();
    const b64 = Buffer.from(arrayBuf).toString("base64");
    return {
      ok: true,
      provider: "fal",
      prompt: rawPrompt,
      albedoUrl: imgUrl,
      albedoBase64: b64,
      contentType: imgResp.headers.get("content-type") || "image/png",
      elapsedMs: Date.now() - started
    };
  } catch (err) {
    const isAbort = err?.name === "AbortError";
    return {
      ok: false,
      provider: "fal",
      prompt: rawPrompt,
      elapsedMs: Date.now() - started,
      error: isAbort ? "fal.ai \u751F\u6210\u8D85\u6642\uFF08\u8D85\u904E 7.6 \u79D2\u9650\u5236\uFF09\uFF0C\u8ACB\u518D\u8A66\u4E00\u6B21\u3002" : err?.message || String(err)
    };
  } finally {
    clearTimeout(timer);
  }
}

// server/cadToBob.ts
import { DwgReader, DxfReader, Line, LwPolyline, Polyline2D, Polyline3D, Circle, Arc, Ellipse, Spline, Insert } from "@node-projects/acad-ts";
var IDENTITY_TRANSFORM = { tx: 0, ty: 0, sx: 1, sy: 1, rotRad: 0 };
function applyTransform(x, y, tf) {
  const sx = x * tf.sx;
  const sy = y * tf.sy;
  const c = Math.cos(tf.rotRad);
  const s = Math.sin(tf.rotRad);
  return [sx * c - sy * s + tf.tx, sx * s + sy * c + tf.ty];
}
function combineTransform(parent, child) {
  const [tx, ty] = applyTransform(child.tx, child.ty, parent);
  return {
    tx,
    ty,
    sx: parent.sx * child.sx,
    sy: parent.sy * child.sy,
    rotRad: parent.rotRad + child.rotRad
  };
}
function addBulgeArc(out, x1, y1, x2, y2, bulge, layer, tf) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const chord = Math.hypot(dx, dy);
  if (chord < 1e-6 || Math.abs(bulge) < 1e-4) {
    const [ax, ay] = applyTransform(x1, y1, tf);
    const [bx, by] = applyTransform(x2, y2, tf);
    out.push({ x1: ax, y1: ay, x2: bx, y2: by, layer });
    return;
  }
  const theta = 4 * Math.atan(bulge);
  const sinHalf = Math.sin(theta / 2);
  if (Math.abs(sinHalf) < 1e-6) {
    const [ax, ay] = applyTransform(x1, y1, tf);
    const [bx, by] = applyTransform(x2, y2, tf);
    out.push({ x1: ax, y1: ay, x2: bx, y2: by, layer });
    return;
  }
  const radius = Math.abs(chord / (2 * sinHalf));
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  const nx = -dy / chord;
  const ny = dx / chord;
  const sagittaDist = radius * Math.cos(theta / 2) * (bulge > 0 ? 1 : -1);
  const cx = mx + nx * sagittaDist;
  const cy = my + ny * sagittaDist;
  const startAngle = Math.atan2(y1 - cy, x1 - cx);
  const steps = Math.max(4, Math.min(20, Math.ceil(Math.abs(theta) / (Math.PI * 2) * 24)));
  let px = x1;
  let py = y1;
  for (let i = 1; i <= steps; i++) {
    const ang = startAngle + theta * i / steps;
    const nxPt = i === steps ? x2 : cx + radius * Math.cos(ang);
    const nyPt = i === steps ? y2 : cy + radius * Math.sin(ang);
    const [ax, ay] = applyTransform(px, py, tf);
    const [bx, by] = applyTransform(nxPt, nyPt, tf);
    out.push({ x1: ax, y1: ay, x2: bx, y2: by, layer });
    px = nxPt;
    py = nyPt;
  }
}
function extractEntities(entities, out, tf, parentLayer, depth, counter) {
  if (depth > 5) return;
  for (const ent of entities) {
    if (!ent) continue;
    if (ent.isInvisible) continue;
    counter.count++;
    const rawLayer = ent.layer?.name || "0";
    const layer = rawLayer === "0" && parentLayer ? parentLayer : rawLayer;
    if (ent instanceof Line) {
      const s = ent.startPoint;
      const e = ent.endPoint;
      if (s && e) {
        const [x1, y1] = applyTransform(s.x, s.y, tf);
        const [x2, y2] = applyTransform(e.x, e.y, tf);
        out.push({ x1, y1, x2, y2, layer });
      }
    } else if (ent instanceof LwPolyline) {
      const verts = ent.vertices || [];
      if (verts.length >= 2) {
        for (let i = 0; i < verts.length - 1; i++) {
          const v1 = verts[i];
          const v2 = verts[i + 1];
          addBulgeArc(out, v1.location.x, v1.location.y, v2.location.x, v2.location.y, v1.bulge || 0, layer, tf);
        }
        if (ent.isClosed && verts.length > 2) {
          const v1 = verts[verts.length - 1];
          const v2 = verts[0];
          addBulgeArc(out, v1.location.x, v1.location.y, v2.location.x, v2.location.y, v1.bulge || 0, layer, tf);
        }
      }
    } else if (ent instanceof Polyline2D || ent instanceof Polyline3D) {
      const verts = Array.from(ent.vertices || []);
      if (verts.length >= 2) {
        for (let i = 0; i < verts.length - 1; i++) {
          const p1 = verts[i]?.location;
          const p2 = verts[i + 1]?.location;
          if (p1 && p2) {
            addBulgeArc(out, p1.x, p1.y, p2.x, p2.y, verts[i]?.bulge || 0, layer, tf);
          }
        }
        if (ent.isClosed && verts.length > 2) {
          const p1 = verts[verts.length - 1]?.location;
          const p2 = verts[0]?.location;
          if (p1 && p2) {
            addBulgeArc(out, p1.x, p1.y, p2.x, p2.y, verts[verts.length - 1]?.bulge || 0, layer, tf);
          }
        }
      }
    } else if (ent instanceof Arc) {
      const c = ent.center;
      const r = ent.radius;
      if (c && r > 1e-6) {
        let sweep = ent.endAngle - ent.startAngle;
        if (sweep <= 0) sweep += Math.PI * 2;
        const steps = Math.max(6, Math.min(24, Math.ceil(sweep / (Math.PI * 2) * 24)));
        for (let i = 0; i < steps; i++) {
          const a1 = ent.startAngle + sweep * i / steps;
          const a2 = ent.startAngle + sweep * (i + 1) / steps;
          const [x1, y1] = applyTransform(c.x + r * Math.cos(a1), c.y + r * Math.sin(a1), tf);
          const [x2, y2] = applyTransform(c.x + r * Math.cos(a2), c.y + r * Math.sin(a2), tf);
          out.push({ x1, y1, x2, y2, layer });
        }
      }
    } else if (ent instanceof Circle) {
      const c = ent.center;
      const r = ent.radius;
      if (c && r > 1e-6) {
        const steps = 20;
        for (let i = 0; i < steps; i++) {
          const a1 = Math.PI * 2 * i / steps;
          const a2 = Math.PI * 2 * (i + 1) / steps;
          const [x1, y1] = applyTransform(c.x + r * Math.cos(a1), c.y + r * Math.sin(a1), tf);
          const [x2, y2] = applyTransform(c.x + r * Math.cos(a2), c.y + r * Math.sin(a2), tf);
          out.push({ x1, y1, x2, y2, layer });
        }
      }
    } else if (ent instanceof Ellipse) {
      const pts = ent.polygonalVertexes(24) || [];
      for (let i = 0; i < pts.length - 1; i++) {
        const p1 = pts[i];
        const p2 = pts[i + 1];
        if (p1 && p2) {
          const [x1, y1] = applyTransform(p1.x, p1.y, tf);
          const [x2, y2] = applyTransform(p2.x, p2.y, tf);
          out.push({ x1, y1, x2, y2, layer });
        }
      }
      if (ent.isFullEllipse && pts.length > 2) {
        const p1 = pts[pts.length - 1];
        const p2 = pts[0];
        if (p1 && p2) {
          const [x1, y1] = applyTransform(p1.x, p1.y, tf);
          const [x2, y2] = applyTransform(p2.x, p2.y, tf);
          out.push({ x1, y1, x2, y2, layer });
        }
      }
    } else if (ent instanceof Spline) {
      const pts = (ent.fitPoints && ent.fitPoints.length >= 2 ? ent.fitPoints : ent.controlPoints) || [];
      for (let i = 0; i < pts.length - 1; i++) {
        const p1 = pts[i];
        const p2 = pts[i + 1];
        if (p1 && p2) {
          const [x1, y1] = applyTransform(p1.x, p1.y, tf);
          const [x2, y2] = applyTransform(p2.x, p2.y, tf);
          out.push({ x1, y1, x2, y2, layer });
        }
      }
    } else if (ent instanceof Insert) {
      const blk = ent.block;
      const blkEntities = blk?.entities;
      if (blkEntities) {
        const pt = ent.insertPoint || { x: 0, y: 0 };
        const childTf = {
          tx: pt.x || 0,
          ty: pt.y || 0,
          sx: ent.xScale ?? 1,
          sy: ent.yScale ?? 1,
          rotRad: ent.rotation ?? 0
        };
        const nextTf = combineTransform(tf, childTf);
        extractEntities(blkEntities, out, nextTf, layer, depth + 1, counter);
      }
    }
  }
}
function isWallLayerName(name, explicitWallLayers) {
  if (explicitWallLayers && explicitWallLayers.length > 0) {
    const set = new Set(explicitWallLayers.map((s) => s.toLowerCase()));
    return set.has(name.toLowerCase());
  }
  return /wall|牆|墙|struct|col|柱|parti|隔間|隔墙/i.test(name);
}
var LAYER_PALETTE = [
  [0.92, 0.94, 0.97],
  [0.35, 0.78, 0.98],
  [0.98, 0.78, 0.32],
  [0.42, 0.88, 0.58],
  [0.95, 0.52, 0.52],
  [0.75, 0.62, 0.98],
  [0.62, 0.72, 0.82]
];
function sanitizeIdentifier(name, index) {
  const clean = name.replace(/[^a-zA-Z0-9_]/g, "_").replace(/^_+/, "").replace(/_+$/, "");
  const base = clean && /^[a-zA-Z]/.test(clean) ? clean : `L_${clean || index}`;
  return `cad_${base.slice(0, 28)}_${index}`;
}
function fmt(n) {
  const r = Math.round(n * 1e4) / 1e4;
  return Object.is(r, -0) ? "0" : String(r);
}
function convertCadToBob(opts) {
  const filename = opts.filename || "drawing.dwg";
  const ext = filename.toLowerCase().endsWith(".dxf") ? "dxf" : "dwg";
  let doc;
  try {
    const ab = opts.buffer.buffer.slice(
      opts.buffer.byteOffset,
      opts.buffer.byteOffset + opts.buffer.byteLength
    );
    if (ext === "dxf") {
      doc = DxfReader.readFromStream(new Uint8Array(ab));
    } else {
      doc = DwgReader.readFromStream(ab);
    }
  } catch (err) {
    return {
      ok: false,
      script: "",
      error: `\u89E3\u6790 ${filename} \u5931\u6557\uFF1A${err?.message || String(err)}`,
      stats: {
        filename,
        totalEntities: 0,
        totalSegments: 0,
        emittedSegments: 0,
        scale: 1e-3,
        widthM: 0,
        depthM: 0,
        layers: []
      }
    };
  }
  const rawSegments = [];
  const counter = { count: 0 };
  const modelEntities = doc.entities || doc.modelSpace?.entities || [];
  extractEntities(modelEntities, rawSegments, IDENTITY_TRANSFORM, "", 0, counter);
  const validSegments = rawSegments.filter(
    (s) => Number.isFinite(s.x1) && Number.isFinite(s.y1) && Number.isFinite(s.x2) && Number.isFinite(s.y2) && Math.hypot(s.x2 - s.x1, s.y2 - s.y1) > 1e-4
  );
  if (validSegments.length === 0) {
    return {
      ok: false,
      script: "",
      error: `${filename} \u5167\u627E\u4E0D\u5230\u53EF\u7528\u7684 2D \u5E7E\u4F55\u7DDA\u6BB5\uFF08Line/Polyline/Arc/Circle/Spline\uFF09\u3002`,
      stats: {
        filename,
        totalEntities: counter.count,
        totalSegments: 0,
        emittedSegments: 0,
        scale: 1e-3,
        widthM: 0,
        depthM: 0,
        layers: []
      }
    };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of validSegments) {
    if (s.x1 < minX) minX = s.x1;
    if (s.x2 < minX) minX = s.x2;
    if (s.y1 < minY) minY = s.y1;
    if (s.y2 < minY) minY = s.y2;
    if (s.x1 > maxX) maxX = s.x1;
    if (s.x2 > maxX) maxX = s.x2;
    if (s.y1 > maxY) maxY = s.y1;
    if (s.y2 > maxY) maxY = s.y2;
  }
  const rawSpan = Math.max(maxX - minX, maxY - minY, 1e-3);
  const scale = typeof opts.scale === "number" && opts.scale > 0 ? opts.scale : rawSpan > 120 ? 1e-3 : 1;
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const widthM = (maxX - minX) * scale;
  const depthM = (maxY - minY) * scale;
  const seen = /* @__PURE__ */ new Set();
  const scaled = [];
  const mode = opts.mode || "underlay";
  for (const s of validSegments) {
    const x1 = (s.x1 - cx) * scale;
    const y1 = (s.y1 - cy) * scale;
    const x2 = (s.x2 - cx) * scale;
    const y2 = (s.y2 - cy) * scale;
    const len = Math.hypot(x2 - x1, y2 - y1);
    if (len < 5e-3) continue;
    const k1 = `${Math.round(x1 * 200)},${Math.round(y1 * 200)}-${Math.round(x2 * 200)},${Math.round(y2 * 200)}`;
    const k2 = `${Math.round(x2 * 200)},${Math.round(y2 * 200)}-${Math.round(x1 * 200)},${Math.round(y1 * 200)}`;
    const key = k1 < k2 ? k1 : k2;
    if (seen.has(key)) continue;
    seen.add(key);
    scaled.push({
      x1,
      y1,
      x2,
      y2,
      len,
      layer: s.layer || "0",
      isWall: mode === "extrude-walls" && isWallLayerName(s.layer || "0", opts.wallLayers)
    });
  }
  const maxSegments = Math.min(Math.max(opts.maxSegments ?? 900, 50), 2500);
  scaled.sort((a, b) => {
    if (a.isWall !== b.isWall) return a.isWall ? -1 : 1;
    return b.len - a.len;
  });
  const kept = scaled.slice(0, maxSegments);
  const byLayer = /* @__PURE__ */ new Map();
  for (const s of kept) {
    const arr = byLayer.get(s.layer) || [];
    arr.push(s);
    byLayer.set(s.layer, arr);
  }
  const wallHeight = Math.min(Math.max(opts.wallHeight ?? 2.8, 0.2), 20);
  const wallThickness = Math.min(Math.max(opts.wallThickness ?? 0.12, 0.02), 1);
  const autoLineW = Math.max(0.015, Math.min(0.06, Math.max(widthM, depthM) * 3e-3));
  const lineWidth = opts.lineWidth ?? autoLineW;
  const lineHeight = opts.lineHeight ?? Math.max(0.01, autoLineW * 0.5);
  const lines = [
    `# CAD \u5E95\u5716\u532F\u5165\uFF1A${filename}`,
    `# \u5C3A\u5BF8\uFF1A${widthM.toFixed(2)}m x ${depthM.toFixed(2)}m\uFF08\u6BD4\u4F8B ${scale} m/unit\uFF0C\u5DF2\u7F6E\u4E2D\u65BC\u539F\u9EDE\uFF09`,
    `# \u6A21\u5F0F\uFF1A${mode === "extrude-walls" ? `\u81EA\u52D5\u62C9\u9AD8\u7246\u8EAB (${wallHeight}m)` : "2D \u5E73\u9762\u5E95\u5716\u7DDA\u6846"} | \u986F\u793A\u7DDA\u6BB5\uFF1A${kept.length} / ${scaled.length}`,
    ``,
    `def seg(x1, y1, x2, y2, w, h) = box(sqrt((x2-x1)**2 + (y2-y1)**2), w, h, z0=0, rot=(0, 0, degrees(atan2(y2-y1, x2-x1))), at=((x1+x2)/2, (y1+y2)/2, 0))`,
    ``,
    `# \u53C3\u8003\u5730\u677F\u5E95\u677F`,
    `cad_floor = box(${fmt(Math.max(widthM + 1.5, 2))}, ${fmt(Math.max(depthM + 1.5, 2))}, 0.02, z0=-0.02) | mat("concrete", color=(0.14, 0.15, 0.18), roughness=0.9)`,
    ``
  ];
  const layerStats = [];
  let layerIdx = 0;
  for (const [layerName, segs] of byLayer.entries()) {
    const isWall = segs.some((s) => s.isWall);
    const color = isWall ? [0.92, 0.93, 0.95] : LAYER_PALETTE[layerIdx % LAYER_PALETTE.length];
    const id = sanitizeIdentifier(layerName, layerIdx);
    const w = isWall ? wallThickness : lineWidth;
    const h = isWall ? wallHeight : lineHeight;
    const matPreset = isWall ? "concrete" : "plastic";
    layerStats.push({
      name: layerName,
      segments: segs.length,
      isWall,
      color
    });
    lines.push(`# \u5716\u5C64\uFF1A${layerName} (${segs.length} \u6BB5${isWall ? " - 3D \u7246\u8EAB" : " - 2D \u5E95\u5716"})`);
    lines.push(`${id} = join([`);
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      const comma = i < segs.length - 1 ? "," : "";
      lines.push(`  seg(${fmt(s.x1)}, ${fmt(s.y1)}, ${fmt(s.x2)}, ${fmt(s.y2)}, ${fmt(w)}, ${fmt(h)})${comma}`);
    }
    lines.push(`]) | mat("${matPreset}", color=(${color[0]}, ${color[1]}, ${color[2]}), roughness=0.7)`);
    lines.push(``);
    layerIdx++;
  }
  const maxDim = Math.max(widthM, depthM, 2);
  const camDist = maxDim * 0.95;
  const camZ = mode === "extrude-walls" ? Math.max(maxDim * 0.65, wallHeight * 1.8) : maxDim * 0.9;
  const lookZ = mode === "extrude-walls" ? wallHeight * 0.35 : 0;
  lines.push(`light("area", at=(${fmt(-camDist * 0.6)}, ${fmt(-camDist * 0.8)}, ${fmt(camZ * 1.4)}), look=(0, 0, ${fmt(lookZ)}), size=${fmt(Math.max(2, maxDim * 0.4))}, power=${fmt(Math.round(maxDim * maxDim * 18))})`);
  lines.push(`light("area", at=(${fmt(camDist * 0.7)}, ${fmt(camDist * 0.5)}, ${fmt(camZ)}), look=(0, 0, ${fmt(lookZ)}), size=${fmt(Math.max(2, maxDim * 0.3))}, power=${fmt(Math.round(maxDim * maxDim * 8))}, color=(0.9, 0.95, 1))`);
  lines.push(`camera((${fmt(camDist * 0.55)}, ${fmt(-camDist * 0.85)}, ${fmt(camZ)}), (0, 0, ${fmt(lookZ)}), fov=38)`);
  return {
    ok: true,
    script: lines.join("\n"),
    stats: {
      filename,
      totalEntities: counter.count,
      totalSegments: scaled.length,
      emittedSegments: kept.length,
      scale,
      widthM: Math.round(widthM * 100) / 100,
      depthM: Math.round(depthM * 100) / 100,
      layers: layerStats
    }
  };
}

// server/remoteMcpServer.ts
function createRemoteMcpServer(opts) {
  const { user, appOrigin } = opts;
  const server = new McpServer({
    name: "Bob 3D Remote MCP",
    version: "1.0.0"
  });
  server.tool(
    "bob_spec",
    "Read Bob 3D modeling language reference (~1,200 tokens) or specific topic docs (materials, scene, anim, rig, gear, thread, cli, etc.). Call this first before writing your first Bob script.",
    {
      topic: z.string().optional().describe('Optional topic name(s), e.g. "materials", "scene", "gear", "anim", "rig". Omit for core language overview.')
    },
    async ({ topic }) => {
      const res = await runBobSpec(topic);
      return {
        isError: !res.ok,
        content: [
          {
            type: "text",
            text: res.text
          }
        ]
      };
    }
  );
  server.tool(
    "bob_examples",
    "List built-in Bob .pipe 3D examples or read one example script (e.g. teapot, table_lamp, gear_train, office_chair, interior_table).",
    {
      name: z.string().optional().describe("Example name without .pipe extension. Omit to list all available examples.")
    },
    async ({ name }) => {
      if (!name) {
        const examples = listBobExamples();
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: true, count: examples.length, examples }, null, 2)
            }
          ]
        };
      }
      const ex = readBobExample(name);
      if (!ex) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: `Example "${name}" not found`, available: listBobExamples() }, null, 2)
            }
          ]
        };
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: true,
                name: ex.name,
                viewerUrl: buildViewerUrl(appOrigin, ex.script, ex.name),
                script: ex.script
              },
              null,
              2
            )
          }
        ]
      };
    }
  );
  server.tool(
    "bob_eval",
    "Evaluate a Bob 3D script, verify geometry (watertight, volume, bbox, near-miss warnings), and return a clickable viewerUrl that opens the interactive 3D model in the browser.",
    {
      script: z.string().min(1).describe("Complete Bob .pipe 3D modeling script."),
      title: z.string().optional().describe('Short model title for the viewer page (e.g. "coffee-mug").'),
      format: z.enum(["glb", "stl", "obj", "3mf"]).optional().default("glb").describe("Mesh export format to validate (default: glb)."),
      scene: z.boolean().optional().default(true).describe("Include all named parts and materials in the GLB scene (default: true).")
    },
    async ({ script, title, format, scene }) => {
      const res = await runBobEval(script, { format, scene });
      const viewerUrl = buildViewerUrl(appOrigin, script, title || "bob-model");
      return {
        isError: !res.ok,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: res.ok,
                uid: user.uid,
                title: title || "bob-model",
                format: res.format,
                outputBytes: res.outputBytes,
                elapsedMs: res.elapsedMs,
                viewerUrl,
                report: res.report
              },
              null,
              2
            )
          }
        ]
      };
    }
  );
  server.tool(
    "bob_render",
    "Render a Bob 3D script to a PNG preview image and return both the image (so you can visually inspect your 3D model) and an interactive 3D viewerUrl. Defaults to fast rasterizer (1-2s) to stay well within Vercel 10s limit.",
    {
      script: z.string().min(1).describe("Complete Bob .pipe 3D script (include camera() and light() for best results)."),
      title: z.string().optional().describe("Short model title."),
      size: z.string().optional().default("512x384").describe("Image resolution WxH (max 1024x1024, default 512x384)."),
      fast: z.boolean().optional().default(true).describe("Use Bob --fast rasterizer (recommended on Vercel, ~0.2-1.5s). Set false with preview=true for quick path-traced preview."),
      preview: z.boolean().optional().default(false).describe("Use Bob --preview path-traced mode (400px, 8 spp) when fast=false."),
      spp: z.number().int().min(1).max(32).optional().describe("Samples per pixel when fast=false (1-32, keep <= 16 for Vercel 10s limit).")
    },
    async ({ script, title, size, fast, preview, spp }) => {
      const res = await runBobRender(script, { size, fast, preview, spp });
      const viewerUrl = buildViewerUrl(appOrigin, script, title || "bob-render");
      const content = [
        {
          type: "text",
          text: JSON.stringify(
            {
              ok: res.ok,
              uid: user.uid,
              title: title || "bob-render",
              pngBytes: res.pngBytes,
              elapsedMs: res.elapsedMs,
              viewerUrl,
              report: res.report
            },
            null,
            2
          )
        }
      ];
      if (res.ok && res.pngBuffer) {
        content.push({
          type: "image",
          data: res.pngBuffer.toString("base64"),
          mimeType: "image/png"
        });
      }
      return {
        isError: !res.ok,
        content
      };
    }
  );
  server.tool(
    "bob_qa_sheet",
    "Visual QA diagnostic sheet for 3D character & complex modeling: renders 4 fixed turnaround angles (Front 0\xB0, 3/4 45\xB0, Side 90\xB0, Back 180\xB0) in parallel and stitches them into ONE PNG (left 2x2 beauty + right 2x2 B&W silhouette masks) to catch silhouette, head/neck/back defects and clipping in a single token-efficient call.",
    {
      script: z.string().min(1).describe("Complete Bob .pipe 3D script (existing camera() is ignored for the 4 fixed turnaround angles)."),
      title: z.string().optional().describe("Short model title."),
      distance: z.number().min(0.3).max(80).optional().default(2.8).describe("Camera orbit radius in meters (default 2.8m, good for human-scale characters)."),
      targetZ: z.number().optional().default(0.85).describe("Look-at Z height in meters (default 0.85m for character torso/head center)."),
      camZ: z.number().optional().describe("Optional camera Z height in meters (defaults slightly above targetZ)."),
      tileSize: z.number().int().min(128).max(384).optional().default(256).describe("Per-view tile size in pixels (default 256 -> 1024x512 combined sheet)."),
      includeSilhouette: z.boolean().optional().default(true).describe("Include right-side 2x2 black-and-white silhouette masks for proportion & outline checks (default true).")
    },
    async ({ script, title, distance, targetZ, camZ, tileSize, includeSilhouette }) => {
      const res = await runBobQaSheet(script, { distance, targetZ, camZ, tileSize, includeSilhouette });
      const viewerUrl = buildViewerUrl(appOrigin, script, title || "bob-character-qa");
      const content = [
        {
          type: "text",
          text: JSON.stringify(
            {
              ok: res.ok,
              uid: user.uid,
              title: title || "bob-character-qa",
              layout: includeSilhouette ? "Left 2x2: Front(0\xB0), 3/4(45\xB0), Side(90\xB0), Back(180\xB0) | Right 2x2: B&W Silhouette Masks" : "2x2: Front(0\xB0), 3/4(45\xB0), Side(90\xB0), Back(180\xB0)",
              dimensions: `${res.width}x${res.height}`,
              pngBytes: res.pngBytes,
              elapsedMs: res.elapsedMs,
              viewerUrl,
              report: res.report
            },
            null,
            2
          )
        }
      ];
      if (res.ok && res.pngBuffer) {
        content.push({
          type: "image",
          data: res.pngBuffer.toString("base64"),
          mimeType: "image/png"
        });
      }
      return {
        isError: !res.ok,
        content
      };
    }
  );
  server.tool(
    "bob_generate_pbr",
    "Generate a seamless tileable AI PBR albedo texture from a text prompt via fal.ai (requires FAL_KEY on Vercel). Returns the texture image, URL, and ready-to-use Bob mat() code.",
    {
      prompt: z.string().min(2).describe('Material description in English, e.g. "herringbone light oak wood floor", "warm travertine marble tile", "woven sage linen fabric".'),
      materialName: z.string().optional().default("custom_pbr").describe('Short filename prefix (e.g. "oak_floor").')
    },
    async ({ prompt, materialName }) => {
      const res = await generateAiPbrAlbedo({ prompt });
      const safeName = String(materialName || "custom_pbr").replace(/[^a-zA-Z0-9_-]/g, "_");
      const content = [
        {
          type: "text",
          text: JSON.stringify(
            {
              ok: res.ok,
              prompt: res.prompt,
              albedoUrl: res.albedoUrl,
              elapsedMs: res.elapsedMs,
              error: res.error,
              bobMaterialSnippet: res.ok ? `mat("${safeName}", texture="pbr_${safeName}_albedo.png", rough_tex="pbr_${safeName}_rough.png", bump_tex="pbr_${safeName}_bump.png", tscale=1.0)` : void 0
            },
            null,
            2
          )
        }
      ];
      if (res.ok && res.albedoBase64) {
        content.push({
          type: "image",
          data: res.albedoBase64,
          mimeType: res.contentType || "image/png"
        });
      }
      return {
        isError: !res.ok,
        content
      };
    }
  );
  return server;
}
export {
  buildViewerUrl,
  compressScriptToHash,
  convertCadToBob,
  createRemoteMcpServer,
  generateAiPbrAlbedo,
  listBobExamples,
  readBobExample,
  runBobEval,
  runBobQaSheet,
  runBobRender,
  runBobSpec
};
