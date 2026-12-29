import * as THREE from 'three/webgpu';
import {
  RenderTarget,
  Vector2,
  TempNode,
  NodeUpdateType,
  QuadMesh,
  NodeMaterial,
  RendererUtils,
  HalfFloatType
} from 'three/webgpu';
import {
  pass,
  mrt,
  output,
  normalView,
  diffuseColor,
  velocity,
  metalness,
  roughness,
  vec2,
  vec3,
  vec4,
  float,
  mix,
  clamp,
  abs,
  dot,
  exp,
  pow,
  max,
  sqrt,
  length,
  smoothstep,
  luminance,
  getViewPosition,
  convertToTexture,
  passTexture,
  texture,
  nodeObject,
  Fn,
  uv,
  uniform,
  renderOutput
} from 'three/tsl';
import { ssgi } from 'three/addons/tsl/display/SSGINode.js';
import { ssr } from 'three/addons/tsl/display/SSRNode.js';
import { premultipliedGaussianBlur } from 'three/addons/tsl/display/GaussianBlurNode.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { traa } from 'three/addons/tsl/display/TRAANode.js';
import { fxaa } from 'three/addons/tsl/display/FXAANode.js';

const _quadMesh = /*@__PURE__*/ new QuadMesh();
const _size = /*@__PURE__*/ new Vector2();
let _rendererState;

/**
 * Reprojected Temporal GI + AO Accumulation Pass (SVGF Stage 1).
 * Packs firefly-clamped raw SSGI (rgb) and AO (a) into a single HalfFloat history buffer,
 * reprojecting via screen-space motion vectors so rotated multi-frame SSGI slices integrate
 * smoothly (~14x effective ray count when still) while reacting immediately when camera,
 * boxes, or lights move (zero ghosting trails).
 */
class TemporalAccumNode extends TempNode {
  constructor(rawGINode, rawAONode, depthNode, velocityNode) {
    super('vec4');
    this.rawGINode = convertToTexture(rawGINode);
    this.rawAONode = convertToTexture(rawAONode);
    this.depthNode = nodeObject(depthNode);
    this.velocityNode = nodeObject(velocityNode);

    this._blendAlpha = uniform(1.0);
    this._resetHistory = true;
    this._fastFrames = 0;

    this._resolveRT = new RenderTarget(1, 1, { depthBuffer: false, type: HalfFloatType });
    this._resolveRT.texture.name = 'SSGI_TemporalResolve';
    this._historyRT = new RenderTarget(1, 1, { depthBuffer: false, type: HalfFloatType });
    this._historyRT.texture.name = 'SSGI_TemporalHistory';

    this._historyTexNode = texture(this._historyRT.texture);
    this._material = new NodeMaterial();
    this._material.name = 'SSGI_TemporalAccum';

    this._textureNode = passTexture(this, this._resolveRT.texture);
    this.updateBeforeType = NodeUpdateType.FRAME;
  }

  getTextureNode() {
    return this._textureNode;
  }

  resetHistory() {
    this._resetHistory = true;
  }

  boostConvergence(frames = 5) {
    this._fastFrames = Math.max(this._fastFrames, frames);
  }

  updateBefore(frame) {
    if (this.rawGINode.isPassTextureNode === true && this.rawGINode.passNode) {
      frame.updateBeforeNode(this.rawGINode.passNode);
    }

    const { renderer } = frame;
    const map = this.rawGINode.value;
    let width = map?.image?.width ?? 0;
    let height = map?.image?.height ?? 0;
    if (width <= 1 || height <= 1) {
      const dbSize = renderer.getDrawingBufferSize(_size);
      width = Math.max(1, dbSize.width);
      height = Math.max(1, dbSize.height);
    }

    const needsResize = this._resolveRT.width !== width || this._resolveRT.height !== height;
    if (needsResize) {
      this._resolveRT.setSize(width, height);
      this._historyRT.setSize(width, height);
      this._resetHistory = true;
    }

    if (this._resetHistory) {
      this._blendAlpha.value = 1.0;
      this._resetHistory = false;
    } else if (this._fastFrames > 0) {
      this._blendAlpha.value = 0.38;
      this._fastFrames--;
    } else {
      this._blendAlpha.value = 0.08;
    }

    _rendererState = RendererUtils.resetRendererState(renderer, _rendererState);
    if (needsResize) {
      renderer.initRenderTarget(this._historyRT);
      renderer.initRenderTarget(this._resolveRT);
    }
    renderer.setRenderTarget(this._resolveRT);
    _quadMesh.material = this._material;
    _quadMesh.name = 'SSGI_TemporalAccum';
    _quadMesh.render(renderer);
    renderer.setRenderTarget(null);

    renderer.copyTextureToTexture(this._resolveRT.texture, this._historyRT.texture);
    RendererUtils.restoreRendererState(renderer, _rendererState);
  }

