import crypto from 'node:crypto';

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '10mb',
    },
  },
};

interface TokenPayload {
  u: string;
  e?: string;
  v: number;
}

function getSigningSecret(): string {
  const secret = String(process.env.MCP_SIGNING_SECRET || '').trim();
  if (!secret && (process.env.VERCEL === '1' || process.env.NODE_ENV === 'production')) {
    throw new Error('Server missing MCP_SIGNING_SECRET');
  }
  return secret || 'local-dev-only-bob-mcp-signing-secret';
}

function signUserMcpToken(payload: TokenPayload): string {
  const secret = getSigningSecret();
  const dataB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = crypto.createHmac('sha256', secret).update(dataB64).digest('base64url');
  return `umcp.${dataB64}.${sigB64}`;
}

function verifyUserMcpToken(token: string): TokenPayload | null {
  if (!token.startsWith('umcp.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [, dataB64, sigB64] = parts;
  let secret: string;
  try {
    secret = getSigningSecret();
  } catch {
    return null;
  }
  const expectedSig = crypto.createHmac('sha256', secret).update(dataB64).digest('base64url');
  const a = Buffer.from(sigB64);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(dataB64, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.u !== 'string' || !parsed.u) return null;
    return { u: parsed.u, e: parsed.e, v: Number(parsed.v || 1) };
  } catch {
    return null;
  }
}

function getProvidedMcpToken(req: any): string {
  const auth = String(req.headers?.authorization || '').trim();
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const hKey = req.headers?.['x-mcp-api-key'];
  if (typeof hKey === 'string' && hKey.trim()) return hKey.trim();
  const qKey = req.query?.key || req.query?.token;
  if (typeof qKey === 'string' && qKey.trim()) return qKey.trim();
  if (typeof req.params?.token === 'string' && req.params.token.trim()) return req.params.token.trim();
  const pathOnly = String(req.url || '').split('?')[0];
  const m = pathOnly.match(/^\/api\/mcp\/([^/]+)\/?$/);
  return m?.[1] ? decodeURIComponent(m[1]).trim() : '';
}

async function authenticateDualMcp(req: any) {
  const provided = getProvidedMcpToken(req);
  const isProd = process.env.VERCEL === '1' || process.env.NODE_ENV === 'production';
  const expectedAdminKey = String(process.env.MCP_API_KEY || '').trim();
  const hasSigningSecret = Boolean(String(process.env.MCP_SIGNING_SECRET || '').trim());

  if (!isProd && !expectedAdminKey && !hasSigningSecret && !provided) {
    return { ok: true as const, user: { uid: 'local-dev', email: 'dev@localhost', isAdmin: true } };
  }

  if (!provided) {
    return {
      ok: false as const,
      status: 401,
      error: '缺少 MCP 驗證金鑰，請使用站長 MCP_API_KEY 或於網頁登入 Google 領取專屬連結',
    };
  }

  if (provided.startsWith('umcp.')) {
    const payload = verifyUserMcpToken(provided);
    if (!payload) {
      return { ok: false as const, status: 401, error: '無效的個人 MCP 連結，請回網頁重新登入領取' };
    }
    return {
      ok: true as const,
      user: { uid: payload.u, email: payload.e, isAdmin: false },
    };
  }

  if (expectedAdminKey) {
    const a = Buffer.from(provided);
    const b = Buffer.from(expectedAdminKey);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      const adminUid = String(process.env.MCP_ADMIN_UID || 'admin').trim();
      return {
        ok: true as const,
        user: { uid: adminUid, email: 'admin', isAdmin: true },
      };
    }
  }

  return { ok: false as const, status: 401, error: 'Invalid MCP key or token' };
}

async function verifyGoogleLoginToken(idToken: string): Promise<{ uid: string; email?: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const resp = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`,
      { signal: ctrl.signal }
    );
    if (!resp.ok) throw new Error('Invalid Google ID token');
    const info: any = await resp.json();
    const expectedClientId = String(process.env.GOOGLE_CLIENT_ID || '').trim();
    if (expectedClientId && info.aud !== expectedClientId) {
      throw new Error('Google token client_id mismatch');
    }
    return { uid: String(info.sub), email: info.email };
  } finally {
    clearTimeout(timer);
  }
}

function getAppOrigin(req: any): string {
  const proto = req.headers?.['x-forwarded-proto'] || 'https';
  const host = req.headers?.['x-forwarded-host'] || req.headers?.host || 'localhost:3000';
  return `${proto}://${host}`;
}

