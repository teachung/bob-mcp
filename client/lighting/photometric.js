import * as THREE from 'three/webgpu';

let cachedDownlightCookie = null;

/**
 * Generates a realistic architectural IES-style photometric spotlight projection map
 * (smooth hot core, gentle cosine optical shoulder, soft scalloped outer penumbra)
 * so recessed downlights cast authentic pools of light instead of harsh flat circles.
 */
export function getDownlightCookieTexture() {
  if (cachedDownlightCookie) return cachedDownlightCookie;

  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const cx = size / 2;
  const cy = size / 2;

  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, size, size);

  const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, cx);
  grad.addColorStop(0.0, 'rgba(255, 255, 255, 1.0)');
  grad.addColorStop(0.28, 'rgba(255, 252, 246, 0.96)');
  grad.addColorStop(0.56, 'rgba(255, 246, 234, 0.70)');
  grad.addColorStop(0.76, 'rgba(255, 240, 222, 0.32)');
  grad.addColorStop(0.90, 'rgba(255, 236, 214, 0.08)');
  grad.addColorStop(1.0, 'rgba(0, 0, 0, 0.0)');

  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  cachedDownlightCookie = tex;
  return tex;
}

/**
 * Creates a compact, physically realistic recessed architectural LED downlight housing
 * (matte dark bezel trim + softly glowing opaque emissive optic lens) that participates
 * cleanly in MRT normals/depth/velocity without transparent alpha artifacts.
 */
export function createDownlightFixtureMesh(colorHex) {
  const group = new THREE.Group();
  group.name = 'DownlightFixture';

  const bezelGeo = new THREE.CylinderGeometry(0.052, 0.056, 0.010, 24);
  const bezelMat = new THREE.MeshStandardMaterial({
    color: 0x222120,
    roughness: 0.42,
    metalness: 0.6
  });
  const bezel = new THREE.Mesh(bezelGeo, bezelMat);
  bezel.position.y = 0.006;
  bezel.castShadow = false;
  bezel.receiveShadow = false;
  group.add(bezel);

  const lensGeo = new THREE.CircleGeometry(0.038, 24);
  lensGeo.rotateX(Math.PI / 2); // face downward (-Y)
  const lensMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    emissive: new THREE.Color(colorHex),
    emissiveIntensity: 1.2,
    roughness: 0.25,
    metalness: 0.0
  });
  const lens = new THREE.Mesh(lensGeo, lensMat);
  lens.position.y = 0.0;
  lens.castShadow = false;
  lens.receiveShadow = false;
  group.add(lens);

  return { group, lensMat, bezelMat };
}

/**
 * Creates a subtle physical opaque frosted LED diffuser bar for Area Light / Cove Light troughs.
 * Participates cleanly in MRT normals/depth/velocity and feeds SSGI gently without overexposure.
 */
export function createAreaDiffuserMesh(colorHex) {
  const geo = new THREE.PlaneGeometry(1, 1);
  const mat = new THREE.MeshStandardMaterial({
    color: 0xfaf7f0,
    emissive: new THREE.Color(colorHex),
    emissiveIntensity: 1.2,
    roughness: 0.35,
    metalness: 0.0,
    side: THREE.DoubleSide
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  return { mesh, mat };
}
