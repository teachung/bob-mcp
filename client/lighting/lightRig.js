import * as THREE from 'three/webgpu';
import { RectAreaLightHelper } from 'three/addons/helpers/RectAreaLightHelper.js';
import {
  getDownlightCookieTexture,
  createDownlightFixtureMesh,
  createAreaDiffuserMesh
} from './photometric.js';

// Pre-allocated scratch vectors (zero per-frame GC)
const _emitDir = new THREE.Vector3();
const _rightAxis = new THREE.Vector3();
const _tapPos = new THREE.Vector3();
const _tapTarget = new THREE.Vector3();
const _projVec = new THREE.Vector3();

/**
 * Physically calibrated Architectural Recessed Downlight (SpotLight + IES Cookie +
 * Recessed Trim & Emissive Optic + Crisp Soft Shadow).
 * Selection pins are rendered via 2D screen-space DOM overlay so zero transparent
 * sprite quads enter the 3D scene or corrupt WebGPU MRT / SSGI buffers.
 */
export class SpotLightItem {
  constructor(context, options = {}) {
    this.ctx = context;
    this.id = context.nextSpotId();
    this.name = options.name || `嵌燈射燈 #${this.id}`;
    this.colorHex = options.color || '#ffe1b3';
    this.intensity = options.intensity ?? 6.0;
    this.angle = options.angle ?? THREE.MathUtils.degToRad(36);
    this.penumbra = options.penumbra ?? 0.68;
    this.distance = options.distance ?? 9.0;
    this.decay = options.decay ?? 2.0;
    this.castShadow = options.castShadow ?? true;
    this.enabled = options.enabled ?? true;

    const metrics = context.getRoomMetrics();
    const ceilingLightY = metrics.ceilingY - 0.015;

    this.light = new THREE.SpotLight(
      new THREE.Color(this.colorHex),
      this.enabled ? this.intensity : 0,
      this.distance,
      this.angle,
      this.penumbra,
      this.decay
    );
    this.light.name = `SpotLight_${this.id}`;
    this.light.map = getDownlightCookieTexture();
    this.light.castShadow = this.castShadow;
    this.light.shadow.mapSize.set(1024, 1024);
    this.light.shadow.bias = -0.00025;
    this.light.shadow.normalBias = 0.022;
    this.light.shadow.radius = 3.5;
    this.light.shadow.camera.near = 0.12;
    this.light.shadow.camera.far = Math.max(8, this.distance);
    const spotFilter = context.getSpotShadowFilter?.();
    if (spotFilter) {
      this.light.shadow.filterNode = spotFilter;
    }

    const defaultPos = options.position || new THREE.Vector3(0, ceilingLightY, 0);
    this.light.position.copy(defaultPos);
    this.light.target.position.set(defaultPos.x, defaultPos.y - 6, defaultPos.z);

    // Physical recessed architectural ceiling trim + glowing opaque optic lens
    const fixture = createDownlightFixtureMesh(this.colorHex);
    this.fixtureGroup = fixture.group;
    this.lensMat = fixture.lensMat;
    this.bezelMat = fixture.bezelMat;
    this.fixtureGroup.position.copy(this.light.position);
    this.fixtureGroup.visible = true;

    this.helper = new THREE.SpotLightHelper(this.light, new THREE.Color(this.colorHex));
    this.helper.visible = context.getSpotHelpersVisible() && this.enabled;

    context.scene.add(this.light, this.light.target, this.fixtureGroup, this.helper);

    // 2D Screen-space DOM marker (never enters WebGPU MRT!)
    this.pinEl = context.createPinElement('spot', this);
    this.update();
  }

  setColor(hex) {
    this.colorHex = hex;
    const col = new THREE.Color(hex);
    this.light.color.copy(col);
    if (this.lensMat) {
      this.lensMat.emissive.copy(col);
    }
    if (this.helper) {
      this.helper.color = col;
      this.helper.update();
    }
    if (this.pinEl) {
      this.pinEl.style.setProperty('--pin-color', hex);
    }
  }

  setSelected(isSelected) {
    if (this.pinEl) {
      this.pinEl.classList.toggle('selected', isSelected);
    }
  }

  setIntensity(val) {
    this.intensity = val;
    this.light.intensity = this.enabled ? val : 0;
    if (this.lensMat) {
      this.lensMat.emissiveIntensity = this.enabled ? THREE.MathUtils.clamp(0.4 + val * 0.15, 0.4, 2.2) : 0.05;
    }
  }

