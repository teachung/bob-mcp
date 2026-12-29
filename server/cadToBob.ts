import { DwgReader, DxfReader, Line, LwPolyline, Polyline2D, Polyline3D, Circle, Arc, Ellipse, Spline, Insert } from '@node-projects/acad-ts';
import type { CadDocument, Entity } from '@node-projects/acad-ts';

export interface CadSegment2D {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  layer: string;
}

export interface ConvertCadOptions {
  filename: string;
  buffer: Buffer;
  mode?: 'underlay' | 'extrude-walls';
  wallHeight?: number;
  wallThickness?: number;
  lineWidth?: number;
  lineHeight?: number;
  scale?: number; // override meters per drawing unit (auto if omitted)
  wallLayers?: string[];
  maxSegments?: number;
}

export interface ConvertCadResult {
  ok: boolean;
  script: string;
  error?: string;
  stats: {
    filename: string;
    totalEntities: number;
    totalSegments: number;
    emittedSegments: number;
    scale: number;
    widthM: number;
    depthM: number;
    layers: Array<{ name: string; segments: number; isWall: boolean; color: [number, number, number] }>;
  };
}

interface Transform2D {
  tx: number;
  ty: number;
  sx: number;
  sy: number;
  rotRad: number;
}

const IDENTITY_TRANSFORM: Transform2D = { tx: 0, ty: 0, sx: 1, sy: 1, rotRad: 0 };

function applyTransform(x: number, y: number, tf: Transform2D): [number, number] {
  const sx = x * tf.sx;
  const sy = y * tf.sy;
  const c = Math.cos(tf.rotRad);
  const s = Math.sin(tf.rotRad);
  return [sx * c - sy * s + tf.tx, sx * s + sy * c + tf.ty];
}

function combineTransform(parent: Transform2D, child: Transform2D): Transform2D {
  const [tx, ty] = applyTransform(child.tx, child.ty, parent);
  return {
    tx,
    ty,
    sx: parent.sx * child.sx,
    sy: parent.sy * child.sy,
    rotRad: parent.rotRad + child.rotRad,
  };
}

function addBulgeArc(
  out: CadSegment2D[],
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  bulge: number,
  layer: string,
  tf: Transform2D
) {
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
  const steps = Math.max(4, Math.min(20, Math.ceil((Math.abs(theta) / (Math.PI * 2)) * 24)));
  let px = x1;
  let py = y1;
  for (let i = 1; i <= steps; i++) {
    const ang = startAngle + (theta * i) / steps;
    const nxPt = i === steps ? x2 : cx + radius * Math.cos(ang);
    const nyPt = i === steps ? y2 : cy + radius * Math.sin(ang);
    const [ax, ay] = applyTransform(px, py, tf);
    const [bx, by] = applyTransform(nxPt, nyPt, tf);
    out.push({ x1: ax, y1: ay, x2: bx, y2: by, layer });
    px = nxPt;
    py = nyPt;
  }
}

