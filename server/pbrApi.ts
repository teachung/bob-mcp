export interface GenerateAiPbrOptions {
  prompt: string;
  geminiKey?: string;
  falKey?: string;
  imageSize?: 'square' | 'square_hd';
  timeoutMs?: number;
}

export interface GenerateAiPbrResult {
  ok: boolean;
  provider?: 'gemini' | 'fal';
  prompt: string;
  albedoUrl?: string;
  albedoBase64?: string;
  contentType?: string;
  elapsedMs: number;
  error?: string;
}

async function generateWithGemini(
  engineeredPrompt: string,
  rawPrompt: string,
  apiKey: string,
  timeoutMs: number,
  started: number
): Promise<GenerateAiPbrResult> {
  const models = [
    'gemini-2.5-flash-image-preview',
    'gemini-2.0-flash-exp-image-generation',
  ];

  let lastError = 'Gemini image generation failed';
  for (const model of models) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: engineeredPrompt }] }],
          generationConfig: {
            responseModalities: ['IMAGE', 'TEXT'],
          },
        }),
        signal: ctrl.signal,
      });

      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        lastError = `Gemini (${model}) HTTP ${resp.status}: ${errText.slice(0, 200)}`;
        continue;
      }

      const data: any = await resp.json();
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const imgPart = parts.find((p: any) => p?.inlineData?.data || p?.inline_data?.data);
      const inline = imgPart?.inlineData || imgPart?.inline_data;
      if (inline?.data) {
        return {
          ok: true,
          provider: 'gemini',
          prompt: rawPrompt,
          albedoBase64: inline.data,
          contentType: inline.mimeType || inline.mime_type || 'image/png',
          elapsedMs: Date.now() - started,
        };
      }
      lastError = `Gemini (${model}) returned no image data`;
    } catch (err: any) {
      lastError =
        err?.name === 'AbortError'
          ? 'Gemini 生圖超時（超過 Vercel 10 秒限制），請再試一次。'
          : err?.message || String(err);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ok: false,
    provider: 'gemini',
    prompt: rawPrompt,
    elapsedMs: Date.now() - started,
    error: lastError,
  };
}

/**
 * Generates a top-down, evenly lit, seamless tileable Albedo PBR texture.
 * Prefers GEMINI_API_KEY (Google AI Studio free tier), falling back to FAL_KEY.
 */
export async function generateAiPbrAlbedo(
  opts: GenerateAiPbrOptions
): Promise<GenerateAiPbrResult> {
  const started = Date.now();
  const rawPrompt = String(opts.prompt || '').trim();
  if (!rawPrompt) {
    return { ok: false, prompt: '', elapsedMs: 0, error: 'Missing texture prompt' };
  }

  const geminiKey = String(opts.geminiKey || process.env.GEMINI_API_KEY || '').trim();
  const falKey = String(opts.falKey || process.env.FAL_KEY || '').trim();

  if (!geminiKey && !falKey) {
    return {
      ok: false,
      prompt: rawPrompt,
      elapsedMs: Date.now() - started,
      error:
        '尚未設定 GEMINI_API_KEY（或 FAL_KEY）。請到 https://aistudio.google.com/apikey 免費建立 API Key，加入 Vercel 環境變數 GEMINI_API_KEY，或在下方欄位暫時貼上即可使用。',
    };
  }

  const engineeredPrompt = [
    `Generate a seamless tileable square PBR albedo texture map of ${rawPrompt}`,
    'strictly top-down orthographic 90-degree flat view, even diffuse studio lighting, zero cast shadows, zero perspective distortion, architectural material surface, no borders or frames',
  ].join(', ');

  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 7600, 2000), 8200);

  // 1. Prefer Google Gemini API (free tier via Google AI Studio)
  if (geminiKey) {
    return await generateWithGemini(engineeredPrompt, rawPrompt, geminiKey, timeoutMs, started);
  }

  // 2. Fallback to fal.ai (flux/schnell)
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
        provider: 'fal',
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
        provider: 'fal',
        prompt: rawPrompt,
        elapsedMs: Date.now() - started,
        error: 'fal.ai returned no image URL',
      };
    }

    const imgResp = await fetch(imgUrl, { signal: ctrl.signal });
    if (!imgResp.ok) {
      return {
        ok: true,
        provider: 'fal',
        prompt: rawPrompt,
        albedoUrl: imgUrl,
        elapsedMs: Date.now() - started,
      };
    }
    const arrayBuf = await imgResp.arrayBuffer();
    const b64 = Buffer.from(arrayBuf).toString('base64');
    return {
      ok: true,
      provider: 'fal',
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
      provider: 'fal',
      prompt: rawPrompt,
      elapsedMs: Date.now() - started,
      error: isAbort
        ? 'fal.ai 生成超時（超過 7.6 秒限制），請再試一次。'
        : err?.message || String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}