  setup(builder) {
    const properties = builder.getNodeProperties(this);
    if (this.rawGINode.isPassTextureNode === true && this.rawGINode.passNode) {
      properties.giPass = this.rawGINode.passNode;
    }
    if (this.rawAONode.isPassTextureNode === true && this.rawAONode.passNode) {
      properties.aoPass = this.rawAONode.passNode;
    }
    if (this.depthNode.isPassTextureNode === true && this.depthNode.passNode) {
      properties.depthPass = this.depthNode.passNode;
    }
    if (this.velocityNode.isPassTextureNode === true && this.velocityNode.passNode) {
      properties.velocityPass = this.velocityNode.passNode;
    }

    const uvNode = uv();
    const maxFireflyLuma = 3.2;

    const accumFn = Fn(() => {
      const centerDepth = this.depthNode.sample(uvNode).r.toConst();
      const rawGI = this.rawGINode.sample(uvNode).rgb.max(0).toVar();
      const rawAO = this.rawAONode.sample(uvNode).r.clamp(0.0, 1.0).toConst();

      // Soft firefly clamp before temporal accumulation so 1-pixel specular spikes never linger
      const giLum = luminance(rawGI).toConst();
      const clampScale = giLum.greaterThan(maxFireflyLuma).select(
        float(maxFireflyLuma).div(max(giLum, 1e-4)),
        float(1.0)
      );
      rawGI.mulAssign(clampScale);

      const currentSample = vec4(rawGI, rawAO).toConst();

      // Motion-vector reprojection (exact TRAANode NDC -> UV convention)
      const vel = this.velocityNode.sample(uvNode).xy;
      const offsetUV = vel.mul(vec2(0.5, -0.5));
      const historyUV = uvNode.sub(offsetUV);

      const inBounds = historyUV.x.greaterThanEqual(0.002)
        .and(historyUV.x.lessThanEqual(0.998))
        .and(historyUV.y.greaterThanEqual(0.002))
        .and(historyUV.y.lessThanEqual(0.998))
        .and(centerDepth.lessThan(0.9999));

      const historySample = this._historyTexNode.sample(clamp(historyUV, 0.001, 0.999)).max(0);

      // Boost blend weight when pixels move rapidly (camera orbit or dragged objects) to prevent trails
      const motionSpeed = length(offsetUV);
      const motionAlpha = mix(this._blendAlpha, float(0.55), smoothstep(0.0008, 0.022, motionSpeed));
      const alpha = inBounds.select(motionAlpha, float(1.0));

      return mix(historySample, currentSample, alpha);
    });

    this._material.fragmentNode = accumFn().context(builder.getSharedContext());
    this._material.needsUpdate = true;
    return this._textureNode;
  }

  dispose() {
    this._resolveRT.dispose();
    this._historyRT.dispose();
    this._material.dispose();
  }
}

/**
 * Multi-scale Edge-Preserving À-Trous Wavelet Denoiser (SVGF Stage 2) for SSGI & AO.
 * Uses view-space plane distance and surface normals to smooth Monte Carlo GI/AO noise
 * across flat walls, ceilings, and floors while keeping 90° corners and box edges razor-sharp.
 * Runs identically on WebGPU and WebGL2 via Three.js TSL.
 */
