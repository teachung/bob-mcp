import * as THREE from 'three/webgpu';
import { reflector, vec3 } from 'three/tsl';

/**
 * Creates a movable chrome mirror ball (real-time CubeCamera 360° room reflection)
 * and a flat framed architectural wall mirror (TSL planar reflector) for the interior scene.
 */
export function createMirrorShowcase(metrics = {}) {
  const floorY = Number.isFinite(metrics.floorY) ? metrics.floorY : -1.475;

  // ───────────────────────────────────────────────────────────────────────────
  // 1. Movable Chrome Mirror Ball (鏡面波)
  //    Placed on the open wood floor between the dining table, chair & armchair.
  //    Bottom-center pivot so y = floorY sits flush on the floor.
  // ───────────────────────────────────────────────────────────────────────────
  const sphereRadius = 0.30;
  const cubeRenderTarget = new THREE.CubeRenderTarget(256, {
    type: THREE.HalfFloatType,
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter,
  });
  const cubeCamera = new THREE.CubeCamera(0.08, 45, cubeRenderTarget);

  const sphereMaterial = new THREE.MeshPhysicalMaterial({
    color: 0xf4f6f8,
    metalness: 1.0,
    roughness: 0.012,
    clearcoat: 1.0,
    clearcoatRoughness: 0.01,
    envMap: cubeRenderTarget.texture,
    envMapIntensity: 1.0,
  });
  sphereMaterial.userData.preserveColor = true;
  sphereMaterial.userData.isMirrorMaterial = true;

  const sphereGeometry = new THREE.SphereGeometry(sphereRadius, 64, 48);
  const sphereMesh = new THREE.Mesh(sphereGeometry, sphereMaterial);
  sphereMesh.name = 'MirrorBallMesh';
  sphereMesh.position.set(0, sphereRadius, 0);
  sphereMesh.castShadow = true;
  sphereMesh.receiveShadow = true;

  const sphereGroup = new THREE.Group();
  sphereGroup.name = '鏡面波 (Mirror Ball)';
  sphereGroup.position.set(-0.36, floorY, 0.06);
  sphereGroup.add(sphereMesh);
  sphereGroup.userData.isMirrorShowcase = true;
  sphereGroup.userData.fileName = '鏡面波 (Mirror Ball)';
  sphereGroup.userData.defaultPosition = sphereGroup.position.clone();

  // ───────────────────────────────────────────────────────────────────────────
  // 2. Flat Framed Wall Mirror (牆身平鏡)
  //    Mounted flush on the clean white back wall (x ≈ 2.986) beside the door,
  //    facing -X toward the room & hero camera.
  // ───────────────────────────────────────────────────────────────────────────
  const mirrorWidth = 0.76;
  const mirrorHeight = 1.22;
  const border = 0.022;
  const frameDepth = 0.024;

  const mirrorGroup = new THREE.Group();
  mirrorGroup.name = '牆身平鏡 (Flat Wall Mirror)';
  mirrorGroup.position.set(2.974, floorY + 1.38, 0.78);
  mirrorGroup.rotation.y = -Math.PI * 0.5;
  mirrorGroup.userData.isMirrorShowcase = true;
  mirrorGroup.userData.fileName = '牆身平鏡 (Flat Wall Mirror)';
  mirrorGroup.userData.defaultPosition = mirrorGroup.position.clone();
  mirrorGroup.userData.defaultRotationY = mirrorGroup.rotation.y;

  const frameMaterial = new THREE.MeshStandardMaterial({
    color: 0x262320,
    metalness: 0.78,
    roughness: 0.34,
  });
  frameMaterial.userData.preserveColor = true;
  frameMaterial.userData.isMirrorMaterial = true;

  const backingGeo = new THREE.BoxGeometry(
    mirrorWidth + border * 2,
    mirrorHeight + border * 2,
    0.008
  );
  const backingMesh = new THREE.Mesh(backingGeo, frameMaterial);
  backingMesh.name = 'WallMirrorBacking';
  backingMesh.position.set(0, 0, -0.004);
  backingMesh.castShadow = true;
  backingMesh.receiveShadow = true;
  mirrorGroup.add(backingMesh);

  const railHGeo = new THREE.BoxGeometry(mirrorWidth + border * 2, border, frameDepth);
  const topRail = new THREE.Mesh(railHGeo, frameMaterial);
  topRail.position.set(0, mirrorHeight * 0.5 + border * 0.5, frameDepth * 0.5 - 0.008);
  topRail.castShadow = true;
  topRail.receiveShadow = true;
  mirrorGroup.add(topRail);

  const bottomRail = new THREE.Mesh(railHGeo, frameMaterial);
  bottomRail.position.set(0, -mirrorHeight * 0.5 - border * 0.5, frameDepth * 0.5 - 0.008);
  bottomRail.castShadow = true;
  bottomRail.receiveShadow = true;
  mirrorGroup.add(bottomRail);

  const railVGeo = new THREE.BoxGeometry(border, mirrorHeight, frameDepth);
  const leftRail = new THREE.Mesh(railVGeo, frameMaterial);
  leftRail.position.set(-mirrorWidth * 0.5 - border * 0.5, 0, frameDepth * 0.5 - 0.008);
  leftRail.castShadow = true;
  leftRail.receiveShadow = true;
  mirrorGroup.add(leftRail);

  const rightRail = new THREE.Mesh(railVGeo, frameMaterial);
  rightRail.position.set(mirrorWidth * 0.5 + border * 0.5, 0, frameDepth * 0.5 - 0.008);
  rightRail.castShadow = true;
  rightRail.receiveShadow = true;
  mirrorGroup.add(rightRail);

  // Planar reflection via Three.js TSL reflector.
  // metalness = 1.0 keeps diffuseColor = 0 so SSGI diffuse GI never washes out
  // the reflection, while emissiveNode writes crisp linear HDR reflection directly.
  const reflection = reflector({ resolutionScale: 0.75, bounces: false });
  const mirrorGlassMat = new THREE.MeshStandardNodeMaterial({
    color: 0x040505,
    metalness: 1.0,
    roughness: 0.02,
  });
  mirrorGlassMat.emissiveNode = reflection.rgb.mul(vec3(0.93, 0.95, 0.94));
  mirrorGlassMat.userData.preserveColor = true;
  mirrorGlassMat.userData.isMirrorMaterial = true;

  const glassGeo = new THREE.PlaneGeometry(mirrorWidth, mirrorHeight);
  const glassMesh = new THREE.Mesh(glassGeo, mirrorGlassMat);
  glassMesh.name = 'WallMirrorGlass';
  glassMesh.position.set(0, 0, 0.006);
  glassMesh.castShadow = false;
  glassMesh.receiveShadow = false;
  glassMesh.add(reflection.target);
  mirrorGroup.add(glassMesh);

  // ───────────────────────────────────────────────────────────────────────────
  // Real-time CubeCamera update state & safe MRT/RenderTarget guard
  // ───────────────────────────────────────────────────────────────────────────
  const _worldPos = new THREE.Vector3();
  let visible = true;
  let dirty = true;
  let hasRenderedOnce = false;
  let frameCount = 0;

  function markDirty() {
    dirty = true;
  }

  function setVisible(nextVisible) {
    visible = Boolean(nextVisible);
    if (sphereGroup.parent) sphereGroup.visible = visible;
    if (mirrorGroup.parent) mirrorGroup.visible = visible;
    if (visible) {
      dirty = true;
    }
  }

  function updateSphereReflection(renderer, scene, options = {}) {
    if (!visible || !sphereGroup.parent || !sphereGroup.visible) return;

    frameCount += 1;
    const isMoving = Boolean(options.isMoving);
    const shouldUpdate =
      !hasRenderedOnce ||
      dirty ||
      (isMoving && frameCount % 2 === 0) ||
      frameCount % 24 === 0;

    if (!shouldUpdate) return;

    dirty = false;
    hasRenderedOnce = true;

    sphereMesh.updateWorldMatrix(true, false);
    sphereMesh.getWorldPosition(_worldPos);
    cubeCamera.position.copy(_worldPos);

    const hiddenEntries = [];
    const hideTemporarily = (obj) => {
      if (obj && obj.visible) {
        hiddenEntries.push(obj);
        obj.visible = false;
      }
    };

    // Hide the mirror ball itself, the planar reflector glass (avoids 6x nested
    // reflector passes during cube capture), and any gizmo helpers.
    hideTemporarily(sphereGroup);
    hideTemporarily(glassMesh);
    if (Array.isArray(options.hiddenObjects)) {
      for (const obj of options.hiddenObjects) {
        hideTemporarily(obj);
      }
    }

    const prevMRT = renderer.getMRT ? renderer.getMRT() : null;
    const prevTarget = renderer.getRenderTarget ? renderer.getRenderTarget() : null;
    const prevAutoClear = renderer.autoClear;

    try {
      if (renderer.setMRT) renderer.setMRT(null);
      renderer.autoClear = true;
      cubeCamera.update(renderer, scene);
    } catch (err) {
      console.warn('[LumenField] CubeCamera reflection update skipped:', err);
    } finally {
      if (renderer.setMRT) renderer.setMRT(prevMRT);
      if (renderer.setRenderTarget) renderer.setRenderTarget(prevTarget);
      renderer.autoClear = prevAutoClear;
      for (const obj of hiddenEntries) {
        obj.visible = true;
      }
    }
  }

  function dispose() {
    sphereGeometry.dispose();
    sphereMaterial.dispose();
    cubeRenderTarget.dispose();
    backingGeo.dispose();
    railHGeo.dispose();
    railVGeo.dispose();
    glassGeo.dispose();
    frameMaterial.dispose();
    mirrorGlassMat.dispose();
  }

  return {
    sphereGroup,
    mirrorGroup,
    cubeCamera,
    markDirty,
    setVisible,
    updateSphereReflection,
    dispose,
  };
}
