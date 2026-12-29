import * as THREE from 'three/webgpu';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';

const UP_AXIS = new THREE.Vector3(0, 1, 0);
// Default unrotated sun direction for 3DCollective-Skies_0019_2k.hdr (u ≈ 0.5, v ≈ 0.5585 -> +X, +10.5° elev)
const DEFAULT_HDR_SUN_DIR = new THREE.Vector3(0.983, 0.183, 0).normalize();

/**
 * Automatically detects the brightest solar disc direction in an equirectangular HDRI
 * in Three.js unrotated world coordinates (matching EquirectUV.js / PMREMGenerator).
 */
export function detectHDRSunDirection(texture) {
  const image = texture?.image;
  const data = image?.data;
  const width = image?.width || 0;
  const height = image?.height || 0;
  if (!data || width < 4 || height < 4) {
    return DEFAULT_HDR_SUN_DIR.clone();
  }

  const isHalfFloat = texture.type === THREE.HalfFloatType;
  const isFloat = texture.type === THREE.FloatType;
  const stride = Math.max(1, Math.floor(width / 512));
  const flipY = texture.flipY !== false;

  const decode = (idx) => {
    if (isHalfFloat) return THREE.DataUtils.fromHalfFloat(data[idx]);
    if (isFloat) return data[idx];
    return data[idx] / 255.0;
  };

  // Scan the sky hemisphere (plus slightly below horizon for sunrise/sunset HDRIs)
  const yStart = flipY ? 0 : Math.floor(height * 0.42);
  const yEnd = flipY ? Math.floor(height * 0.58) : height;

  // Pass 1: find peak sky luminance
  let maxLum = 0;
  for (let y = yStart; y < yEnd; y += stride) {
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x += stride) {
      const i = rowOff + x * 4;
      const lum = 0.2126 * decode(i) + 0.7152 * decode(i + 1) + 0.0722 * decode(i + 2);
      if (Number.isFinite(lum) && lum > maxLum) {
        maxLum = lum;
      }
    }
  }

  if (maxLum <= 0.001) {
    return DEFAULT_HDR_SUN_DIR.clone();
  }

  // Pass 2: circular luminance-weighted centroid over the bright solar disc
  // (avoids wrap-around error if the sun straddles u = 0 / 1)
  const threshold = maxLum * 0.35;
  let sumX = 0;
  let sumY = 0;
  let sumZ = 0;
  let sumW = 0;

  for (let y = yStart; y < yEnd; y += stride) {
    const v = flipY ? 1.0 - (y + 0.5) / height : (y + 0.5) / height;
    const phi = (v - 0.5) * Math.PI;
    const cosPhi = Math.cos(phi);
    const sinPhi = Math.sin(phi);
    const rowOff = y * width * 4;

    for (let x = 0; x < width; x += stride) {
      const i = rowOff + x * 4;
      const lum = 0.2126 * decode(i) + 0.7152 * decode(i + 1) + 0.0722 * decode(i + 2);
      if (!Number.isFinite(lum) || lum < threshold) continue;

      const u = (x + 0.5) / width;
      const theta = (u - 0.5) * Math.PI * 2.0;
      // Weight by luminance and solid-angle factor cos(phi)
      const w = lum * Math.max(0.05, cosPhi);
      sumX += cosPhi * Math.cos(theta) * w;
      sumY += sinPhi * w;
      sumZ += cosPhi * Math.sin(theta) * w;
      sumW += w;
    }
  }

  if (sumW <= 0) {
    return DEFAULT_HDR_SUN_DIR.clone();
  }

  const dir = new THREE.Vector3(sumX / sumW, sumY / sumW, sumZ / sumW);
  if (dir.lengthSq() < 1e-6) {
    return DEFAULT_HDR_SUN_DIR.clone();
  }
  return dir.normalize();
}

/**
 * Generates a physically-inspired procedural equirectangular architectural sky
 * texture that matches the current time of day. The sun glow is anchored at
 * reference azimuth u = 0.5 (+X) so `scene.backgroundRotation` rotates the
 * procedural sun in exact lockstep with the 2K HDRI sun and DirectionalLight.
 */