class ATrousDenoiseNode extends TempNode {
  constructor(inputNode, depthNode, packedNormalNode, camera, options = {}) {
    super('vec4');
    this.inputNode = convertToTexture(inputNode);
    this.depthNode = nodeObject(depthNode);
    this.packedNormalNode = nodeObject(packedNormalNode);
    this.camera = camera;

    this.stepSize = options.stepSize ?? 1;
    this.passName = options.name ?? `ATrousDenoise_step${this.stepSize}`;
    this.depthPhi = uniform(options.depthPhi ?? 0.16);
    this.normalPhi = uniform(options.normalPhi ?? 32.0);
    this.lumaPhi = uniform(options.lumaPhi ?? 50.0);
    this.ignoreLuma = options.ignoreLuma ?? false;
    this.maxOutputLuma = options.maxOutputLuma ?? 0;

    this._invSize = uniform(new Vector2(1 / 1280, 1 / 720));
    this._cameraProjectionMatrixInverse = uniform(camera.projectionMatrixInverse.clone());

    this._renderTarget = new RenderTarget(1, 1, { depthBuffer: false, type: HalfFloatType });
    this._renderTarget.texture.name = this.passName;

    this._material = new NodeMaterial();
    this._material.name = this.passName;

    this._textureNode = passTexture(this, this._renderTarget.texture);
    this.updateBeforeType = NodeUpdateType.FRAME;
  }

  getTextureNode() {
    return this._textureNode;
  }

  updateBefore(frame) {
    // Ensure upstream pass (TemporalAccumNode or prior ATrous pass) renders first in this frame
    if (this.inputNode.isPassTextureNode === true && this.inputNode.passNode) {
      frame.updateBeforeNode(this.inputNode.passNode);
    }

    const { renderer } = frame;
    const map = this.inputNode.value;
    let width = map?.image?.width ?? 0;
    let height = map?.image?.height ?? 0;
    if (width <= 1 || height <= 1) {
      const dbSize = renderer.getDrawingBufferSize(_size);
      width = Math.max(1, dbSize.width);
      height = Math.max(1, dbSize.height);
    }

    if (this._renderTarget.width !== width || this._renderTarget.height !== height) {
      this._renderTarget.setSize(width, height);
    }

    this._invSize.value.set(1 / width, 1 / height);
    this._cameraProjectionMatrixInverse.value.copy(this.camera.projectionMatrixInverse);

    _rendererState = RendererUtils.resetRendererState(renderer, _rendererState);
    renderer.setRenderTarget(this._renderTarget);
    _quadMesh.material = this._material;
    _quadMesh.name = this.passName;
    _quadMesh.render(renderer);
    renderer.setRenderTarget(null);
    RendererUtils.restoreRendererState(renderer, _rendererState);
  }

