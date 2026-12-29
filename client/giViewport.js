import * as THREE from 'three/webgpu';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RectAreaLightTexturesLib } from 'three/addons/lights/RectAreaLightTexturesLib.js';
import { createSSGIRenderPipeline } from './lighting/pipeline.js';
import { createPCSSShadowController } from './lighting/pcssShadow.js';
import { createProceduralSkyTexture } from './lighting/environment.js';
import { analyzeRoomGeometry } from './lighting/roomAnalysis.js';
import { SpotLightItem, AreaLightItem } from './lighting/lightRig.js';

export async function createBobGIViewport(container, onStatus) {
  const report = (msg) => {
    if (typeof onStatus === 'function') onStatus(msg);
  };

  // Register LTC lookup textures for RectAreaLight (WebGPU/WebGL2 TSL)
  if (THREE.RectAreaLightNode && typeof THREE.RectAreaLightNode.setLTC === 'function') {
    THREE.RectAreaLightNode.setLTC(RectAreaLightTexturesLib.init());
  }

  const renderer = new THREE.WebGPURenderer({
    antialias: false,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.setSize(Math.max(container.clientWidth, 320), Math.max(container.clientHeight, 240));
  renderer.toneMapping = THREE.AgXToneMapping;
  renderer.toneMappingExposure = 1.08;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;

  await renderer.init();
  const isWebGPUActive = Boolean(renderer.backend?.isWebGPUBackend);

  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = '100%';
  renderer.domElement.style.display = 'block';
  container.innerHTML = '';
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(
    42,
    Math.max(container.clientWidth, 320) / Math.max(container.clientHeight, 240),
    0.05,
    300
  );
  camera.position.set(4, 3, 5);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.target.set(0, 0.5, 0);

  // Hardware-Compare Stratified PCSS Soft Shadows
  const pcss = createPCSSShadowController({
    enabled: true,
    lightSize: 1.35,
    contactSharpness: 0.75,
  });

  // Procedural Time-of-Day Architectural Sky + PMREM Glossy Reflections IBL
  const pmrem = new THREE.PMREMGenerator(renderer);
  let skyTex = null;
  let envRT = null;
  let currentHour = 16.2;
  let currentAzimuthDeg = 18;
  let currentSunIntensity = 4.5;

  function applySky(hour) {
    currentHour = hour;
    const nextTex = createProceduralSkyTexture(hour);
    nextTex.mapping = THREE.EquirectangularReflectionMapping;
    nextTex.colorSpace = THREE.SRGBColorSpace;
    nextTex.needsUpdate = true;

    const nextEnvRT = pmrem.fromEquirectangular(nextTex);
    scene.background = nextTex;
    scene.environment = nextEnvRT.texture;
    scene.environmentIntensity = hour >= 18.5 ? 0.14 : 0.28;

    if (skyTex) skyTex.dispose();
    if (envRT) envRT.dispose();
    skyTex = nextTex;
    envRT = nextEnvRT;
    updateSun();
  }

  // Sun Directional Light with PCSS
  const sunLight = new THREE.DirectionalLight('#fff1d6', currentSunIntensity);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(2048, 2048);
  sunLight.shadow.bias = -0.0004;
  sunLight.shadow.normalBias = 0.018;
  sunLight.shadow.radius = 2.5;
  sunLight.shadow.filterNode = pcss.sunFilterNode;
  scene.add(sunLight, sunLight.target);

  // Subtle hemisphere fill (kept low so direct sun pools, PCSS shadows, and SSGI color bleed pop!)
  const hemiLight = new THREE.HemisphereLight('#bfd8ff', '#4a3d32', 0.08);
  scene.add(hemiLight);

  let currentMetrics = {
    floorY: 0,
    ceilingY: 2.8,
    roomHeight: 2.8,
    sceneRadius: 5,
    architectureType: 'interior',
  };

  function updateSun() {
    const norm = THREE.MathUtils.clamp((currentHour - 6) / 14, 0, 1);
    const elevRad = THREE.MathUtils.lerp(0.18, 1.05, Math.pow(Math.sin(norm * Math.PI), 1.15));
    const azRad = THREE.MathUtils.degToRad(currentAzimuthDeg);
    const dist = Math.max(12, currentMetrics.sceneRadius * 2.5);

    sunLight.position.set(
      Math.cos(elevRad) * Math.cos(azRad) * dist,
      Math.sin(elevRad) * dist,
      Math.cos(elevRad) * Math.sin(azRad) * dist
    );
    sunLight.target.position.set(0, currentMetrics.floorY + currentMetrics.roomHeight * 0.3, 0);
    sunLight.target.updateMatrixWorld();

    // Sync sky rotation with sun azimuth
    if (scene.backgroundRotation) {
      scene.backgroundRotation.y = -azRad;
    }
    if (scene.environmentRotation) {
      scene.environmentRotation.y = -azRad;
    }

    // Warm golden hour / cool daylight / twilight tint
    if (currentHour < 8.5 || (currentHour > 16.0 && currentHour < 18.5)) {
      sunLight.color.set('#ffd29c');
    } else if (currentHour >= 18.5) {
      sunLight.color.set('#7fa4e8');
    } else {
      sunLight.color.set('#fff9ee');
    }
    sunLight.intensity = currentHour >= 19.0 ? currentSunIntensity * 0.25 : currentSunIntensity;

    const half = Math.max(4, currentMetrics.sceneRadius * 1.35);
    const cam = sunLight.shadow.camera;
    cam.left = -half;
    cam.right = half;
    cam.top = half;
    cam.bottom = -half;
    cam.near = 0.5;
    cam.far = dist * 2.4;
    cam.updateProjectionMatrix();

    pcss.calibrateForScene(cam, currentMetrics, 'interior');
    pipeline?.notifySceneChanged(4);
  }

  // Unified Real-Time SSGI + SSR Reflections + SVGF Temporal + 5-Pass À-Trous + Bloom + TRAA/FXAA
  const pipeline = createSSGIRenderPipeline({
    renderer,
    scene,
    camera,
    isWebGPUActive,
    initialParams: {
      ssgiEnabled: true,
      ssrEnabled: true,
      ssrStrength: 0.85,
      ssrResolutionScale: 0.75,
      traaEnabled: true,
      giIntensity: 1.35,
      aoIntensity: 1.45,
      radius: 4.5,
      thickness: 0.85,
      sliceCount: 3,
      stepCount: 10,
      resolutionScale: 0.6,
    },
  });

  applySky(currentHour);

  // Interactive Architectural Light Rig (Spot Downlights + LTC Area Cove Lights)
  let spotCounter = 0;
  let areaCounter = 0;
  const spotLights = [];
  const areaLights = [];
  const lightContext = {
    scene,
    nextSpotId: () => ++spotCounter,
    nextAreaId: () => ++areaCounter,
    getRoomMetrics: () => currentMetrics,
    getSpotShadowFilter: () => pcss.spotFilterNode,
    getSpotHelpersVisible: () => false,
    getAreaHelpersVisible: () => false,
    createPinElement: () => null,
  };

  const gltfLoader = new GLTFLoader();
  let modelRoot = null;
  let lastLoadedUrl = null;
  let lastScriptText = '';
  const scriptLights = [];
  let active = false;
  let rafId = 0;

  function clearScriptLights() {
    while (scriptLights.length) {
      const l = scriptLights.pop();
      scene.remove(l);
      l.dispose?.();
    }
  }

  function applyBobScriptLights(scriptText) {
    clearScriptLights();
    if (!scriptText || !modelRoot) return;
    const s = modelRoot.scale.x || 1;
    const ox = modelRoot.position.x;
    const oy = modelRoot.position.y;
    const oz = modelRoot.position.z;

    const pointRegex = /light\s*\(\s*["']point["']([^)]*)\)/gi;
    let m;
    while ((m = pointRegex.exec(scriptText)) !== null) {
      const args = m[1];
      const atM = args.match(/at\s*=\s*\(\s*([-+]?\d*\.?\d+)\s*,\s*([-+]?\d*\.?\d+)\s*,\s*([-+]?\d*\.?\d+)\s*\)/);
      if (!atM) continue;
      const powM = args.match(/power\s*=\s*([-+]?\d*\.?\d+)/);
      const colM = args.match(/color\s*=\s*\(\s*([-+]?\d*\.?\d+)\s*,\s*([-+]?\d*\.?\d+)\s*,\s*([-+]?\d*\.?\d+)\s*\)/);
      const power = powM ? Number(powM[1]) : 80;
      const color = colM ? new THREE.Color(Number(colM[1]), Number(colM[2]), Number(colM[3])) : new THREE.Color('#ffe6c2');
      const pt = new THREE.PointLight(color, Math.min(Math.max(power * 0.055, 0.8), 14), 14, 2);
      pt.position.set(Number(atM[1]) * s + ox, Number(atM[3]) * s + oy, -Number(atM[2]) * s + oz);
      pt.castShadow = true;
      pt.shadow.mapSize.set(1024, 1024);
      pt.shadow.bias = -0.0004;
      pt.shadow.normalBias = 0.02;
      scene.add(pt);
      scriptLights.push(pt);
    }

    // Also parse Bob light("area", at=..., look=..., size=..., power=..., color=...) -> LTC RectAreaLight + soft SpotLight
    const areaRegex = /light\s*\(\s*["']area["']([^)]*(?:\([^)]*\)[^)]*)*)\)/gi;
    while ((m = areaRegex.exec(scriptText)) !== null) {
      const args = m[1];
      const atM = args.match(/at\s*=\s*\(\s*([-+]?\d*\.?\d+)\s*,\s*([-+]?\d*\.?\d+)\s*,\s*([-+]?\d*\.?\d+)\s*\)/);
      if (!atM) continue;
      const lookM = args.match(/look\s*=\s*\(\s*([-+]?\d*\.?\d+)\s*,\s*([-+]?\d*\.?\d+)\s*,\s*([-+]?\d*\.?\d+)\s*\)/);
      const sizePairM = args.match(/size\s*=\s*\(\s*([-+]?\d*\.?\d+)\s*,\s*([-+]?\d*\.?\d+)\s*\)/);
      const sizeSingleM = args.match(/size\s*=\s*([-+]?\d*\.?\d+)/);
      const powM = args.match(/power\s*=\s*([-+]?\d*\.?\d+)/);
      const colM = args.match(/color\s*=\s*\(\s*([-+]?\d*\.?\d+)\s*,\s*([-+]?\d*\.?\d+)\s*,\s*([-+]?\d*\.?\d+)\s*\)/);

      const w = sizePairM ? Number(sizePairM[1]) * s : (sizeSingleM ? Number(sizeSingleM[1]) * s : 2.0 * s);
      const h = sizePairM ? Number(sizePairM[2]) * s : w;
      const power = powM ? Number(powM[1]) : 400;
      const color = colM ? new THREE.Color(Number(colM[1]), Number(colM[2]), Number(colM[3])) : new THREE.Color('#fff4e4');

      const pos = new THREE.Vector3(Number(atM[1]) * s + ox, Number(atM[3]) * s + oy, -Number(atM[2]) * s + oz);
      const target = lookM
        ? new THREE.Vector3(Number(lookM[1]) * s + ox, Number(lookM[3]) * s + oy, -Number(lookM[2]) * s + oz)
        : new THREE.Vector3(ox, oy, oz);

      const rect = new THREE.RectAreaLight(color, Math.min(Math.max(power * 0.008, 1.0), 12), Math.max(0.4, w), Math.max(0.4, h));
      rect.position.copy(pos);
      rect.lookAt(target);
      scene.add(rect);
      scriptLights.push(rect);

      // Pair with a soft wide SpotLight for grounded PCSS shadow casting through windows
      const fillSpot = new THREE.SpotLight(color, Math.min(Math.max(power * 0.04, 2.0), 32), 20, Math.PI * 0.42, 0.85, 1.5);
      fillSpot.position.copy(pos);
      fillSpot.target.position.copy(target);
      fillSpot.castShadow = true;
      fillSpot.shadow.mapSize.set(1024, 1024);
      fillSpot.shadow.bias = -0.0004;
      fillSpot.shadow.normalBias = 0.02;
      fillSpot.shadow.radius = 3.5;
      fillSpot.shadow.filterNode = pcss.spotFilterNode;
      scene.add(fillSpot, fillSpot.target);
      scriptLights.push(fillSpot, fillSpot.target);
    }
  }

  function parseBobCamera(scriptText) {
    if (!scriptText) return null;
    const m = scriptText.match(
      /camera\s*\(\s*\(\s*([-+]?\d*\.?\d+)\s*,\s*([-+]?\d*\.?\d+)\s*,\s*([-+]?\d*\.?\d+)\s*\)\s*,\s*\(\s*([-+]?\d*\.?\d+)\s*,\s*([-+]?\d*\.?\d+)\s*,\s*([-+]?\d*\.?\d+)\s*\)(?:[^)]*?fov\s*=\s*([-+]?\d*\.?\d+))?/i
    );
    if (!m) return null;
    return {
      at: [Number(m[1]), Number(m[2]), Number(m[3])],
      look: [Number(m[4]), Number(m[5]), Number(m[6])],
      fov: m[7] ? Number(m[7]) : 40,
    };
  }

  function applyBobScriptCamera(scriptText) {
    const parsed = parseBobCamera(scriptText);
    if (!parsed || !modelRoot) return false;
    const s = modelRoot.scale.x || 1;
    const ox = modelRoot.position.x;
    const oy = modelRoot.position.y;
    const oz = modelRoot.position.z;
    // Bob Z-up (x, y, z) -> glTF/Three.js Y-up (x, z, -y)
    camera.position.set(
      parsed.at[0] * s + ox,
      parsed.at[2] * s + oy,
      -parsed.at[1] * s + oz
    );
    controls.target.set(
      parsed.look[0] * s + ox,
      parsed.look[2] * s + oy,
      -parsed.look[1] * s + oz
    );
    camera.fov = Math.min(Math.max(parsed.fov, 15), 90);
    camera.updateProjectionMatrix();
    controls.update();
    pipeline.resetTemporalHistory();
    return true;
  }

  controls.addEventListener('change', () => {
    pipeline.notifySceneChanged(3);
  });

  async function loadGlbUrl(blobUrl, scriptText = '') {
    if (!blobUrl) return;
    lastLoadedUrl = blobUrl;
    if (scriptText) lastScriptText = scriptText;
    report(`載入模型至 ${isWebGPUActive ? 'WebGPU' : 'WebGL2'} Real-Time GI 引擎...`);

    const gltf = await new Promise((resolve, reject) => {
      gltfLoader.load(blobUrl, resolve, undefined, reject);
    });

    if (modelRoot) {
      scene.remove(modelRoot);
      modelRoot.traverse((obj) => {
        if (obj.isMesh) {
          obj.geometry?.dispose?.();
        }
      });
    }

    modelRoot = gltf.scene;
    modelRoot.traverse((obj) => {
      if (!obj.isMesh) return;
      obj.castShadow = true;
      obj.receiveShadow = true;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        if (!m) continue;
        m.shadowSide = THREE.DoubleSide;
        if ('envMapIntensity' in m) {
          const isGlossy = (m.metalness ?? 0) > 0.25 || (m.roughness ?? 1) < 0.5;
          m.envMapIntensity = isGlossy ? 1.25 : 0.32;
        }
        m.needsUpdate = true;
      }
    });

    scene.add(modelRoot);

    try {
      const analyzed = analyzeRoomGeometry(modelRoot);
      currentMetrics = {
        floorY: analyzed.floorY ?? 0,
        ceilingY: analyzed.ceilingY ?? 2.8,
        roomHeight: analyzed.roomHeight ?? 2.8,
        sceneRadius: Math.max(1.5, analyzed.sceneRadius ?? 4),
        architectureType: analyzed.architectureType || 'interior',
      };
    } catch {
      const box = new THREE.Box3().setFromObject(modelRoot);
      const size = box.getSize(new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());
      modelRoot.position.sub(center);
      currentMetrics = {
        floorY: -size.y * 0.5,
        ceilingY: size.y * 0.5,
        roomHeight: Math.max(1.2, size.y),
        sceneRadius: Math.max(1.5, Math.max(size.x, size.y, size.z) * 0.6),
        architectureType: 'interior',
      };
    }

    // Frame camera: prefer exact Bob script camera() so SSGI matches Fast/Path-Traced 1:1
    if (!applyBobScriptCamera(lastScriptText)) {
      const r = currentMetrics.sceneRadius;
      camera.position.set(r * 1.45, currentMetrics.floorY + r * 1.15, r * 1.55);
      controls.target.set(0, currentMetrics.floorY + currentMetrics.roomHeight * 0.35, 0);
      controls.update();
    }

    updateSun();
    applyBobScriptLights(lastScriptText);
    pipeline.resetTemporalHistory();
    report(`⚡ Real-Time GI 就緒 (${isWebGPUActive ? 'WebGPU' : 'WebGL2'} SSGI + PCSS)`);
  }

  function resize() {
    const w = Math.max(container.clientWidth, 320);
    const h = Math.max(container.clientHeight, 240);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
    pipeline.resetTemporalHistory();
  }

  const ro = new ResizeObserver(() => {
    if (active) resize();
  });
  ro.observe(container);

  function frameLoop() {
    if (!active) return;
    rafId = requestAnimationFrame(frameLoop);
    controls.update();
    pipeline.renderPipeline.render();
  }

  return {
    isWebGPUActive,
    loadGlbUrl,
    getLastLoadedUrl: () => lastLoadedUrl,
    resize,
    setActive(isOn) {
      if (active === isOn) return;
      active = isOn;
      if (active) {
        resize();
        pipeline.resetTemporalHistory();
        frameLoop();
      } else if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    },
    setSSGIEnabled(enabled) {
      pipeline.ssgiEnabledNode.value = enabled ? 1 : 0;
      pipeline.notifySceneChanged(4);
    },
    setSSREnabled(enabled) {
      pipeline.setSSREnabled(Boolean(enabled));
      pipeline.notifySceneChanged(4);
    },
    setSSRStrength(val) {
      pipeline.setSSRStrength(Number(val));
      pipeline.notifySceneChanged(4);
    },
    setGIIntensity(val) {
      pipeline.setGIIntensity(Number(val));
      pipeline.notifySceneChanged(4);
    },
    setTimeOfDay(hour) {
      applySky(Number(hour));
    },
    setSunAzimuth(deg) {
      currentAzimuthDeg = Number(deg);
      updateSun();
    },
    setSunIntensity(val) {
      currentSunIntensity = Number(val);
      updateSun();
    },
    setExposure(val) {
      renderer.toneMappingExposure = Number(val);
    },
    setPCSSEnabled(enabled) {
      pcss.setEnabled(Boolean(enabled));
      pipeline.notifySceneChanged(4);
    },
    setDebugView(mode) {
      pipeline.debugViewNode.value = Number(mode) || 0;
    },
    addCeilingSpot() {
      const idx = spotLights.length;
      const spread = Math.min(currentMetrics.sceneRadius * 0.45, 2.2);
      const angle = idx * 2.1;
      const r = idx === 0 ? 0 : spread * 0.65;
      const pos = new THREE.Vector3(
        Math.cos(angle) * r,
        currentMetrics.ceilingY - 0.05,
        Math.sin(angle) * r
      );
      const item = new SpotLightItem(lightContext, {
        position: pos,
        color: '#ffe0b2',
        intensity: 8.0,
      });
      spotLights.push(item);
      pipeline.notifySceneChanged(6);
      return spotLights.length;
    },
    addCeilingArea() {
      const idx = areaLights.length;
      const offsetZ = (idx % 2 === 0 ? -1 : 1) * Math.min(currentMetrics.sceneRadius * 0.35, 1.5);
      const item = new AreaLightItem(lightContext, {
        position: new THREE.Vector3(0, currentMetrics.ceilingY - 0.08, offsetZ),
        color: '#ffe4bd',
        intensity: 3.2,
        width: Math.min(3.0, Math.max(1.2, currentMetrics.sceneRadius * 0.8)),
        height: 0.22,
      });
      areaLights.push(item);
      pipeline.notifySceneChanged(6);
      return areaLights.length;
    },
    clearLights() {
      while (spotLights.length) spotLights.pop().dispose();
      while (areaLights.length) areaLights.pop().dispose();
      pipeline.notifySceneChanged(6);
    },
    syncScriptCamera(scriptText) {
      if (scriptText) lastScriptText = scriptText;
      return applyBobScriptCamera(lastScriptText);
    },
  };
}