export function createProceduralSkyTexture(hour = 16.25) {
  const width = 1024;
  const height = 512;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  // Time-of-day sky palette
  // 6-9: dawn, 9-15: crisp daylight, 15-18.2: golden hour, 18.2-20: blue-hour twilight
  let zenith, midSky, horizon, groundTop, groundBottom, sunGlow;

  if (hour < 8.5) {
    // Dawn
    zenith = '#2d4b7c';
    midSky = '#6c8eb8';
    horizon = '#f4c596';
    groundTop = '#5e5045';
    groundBottom = '#2c2520';
    sunGlow = 'rgba(255, 224, 178, 0.78)';
  } else if (hour < 15.0) {
    // Crisp architectural daylight
    zenith = '#3a6db3';
    midSky = '#7fa9d9';
    horizon = '#dce8f4';
    groundTop = '#786c5e';
    groundBottom = '#3b352e';
    sunGlow = 'rgba(255, 250, 236, 0.74)';
  } else if (hour < 18.0) {
    // Warm golden afternoon (ideal arch-viz lighting)
    zenith = '#355c96';
    midSky = '#7b9bc4';
    horizon = '#f0cba2';
    groundTop = '#6c5a49';
    groundBottom = '#302820';
    sunGlow = 'rgba(255, 222, 172, 0.88)';
  } else {
    // Deep blue hour twilight / evening
    zenith = '#0a1428';
    midSky = '#192b4a';
    horizon = '#3b4a68';
    groundTop = '#18191e';
    groundBottom = '#0b0c10';
    sunGlow = 'rgba(130, 155, 200, 0.25)';
  }

  // Sky + Ground vertical gradient
  const grad = ctx.createLinearGradient(0, 0, 0, height);
  grad.addColorStop(0.0, zenith);
  grad.addColorStop(0.32, midSky);
  grad.addColorStop(0.495, horizon);
  grad.addColorStop(0.505, groundTop);
  grad.addColorStop(1.0, groundBottom);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  // Soft Mie atmospheric sun scattering glow anchored at u = 0.5 (+X)
  // Elevation tracks time-of-day solar arc smoothly
  const normalized = THREE.MathUtils.clamp((hour - 6) / 14, 0, 1);
  const elevRad = THREE.MathUtils.lerp(0.16, 0.64, Math.pow(Math.sin(normalized * Math.PI), 1.35));
  const sunX = width * 0.5;
  const sunY = height * (0.5 - elevRad / Math.PI);
  const glowRad = ctx.createRadialGradient(sunX, sunY, 4, sunX, sunY, width * 0.22);
  glowRad.addColorStop(0, sunGlow);
  glowRad.addColorStop(0.22, sunGlow.replace(/[\d.]+\)$/, '0.34)'));
  glowRad.addColorStop(1, 'rgba(255, 240, 210, 0)');
  ctx.fillStyle = glowRad;
  ctx.fillRect(0, 0, width, height);

  // Subtle high-altitude soft cloud wisps for natural reflections in glass & satin wood
  ctx.save();
  ctx.globalAlpha = hour >= 18.0 ? 0.06 : 0.14;
  for (let i = 0; i < 14; i++) {
    const cx = ((i * 197) % width);
    const cy = height * (0.22 + ((i * 53) % 22) * 0.01);
    const rx = 65 + (i % 4) * 38;
    const ry = 10 + (i % 3) * 8;
    const cg = ctx.createRadialGradient(cx, cy, 2, cx, cy, rx);
    cg.addColorStop(0, '#ffffff');
    cg.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = cg;
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  const tex = new THREE.CanvasTexture(canvas);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Manages HDRI + procedural sky environment IBL, proper 3D Euler rotation
 * (via scene.environmentRotation / scene.backgroundRotation), automatic
 * HDRI sun-disc detection, and sun-to-skybox synchronization.
 */
export class EnvironmentManager {
  constructor(scene, hdrUrl) {
    this.scene = scene;
    this.hdrUrl = hdrUrl;
    this.hdrTexture = null;
    this.proceduralSky = createProceduralSkyTexture(16.4);

    // Unrotated unit sun directions in equirectangular space
    this.hdrSunBaseDir = DEFAULT_HDR_SUN_DIR.clone();
    this.proceduralSunBaseDir = new THREE.Vector3(1, 0.25, 0).normalize();

    this.enabled = true;
    this.bgEnabled = true;
    this.intensity = 0.45;
    this.rotationDeg = 149;
    this.currentHour = 16.4;
    this.isNightMode = false;

    this.apply();
  }

  /**
   * Returns the unrotated unit sun direction of the active environment texture.
   */
  getSunBaseDirection() {
    if (this.hdrTexture && !this.isNightMode) {
      return this.hdrSunBaseDir;
    }
    return this.proceduralSunBaseDir;
  }

  /**
   * Returns the world-space unit direction of the visible sky sun at `rotDeg`.
   * Matches Three.js `backgroundRotation = makeRotationFromEuler(0, rotY, 0).transpose()`.
   */
  getSunWorldDirection(rotDeg = this.rotationDeg) {
    const rotRad = THREE.MathUtils.degToRad(rotDeg);
    return this.getSunBaseDirection().clone().applyAxisAngle(UP_AXIS, rotRad).normalize();
  }

  /**
   * Computes the exact `rotationDeg` in [0, 360) that aligns the skybox sun's
   * horizontal azimuth with `worldDir` (the DirectionalLight sun vector).
   */
  getRotationDegForWorldDirection(worldDir) {
    const base = this.getSunBaseDirection();
    const baseTheta = Math.atan2(base.z, base.x);
    const targetTheta = Math.atan2(worldDir.z, worldDir.x);
    // applyAxisAngle(+Y, rotY) maps (cos θ, sin θ) -> (cos(θ - rotY), sin(θ - rotY))
    const rotRad = baseTheta - targetTheta;
    return ((THREE.MathUtils.radToDeg(rotRad) % 360) + 360) % 360;
  }

  loadHDR(statusEl, onLoaded) {
    if (statusEl) statusEl.textContent = '載入 2K HDRI 天景...';

    new HDRLoader().load(
      this.hdrUrl,
      (texture) => {
        texture.mapping = THREE.EquirectangularReflectionMapping;
        this.hdrTexture = texture;
        this.hdrSunBaseDir = detectHDRSunDirection(texture);
        this.apply();
        if (statusEl) statusEl.textContent = '✅ 已載入 2K HDRI 物理天景（已同步太陽）';
        if (typeof onLoaded === 'function') {
          onLoaded(this.hdrSunBaseDir);
        }
      },
      (event) => {
        if (statusEl && event.total) {
          const pct = Math.round((event.loaded / event.total) * 100);
          statusEl.textContent = `載入 HDRI... ${pct}%`;
        }
      },
      (err) => {
        console.warn('HDR load fallback to procedural atmospheric sky:', err);
        if (statusEl) statusEl.textContent = '🌤️ 使用內建物理大氣天光 (Procedural Sky)';
        this.apply();
      }
    );
  }

  updateTimeOfDay(hour, { updateNightMode = true } = {}) {
    this.currentHour = hour;
    if (updateNightMode) {
      this.isNightMode = hour >= 18.4;
    }
    const normalized = THREE.MathUtils.clamp((hour - 6) / 14, 0, 1);
    const elevRad = THREE.MathUtils.lerp(0.16, 0.64, Math.pow(Math.sin(normalized * Math.PI), 1.35));
    this.proceduralSunBaseDir.set(Math.cos(elevRad), Math.sin(elevRad), 0).normalize();

    const oldTex = this.proceduralSky;
    this.proceduralSky = createProceduralSkyTexture(hour);
    this.apply();
    if (oldTex) oldTex.dispose();
  }

  apply() {
    const isNight = this.isNightMode;
    // In evening/twilight mode, prefer our calibrated deep blue-hour sky over bright midday HDR
    const activeEnv = (this.hdrTexture && !isNight) ? this.hdrTexture : this.proceduralSky;
    const rotRad = THREE.MathUtils.degToRad(this.rotationDeg);

    if (this.enabled && activeEnv) {
      this.scene.environment = activeEnv;
      if ('environmentIntensity' in this.scene) {
        this.scene.environmentIntensity = isNight ? Math.min(this.intensity, 0.16) : this.intensity;
      }
      if (this.scene.environmentRotation) {
        this.scene.environmentRotation.set(0, rotRad, 0);
      }
    } else {
      this.scene.environment = null;
      if ('environmentIntensity' in this.scene) {
        this.scene.environmentIntensity = 0;
      }
    }

    if (this.bgEnabled && activeEnv) {
      this.scene.background = activeEnv;
      if ('backgroundBlurriness' in this.scene) {
        this.scene.backgroundBlurriness = 0.07;
      }
      if ('backgroundIntensity' in this.scene) {
        this.scene.backgroundIntensity = isNight ? 0.35 : Math.max(0.55, Math.min(1.15, this.intensity * 1.8));
      }
      if (this.scene.backgroundRotation) {
        this.scene.backgroundRotation.set(0, rotRad, 0);
      }
      this.scene.fog = null;
    } else {
      const bgCol = isNight ? 0x0b0d14 : 0x171614;
      this.scene.background = new THREE.Color(bgCol);
      this.scene.fog = new THREE.FogExp2(bgCol, 0.008);
    }
  }
}

/**
 * Physically based Architectural Window Daylight Portal & Sunlit Floor Bounce Rig.
 * Solves two fundamental physical limits of pure screen-space GI (SSGI):
 *  1. Skybox pixels seen through a window have depth = 1.0 and zero geometry normal,
 *     so SSGI cannot integrate outdoor sky light entering through the window onto the ceiling.
 *  2. When looking upward at the ceiling, the bright sunlit floor is off-screen.
 *
 * Places two invisible LTC RectAreaLights automatically fitted to the detected window aperture:
 *  - `skyPortal`: planar sky light at the window plane creating a realistic, cosine-falloff
 *    daylight luminance gradient across the ceiling & walls near the window.
 *  - `floorBouncePortal`: upward warm bounce emitter at the sunlit floor threshold modeling
 *    direct sunlight reflecting off the wood floor & balcony up onto the ceiling.
 */
export class WindowDaylightRig {
  constructor(scene) {
    this.scene = scene;
    this.enabled = true;
    this.activePortalCount = 1;
    this.portalWeights = [1.0, 0, 0, 0];
    this.portalDirs = [new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 0, 1)];

    // Pool of up to 4 vertical sky daylight portals fitted automatically to detected windows on any wall
    this.skyPortals = Array.from({ length: 4 }, (_, idx) => {
      const p = new THREE.RectAreaLight(0xdceaff, idx === 0 ? 2.4 : 0.0, 3.0, 2.0);
      p.name = `WindowSkyPortal_${idx + 1}`;
      scene.add(p);
      return p;
    });
    this.skyPortal = this.skyPortals[0];

    // Upward sunlit floor bounce portal at the primary sunlit window threshold
    this.floorBouncePortal = new THREE.RectAreaLight(0xffe4c2, 1.8, 2.8, 1.6);
    this.floorBouncePortal.name = 'SunlitFloorBouncePortal';
    scene.add(this.floorBouncePortal);
  }

  setEnabled(val) {
    this.enabled = Boolean(val);
    if (!this.enabled) {
      this.skyPortals.forEach((p) => { p.intensity = 0; });
      this.floorBouncePortal.intensity = 0;
    }
  }

  fitToRoom(metrics) {
    if (!metrics) return;

    if (metrics.architectureType === 'exterior') {
      this.activePortalCount = 0;
      this.skyPortals.forEach((p) => { p.intensity = 0; });
      this.floorBouncePortal.intensity = 0;
      return;
    }

    const windows = Array.isArray(metrics.windows) && metrics.windows.length > 0
      ? metrics.windows.slice(0, this.skyPortals.length)
      : [{
          dir: metrics.openingDir || new THREE.Vector3(0, 0, 1),
          perp: new THREE.Vector3(-(metrics.openingDir?.z ?? 1), 0, metrics.openingDir?.x ?? 0),
          planeDist: metrics.openingDist ?? Math.max(metrics.interiorHalfX, metrics.interiorHalfZ),
          latCenter: metrics.apertureLatCenter ?? 0,
          centerY: metrics.floorY + metrics.roomHeight * 0.50,
          width: THREE.MathUtils.clamp((metrics.interiorWidth ?? 2.6) - 0.34, 1.2, 3.8),
          height: THREE.MathUtils.clamp(metrics.roomHeight * 0.74, 1.2, 2.3)
        }];

    this.activePortalCount = windows.length;
    const totalArea = windows.reduce((sum, w) => sum + Math.max(0.5, (w.width || 2) * (w.height || 1.8)), 0);

    windows.forEach((w, idx) => {
      const portal = this.skyPortals[idx];
      const open = w.dir || new THREE.Vector3(0, 0, 1);
      const perp = w.perp || new THREE.Vector3(-open.z, 0, open.x);
      const openDist = w.planeDist ?? Math.max(metrics.interiorHalfX, metrics.interiorHalfZ);
      const latCenter = w.latCenter ?? 0;
      const apertureW = THREE.MathUtils.clamp(w.width ?? 2.4, 0.7, 3.8);
      const apertureH = THREE.MathUtils.clamp(w.height ?? 1.8, 0.7, 2.5);
      const portalDist = openDist + 0.04;
      const portalY = w.centerY ?? (metrics.floorY + metrics.roomHeight * 0.50);

      portal.width = apertureW;
      portal.height = apertureH;
      portal.position.set(
        open.x * portalDist + perp.x * latCenter,
        portalY,
        open.z * portalDist + perp.z * latCenter
      );
      portal.lookAt(
        open.x * (portalDist - 2.5) + perp.x * latCenter,
        portalY,
        open.z * (portalDist - 2.5) + perp.z * latCenter
      );

      const area = Math.max(0.5, apertureW * apertureH);
      // Share multi-window total energy gracefully so 2-3 windows feel open & bright without clipping
      this.portalWeights[idx] = windows.length === 1 ? 1.0 : THREE.MathUtils.clamp((area / totalArea) * 1.25, 0.25, 0.9);
      this.portalDirs[idx].copy(open);
    });

    for (let i = windows.length; i < this.skyPortals.length; i++) {
      this.skyPortals[i].intensity = 0;
      this.portalWeights[i] = 0;
    }

    // Fit upward sunlit floor bounce beneath the primary dominant window opening
    const mainWin = windows[0];
    const open = mainWin.dir || new THREE.Vector3(0, 0, 1);
    const perp = mainWin.perp || new THREE.Vector3(-open.z, 0, open.x);
    const openDist = mainWin.planeDist ?? Math.max(metrics.interiorHalfX, metrics.interiorHalfZ);
    const latCenter = mainWin.latCenter ?? 0;
    const bounceDist = openDist * 0.54;
    const bounceY = metrics.floorY - 0.01;
    this.floorBouncePortal.width = THREE.MathUtils.clamp((mainWin.width ?? 2.4) * 0.88, 1.0, 3.2);
    this.floorBouncePortal.height = THREE.MathUtils.clamp(openDist * 0.65, 1.0, 2.0);
    this.floorBouncePortal.position.set(
      open.x * bounceDist + perp.x * latCenter,
      bounceY,
      open.z * bounceDist + perp.z * latCenter
    );
    const yaw = Math.atan2(open.x, open.z);
    this.floorBouncePortal.rotation.set(Math.PI / 2, 0, -yaw, 'YXZ');
  }

  update({
    hour = 16.4,
    sunIntensity = 5.2,
    hdrIntensity = 0.45,
    giIntensity = 2.2,
    hdrEnabled = true,
    ssgiEnabled = true,
    isNight = false,
    sunWindowAlignment = 1.0,
    sunDirXZ = null
  }) {
    if (!this.enabled || this.activePortalCount === 0) {
      this.skyPortals.forEach((p) => { p.intensity = 0; });
      this.floorBouncePortal.intensity = 0;
      return;
    }

    const normalized = THREE.MathUtils.clamp((hour - 6) / 14, 0, 1);
    const daylightArc = Math.sin(normalized * Math.PI);
    const warmth = 1 - Math.pow(daylightArc, 0.65);

    const noonSkyCol = new THREE.Color(0xe6f0fc);
    const goldenSkyCol = new THREE.Color(0xf5e8d8);
    const nightSkyCol = new THREE.Color(0x4b6ea8);

    const skyColor = isNight ? nightSkyCol : noonSkyCol.clone().lerp(goldenSkyCol, warmth * 0.55);

    const noonBounceCol = new THREE.Color(0xf7ead8);
    const goldenBounceCol = new THREE.Color(0xffdfa8);
    this.floorBouncePortal.color.copy(noonBounceCol).lerp(goldenBounceCol, warmth * 0.82);

    const giScale = ssgiEnabled ? THREE.MathUtils.clamp(giIntensity / 2.0, 0.35, 1.75) : 0.25;
    const skyBase = hdrEnabled ? THREE.MathUtils.clamp(hdrIntensity / 0.45, 0.15, 2.2) : 0.15;
    const sunBase = THREE.MathUtils.clamp(sunIntensity / 5.2, 0.0, 2.2);
    const windowFactor = THREE.MathUtils.clamp(sunWindowAlignment, 0.0, 1.0);

    if (isNight) {
      for (let i = 0; i < this.activePortalCount; i++) {
        this.skyPortals[i].color.copy(skyColor);
        this.skyPortals[i].intensity = 0.22 * skyBase * (this.portalWeights[i] || 1.0);
      }
      this.floorBouncePortal.intensity = 0.0;
    } else {
      const dayFactor = THREE.MathUtils.lerp(0.65, 1.15, daylightArc);
      for (let i = 0; i < this.activePortalCount; i++) {
        const portal = this.skyPortals[i];
        const pDir = this.portalDirs[i];
        const localAlign = sunDirXZ
          ? THREE.MathUtils.clamp(sunDirXZ.x * pDir.x + sunDirXZ.z * pDir.z, 0, 1)
          : windowFactor;
        portal.color.copy(skyColor);
        portal.intensity = 2.5 * skyBase * dayFactor * (0.65 + 0.35 * giScale)
          * THREE.MathUtils.lerp(0.55, 1.0, localAlign)
          * (this.portalWeights[i] || 1.0);
      }
      this.floorBouncePortal.intensity = 2.1 * sunBase * giScale * THREE.MathUtils.lerp(0.55, 1.0, daylightArc) * windowFactor;
    }
  }
}