  setup(builder) {
    // Ensure upstream PassNodes (TemporalAccumNode, prior ATrous passes, scenePass) are built
    // during setup BEFORE any updateBefore() runs on frame 1 (prevents empty SSGI shader MRT mismatch on WebGPU)
    const properties = builder.getNodeProperties(this);
    if (this.inputNode.isPassTextureNode === true && this.inputNode.passNode) {
      properties.inputPass = this.inputNode.passNode;
    }
    if (this.depthNode.isPassTextureNode === true && this.depthNode.passNode) {
      properties.depthPass = this.depthNode.passNode;
    }
    if (this.packedNormalNode.isPassTextureNode === true && this.packedNormalNode.passNode) {
      properties.normalPass = this.packedNormalNode.passNode;
    }

    const uvNode = uv();
    const step = this.stepSize;
    const maxLuma = this.maxOutputLuma;
    const ignoreLuma = this.ignoreLuma;

    const sampleInput = (sampleUv) => this.inputNode.sample(sampleUv);
    const sampleDepth = (sampleUv) => this.depthNode.sample(sampleUv).r;
    // Signed view-space normals stored directly in HalfFloat MRT; guard zero-length skybox normals against NaN
    const sampleNormal = (sampleUv) => {
      const raw = this.packedNormalNode.sample(sampleUv).rgb;
      const lenSq = dot(raw, raw);
      return lenSq.greaterThan(1e-5).select(raw.div(sqrt(max(lenSq, 1e-5))), vec3(0.0, 0.0, 1.0));
    };

    // 3x3 B3-spline wavelet kernel weights: [1/4, 1/2, 1/4] outer product
    const taps = [
      [-1, -1, 0.0625], [0, -1, 0.125], [1, -1, 0.0625],
      [-1,  0, 0.125],  [0,  0, 0.25],  [1,  0, 0.125],
      [-1,  1, 0.0625], [0,  1, 0.125], [1,  1, 0.0625]
    ];

    const filterFn = Fn(() => {
      const centerDepth = sampleDepth(uvNode).toConst();
      const centerColor = sampleInput(uvNode).max(0).toVar();

      if (maxLuma > 0) {
        const cLum = luminance(centerColor.rgb).toConst();
        const cScale = cLum.greaterThan(maxLuma).select(float(maxLuma).div(max(cLum, 1e-4)), float(1.0));
        centerColor.rgb.mulAssign(cScale);
      }

      const viewNormal = sampleNormal(uvNode).toConst();
      const viewPosition = getViewPosition(uvNode, centerDepth, this._cameraProjectionMatrixInverse).toConst();
      const centerLuma = luminance(centerColor.rgb).toConst();
      const distScale = max(abs(viewPosition.z).mul(0.06), 0.04).toConst();

      const colorSum = centerColor.mul(0.25).toVar();
      const weightSum = float(0.25).toVar();

      for (let i = 0; i < taps.length; i++) {
        const [dx, dy, spatialW] = taps[i];
        if (dx === 0 && dy === 0) continue;

        const offset = vec2(dx * step, dy * step).mul(this._invSize);
        const sampleUv = clamp(uvNode.add(offset), 0.001, 0.999);

        const nDepth = sampleDepth(sampleUv);
        const nColor = sampleInput(sampleUv).max(0).toVar();
        if (maxLuma > 0) {
          const nLum = luminance(nColor.rgb);
          const nScale = nLum.greaterThan(maxLuma).select(float(maxLuma).div(max(nLum, 1e-4)), float(1.0));
          nColor.rgb.mulAssign(nScale);
        }

        const nNormal = sampleNormal(sampleUv);
        const nViewPos = getViewPosition(sampleUv, nDepth, this._cameraProjectionMatrixInverse);

        // Zero weight on skybox background pixels
        const validMask = nDepth.lessThan(0.9999).and(centerDepth.lessThan(0.9999)).select(float(1.0), float(0.0));

        // View-space plane distance (0 along flat coplanar walls/floors, sharp across corners/edges)
        const planeDist = abs(dot(nViewPos.sub(viewPosition), viewNormal));
        const depthW = exp(planeDist.div(this.depthPhi.mul(distScale.add(1.0))).negate());

        // Normal similarity (strictly positive base avoids pow(0.0, phi) NaN on WebGL2/ANGLE drivers)
        const normalW = pow(max(dot(viewNormal, nNormal), 1e-4), this.normalPhi);

        let w = float(spatialW).mul(validMask).mul(depthW).mul(normalW);
        if (!ignoreLuma) {
          const lumaDiff = abs(luminance(nColor.rgb).sub(centerLuma));
          const lumaW = exp(lumaDiff.div(this.lumaPhi).negate());
          w = w.mul(lumaW);
        }

        colorSum.addAssign(nColor.mul(w));
        weightSum.addAssign(w);
      }

      return colorSum.div(max(weightSum, 0.0001));
    });

    this._material.fragmentNode = filterFn().context(builder.getSharedContext());
    this._material.needsUpdate = true;

    return this._textureNode;
  }

  dispose() {
    this._renderTarget.dispose();
    this._material.dispose();
  }
}

/**
 * Builds the unified physically-based SSGI + SVGF Temporal Accumulation +
 * 5-Pass Geometry-Guided À-Trous GI Denoiser + 3-Pass AO Denoiser +
 * Multi-Bounce Colored AO + Filmic Bloom + TRAA/FXAA RenderPipeline.
 * Runs identically on BOTH WebGPU and WebGL2 backends via Three.js r185 TSL!
 */
