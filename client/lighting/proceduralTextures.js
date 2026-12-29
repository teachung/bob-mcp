import * as THREE from 'three/webgpu';

const _cache = new Map();

function makeCanvas(size = 512) {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  return c;
}

function finalizeTexture(canvas, isColor = true, repeat = 1) {
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeat, repeat);
  tex.anisotropy = 8;
  tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function createWoodTextures() {
  const key = 'wood';
  if (_cache.has(key)) return _cache.get(key);

  const size = 512;
  const colC = makeCanvas(size);
  const colCtx = colC.getContext('2d');
  const bumpC = makeCanvas(size);
  const bumpCtx = bumpC.getContext('2d');

  // Neutral white-ish luminance wood grain (multiplied by Bob's material color!)
  colCtx.fillStyle = '#e8e8e8';
  colCtx.fillRect(0, 0, size, size);
  bumpCtx.fillStyle = '#808080';
  bumpCtx.fillRect(0, 0, size, size);

  const planks = 6;
  const plankH = size / planks;
  for (let p = 0; p < planks; p++) {
    const y0 = p * plankH;
    const toneShift = 222 + ((p * 37) % 28);
    colCtx.fillStyle = `rgb(${toneShift},${toneShift},${toneShift})`;
    colCtx.fillRect(0, y0, size, plankH);

    // Fine wood grain fibers
    for (let i = 0; i < 65; i++) {
      const fy = y0 + (i / 65) * plankH;
      const wave = Math.sin(i * 0.45 + p * 1.9) * 3.5;
      const alpha = 0.04 + ((i * 17 + p * 13) % 10) * 0.008;
      colCtx.strokeStyle = i % 2 === 0 ? `rgba(40,30,20,${alpha})` : `rgba(255,255,255,${alpha * 0.7})`;
      colCtx.lineWidth = 1 + (i % 3);
      colCtx.beginPath();
      colCtx.moveTo(0, fy);
      colCtx.bezierCurveTo(size * 0.33, fy + wave, size * 0.66, fy - wave, size, fy);
      colCtx.stroke();

      bumpCtx.strokeStyle = i % 2 === 0 ? 'rgba(90,90,90,0.22)' : 'rgba(175,175,175,0.22)';
      bumpCtx.lineWidth = 1;
      bumpCtx.beginPath();
      bumpCtx.moveTo(0, fy);
      bumpCtx.bezierCurveTo(size * 0.33, fy + wave, size * 0.66, fy - wave, size, fy);
      bumpCtx.stroke();
    }

    // Plank horizontal seam
    colCtx.fillStyle = 'rgba(20,15,10,0.26)';
    colCtx.fillRect(0, y0, size, 2);
    bumpCtx.fillStyle = '#282828';
    bumpCtx.fillRect(0, y0, size, 2);

    // Staggered vertical plank joint
    const jointX = Math.floor(((p * 0.37 + 0.19) % 1) * size);
    colCtx.fillStyle = 'rgba(20,15,10,0.22)';
    colCtx.fillRect(jointX, y0, 2, plankH);
    bumpCtx.fillStyle = '#303030';
    bumpCtx.fillRect(jointX, y0, 2, plankH);
  }

  const res = {
    map: finalizeTexture(colC, true, 0.75),
    bumpMap: finalizeTexture(bumpC, false, 0.75),
    bumpScale: 0.012,
  };
  _cache.set(key, res);
  return res;
}

function createPlasterTextures() {
  const key = 'plaster';
  if (_cache.has(key)) return _cache.get(key);

  const size = 256;
  const colC = makeCanvas(size);
  const colCtx = colC.getContext('2d');
  const bumpC = makeCanvas(size);
  const bumpCtx = bumpC.getContext('2d');

  const colImg = colCtx.createImageData(size, size);
  const bumpImg = bumpCtx.createImageData(size, size);

  let seed = 1337;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  for (let i = 0; i < size * size; i++) {
    const x = i % size;
    const y = (i - x) / size;
    const cloud =
      Math.sin(x * 0.049) * Math.cos(y * 0.049) * 8 +
      Math.sin((x + y) * 0.098) * 5;
    const grain = (rand() - 0.5) * 14;
    const vCol = Math.max(215, Math.min(255, Math.round(244 + cloud * 0.6 + grain * 0.45)));
    const vBump = Math.max(40, Math.min(220, Math.round(128 + cloud * 2.0 + grain * 2.5)));
    const idx = i * 4;
    colImg.data[idx] = vCol;
    colImg.data[idx + 1] = vCol;
    colImg.data[idx + 2] = vCol;
    colImg.data[idx + 3] = 255;

    bumpImg.data[idx] = vBump;
    bumpImg.data[idx + 1] = vBump;
    bumpImg.data[idx + 2] = vBump;
    bumpImg.data[idx + 3] = 255;
  }

  colCtx.putImageData(colImg, 0, 0);
  bumpCtx.putImageData(bumpImg, 0, 0);

  const res = {
    map: finalizeTexture(colC, true, 0.8),
    bumpMap: finalizeTexture(bumpC, false, 0.8),
    bumpScale: 0.008,
  };
  _cache.set(key, res);
  return res;
}

