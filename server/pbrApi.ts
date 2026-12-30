export interface GenerateAiPbrOptions {
  prompt: string;
  falKey?: string;
  imageSize?: 'square' | 'square_hd';
  timeoutMs?: number;
}

export interface GenerateAiPbrResult {
  ok: boolean;
  prompt: string;
  albedoUrl?: string;
  albedoBase64?: string;
  contentType?: string;
  elapsedMs: number;
  error?: string;
}

/**
 * Generates a top-down, evenly lit, seamless tileable Albedo PBR texture via fal.ai (flux/schnell)
 * within Vercel Hobby's 10-second timeout budget.
 */
export async function generateAiPbrAlbedo(
  opts: GenerateAiPbrOptions
): Promise<GenerateAiPbrResult> {
  const started = Date.now();
  const rawPrompt = String(opts.prompt || '').trim();
  if (!rawPrompt) {
    return { ok: false, prompt: '', elapsedMs: 0, error: 'Missing texture prompt' };
  }

  const falKey = String(opts.falKey || process.env.FAL_KEY || '').trim();
  if (!falKey) {
    return {
      ok: false,
      prompt: rawPrompt,
      elapsedMs: Date.now() - started,
      error: '尚未設定 FAL_KEY。請在 Vercel → Settings → Environment Variables 加入 FAL_KEY，或在網頁視窗暫時填入你的 fal.ai API Key。',
    };
  }

  const engineeredPrompt = [
    `Seamless tileable PBR albedo texture map of ${rawPrompt}`,
    'strictly top-down orthographic view, flat even diffuse studio lighting, no cast shadows, no perspective distortion, high detail architectural material surface, 4k texture',
  ].join(', ');

  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 7200, 2000), 8200);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  try {
    const resp = await fetch('https://fal.run/fal-ai/flux/schnell', {
      method: 'POST',
      headers: {
        Authorization: `Key ${falKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        prompt: engineeredPrompt,
        image_size: opts.imageSize || 'square',
        num_inference_steps: 4,
        num_images: 1,
        enable_safety_checker: false,
        output_format: 'png',
      }),
      signal: ctrl.signal,
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      return {
        ok: false,
        prompt: rawPrompt,
        elapsedMs: Date.now() - started,
        error: `fal.ai API error (${resp.status}): ${errText.slice(0, 220)}`,
      };
    }

    const data: any = await resp.json();
    const imgUrl = data?.images?.[0]?.url;
    if (!imgUrl) {
      return {
        ok: false,
        prompt: rawPrompt,
        elapsedMs: Date.now() - started,
        error: 'fal.ai returned no image URL',
      };
    }

    // Fetch PNG bytes so caller gets base64 directly (no CORS issues in browser canvas!)
    const imgResp = await fetch(imgUrl, { signal: ctrl.signal });
    if (!imgResp.ok) {
      return {
        ok: true,
        prompt: rawPrompt,
        albedoUrl: imgUrl,
        elapsedMs: Date.now() - started,
      };
    }
    const arrayBuf = await imgResp.arrayBuffer();
    const b64 = Buffer.from(arrayBuf).toString('base64');
    return {
      ok: true,
      prompt: rawPrompt,
      albedoUrl: imgUrl,
      albedoBase64: b64,
      contentType: imgResp.headers.get('content-type') || 'image/png',
      elapsedMs: Date.now() - started,
    };
  } catch (err: any) {
    const isAbort = err?.name === 'AbortError';
    return {
      ok: false,
      prompt: rawPrompt,
      elapsedMs: Date.now() - started,
      error: isAbort
        ? 'fal.ai 生成超時（超過 7.2 秒限制），請再試一次。'
        : err?.message || String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}
