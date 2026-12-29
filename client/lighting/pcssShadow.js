import {
  Fn,
  float,
  vec2,
  texture,
  uniform,
  reference,
  renderGroup,
  screenCoordinate,
  interleavedGradientNoise,
  vogelDiskSample,
  max,
  clamp,
  mix,
  smoothstep,
  add
} from 'three/tsl';

/**
 * Hardware-Compare Stratified PCSS (Percentage-Closer Soft Shadows) for Three.js WebGPU & WebGL2 TSL.
 *
 * Uses strictly hardware depth-comparison sampling (`texture.compare`) in uniform control flow so it
 * compiles cleanly with zero validation errors on both WebGPU (WGSL `textureSampleCompare`) and
 * WebGL2 (`sampler2DShadow`).
 *
 * Pass 1: 8-tap IGN-rotated Vogel-disk stratified blocker depth search estimates true blocker-to-receiver
 *         distance even along outer penumbra boundaries.
 * Pass 2: 12-tap decorrelated Vogel-disk variable-radius hardware PCF (48 effective filtered taps/pixel)
 *         produces razor-sharp contact shadows where objects meet surfaces and silky-soft expanding
 *         penumbrae as distance from the occluder increases.
 */
const BLOCKER_STRATA = [0.07, 0.54, 0.28, 0.82, 0.16, 0.68, 0.40, 0.96];
const BLOCKER_TAPS = BLOCKER_STRATA.length;
const PCF_TAPS = 12;

export function createPCSSShadowController(initial = {}) {
  const enabledNode = uniform(initial.enabled === false ? 0.0 : 1.0);
  const lightSizeNode = uniform(initial.lightSize ?? 1.35);
  const contactSharpnessNode = uniform(initial.contactSharpness ?? 0.75);
  const sunDepthSpanNode = uniform(initial.sunDepthSpan ?? 0.11);
  const spotDepthSpanNode = uniform(initial.spotDepthSpan ?? 0.065);

  function buildFilterNode(depthSpanUniform, penumbraMultiplier = 2.8) {
    return Fn(({ depthTexture, shadowCoord, shadow, depthLayer }) => {
      const depthCompare = (uv, compareZ) => {
        let depth = texture(depthTexture, uv);
        if (depthTexture.isArrayTexture) {
          depth = depth.depth(depthLayer);
        }
        return depth.compare(compareZ);
      };

      const mapSize = reference('mapSize', 'vec2', shadow).setGroup(renderGroup);
      const radius = reference('radius', 'float', shadow).setGroup(renderGroup);

      const texelSize = vec2(1.0).div(mapSize);
      const baseRadius = radius.mul(texelSize.x);
      const maxPenumbraRadius = baseRadius.mul(lightSizeNode).mul(penumbraMultiplier);
      const searchRadius = maxPenumbraRadius.mul(0.95);

      // Per-pixel Interleaved Gradient Noise rotation breaks up ring banding cleanly (TRAA resolves micro-dither)
      const phi = interleavedGradientNoise(screenCoordinate.xy).mul(6.28318530718);

      // Pass 1: Stratified hardware-compare blocker distance estimation (unrolled for uniform WGSL control flow)
      let occSum = float(0.0);
      let weightedSum = float(0.0);

      for (let i = 0; i < BLOCKER_TAPS; i++) {
        const s = BLOCKER_STRATA[i];
        const dz = depthSpanUniform.mul(s);
        const offset = vogelDiskSample(i, BLOCKER_TAPS, phi).mul(searchRadius);
        const testZ = max(0.0, shadowCoord.z.sub(dz));
        const occ = depthCompare(shadowCoord.xy.add(offset), testZ).oneMinus();
        occSum = occSum.add(occ);
        weightedSum = weightedSum.add(occ.mul(s));
      }

      // Recover normalized blocker distance [0..1] independent of search-disk coverage ratio
      const hasBlocker = smoothstep(0.02, 0.22, occSum);
      const rawDist = weightedSum.mul(2.0).div(occSum.add(0.001));
      const penumbraFactor = clamp(rawDist, 0.0, 1.0).mul(hasBlocker);
      const penumbraCurve = penumbraFactor.mul(penumbraFactor.mul(0.55).add(0.45));

      // Variable filter radius: tight crisp contact shadow at 0 -> silky wide penumbra at 1
      const minContactRadius = mix(float(2.2), float(0.65), contactSharpnessNode).mul(texelSize.x);
      const pcssRadius = mix(minContactRadius, maxPenumbraRadius, penumbraCurve);
      const finalRadius = mix(baseRadius, pcssRadius, enabledNode);

      // Pass 2: 12-tap decorrelated Vogel-disk hardware PCF (48 effective filtered taps)
      const phi2 = phi.add(3.88322207745);
      const taps = [];
      for (let j = 0; j < PCF_TAPS; j++) {
        const offset = vogelDiskSample(j, PCF_TAPS, phi2).mul(finalRadius);
        taps.push(depthCompare(shadowCoord.xy.add(offset), shadowCoord.z));
      }

      return add(...taps).mul(1 / PCF_TAPS);
    });
  }

  const sunFilterNode = buildFilterNode(sunDepthSpanNode, 2.8);
  const spotFilterNode = buildFilterNode(spotDepthSpanNode, 2.2);

  function setEnabled(enabled) {
    enabledNode.value = enabled ? 1.0 : 0.0;
  }

  function setLightSize(size) {
    lightSizeNode.value = Math.max(0.15, Math.min(3.5, Number(size) || 1.35));
  }

  function setContactSharpness(sharpness) {
    contactSharpnessNode.value = Math.max(0.0, Math.min(1.0, Number(sharpness) || 0.75));
  }

  /**
   * Auto-calibrates the blocker depth span in shadow NDC space based on the active
   * sun shadow camera frustum and scene scale (interior room, Cornell Box, or exterior building).
   */
  function calibrateForScene(shadowCamera, metrics, sceneId = 'interior') {
    if (!shadowCamera) return;
    const frustumDepth = Math.max(2.0, shadowCamera.far - shadowCamera.near);
    const isExterior = metrics?.architectureType === 'exterior';

    let targetMaxBlockerMeters = 3.2;
    if (sceneId === 'cornell') {
      targetMaxBlockerMeters = 1.8;
    } else if (isExterior) {
      targetMaxBlockerMeters = Math.max(6.0, (metrics?.sceneRadius || 10) * 0.55);
    } else {
      targetMaxBlockerMeters = Math.max(2.4, (metrics?.roomHeight || 2.85) * 1.15);
    }

    const ndcSpan = Math.max(0.04, Math.min(0.32, targetMaxBlockerMeters / frustumDepth));
    sunDepthSpanNode.value = ndcSpan;
    spotDepthSpanNode.value = sceneId === 'cornell' ? 0.055 : 0.068;
  }

  return {
    sunFilterNode,
    spotFilterNode,
    enabledNode,
    lightSizeNode,
    contactSharpnessNode,
    sunDepthSpanNode,
    spotDepthSpanNode,
    setEnabled,
    setLightSize,
    setContactSharpness,
    calibrateForScene
  };
}