  setAngle(rad) {
    this.angle = rad;
    this.light.angle = rad;
    if (this.helper) this.helper.update();
  }

  setPenumbra(val) {
    this.penumbra = val;
    this.light.penumbra = val;
    if (this.helper) this.helper.update();
  }

  setDistance(val) {
    this.distance = val;
    this.light.distance = val;
    this.light.shadow.camera.far = Math.max(4, val);
    this.light.shadow.camera.updateProjectionMatrix();
    if (this.helper) this.helper.update();
  }

  setDecay(val) {
    this.decay = val;
    this.light.decay = val;
  }

  setCastShadow(val) {
    this.castShadow = val;
    this.light.castShadow = val;
  }

  setEnabled(val) {
    this.enabled = val;
    this.light.intensity = val ? this.intensity : 0;
    this.fixtureGroup.visible = true;
    if (this.lensMat) {
      this.lensMat.emissiveIntensity = val ? THREE.MathUtils.clamp(0.4 + this.intensity * 0.15, 0.4, 2.2) : 0.04;
    }
    if (this.helper) {
      this.helper.visible = val && this.ctx.getSpotHelpersVisible();
      this.helper.update();
    }
  }

  setHelperVisibility(visible) {
    this.helper.visible = visible && this.enabled;
  }

  update() {
    this.fixtureGroup.position.copy(this.light.position);
    this.light.target.position.set(this.light.position.x, this.light.position.y - 6, this.light.position.z);
    this.light.target.updateMatrixWorld();
    if (this.helper && this.helper.visible) {
      this.helper.update();
    }
  }

  resetCeiling() {
    const metrics = this.ctx.getRoomMetrics();
    this.light.position.set(this.light.position.x, metrics.ceilingY - 0.015, this.light.position.z);
    this.update();
  }

  dispose() {
    const scene = this.ctx.scene;
    scene.remove(this.light, this.light.target, this.fixtureGroup, this.helper);
    if (this.lensMat) this.lensMat.dispose();
    if (this.bezelMat) this.bezelMat.dispose();
    if (this.pinEl && this.pinEl.parentNode) this.pinEl.parentNode.removeChild(this.pinEl);
  }
}

/**
 * Physically Calibrated Architectural Area Light / Linear Cove Trough:
 * 1. Genuine LTC RectAreaLight for elongated rectangular specular reflections & cosine diffuse wash.
 * 2. Opaque emissive frosted LED diffuser bar feeding SSGI cleanly without alpha MRT artifacts.
 * 3. Energy-conserving 3-Tap Distributed Soft Area Shadow Rig for grounded soft linear shadows.
 */
