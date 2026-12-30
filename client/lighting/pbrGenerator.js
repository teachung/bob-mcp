import * as THREE from 'three/webgpu';
import { ensureBoxUVs } from './proceduralTextures.js';

/**
 * Pure-browser zero-API PBR Map Generator (inspired by zfrv2/ai-pbr-generator):
 * Takes any 2D photo or AI albedo image and synthesizes:
 *  - Seamless tileable Albedo (optional mirror/crossfade border blend)
 *  - Tangent-space Normal Map (3x3 Sobel height gradient)
 *  - Roughness Map (calibrated architectural dielectric curve)
 *  - Height / Bump Map
 */
export async function generatePbrMapsFromImageSource(imageSource, opts = {}) {
  const size = Math.min(Math.max(Number(opts.size) || 512, 128), 1024);
  const seamless = opts.seamless !== false;
  const normalStrength = Number(opts.normalStrength ?? 2.2);
  const baseRoughness = Number(opts.baseRoughness ?? 0.52);
  const roughnessContrast = Number(opts.roughnessContrast ?? 0.45);
  const repeat = Math.max(0.1, Number(opts.repeat ?? 1.0));

  const bitmap =
    imageSource instanceof ImageBitmap
      ? imageSource
      : await createImageBitmap(imageSource);

  // 1. Draw square source albedo
  const rawCanvas = document.createElement('canvas');
  rawCanvas.width = size;
  rawCanvas.height = size;
  const rawCtx = rawCanvas.getContext('2d', { willReadFrequently: true });
  // Center-crop square
  const minSide = Math.min(bitmap.width, bitmap.height);
  const sx = (bitmap.width - minSide) * 0.5;
  const sy = (bitmap.height - minSide) * 0.5;
  rawCtx.drawImage(bitmap, sx, sy, minSide, minSide, 0, 0, size, size);

  // 2. Optional seamless tileable edge crossfade (half-offset diamond blend)
  const albedoCanvas = document.createElement('canvas');
  albedoCanvas.width = size;
  albedoCanvas.height = size;
  const albedoCtx = albedoCanvas.getContext('2d', { willReadFrequently: true });

  const rawData = rawCtx.getImageData(0, 0, size, size);
  const albedoData = albedoCtx.createImageData(size, size);

  if (seamless) {
    const half = size >> 1;
    const src = rawData.data;
    const dst = albedoData.data;
    for (let y = 0; y < size; y++) {
      const wy = Math.sin((Math.PI * y) / size);
      const sy2 = (y + half) % size;
      for (let x = 0; x < size; x++) {
        const wx = Math.sin((Math.PI * x) / size);
        const w = Math.pow(wx * wy, 1.4); // 1 in center, 0 at borders
        const sx2 = (x + half) % size;
        const i1 = (y * size + x) * 4;
        const i2 = (sy2 * size + sx2) * 4;
        dst[i1] = Math.round(src[i1] * w + src[i2] * (1 - w));
        dst[i1 + 1] = Math.round(src[i1 + 1] * w + src[i2 + 1] * (1 - w));
        dst[i1 + 2] = Math.round(src[i1 + 2] * w + src[i2 + 2] * (1 - w));
        dst[i1 + 3] = 255;
      }
    }
    albedoCtx.putImageData(albedoData, 0, 0);
  } else {
    albedoCtx.putImageData(rawData, 0, 0);
  }

  // 3. Extract normalized luminance heightfield
  const finalAlbedo = albedoCtx.getImageData(0, 0, size, size).data;
  const heightField = new Float32Array(size * size);
  let minL = 1;
  let maxL = 0;
  for (let i = 0; i < size * size; i++) {
    const idx = i * 4;
    const l = (0.2126 * finalAlbedo[idx] + 0.7152 * finalAlbedo[idx + 1] + 0.0722 * finalAlbedo[idx + 2]) / 255;
    heightField[i] = l;
    if (l < minL) minL = l;
    if (l > maxL) maxL = l;
  }
  const span = Math.max(maxL - minL, 0.05);
  for (let i = 0; i < heightField.length; i++) {
    heightField[i] = (heightField[i] - minL) / span;
  }

  // 4. Generate Normal Map (Sobel 3x3), Roughness Map, and Bump Map
  const normalCanvas = document.createElement('canvas');
  normalCanvas.width = size;
  normalCanvas.height = size;
  const normalCtx = normalCanvas.getContext('2d');
  const normalImg = normalCtx.createImageData(size, size);

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size;
  roughCanvas.height = size;
  const roughCtx = roughCanvas.getContext('2d');
  const roughImg = roughCtx.createImageData(size, size);

  const bumpCanvas = document.createElement('canvas');
  bumpCanvas.width = size;
  bumpCanvas.height = size;
  const bumpCtx = bumpCanvas.getContext('2d');
  const bumpImg = bumpCtx.createImageData(size, size);

  const sampleH = (x, y) => {
    const wx = (x + size) % size;
    const wy = (y + size) % size;
    return heightField[wy * size + wx];
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const h = heightField[y * size + x];

      // Sobel gradient for crisp tangent-space normal
      const tl = sampleH(x - 1, y - 1);
      const t = sampleH(x, y - 1);
      const tr = sampleH(x + 1, y - 1);
      const l = sampleH(x - 1, y);
      const r = sampleH(x + 1, y);
      const bl = sampleH(x - 1, y + 1);
      const b = sampleH(x, y + 1);
      const br = sampleH(x + 1, y + 1);

      const dx = (tr + 2 * r + br - (tl + 2 * l + bl)) * normalStrength;
      const dy = (bl + 2 * b + br - (tl + 2 * t + tr)) * normalStrength;
      const dz = 1.0;
      const invLen = 1.0 / Math.sqrt(dx * dx + dy * dy + dz * dz);

      normalImg.data[idx] = Math.round((-dx * invLen * 0.5 + 0.5) * 255);
      normalImg.data[idx + 1] = Math.round((-dy * invLen * 0.5 + 0.5) * 255);
      normalImg.data[idx + 2] = Math.round((dz * invLen * 0.5 + 0.5) * 255);
      normalImg.data[idx + 3] = 255;

      // Roughness: crevices (low h) are rougher, raised smooth areas are slightly glossier
      const roughVal = Math.max(
        0.08,
        Math.min(0.98, baseRoughness + (0.5 - h) * roughnessContrast)
      );
      const rByte = Math.round(roughVal * 255);
      roughImg.data[idx] = rByte;
      roughImg.data[idx + 1] = rByte;
      roughImg.data[idx + 2] = rByte;
      roughImg.data[idx + 3] = 255;

      const bByte = Math.round(h * 255);
      bumpImg.data[idx] = bByte;
      bumpImg.data[idx + 1] = bByte;
      bumpImg.data[idx + 2] = bByte;
      bumpImg.data[idx + 3] = 255;
    }
  }

  normalCtx.putImageData(normalImg, 0, 0);
  roughCtx.putImageData(roughImg, 0, 0);
  bumpCtx.putImageData(bumpImg, 0, 0);

  const makeThreeTex = (canvas, isColor) => {
    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(repeat, repeat);
    tex.anisotropy = 8;
    tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    tex.needsUpdate = true;
    return tex;
  };

  return {
    albedoDataUrl: albedoCanvas.toDataURL('image/png'),
    normalDataUrl: normalCanvas.toDataURL('image/png'),
    roughDataUrl: roughCanvas.toDataURL('image/png'),
    bumpDataUrl: bumpCanvas.toDataURL('image/png'),
    textures: {
      map: makeThreeTex(albedoCanvas, true),
      normalMap: makeThreeTex(normalCanvas, false),
      roughnessMap: makeThreeTex(roughCanvas, false),
      bumpMap: makeThreeTex(bumpCanvas, false),
    },
  };
}

export function applyPbrPackToMatchingMeshes(root, targetKeyword, textures, normalScale = 0.75) {
  if (!root || !textures) return 0;
  const kw = String(targetKeyword || '').trim().toLowerCase();
  let matched = 0;

  root.traverse((obj) => {
    if (!obj.isMesh) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    const objLabel = `${obj.name || ''} ${mats.map((m) => m?.name || '').join(' ')}`.toLowerCase();
    if (kw && kw !== 'all' && !objLabel.includes(kw)) return;

    ensureBoxUVs(obj.geometry);
    for (const m of mats) {
      if (!m) continue;
      // Use white base color so Albedo texture colors display accurately without dark double-tinting
      if (m.color) m.color.setHex(0xffffff);
      m.map = textures.map;
      m.normalMap = textures.normalMap;
      if (m.normalScale) m.normalScale.set(normalScale, normalScale);
      m.roughnessMap = textures.roughnessMap;
      m.roughness = 1.0; // driven cleanly by roughnessMap
      m.bumpMap = null;
      m.needsUpdate = true;
    }
    matched++;
  });

  return matched;
}