export function createSSGIRenderPipeline({ renderer, scene, camera, isWebGPUActive, initialParams }) {
  const renderPipeline = new THREE.RenderPipeline(renderer);
  renderPipeline.outputColorTransform = false;

  const scenePass = pass(scene, camera);
  // CRITICAL: Three.js r185 SSGINode reads signed view-space normals [-1, 1] directly
  // from the HalfFloatType MRT attachment (NOT packNormalToRGB [0, 1]!).
  scenePass.setMRT(
    mrt({
      output,
      diffuseColor,
      normal: normalView,
      velocity: vec4(velocity.xy, metalness, roughness)
    })
  );

  // Guarantee HalfFloatType on normal attachment so negative normal components (-Y ceiling, -X walls) are preserved
  const normalTex = scenePass.getTexture('normal');
  if (normalTex) normalTex.type = THREE.HalfFloatType;

  const colorNode = scenePass.getTextureNode('output');
  const diffuseNode = scenePass.getTextureNode('diffuseColor');
  const depthNode = scenePass.getTextureNode('depth');
  const velocityNode = scenePass.getTextureNode('velocity');
  const normalNode = scenePass.getTextureNode('normal');
  const metalnessNode = velocityNode.z;
  const roughnessNode = velocityNode.w;

  // 1. Physically Calibrated Screen-Space Global Illumination Pass
  const giPass = ssgi(colorNode, depthNode, normalNode, camera);

  // Use safe HalfFloat format if rg11b10ufloat is unavailable
  const supportsRG11B10 = isWebGPUActive
    ? (typeof renderer.hasFeature === 'function' ? renderer.hasFeature('rg11b10ufloat-renderable') : true)
    : false;

  if (!supportsRG11B10 && giPass._ssgiRenderTarget?.textures?.[1]) {
    giPass._ssgiRenderTarget.textures[1].type = THREE.HalfFloatType;
    giPass._ssgiRenderTarget.textures[1].format = THREE.RGBAFormat;
  }

  // Keep giPass.giIntensity = 1.0 internally so raw Monte Carlo noise isn't amplified before denoising.
  giPass.useScreenSpaceSampling.value = true;
  giPass.radius.value = initialParams.radius;
  giPass.thickness.value = initialParams.thickness;
  giPass.useLinearThickness.value = false;
  giPass.backfaceLighting.value = 0.25;
  giPass.expFactor.value = 1.45;
  giPass.aoIntensity.value = initialParams.aoIntensity;
  giPass.giIntensity.value = 1.0;
  giPass.sliceCount.value = initialParams.sliceCount;
  giPass.stepCount.value = initialParams.stepCount;
  giPass.useTemporalFiltering = true;
  giPass.resolutionScale = initialParams.resolutionScale;

  const rawAONode = giPass.getAONode();
  const rawGINode = giPass.getGINode();

  // 2. SVGF Stage 1: Reprojected Temporal Accumulation of Raw GI (rgb) + AO (a)
  const temporalAccum = new TemporalAccumNode(rawGINode, rawAONode, depthNode, velocityNode);
  const temporalTex = temporalAccum.getTextureNode();

  // 3. SVGF Stage 2: 5-Pass Pure Geometry-Guided À-Trous GI Denoiser (step = 1, 2, 4, 8, 16 -> 63x63 footprint)
  // Using pure plane-depth + normal stopping (ignoreLuma: true) completely eliminates cloudy low-frequency
  // blotches on flat walls while keeping 90° room corners and box edges razor-sharp!
  const giDenoise1 = new ATrousDenoiseNode(temporalTex, depthNode, normalNode, camera, {
    name: 'GI_ATrous_1',
    stepSize: 1,
    depthPhi: 0.14,
    normalPhi: 36.0,
    ignoreLuma: true
  });
  const giDenoise2 = new ATrousDenoiseNode(giDenoise1.getTextureNode(), depthNode, normalNode, camera, {
    name: 'GI_ATrous_2',
    stepSize: 2,
    depthPhi: 0.16,
    normalPhi: 34.0,
    ignoreLuma: true
  });
  const giDenoise3 = new ATrousDenoiseNode(giDenoise2.getTextureNode(), depthNode, normalNode, camera, {
    name: 'GI_ATrous_3',
    stepSize: 4,
    depthPhi: 0.18,
    normalPhi: 30.0,
    ignoreLuma: true
  });
  const giDenoise4 = new ATrousDenoiseNode(giDenoise3.getTextureNode(), depthNode, normalNode, camera, {
    name: 'GI_ATrous_4',
    stepSize: 8,
    depthPhi: 0.20,
    normalPhi: 26.0,
    ignoreLuma: true
  });
  const giDenoise5 = new ATrousDenoiseNode(giDenoise4.getTextureNode(), depthNode, normalNode, camera, {
    name: 'GI_ATrous_5',
    stepSize: 16,
    depthPhi: 0.24,
    normalPhi: 24.0,
    ignoreLuma: true
  });

  // 3-Pass Geometry-Guided À-Trous Denoiser for Contact AO (step = 1, 2, 4 -> tight corners, zero gray blotches)
  const aoDenoise1 = new ATrousDenoiseNode(temporalTex, depthNode, normalNode, camera, {
    name: 'AO_ATrous_1',
    stepSize: 1,
    depthPhi: 0.08,
    normalPhi: 38.0,
    ignoreLuma: true
  });
  const aoDenoise2 = new ATrousDenoiseNode(aoDenoise1.getTextureNode(), depthNode, normalNode, camera, {
    name: 'AO_ATrous_2',
    stepSize: 2,
    depthPhi: 0.10,
    normalPhi: 34.0,
    ignoreLuma: true
  });
  const aoDenoise3 = new ATrousDenoiseNode(aoDenoise2.getTextureNode(), depthNode, normalNode, camera, {
    name: 'AO_ATrous_3',
    stepSize: 4,
    depthPhi: 0.12,
    normalPhi: 30.0,
    ignoreLuma: true
  });

  const denoisedGINode = giDenoise5.getTextureNode();
  const denoisedAONode = aoDenoise3.getTextureNode();

  // 4. Real-Time Screen-Space Glossy Reflections (SSR) with physical roughness-driven satin blur
  // Boost dielectric blur mip so varnished wood floors & walnut tabletops have soft satin reflections
  // instead of razor-sharp mirror reflections, while true metals stay crisp!
  const ssrRoughness = mix(
    clamp(roughnessNode.mul(1.65).add(0.18), 0.0, 1.0),
    roughnessNode,
    metalnessNode
  );
  const ssrPass = ssr(colorNode, depthNode, normalNode, {
    camera,
    metalnessNode,
    roughnessNode: ssrRoughness,
    diffuseNode,
    reflectNonMetals: true,
    binaryRefine: true
  });
  ssrPass.blurQuality = 3;
  ssrPass.resolutionScale = initialParams.ssrResolutionScale ?? 0.75;
  if (ssrPass.maxDistance) ssrPass.maxDistance.value = 6.0;
  if (ssrPass.thickness) ssrPass.thickness.value = 0.22;
  if (ssrPass.opacity) ssrPass.opacity.value = 0.9;

  // 2-Pass wide Premultiplied Gaussian Blur on SSR so wood floors & tabletops get true silky satin-blur sheen!
  const ssrSoftBlur = premultipliedGaussianBlur(ssrPass, vec2(2.4, 2.4), 4);
  const ssrWideBlur = premultipliedGaussianBlur(ssrSoftBlur, vec2(4.2, 4.2), 5);

  // 5. Uniforms for real-time interactive control & debug buffer inspection
  const debugViewNode = uniform(0);
  const ssgiEnabledNode = uniform(initialParams.ssgiEnabled ? 1 : 0);
  const ssrEnabledNode = uniform(initialParams.ssrEnabled === false ? 0 : 1);
  const ssrStrengthNode = uniform(initialParams.ssrStrength ?? 0.85);
  const ssrBlurNode = uniform(initialParams.ssrBlur ?? 0.75);
  // Three.js SSGINode defaults to giIntensity=10 internally; scaling post-denoise by 2.6x gives rich
  // physical wall/floor-to-ceiling bounce while keeping denoising completely clean!
  const giGainNode = uniform(initialParams.giIntensity * 2.6);
  const bloomStrengthNode = uniform(0.06);

  // 6. Energy-Conserving Multi-Bounce Colored AO + Smooth Indirect GI + Glossy SSR Composite
  const rawColor = colorNode.rgb;
  const albedo = diffuseNode.rgb;
  const aoScalar = denoisedAONode.a.clamp(0.0, 1.0);
  const giColor = denoisedGINode.rgb.mul(giGainNode);

  // Jimenez multi-bounce colored AO approximation
  const multiBounceAO = vec3(aoScalar).add(albedo.mul(float(1.0).sub(aoScalar)).mul(0.32)).clamp(0.0, 1.0);

  // Preserve punch in direct sunlight pools while deepening shaded corners
  const directLuma = luminance(rawColor);
  const aoWeight = mix(float(1.0), float(0.45), smoothstep(0.35, 1.8, directLuma));
  const effectiveAO = mix(vec3(1.0), multiBounceAO, aoWeight);

  const indirectContribution = albedo.mul(giColor);
  const ssgiBaseRGB = rawColor.mul(effectiveAO).add(indirectContribution);

  // Blend between sharp SSR (metals / low blur) and 2-pass wide Gaussian-blurred satin SSR (wood floors / tabletops)
  const blurTier = mix(ssrSoftBlur, ssrWideBlur, clamp(roughnessNode.mul(1.8), 0.0, 1.0));
  const dielectricBlurWeight = clamp(ssrBlurNode.mul(float(1.0).sub(metalnessNode.mul(0.85))), 0.0, 1.0);
  const finalSsrSample = mix(ssrPass, blurTier, dielectricBlurWeight);

  // Physical Fresnel + dielectric energy conservation:
  // Wood floors & tabletops (dielectric) get soft satin reflection (10%-34% grazing),
  // while metals & mirrors keep strong reflection (up to 85%).
  const ndotv = clamp(abs(normalNode.z), 0.0, 1.0);
  const fresnel = pow(float(1.0).sub(ndotv), 4.0);
  const dielectricReflect = mix(float(0.10), float(0.36), fresnel);
  const materialReflect = mix(dielectricReflect, float(0.85), metalnessNode);
  const smoothFactor = smoothstep(0.78, 0.10, roughnessNode);
  const ssrWeight = finalSsrSample.a.mul(smoothFactor).mul(materialReflect).mul(ssrStrengthNode).mul(ssrEnabledNode).clamp(0.0, 0.85);
  const ssgiLitRGB = mix(ssgiBaseRGB, finalSsrSample.rgb, ssrWeight);

  const rawColor4 = vec4(rawColor, colorNode.a);
  const ssgiLit4 = vec4(ssgiLitRGB, colorNode.a);
  const activeBeauty4 = ssgiEnabledNode.equal(1).select(ssgiLit4, rawColor4);

  // 6. Restraint-Calibrated Optical Bloom (threshold 1.85 ensures wood floors never haze)
  const bloomPass = bloom(activeBeauty4, bloomStrengthNode, 0.35, 1.85);
  const bloomedBeauty4 = vec4(activeBeauty4.rgb.add(bloomPass.rgb), activeBeauty4.a);

  // 7. Debug View Switcher
  const aoVisual = vec4(multiBounceAO, 1.0);
  const giVisual = vec4(giColor, 1.0);
  const normalVisual = vec4(normalNode.rgb.mul(0.5).add(0.5), 1.0);
  const depthVisual = vec4(depthNode.r, depthNode.r, depthNode.r, 1.0);

  const preAANode = debugViewNode.equal(1).select(
    rawColor4,
    debugViewNode.equal(2).select(
      aoVisual,
      debugViewNode.equal(3).select(
        giVisual,
        debugViewNode.equal(4).select(
          normalVisual,
          debugViewNode.equal(5).select(depthVisual, bloomedBeauty4)
        )
      )
    )
  );

  // 8. Color-Space-Correct AA Branches
  const traaOutput = renderOutput(traa(preAANode, depthNode, velocityNode, camera));
  const fxaaOutput = fxaa(renderOutput(preAANode));

  let isTRAA = initialParams.traaEnabled;
  renderPipeline.outputNode = isTRAA ? traaOutput : fxaaOutput;

  return {
    renderPipeline,
    giPass,
    ssrPass,
    bloomPass,
    debugViewNode,
    ssgiEnabledNode,
    ssrEnabledNode,
    ssrStrengthNode,
    giGainNode,
    bloomStrengthNode,
    setSSREnabled(enabled) {
      ssrEnabledNode.value = enabled ? 1 : 0;
    },
    setSSRStrength(val) {
      ssrStrengthNode.value = Math.max(0, Math.min(1.5, Number(val) || 0));
    },
    setSSRBlur(val) {
      ssrBlurNode.value = Math.max(0, Math.min(1.0, Number(val) || 0));
    },
    setTRAAEnabled(enabled) {
      isTRAA = enabled;
      giPass.useTemporalFiltering = true;
      renderPipeline.outputNode = enabled ? traaOutput : fxaaOutput;
      renderPipeline.needsUpdate = true;
    },
    stepTemporalDenoiser() {
      // Handled per-frame by TemporalAccumNode + 5-pass GI & 3-pass AO À-Trous + TRAA
    },
    resetTemporalHistory() {
      temporalAccum.resetHistory();
    },
    notifySceneChanged(frames = 5) {
      temporalAccum.boostConvergence(frames);
    },
    setAOIntensity(val) {
      giPass.aoIntensity.value = val;
    },
    setGIIntensity(val) {
      giGainNode.value = val * 2.6;
    }
  };
}
