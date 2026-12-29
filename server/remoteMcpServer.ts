import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  buildViewerUrl,
  listBobExamples,
  readBobExample,
  runBobEval,
  runBobRender,
  runBobSpec,
} from './bobRunner.js';

export {
  buildViewerUrl,
  compressScriptToHash,
  listBobExamples,
  readBobExample,
  runBobEval,
  runBobRender,
  runBobSpec,
  type BobExportFormat,
} from './bobRunner.js';

export {
  convertCadToBob,
  type ConvertCadOptions,
  type ConvertCadResult,
} from './cadToBob.js';

export interface McpUserContext {
  uid: string;
  email?: string;
  isAdmin?: boolean;
}

export interface RemoteMcpServerOptions {
  user: McpUserContext;
  appOrigin: string;
}

export function createRemoteMcpServer(opts: RemoteMcpServerOptions) {
  const { user, appOrigin } = opts;

  const server = new McpServer({
    name: 'Bob 3D Remote MCP',
    version: '1.0.0',
  });

  server.tool(
    'bob_spec',
    'Read Bob 3D modeling language reference (~1,200 tokens) or specific topic docs (materials, scene, anim, rig, gear, thread, cli, etc.). Call this first before writing your first Bob script.',
    {
      topic: z
        .string()
        .optional()
        .describe('Optional topic name(s), e.g. "materials", "scene", "gear", "anim", "rig". Omit for core language overview.'),
    },
    async ({ topic }) => {
      const res = await runBobSpec(topic);
      return {
        isError: !res.ok,
        content: [
          {
            type: 'text' as const,
            text: res.text,
          },
        ],
      };
    }
  );

  server.tool(
    'bob_examples',
    'List built-in Bob .pipe 3D examples or read one example script (e.g. teapot, table_lamp, gear_train, office_chair, interior_table).',
    {
      name: z
        .string()
        .optional()
        .describe('Example name without .pipe extension. Omit to list all available examples.'),
    },
    async ({ name }) => {
      if (!name) {
        const examples = listBobExamples();
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({ ok: true, count: examples.length, examples }, null, 2),
            },
          ],
        };
      }
      const ex = readBobExample(name);
      if (!ex) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({ ok: false, error: `Example "${name}" not found`, available: listBobExamples() }, null, 2),
            },
          ],
        };
      }
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                ok: true,
                name: ex.name,
                viewerUrl: buildViewerUrl(appOrigin, ex.script, ex.name),
                script: ex.script,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    'bob_eval',
    'Evaluate a Bob 3D script, verify geometry (watertight, volume, bbox, near-miss warnings), and return a clickable viewerUrl that opens the interactive 3D model in the browser.',
    {
      script: z.string().min(1).describe('Complete Bob .pipe 3D modeling script.'),
      title: z.string().optional().describe('Short model title for the viewer page (e.g. "coffee-mug").'),
      format: z
        .enum(['glb', 'stl', 'obj', '3mf'])
        .optional()
        .default('glb')
        .describe('Mesh export format to validate (default: glb).'),
      scene: z
        .boolean()
        .optional()
        .default(true)
        .describe('Include all named parts and materials in the GLB scene (default: true).'),
    },
    async ({ script, title, format, scene }) => {
      const res = await runBobEval(script, { format, scene });
      const viewerUrl = buildViewerUrl(appOrigin, script, title || 'bob-model');
      return {
        isError: !res.ok,
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                ok: res.ok,
                uid: user.uid,
                title: title || 'bob-model',
                format: res.format,
                outputBytes: res.outputBytes,
                elapsedMs: res.elapsedMs,
                viewerUrl,
                report: res.report,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    'bob_render',
    'Render a Bob 3D script to a PNG preview image and return both the image (so you can visually inspect your 3D model) and an interactive 3D viewerUrl. Defaults to fast rasterizer (1-2s) to stay well within Vercel 10s limit.',
    {
      script: z.string().min(1).describe('Complete Bob .pipe 3D script (include camera() and light() for best results).'),
      title: z.string().optional().describe('Short model title.'),
      size: z
        .string()
        .optional()
        .default('512x384')
        .describe('Image resolution WxH (max 1024x1024, default 512x384).'),
      fast: z
        .boolean()
        .optional()
        .default(true)
        .describe('Use Bob --fast rasterizer (recommended on Vercel, ~0.2-1.5s). Set false with preview=true for quick path-traced preview.'),
      preview: z
        .boolean()
        .optional()
        .default(false)
        .describe('Use Bob --preview path-traced mode (400px, 8 spp) when fast=false.'),
      spp: z
        .number()
        .int()
        .min(1)
        .max(32)
        .optional()
        .describe('Samples per pixel when fast=false (1-32, keep <= 16 for Vercel 10s limit).'),
    },
    async ({ script, title, size, fast, preview, spp }) => {
      const res = await runBobRender(script, { size, fast, preview, spp });
      const viewerUrl = buildViewerUrl(appOrigin, script, title || 'bob-render');

      const content: Array<
        | { type: 'text'; text: string }
        | { type: 'image'; data: string; mimeType: string }
      > = [
        {
          type: 'text' as const,
          text: JSON.stringify(
            {
              ok: res.ok,
              uid: user.uid,
              title: title || 'bob-render',
              pngBytes: res.pngBytes,
              elapsedMs: res.elapsedMs,
              viewerUrl,
              report: res.report,
            },
            null,
            2
          ),
        },
      ];

      if (res.ok && res.pngBuffer) {
        content.push({
          type: 'image' as const,
          data: res.pngBuffer.toString('base64'),
          mimeType: 'image/png',
        });
      }

      return {
        isError: !res.ok,
        content,
      };
    }
  );

  return server;
}