function extractEntities(
  entities: Iterable<Entity>,
  out: CadSegment2D[],
  tf: Transform2D,
  parentLayer: string,
  depth: number,
  counter: { count: number }
) {
  if (depth > 5) return;

  for (const ent of entities) {
    if (!ent) continue;
    if ((ent as any).isInvisible) continue;
    counter.count++;

    const rawLayer = (ent as any).layer?.name || '0';
    const layer = rawLayer === '0' && parentLayer ? parentLayer : rawLayer;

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
      const verts: any[] = Array.from((ent as any).vertices || []);
      if (verts.length >= 2) {
        for (let i = 0; i < verts.length - 1; i++) {
          const p1 = verts[i]?.location;
          const p2 = verts[i + 1]?.location;
          if (p1 && p2) {
            addBulgeArc(out, p1.x, p1.y, p2.x, p2.y, verts[i]?.bulge || 0, layer, tf);
          }
        }
        if ((ent as any).isClosed && verts.length > 2) {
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
        const steps = Math.max(6, Math.min(24, Math.ceil((sweep / (Math.PI * 2)) * 24)));
        for (let i = 0; i < steps; i++) {
          const a1 = ent.startAngle + (sweep * i) / steps;
          const a2 = ent.startAngle + (sweep * (i + 1)) / steps;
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
          const a1 = (Math.PI * 2 * i) / steps;
          const a2 = (Math.PI * 2 * (i + 1)) / steps;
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
      const pts: any[] =
        (ent.fitPoints && ent.fitPoints.length >= 2 ? ent.fitPoints : ent.controlPoints) || [];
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
        const childTf: Transform2D = {
          tx: pt.x || 0,
          ty: pt.y || 0,
          sx: ent.xScale ?? 1,
          sy: ent.yScale ?? 1,
          rotRad: ent.rotation ?? 0,
        };
        const nextTf = combineTransform(tf, childTf);
        extractEntities(blkEntities, out, nextTf, layer, depth + 1, counter);
      }
    }
  }
}

function isWallLayerName(name: string, explicitWallLayers?: string[]): boolean {
  if (explicitWallLayers && explicitWallLayers.length > 0) {
    const set = new Set(explicitWallLayers.map((s) => s.toLowerCase()));
    return set.has(name.toLowerCase());
  }
  return /wall|牆|墙|struct|col|柱|parti|隔間|隔墙/i.test(name);
}

const LAYER_PALETTE: Array<[number, number, number]> = [
  [0.92, 0.94, 0.97],
  [0.35, 0.78, 0.98],
  [0.98, 0.78, 0.32],
  [0.42, 0.88, 0.58],
  [0.95, 0.52, 0.52],
  [0.75, 0.62, 0.98],
  [0.62, 0.72, 0.82],
];

function sanitizeIdentifier(name: string, index: number): string {
  const clean = name.replace(/[^a-zA-Z0-9_]/g, '_').replace(/^_+/, '').replace(/_+$/, '');
  const base = clean && /^[a-zA-Z]/.test(clean) ? clean : `L_${clean || index}`;
  return `cad_${base.slice(0, 28)}_${index}`;
}

function fmt(n: number): string {
  const r = Math.round(n * 10000) / 10000;
  return Object.is(r, -0) ? '0' : String(r);
}

export function convertCadToBob(opts: ConvertCadOptions): ConvertCadResult {
  const filename = opts.filename || 'drawing.dwg';
  const ext = filename.toLowerCase().endsWith('.dxf') ? 'dxf' : 'dwg';

  let doc: CadDocument;
  try {
    const ab = opts.buffer.buffer.slice(
      opts.buffer.byteOffset,
      opts.buffer.byteOffset + opts.buffer.byteLength
    ) as ArrayBuffer;
    if (ext === 'dxf') {
      doc = DxfReader.readFromStream(new Uint8Array(ab));
    } else {
      doc = DwgReader.readFromStream(ab);
    }
  } catch (err: any) {
    return {
      ok: false,
      script: '',
      error: `解析 ${filename} 失敗：${err?.message || String(err)}`,
      stats: {
        filename,
        totalEntities: 0,
        totalSegments: 0,
        emittedSegments: 0,
        scale: 0.001,
        widthM: 0,
        depthM: 0,
        layers: [],
      },
    };
  }

  const rawSegments: CadSegment2D[] = [];
  const counter = { count: 0 };
  const modelEntities = doc.entities || doc.modelSpace?.entities || [];
  extractEntities(modelEntities, rawSegments, IDENTITY_TRANSFORM, '', 0, counter);

  // Filter finite non-zero segments
  const validSegments = rawSegments.filter(
    (s) =>
      Number.isFinite(s.x1) &&
      Number.isFinite(s.y1) &&
      Number.isFinite(s.x2) &&
      Number.isFinite(s.y2) &&
      Math.hypot(s.x2 - s.x1, s.y2 - s.y1) > 1e-4
  );

  if (validSegments.length === 0) {
    return {
      ok: false,
      script: '',
      error: `${filename} 內找不到可用的 2D 幾何線段（Line/Polyline/Arc/Circle/Spline）。`,
      stats: {
        filename,
        totalEntities: counter.count,
        totalSegments: 0,
        emittedSegments: 0,
        scale: 0.001,
        widthM: 0,
        depthM: 0,
        layers: [],
      },
    };
  }

  // Compute robust bounding box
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
  // Auto-detect meters vs millimeters (if span > 120 units, assume mm -> 0.001 m/unit)
  const scale =
    typeof opts.scale === 'number' && opts.scale > 0
      ? opts.scale
      : rawSpan > 120
        ? 0.001
        : 1;

  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const widthM = (maxX - minX) * scale;
  const depthM = (maxY - minY) * scale;

  // Deduplicate & scale to meters centered at (0,0)
  const seen = new Set<string>();
  const scaled: Array<CadSegment2D & { len: number; isWall: boolean }> = [];
  const mode = opts.mode || 'underlay';

  for (const s of validSegments) {
    const x1 = (s.x1 - cx) * scale;
    const y1 = (s.y1 - cy) * scale;
    const x2 = (s.x2 - cx) * scale;
    const y2 = (s.y2 - cy) * scale;
    const len = Math.hypot(x2 - x1, y2 - y1);
    if (len < 0.005) continue; // skip < 5mm noise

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
      layer: s.layer || '0',
      isWall: mode === 'extrude-walls' && isWallLayerName(s.layer || '0', opts.wallLayers),
    });
  }

  const maxSegments = Math.min(Math.max(opts.maxSegments ?? 900, 50), 2500);
  // Prioritize wall segments first, then longer structural lines
  scaled.sort((a, b) => {
    if (a.isWall !== b.isWall) return a.isWall ? -1 : 1;
    return b.len - a.len;
  });

  const kept = scaled.slice(0, maxSegments);

  // Group by layer
  const byLayer = new Map<string, Array<CadSegment2D & { len: number; isWall: boolean }>>();
  for (const s of kept) {
    const arr = byLayer.get(s.layer) || [];
    arr.push(s);
    byLayer.set(s.layer, arr);
  }

  const wallHeight = Math.min(Math.max(opts.wallHeight ?? 2.8, 0.2), 20);
  const wallThickness = Math.min(Math.max(opts.wallThickness ?? 0.12, 0.02), 1.0);
  const autoLineW = Math.max(0.015, Math.min(0.06, Math.max(widthM, depthM) * 0.003));
  const lineWidth = opts.lineWidth ?? autoLineW;
  const lineHeight = opts.lineHeight ?? Math.max(0.01, autoLineW * 0.5);

  const lines: string[] = [
    `# CAD 底圖匯入：${filename}`,
    `# 尺寸：${widthM.toFixed(2)}m x ${depthM.toFixed(2)}m（比例 ${scale} m/unit，已置中於原點）`,
    `# 模式：${mode === 'extrude-walls' ? `自動拉高牆身 (${wallHeight}m)` : '2D 平面底圖線框'} | 顯示線段：${kept.length} / ${scaled.length}`,
    ``,
    `def seg(x1, y1, x2, y2, w, h) = box(sqrt((x2-x1)**2 + (y2-y1)**2), w, h, z0=0, rot=(0, 0, degrees(atan2(y2-y1, x2-x1))), at=((x1+x2)/2, (y1+y2)/2, 0))`,
    ``,
    `# 參考地板底板`,
    `cad_floor = box(${fmt(Math.max(widthM + 1.5, 2))}, ${fmt(Math.max(depthM + 1.5, 2))}, 0.02, z0=-0.02) | mat("concrete", color=(0.14, 0.15, 0.18), roughness=0.9)`,
    ``,
  ];

  const layerStats: ConvertCadResult['stats']['layers'] = [];
  let layerIdx = 0;

  for (const [layerName, segs] of byLayer.entries()) {
    const isWall = segs.some((s) => s.isWall);
    const color = isWall
      ? ([0.92, 0.93, 0.95] as [number, number, number])
      : LAYER_PALETTE[layerIdx % LAYER_PALETTE.length];
    const id = sanitizeIdentifier(layerName, layerIdx);
    const w = isWall ? wallThickness : lineWidth;
    const h = isWall ? wallHeight : lineHeight;
    const matPreset = isWall ? 'concrete' : 'plastic';

    layerStats.push({
      name: layerName,
      segments: segs.length,
      isWall,
      color,
    });

    lines.push(`# 圖層：${layerName} (${segs.length} 段${isWall ? ' - 3D 牆身' : ' - 2D 底圖'})`);
    lines.push(`${id} = join([`);
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      const comma = i < segs.length - 1 ? ',' : '';
      lines.push(`  seg(${fmt(s.x1)}, ${fmt(s.y1)}, ${fmt(s.x2)}, ${fmt(s.y2)}, ${fmt(w)}, ${fmt(h)})${comma}`);
    }
    lines.push(`]) | mat("${matPreset}", color=(${color[0]}, ${color[1]}, ${color[2]}), roughness=0.7)`);
    lines.push(``);
    layerIdx++;
  }

  const maxDim = Math.max(widthM, depthM, 2);
  const camDist = maxDim * 0.95;
  const camZ = mode === 'extrude-walls' ? Math.max(maxDim * 0.65, wallHeight * 1.8) : maxDim * 0.9;
  const lookZ = mode === 'extrude-walls' ? wallHeight * 0.35 : 0;

  lines.push(`light("area", at=(${fmt(-camDist * 0.6)}, ${fmt(-camDist * 0.8)}, ${fmt(camZ * 1.4)}), look=(0, 0, ${fmt(lookZ)}), size=${fmt(Math.max(2, maxDim * 0.4))}, power=${fmt(Math.round(maxDim * maxDim * 18))})`);
  lines.push(`light("area", at=(${fmt(camDist * 0.7)}, ${fmt(camDist * 0.5)}, ${fmt(camZ)}), look=(0, 0, ${fmt(lookZ)}), size=${fmt(Math.max(2, maxDim * 0.3))}, power=${fmt(Math.round(maxDim * maxDim * 8))}, color=(0.9, 0.95, 1))`);
  lines.push(`camera((${fmt(camDist * 0.55)}, ${fmt(-camDist * 0.85)}, ${fmt(camZ)}), (0, 0, ${fmt(lookZ)}), fov=38)`);

  return {
    ok: true,
    script: lines.join('\n'),
    stats: {
      filename,
      totalEntities: counter.count,
      totalSegments: scaled.length,
      emittedSegments: kept.length,
      scale,
      widthM: Math.round(widthM * 100) / 100,
      depthM: Math.round(depthM * 100) / 100,
      layers: layerStats,
    },
  };
}