export class AreaLightItem {
  constructor(context, options = {}) {
    this.ctx = context;
    this.id = context.nextAreaId();
    this.name = options.name || `線性燈槽 #${this.id}`;
    this.colorHex = options.color || '#ffdfb0';
    this.intensity = options.intensity ?? 2.2;
    this.width = options.width ?? 2.4;
    this.height = options.height ?? 0.20;
    this.enabled = options.enabled ?? true;
    this.castShadow = options.castShadow ?? true;
    this.shadowRadius = options.shadowRadius ?? 4.5;

    const metrics = context.getRoomMetrics();
    const ceilingCoveY = metrics.ceilingY - 0.03;

    // 1. Genuine LTC RectAreaLight (emits along local -Z!)
    this.light = new THREE.RectAreaLight(
      new THREE.Color(this.colorHex),
      this.enabled ? this.intensity : 0,
      this.width,
      this.height
    );
    this.light.name = `AreaLight_${this.id}`;

    const defaultPos = options.position || new THREE.Vector3(0, ceilingCoveY, 0);
    this.light.position.copy(defaultPos);

    if (options.rotation) {
      this.light.rotation.copy(options.rotation);
    } else {
      this.light.rotation.set(-Math.PI / 2, 0, 0);
    }

    // 2. Opaque physical LED diffuser strip (no transparent quad MRT glitches)
    const diffuser = createAreaDiffuserMesh(this.colorHex);
    this.emissiveMesh = diffuser.mesh;
    this.emissiveMat = diffuser.mat;
    this.emissiveMesh.scale.set(this.width, this.height, 1);
    this.emissiveMesh.position.set(0, 0, 0.005);
    this.emissiveMesh.visible = this.enabled;
    this.emissiveMesh.name = `AreaMesh_${this.id}`;
    this.emissiveMesh.userData.areaLightItem = this;
    this.light.add(this.emissiveMesh);

    // 3. Clean Wireframe Helper attached directly to the light
    this.helper = new RectAreaLightHelper(this.light);
    if (this.helper.children && this.helper.children[0]) {
      this.helper.children[0].visible = false;
    }
    const crossGeo = new THREE.BufferGeometry();
    crossGeo.setAttribute('position', new THREE.Float32BufferAttribute([-1, 0, 0, 1, 0, 0, 0, -1, 0, 0, 1, 0], 3));
    this.crossLines = new THREE.LineSegments(crossGeo, new THREE.LineBasicMaterial({ color: this.colorHex, fog: false }));
    this.helper.add(this.crossLines);
    this.helper.visible = context.getAreaHelpersVisible() && this.enabled;
    this.light.add(this.helper);

    // 4. 3-Tap Distributed Soft Area Shadow Rig
    this.shadowTaps = [];
    this.tapOffsets = [-0.34, 0.0, 0.34];
    const shadowRange = Math.max(5.5, metrics.roomHeight * 2.4);

    for (let i = 0; i < this.tapOffsets.length; i++) {
      const tapLight = new THREE.SpotLight(
        new THREE.Color(this.colorHex),
        0,
        shadowRange,
        Math.PI * 0.44,
        1.0,
        2.0
      );
      tapLight.name = `AreaShadowTap_${this.id}_${i}`;
      tapLight.castShadow = this.castShadow;
      const res = i === 1 ? 1024 : 512;
      tapLight.shadow.mapSize.set(res, res);
      tapLight.shadow.bias = -0.0003;
      tapLight.shadow.normalBias = 0.025;
      tapLight.shadow.radius = this.shadowRadius;
      tapLight.shadow.camera.near = 0.14;
      tapLight.shadow.camera.far = shadowRange;
      const tapFilter = context.getSpotShadowFilter?.();
      if (tapFilter) {
        tapLight.shadow.filterNode = tapFilter;
      }

      const tapTarget = new THREE.Object3D();
      tapLight.target = tapTarget;

      context.scene.add(tapLight, tapTarget);
      this.shadowTaps.push({ light: tapLight, target: tapTarget, offset: this.tapOffsets[i] });
    }

    context.scene.add(this.light);

    // 2D Screen-space DOM marker (never enters WebGPU MRT!)
    this.pinEl = context.createPinElement('area', this);
    this.update();
  }

  _syncEnergyDistribution() {
    const col = new THREE.Color(this.colorHex);

    if (!this.enabled) {
      this.light.intensity = 0;
      this.emissiveMesh.visible = false;
      this.shadowTaps.forEach((t) => {
        t.light.intensity = 0;
        t.light.castShadow = false;
      });
      return;
    }

    _emitDir.set(0, 0, -1).applyQuaternion(this.light.quaternion).normalize();
    const isUpwardCove = _emitDir.y > 0.35;
    const areaFactor = THREE.MathUtils.clamp(Math.sqrt(this.width * this.height), 0.45, 1.8);

    if (this.castShadow) {
      // Strictly balanced energy split so LTC + 3-tap shadow rig never overexposes the floor
      this.light.intensity = isUpwardCove ? this.intensity * 0.72 : this.intensity * 0.36;
      const totalTapIntensity = isUpwardCove
        ? this.intensity * 0.28 * areaFactor
        : this.intensity * 0.82 * areaFactor;

      const perTap = totalTapIntensity / this.shadowTaps.length;
      this.shadowTaps.forEach((t) => {
        t.light.color.copy(col);
        t.light.intensity = perTap;
        t.light.castShadow = true;
        t.light.shadow.radius = this.shadowRadius;
      });
    } else {
      this.light.intensity = this.intensity;
      this.shadowTaps.forEach((t) => {
        t.light.intensity = 0;
        t.light.castShadow = false;
      });
    }

    this.emissiveMesh.visible = this.intensity > 0.05;
    if (this.emissiveMat) {
      this.emissiveMat.emissive.copy(col);
      this.emissiveMat.emissiveIntensity = THREE.MathUtils.clamp(0.4 + this.intensity * 0.22, 0.4, 1.8);
    }
  }

  setColor(hex) {
    this.colorHex = hex;
    const col = new THREE.Color(hex);
    this.light.color.copy(col);
    if (this.crossLines?.material) this.crossLines.material.color.copy(col);
    if (this.pinEl) {
      this.pinEl.style.setProperty('--pin-color', hex);
    }
    this._syncEnergyDistribution();
  }