function createFabricTextures() {
  const key = 'fabric';
  if (_cache.has(key)) return _cache.get(key);

  const size = 256;
  const colC = makeCanvas(size);
  const colCtx = colC.getContext('2d');
  const bumpC = makeCanvas(size);
  const bumpCtx = bumpC.getContext('2d');

  colCtx.fillStyle = '#ebebeb';
  colCtx.fillRect(0, 0, size, size);
  bumpCtx.fillStyle = '#808080';
  bumpCtx.fillRect(0, 0, size, size);

  for (let y = 0; y < size; y += 4) {
    colCtx.fillStyle = y % 8 === 0 ? 'rgba(0,0,0,0.06)' : 'rgba(255,255,255,0.05)';
    colCtx.fillRect(0, y, size, 2);
    bumpCtx.fillStyle = y % 8 === 0 ? '#686868' : '#9c9c9c';
    bumpCtx.fillRect(0, y, size, 2);
  }
  for (let x = 0; x < size; x += 4) {
    colCtx.fillStyle = x % 8 === 0 ? 'rgba(0,0,0,0.05)' : 'rgba(255,255,255,0.04)';
    colCtx.fillRect(x, 0, 2, size);
    bumpCtx.fillStyle = x % 8 === 0 ? 'rgba(80,80,80,0.5)' : 'rgba(180,180,180,0.5)';
    bumpCtx.fillRect(x, 0, 2, size);
  }

  const res = {
    map: finalizeTexture(colC, true, 4.0),
    bumpMap: finalizeTexture(bumpC, false, 4.0),
    bumpScale: 0.014,
  };
  _cache.set(key, res);
  return res;
}

function createBrickTextures() {
  const key = 'brick';
  if (_cache.has(key)) return _cache.get(key);

  const size = 512;
  const colC = makeCanvas(size);
  const colCtx = colC.getContext('2d');
  const bumpC = makeCanvas(size);
  const bumpCtx = bumpC.getContext('2d');

  // Mortar base
  colCtx.fillStyle = '#c8c4be';
  colCtx.fillRect(0, 0, size, size);
  bumpCtx.fillStyle = '#383838';
  bumpCtx.fillRect(0, 0, size, size);

  const rows = 10;
  const cols = 4;
  const rh = size / rows;
  const cw = size / cols;
  const gap = 4;

  for (let r = 0; r < rows; r++) {
    const offset = (r % 2) * (cw * 0.5);
    for (let c = -1; c <= cols; c++) {
      const bx = c * cw + offset + gap * 0.5;
      const by = r * rh + gap * 0.5;
      const bw = cw - gap;
      const bh = rh - gap;
      const shade = 224 + ((r * 29 + c * 43 + 100) % 28);
      colCtx.fillStyle = `rgb(${shade},${shade},${shade})`;
      colCtx.fillRect(bx, by, bw, bh);
      bumpCtx.fillStyle = '#c8c8c8';
      bumpCtx.fillRect(bx, by, bw, bh);
    }
  }

  const res = {
    map: finalizeTexture(colC, true, 0.9),
    bumpMap: finalizeTexture(bumpC, false, 0.9),
    bumpScale: 0.02,
  };
  _cache.set(key, res);
  return res;
}

/**
 * Generates clean world-scale box-projected UVs (1 unit = 1 meter) on any mesh
 * that doesn't already have UVs (such as Bob's procedurally generated box/extrude meshes).
 */
export function ensureBoxUVs(geometry) {
  if (!geometry || geometry.attributes.uv) return;
  const pos = geometry.attributes.position;
  if (!pos) return;
  if (!geometry.attributes.normal) {
    geometry.computeVertexNormals();
  }
  const norm = geometry.attributes.normal;
  const uvs = new Float32Array(pos.count * 2);

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const nx = Math.abs(norm.getX(i));
    const ny = Math.abs(norm.getY(i));
    const nz = Math.abs(norm.getZ(i));

    if (ny >= nx && ny >= nz) {
      uvs[i * 2] = x;
      uvs[i * 2 + 1] = z;
    } else if (nx >= ny && nx >= nz) {
      uvs[i * 2] = z;
      uvs[i * 2 + 1] = y;
    } else {
      uvs[i * 2] = x;
      uvs[i * 2 + 1] = y;
    }
  }

  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
}

export function applyProceduralBobTextures(mesh, mat) {
  if (!mat || mat.map) return; // Never overwrite custom uploaded image textures!
  const label = `${mesh.name || ''} ${mat.name || ''}`.toLowerCase();

  let pack = null;
  if (/wood|walnut|oak|floor|table|plank/.test(label)) {
    pack = createWoodTextures();
  } else if (/brick/.test(label)) {
    pack = createBrickTextures();
  } else if (/fabric|sofa|cloth|curtain|rug|carpet/.test(label)) {
    pack = createFabricTextures();
  } else if (/concrete|plaster|wall|ceiling|stone|marble/.test(label)) {
    pack = createPlasterTextures();
  }

  if (!pack) return;
  ensureBoxUVs(mesh.geometry);
  mat.map = pack.map;
  mat.bumpMap = pack.bumpMap;
  mat.bumpScale = pack.bumpScale;
  mat.needsUpdate = true;
}
