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
  return server;
}
export {
  buildViewerUrl,
  compressScriptToHash,
  createRemoteMcpServer,
  listBobExamples,
  readBobExample,
  runBobEval,
  runBobRender,
  runBobSpec
};