  setIntensity(val) {
    this.intensity = val;
    this._syncEnergyDistribution();
  }

  setCastShadow(val) {
    this.castShadow = val;
    this._syncEnergyDistribution();
  }

  setShadowRadius(val) {
    this.shadowRadius = val;
    this.shadowTaps.forEach((t) => {
      t.light.shadow.radius = val;
    });
  }

  setWidth(w) {
    this.width = w;
    this.light.width = w;
    if (this.emissiveMesh) this.emissiveMesh.scale.x = w;
    this.update();
  }

  setHeight(h) {
    this.height = h;
    this.light.height = h;
    if (this.emissiveMesh) this.emissiveMesh.scale.y = h;
    this.update();
  }

  setSelected(isSelected) {
    if (this.pinEl) {
      this.pinEl.classList.toggle('selected', isSelected);
    }
  }

  setEnabled(val) {
    this.enabled = val;
    if (this.helper) this.helper.visible = val && this.ctx.getAreaHelpersVisible();
    this._syncEnergyDistribution();
  }

  setHelperVisibility(visible) {
    this.helper.visible = visible && this.enabled;
  }

  update() {
    this.light.updateMatrixWorld();

    _emitDir.set(0, 0, -1).applyQuaternion(this.light.quaternion).normalize();
    _rightAxis.set(1, 0, 0).applyQuaternion(this.light.quaternion).normalize();

    const isUpwardCove = _emitDir.y > 0.35;
    if (isUpwardCove) {
      _emitDir.set(0, -1, 0);
    }

    const metrics = this.ctx.getRoomMetrics();
    const shadowRange = Math.max(5.5, metrics.roomHeight * 2.4);

    for (let i = 0; i < this.shadowTaps.length; i++) {
      const tap = this.shadowTaps[i];
      _tapPos.copy(this.light.position)
        .addScaledVector(_rightAxis, tap.offset * this.width)
        .addScaledVector(_emitDir, 0.06);

      _tapTarget.copy(_tapPos).addScaledVector(_emitDir, 4.0);

      tap.light.position.copy(_tapPos);
      tap.target.position.copy(_tapTarget);
      tap.target.updateMatrixWorld();
      tap.light.distance = shadowRange;
    }

    this._syncEnergyDistribution();
  }

  resetCeiling() {
    const metrics = this.ctx.getRoomMetrics();
    this.light.position.set(this.light.position.x, metrics.ceilingY - 0.03, this.light.position.z);
    this.light.rotation.set(-Math.PI / 2, 0, 0);
    this.update();
  }

  dispose() {
    const scene = this.ctx.scene;
    scene.remove(this.light);
    this.shadowTaps.forEach((t) => {
      scene.remove(t.light, t.target);
    });
    if (this.emissiveMat) this.emissiveMat.dispose();
    if (this.crossLines?.geometry) this.crossLines.geometry.dispose();
    if (this.crossLines?.material) this.crossLines.material.dispose();
    if (this.pinEl && this.pinEl.parentNode) this.pinEl.parentNode.removeChild(this.pinEl);
  }
}

/**
 * Projects light positions to crisp fixed-size 2D screen-space DOM pins.
 * Zero 3D sprite quads -> zero WebGPU MRT corruption!
 */
export function updateLightPins(spotLights, areaLights, camera, width, height, spotHelpersVisible, areaHelpersVisible, activeSpot, activeArea) {
  const projectItem = (item, visible) => {
    const el = item.pinEl;
    if (!el) return;
    if (!visible || !item.enabled) {
      el.hidden = true;
      return;
    }
    _projVec.copy(item.light.position).project(camera);
    if (_projVec.z < -1 || _projVec.z > 1) {
      el.hidden = true;
      return;
    }
    const x = (_projVec.x * 0.5 + 0.5) * width;
    const y = (-_projVec.y * 0.5 + 0.5) * height;
    if (x < -30 || x > width + 30 || y < -30 || y > height + 30) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(-50%, -50%)`;
  };

  for (let i = 0; i < spotLights.length; i++) {
    const sl = spotLights[i];
    projectItem(sl, spotHelpersVisible || activeSpot === sl);
  }
  for (let i = 0; i < areaLights.length; i++) {
    const al = areaLights[i];
    projectItem(al, areaHelpersVisible || activeArea === al);
  }
}
