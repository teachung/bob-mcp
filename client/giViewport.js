import * as THREE from 'three/webgpu';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RectAreaLightTexturesLib } from 'three/addons/lights/RectAreaLightTexturesLib.js';
import { createSSGIRenderPipeline } from './lighting/pipeline.js';
import { createPCSSShadowController } from './lighting/pcssShadow.js';
import { createProceduralSkyTexture } from './lighting/environment.js';
import { analyzeRoomGeometry } from './lighting/roomAnalysis.js';
import { SpotLightItem, AreaLightItem } from './lighting/lightRig.js';
import { createMirrorShowcase } from './lighting/mirrors.js';
import { applyProceduralBobTextures } from './lighting/proceduralTextures.js';
import { generatePbrMapsFromImageSource, applyPbrPackToMatchingMeshes } from './lighting/pbrGenerator.js';
import { reflector, vec3 } from 'three/tsl';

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
      ssrBlur: 0.78,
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
  const planarMirrorMeshes = [];
  const customPbrOverrides = new Map(); // targetKeyword -> { textures, normalScale }
  let mirrorShowcase = null;
  let mirrorShowcaseVisible = false;
  let clayMode = false;
  let active = false;
  let rafId = 0;

  const clayMaterial = new THREE.MeshStandardMaterial({
    color: 0xe8e6e2,
    roughness: 0.88,
    metalness: 0.0,
    envMapIntensity: 0.25,
  });
  clayMaterial.shadowSide = THREE.DoubleSide;

  function applyClayMode(enabled) {
    clayMode = Boolean(enabled);
    if (!modelRoot) return;
    modelRoot.traverse((obj) => {
      if (!obj.isMesh) return;
      if (planarMirrorMeshes.includes(obj)) return;
      if (clayMode) {
        if (!obj.userData._origMaterial) {
          obj.userData._origMaterial = obj.material;
        }
        // Keep emissive lamp bulbs glowing in Clay mode
        const mats = Array.isArray(obj.userData._origMaterial)
          ? obj.userData._origMaterial
          : [obj.userData._origMaterial];
        const isEmissive = mats.some((m) => m && (m.emissiveIntensity ?? 0) > 0.5 && m.emissive && (m.emissive.r + m.emissive.g + m.emissive.b) > 0.1);
        if (!isEmissive) {
          obj.material = clayMaterial;
        }
      } else if (obj.userData._origMaterial) {
        obj.material = obj.userData._origMaterial;
      }
    });
    roomCubeDirty = true;
    mirrorShowcase?.markDirty();
    pipeline.resetTemporalHistory();
  }

  // Real-time 360° interior CubeCamera so brass, chrome, gold & glossy Bob objects reflect the real room!
  const roomCubeRT = new THREE.CubeRenderTarget(256, {
    type: THREE.HalfFloatType,
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter,
  });
  const roomCubeCamera = new THREE.CubeCamera(0.1, 45, roomCubeRT);
  let roomCubeDirty = true;

  function updateRoomCubeReflection() {
    if (!roomCubeDirty || !modelRoot) return;
    roomCubeDirty = false;

    const cx = 0;
    const cy = currentMetrics.floorY + currentMetrics.roomHeight * 0.42;
    const cz = 0;
    roomCubeCamera.position.set(cx, cy, cz);

    const hidden = [];
    for (const pm of planarMirrorMeshes) {
      if (pm && pm.visible) {
        pm.visible = false;
        hidden.push(pm);
      }
    }
    if (mirrorShowcase?.mirrorGroup?.visible) {
      mirrorShowcase.mirrorGroup.visible = false;
      hidden.push(mirrorShowcase.mirrorGroup);
    }

    const prevMRT = renderer.getMRT ? renderer.getMRT() : null;
    const prevTarget = renderer.getRenderTarget ? renderer.getRenderTarget() : null;
    const prevAutoClear = renderer.autoClear;
    try {
      if (renderer.setMRT) renderer.setMRT(null);
      renderer.autoClear = true;
      roomCubeCamera.update(renderer, scene);
    } catch (err) {
      console.warn('[BobGI] Room CubeCamera update skipped:', err);
    } finally {
      if (renderer.setMRT) renderer.setMRT(prevMRT);
      if (renderer.setRenderTarget) renderer.setRenderTarget(prevTarget);
      renderer.autoClear = prevAutoClear;
      for (const obj of hidden) obj.visible = true;
    }
  }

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
    planarMirrorMeshes.length = 0;
    modelRoot.traverse((obj) => {
      if (!obj.isMesh) return;
      obj.castShadow = true;
      obj.receiveShadow = true;

      // Any Bob mesh named mirror* / *鏡* gets a true WebGPU TSL planar reflector!
      const isNamedMirror = /mirror|鏡/i.test(obj.name || '');
      if (isNamedMirror) {
        const refl = reflector({ resolutionScale: 0.75, bounces: false });
        const mirrorMat = new THREE.MeshStandardNodeMaterial({
          color: 0x040505,
          metalness: 1.0,
          roughness: 0.015,
        });
        mirrorMat.emissiveNode = refl.rgb.mul(vec3(0.95, 0.96, 0.95));
        obj.material = mirrorMat;
        obj.add(refl.target);
        obj.castShadow = false;
        planarMirrorMeshes.push(obj);
        return;
      }

      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        if (!m) continue;
        m.shadowSide = THREE.DoubleSide;
        applyProceduralBobTextures(obj, m);
        const isMetallic = (m.metalness ?? 0) > 0.35;
        const isGlossy = isMetallic || (m.roughness ?? 1) < 0.45;
        if (isMetallic) {
          // True 360° real-time room reflection on chrome, brass, gold, steel!
          m.envMap = roomCubeRT.texture;
          m.envMapIntensity = 1.35;
        } else if ('envMapIntensity' in m) {
          m.envMapIntensity = isGlossy ? 1.1 : 0.32;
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
    for (const [kw, entry] of customPbrOverrides.entries()) {
      applyPbrPackToMatchingMeshes(modelRoot, kw, entry.textures, entry.normalScale);
    }
    if (clayMode) applyClayMode(true);
    roomCubeDirty = true;
    mirrorShowcase?.markDirty();
    pipeline.resetTemporalHistory();
    report(`⚡ Real-Time GI 就緒 (${isWebGPUActive ? 'WebGPU' : 'WebGL2'} SSGI + SSR + 真鏡面)`);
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
    updateRoomCubeReflection();
    if (mirrorShowcase && mirrorShowcaseVisible) {
      mirrorShowcase.updateSphereReflection(renderer, scene);
    }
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
    setSSRBlur(val) {
      pipeline.setSSRBlur(Number(val));
      pipeline.notifySceneChanged(4);
    },
    setGIIntensity(val) {
      pipeline.setGIIntensity(Number(val));
      pipeline.notifySceneChanged(4);
    },
    setTimeOfDay(hour) {
      applySky(Number(hour));
      roomCubeDirty = true;
      mirrorShowcase?.markDirty();
    },
    setSunAzimuth(deg) {
      currentAzimuthDeg = Number(deg);
      updateSun();
      roomCubeDirty = true;
      mirrorShowcase?.markDirty();
    },
    setSunIntensity(val) {
      currentSunIntensity = Number(val);
      updateSun();
      roomCubeDirty = true;
      mirrorShowcase?.markDirty();
    },
    setExposure(val) {
      renderer.toneMappingExposure = Number(val);
    },
    setPCSSEnabled(enabled) {
      pcss.setEnabled(Boolean(enabled));
      pipeline.notifySceneChanged(4);
    },
    setDebugView(mode) {
      if (mode === 'clay') {
        applyClayMode(true);
        pipeline.debugViewNode.value = 0;
        pipeline.setSSREnabled(false);
      } else {
        if (clayMode) {
          applyClayMode(false);
          const ssrChk = document.getElementById('giSsrToggle');
          pipeline.setSSREnabled(ssrChk ? ssrChk.checked : true);
        }
        pipeline.debugViewNode.value = Number(mode) || 0;
      }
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
      roomCubeDirty = true;
      mirrorShowcase?.markDirty();
      pipeline.notifySceneChanged(6);
    },
    toggleMirrorShowcase() {
      if (!mirrorShowcase) {
        mirrorShowcase = createMirrorShowcase(currentMetrics);
        // Place mirror ball & framed mirror neatly inside the room facing the camera
        const fy = currentMetrics.floorY ?? -1.45;
        mirrorShowcase.sphereGroup.position.set(0.85, fy, 0.55);
        mirrorShowcase.mirrorGroup.position.set(1.55, fy + 1.35, -2.28);
        mirrorShowcase.mirrorGroup.rotation.y = 0;
        scene.add(mirrorShowcase.sphereGroup, mirrorShowcase.mirrorGroup);
      }
      mirrorShowcaseVisible = !mirrorShowcaseVisible;
      mirrorShowcase.setVisible(mirrorShowcaseVisible);
      roomCubeDirty = true;
      pipeline.notifySceneChanged(6);
      return mirrorShowcaseVisible;
    },
    syncScriptCamera(scriptText) {
      if (scriptText) lastScriptText = scriptText;
      return applyBobScriptCamera(lastScriptText);
    },
    listMeshNames() {
      if (!modelRoot) return [];
      const names = new Set();
      modelRoot.traverse((obj) => {
        if (obj.isMesh && obj.name) names.add(obj.name);
      });
      return Array.from(names);
    },
    async generatePbrFromSource(imageSource, opts) {
      return await generatePbrMapsFromImageSource(imageSource, opts);
    },
    applyCustomPbr(targetKeyword, textures, normalScale = 0.75) {
      const kw = String(targetKeyword || 'all').trim();
      customPbrOverrides.set(kw, { textures, normalScale });
      const count = modelRoot ? applyPbrPackToMatchingMeshes(modelRoot, kw, textures, normalScale) : 0;
      roomCubeDirty = true;
      mirrorShowcase?.markDirty();
      pipeline.resetTemporalHistory();
      return count;
    },
    clearCustomPbr() {
      customPbrOverrides.clear();
    },
  };
}