async function handleMcpAuthIssue(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const authHeader = String(req.headers?.authorization || '').trim();
    const idToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    if (!idToken) return res.status(401).json({ error: '請先使用 Google 帳號登入' });

    const googleUser = await verifyGoogleLoginToken(idToken);
    const mcpToken = signUserMcpToken({ u: googleUser.uid, e: googleUser.email, v: 1 });
    const origin = getAppOrigin(req);

    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      ok: true,
      uid: googleUser.uid,
      email: googleUser.email,
      token: mcpToken,
      mcpUrl: `${origin}/api/mcp/${mcpToken}`,
      mcpBaseUrl: `${origin}/api/mcp`,
    });
  } catch (err: any) {
    return res.status(401).json({ error: err?.message || 'Google 登入驗證失敗' });
  }
}

async function getBundle() {
  return await import('../server/remoteMcpBundle.mjs');
}

async function getMcpModules() {
  const [{ StreamableHTTPServerTransport }, bundle] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/streamableHttp.js'),
    getBundle(),
  ]);
  return {
    StreamableHTTPServerTransport,
    createRemoteMcpServer: bundle.createRemoteMcpServer,
  };
}

async function handleRemoteMcp(req: any, res: any) {
  res.setHeader('Referrer-Policy', 'no-referrer');

  const auth = await authenticateDualMcp(req);
  if (!auth.ok) {
    return res.status(auth.status).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: auth.error },
      id: null,
    });
  }

  const accept = String(req.headers?.accept || '');
  if (req.method === 'GET' && !accept.includes('text/event-stream')) {
    return res.status(200).json({
      ok: true,
      name: 'Bob 3D Remote MCP',
      transport: 'streamable-http',
      mode: auth.user.isAdmin ? 'admin-api-key' : 'google-user-token',
      account: auth.user.email || auth.user.uid,
    });
  }

  if (
    req.method === 'POST' &&
    (!accept.includes('application/json') || !accept.includes('text/event-stream'))
  ) {
    req.headers.accept = 'application/json, text/event-stream';
  }

  const { StreamableHTTPServerTransport, createRemoteMcpServer } = await getMcpModules();
  const server = createRemoteMcpServer({
    user: auth.user,
    appOrigin: getAppOrigin(req),
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  const cleanup = async () => {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  };

  if (req.method === 'GET') {
    res.on('close', () => {
      void cleanup();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
    return;
  }

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } finally {
    await cleanup();
  }
}

async function handleBobWebApi(req: any, res: any) {
  const {
    listBobExamples,
    readBobExample,
    runBobEval,
    runBobRender,
    runBobSpec,
    convertCadToBob,
    generateAiPbrAlbedo,
  } = await getBundle();
  const pathOnly = String(req.url || '').split('?')[0];
  const op = String(req.query?.op || pathOnly.replace(/^\/api\/bob\/?/, '') || '').toLowerCase();

  if (op === 'config' && req.method === 'GET') {
    return res.status(200).json({
      ok: true,
      googleClientId: String(process.env.GOOGLE_CLIENT_ID || '').trim() || null,
      hasAiPbrKey: Boolean(String(process.env.GEMINI_API_KEY || process.env.FAL_KEY || '').trim()),
      mcpBaseUrl: `${getAppOrigin(req)}/api/mcp`,
      examples: listBobExamples(),
    });
  }

  if (op === 'examples' && req.method === 'GET') {
    const name = String(req.query?.name || '').trim();
    if (!name) {
      return res.status(200).json({ ok: true, examples: listBobExamples() });
    }
    const ex = readBobExample(name);
    if (!ex) return res.status(404).json({ ok: false, error: 'Example not found' });
    return res.status(200).json({ ok: true, ...ex });
  }

  if (op === 'spec' && req.method === 'GET') {
    const topic = String(req.query?.topic || '').trim();
    const spec = await runBobSpec(topic || undefined);
    return res.status(spec.ok ? 200 : 500).json(spec);
  }

  if (op === 'eval' && req.method === 'POST') {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const script = String(body.script || '');
    if (!script.trim()) return res.status(400).json({ ok: false, error: 'Missing script' });

    const format = (['glb', 'stl', 'obj', '3mf'].includes(body.format)
      ? body.format
      : 'glb') as 'glb' | 'stl' | 'obj' | '3mf';
    const result = await runBobEval(script, {
      format,
      scene: body.scene !== false,
      merge: Boolean(body.merge),
      assets: body.assets && typeof body.assets === 'object' ? body.assets : undefined,
    });

    if (body.download === true && result.ok && result.outputBuffer) {
      const mimeMap: Record<string, string> = {
        glb: 'model/gltf-binary',
        stl: 'model/stl',
        obj: 'text/plain; charset=utf-8',
        '3mf': 'model/3mf',
      };
      res.setHeader('Content-Type', mimeMap[format]);
      res.setHeader('Content-Disposition', `attachment; filename="bob-model.${format}"`);
      return res.status(200).send(result.outputBuffer);
    }

    return res.status(result.ok ? 200 : 422).json({
      ok: result.ok,
      format: result.format,
      report: result.report,
      elapsedMs: result.elapsedMs,
      outputBytes: result.outputBytes,
      dataBase64: result.outputBuffer ? result.outputBuffer.toString('base64') : null,
    });
  }

  if (op === 'render' && req.method === 'POST') {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const script = String(body.script || '');
    if (!script.trim()) return res.status(400).json({ ok: false, error: 'Missing script' });

    const result = await runBobRender(script, {
      size: typeof body.size === 'string' ? body.size : '640x480',
      fast: body.fast !== false,
      preview: Boolean(body.preview),
      spp: typeof body.spp === 'number' ? body.spp : undefined,
      assets: body.assets && typeof body.assets === 'object' ? body.assets : undefined,
    });

    return res.status(result.ok ? 200 : 422).json({
      ok: result.ok,
      report: result.report,
      elapsedMs: result.elapsedMs,
      pngBytes: result.pngBytes,
      pngBase64: result.pngBuffer ? result.pngBuffer.toString('base64') : null,
    });
  }

  if (op === 'import-cad' && req.method === 'POST') {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const filename = String(body.filename || 'drawing.dwg');
    const dataBase64 = String(body.dataBase64 || '');
    if (!dataBase64) {
      return res.status(400).json({ ok: false, error: 'Missing CAD file dataBase64' });
    }
    const buffer = Buffer.from(dataBase64, 'base64');
    const result = convertCadToBob({
      filename,
      buffer,
      mode: body.mode === 'extrude-walls' ? 'extrude-walls' : 'underlay',
      wallHeight: typeof body.wallHeight === 'number' ? body.wallHeight : undefined,
      wallThickness: typeof body.wallThickness === 'number' ? body.wallThickness : undefined,
      scale: typeof body.scale === 'number' && body.scale > 0 ? body.scale : undefined,
      wallLayers: Array.isArray(body.wallLayers) ? body.wallLayers.map(String) : undefined,
      maxSegments: typeof body.maxSegments === 'number' ? body.maxSegments : undefined,
    });
    return res.status(result.ok ? 200 : 422).json(result);
  }

  if (op === 'pbr' && req.method === 'POST') {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const prompt = String(body.prompt || '').trim();
    if (!prompt) {
      return res.status(400).json({ ok: false, error: 'Missing texture prompt' });
    }
    const rawKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
    const geminiKey =
      typeof body.geminiKey === 'string' && body.geminiKey.trim()
        ? body.geminiKey.trim()
        : rawKey.startsWith('AIza')
          ? rawKey
          : undefined;
    const falKey =
      typeof body.falKey === 'string' && body.falKey.trim()
        ? body.falKey.trim()
        : rawKey && !rawKey.startsWith('AIza')
          ? rawKey
          : undefined;
    const result = await generateAiPbrAlbedo({
      prompt,
      geminiKey,
      falKey,
      imageSize: body.imageSize === 'square_hd' ? 'square_hd' : 'square',
    });
    return res.status(result.ok ? 200 : 422).json(result);
  }

  return res.status(404).json({ ok: false, error: `Unknown /api/bob op: ${op}` });
}

export default async function handler(req: any, res: any) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-MCP-API-Key, Mcp-Session-Id, MCP-Protocol-Version, Accept'
  );
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const pathOnly = String(req.url || '').split('?')[0];
  const mcpAction = String(req.query?.mcpAction || '').toLowerCase();

  try {
    if (mcpAction === 'auth' || pathOnly === '/api/mcp-auth') {
      return await handleMcpAuthIssue(req, res);
    }

    if (mcpAction === 'bob' || pathOnly.startsWith('/api/bob')) {
      return await handleBobWebApi(req, res);
    }

    if (
      mcpAction === 'mcp' ||
      pathOnly.startsWith('/api/mcp') ||
      (req.method === 'POST' && req.body && typeof req.body === 'object' && 'jsonrpc' in req.body)
    ) {
      return await handleRemoteMcp(req, res);
    }

    return res.status(200).json({
      ok: true,
      service: 'Bob 3D Studio & Remote MCP',
      endpoints: ['/api/mcp', '/api/mcp/:token', '/api/mcp-auth', '/api/bob/:op'],
    });
  } catch (err: any) {
    console.error('[bob-vercel] unhandled error:', err);
    return res.status(500).json({
      ok: false,
      error: err?.message || 'Internal server error',
    });
  }
}
