import * as THREE from 'three/webgpu';

const _raycaster = new THREE.Raycaster();
const _origin = new THREE.Vector3();
const _dir = new THREE.Vector3();

function isGlazingMaterial(meshName, mat) {
  if (!mat) return false;
  const matName = (mat.name || '').toLowerCase();
  const combined = `${meshName} ${matName}`;
  return (
    (mat.transparent === true && (mat.opacity ?? 1.0) < 0.85) ||
    (mat.transmission !== undefined && mat.transmission > 0.2) ||
    /glass|window_pane|glazing|curtain_glass/.test(combined)
  );
}

/**
 * Analyzes ANY architectural model (single/multi-window interior or exterior building)
 * to detect:
 *  - metric normalization (for cm/mm/0.1x exports without crushing real tall buildings)
 *  - architectureType: 'interior' | 'exterior'
 *  - exact interior floorY, ceiling soffit ceilingY, wall spans
 *  - primary openingDir + multi-wall windowOpenings[] (scanning through glass panes!)
 */
export function analyzeRoomGeometry(root) {
  root.updateMatrixWorld(true);
  const rawBox = new THREE.Box3().setFromObject(root);
  const rawSize = rawBox.getSize(new THREE.Vector3());

  // Normalize non-meter exports (e.g. mm/cm exports >180m or miniature 0.1x/0.01x exports <0.8m)
  // while preserving realistic metric scale for both single rooms (~3m) and tall buildings (8m-150m).
  if (rawSize.y > 0.001) {
    if (rawSize.y < 0.8) {
      const meterScale = 2.95 / rawSize.y;
      root.scale.multiplyScalar(meterScale);
      root.updateMatrixWorld(true);
    } else if (rawSize.y > 180.0) {
      // Heuristic: > 180 units likely exported in cm (x100) or mm (x1000)
      const divisor = rawSize.y > 1600 ? 1000 : 100;
      root.scale.multiplyScalar(1 / divisor);
      root.updateMatrixWorld(true);
    }
  }

  const scaledBox = new THREE.Box3().setFromObject(root);
  const size = scaledBox.getSize(new THREE.Vector3());
  const center = scaledBox.getCenter(new THREE.Vector3());

  // Center the model in XZ and place vertical midpoint at Y = 0
  root.position.sub(center);
  root.updateMatrixWorld(true);

  const box = new THREE.Box3().setFromObject(root);
  const sceneRadius = Math.max(size.x, size.y, size.z) * 0.52;

  const allMeshes = [];
  const solidMeshes = [];
  let glazingCount = 0;

  root.traverse((obj) => {
    if (!obj.isMesh || !obj.visible) return;
    allMeshes.push(obj);
    const meshName = (obj.name || '').toLowerCase();
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    const hasSolidMat = mats.some((m) => m && !isGlazingMaterial(meshName, m));
    if (hasSolidMat) {
      solidMeshes.push(obj);
    } else {
      glazingCount++;
    }
  });

  // Fallback if everything was tagged transparent
  const rayMeshes = solidMeshes.length > 0 ? solidMeshes : allMeshes;

  // Temporarily ensure DoubleSide ray hits work accurately against single-sided architectural faces
  // 1. Detect floorY and ceilingY by casting rays vertically from multiple sample points
  const probeOffsets = [
    [0, 0],
    [size.x * 0.08, size.z * 0.08],
    [-size.x * 0.08, -size.z * 0.08],
    [size.x * 0.08, -size.z * 0.08],
    [-size.x * 0.08, size.z * 0.08]
  ];

  const floorHits = [];
  const ceilingHits = [];
  const midY = (box.min.y + box.max.y) * 0.5;

  for (const [ox, oz] of probeOffsets) {
    _origin.set(ox, midY + size.y * 0.12, oz);
    _dir.set(0, -1, 0);
    _raycaster.set(_origin, _dir);
    _raycaster.near = 0.05;
    _raycaster.far = size.y * 1.5;
    const downHits = _raycaster.intersectObjects(rayMeshes, false);
    if (downHits.length > 0) {
      const lowerHits = downHits.filter((h) => h.point.y < box.min.y + size.y * 0.35);
      if (lowerHits.length > 0) {
        floorHits.push(lowerHits[lowerHits.length - 1].point.y);
      }
    }

    _origin.set(ox, midY, oz);
    _dir.set(0, 1, 0);
    _raycaster.set(_origin, _dir);
    _raycaster.near = 0.05;
    _raycaster.far = size.y * 1.5;
    const upHits = _raycaster.intersectObjects(rayMeshes, false);
    if (upHits.length > 0) {
      const upperHits = upHits.filter((h) => h.point.y > box.min.y + size.y * 0.55);
      if (upperHits.length > 0) {
        ceilingHits.push(upperHits[0].point.y);
      }
    }
  }

  floorHits.sort((a, b) => a - b);
  ceilingHits.sort((a, b) => a - b);

  const ceilingHitRatio = ceilingHits.length / probeOffsets.length;
  const floorY = floorHits.length > 0
    ? floorHits[Math.floor(floorHits.length * 0.5)]
    : box.min.y;

  const rawCeilingY = ceilingHits.length > 0
    ? ceilingHits[Math.floor(ceilingHits.length * 0.5)]
    : box.max.y - size.y * 0.08;

  const ceilingY = Math.min(rawCeilingY, box.max.y - Math.max(0.06, size.y * 0.03));
  const roomHeight = Math.max(1.8, ceilingY - floorY);

  // 2. Probe horizontal directions at eye height to find wall bounds and window/balcony openings
  const eyeY = floorY + roomHeight * 0.52;
  const directions = [
    { key: 'posZ', vec: new THREE.Vector3(0, 0, 1) },
    { key: 'negZ', vec: new THREE.Vector3(0, 0, -1) },
    { key: 'posX', vec: new THREE.Vector3(1, 0, 0) },
    { key: 'negX', vec: new THREE.Vector3(-1, 0, 0) }
  ];

  const dirDistances = {};
  const dirOpenRatios = {};
  let bestOpenDir = new THREE.Vector3(0, 0, 1);
  let bestOpenScore = -1;

  for (const d of directions) {
    let openScore = 0;
    let escapeRays = 0;
    const wallHits = [];
    const totalFanRays = 7;

    for (let s = -3; s <= 3; s++) {
      const ang = s * 0.11;
      const cosA = Math.cos(ang);
      const sinA = Math.sin(ang);
      _dir.set(
        d.vec.x * cosA - d.vec.z * sinA,
        0,
        d.vec.x * sinA + d.vec.z * cosA
      ).normalize();
      _origin.set(0, eyeY, 0);
      _raycaster.set(_origin, _dir);
      _raycaster.near = 0.2;
      _raycaster.far = sceneRadius * 3;
      const hits = _raycaster.intersectObjects(rayMeshes, false);
      if (hits.length === 0) {
        openScore += sceneRadius * 2.5;
        escapeRays++;
      } else {
        openScore += hits[0].distance;
        wallHits.push(hits[0].distance);
      }
    }

    wallHits.sort((a, b) => a - b);
    dirDistances[d.key] = wallHits.length > 0
      ? wallHits[Math.floor(wallHits.length * 0.5)]
      : sceneRadius * 0.65;
    dirOpenRatios[d.key] = escapeRays / totalFanRays;

    if (openScore > bestOpenScore) {
      bestOpenScore = openScore;
      bestOpenDir = d.vec.clone();
    }
  }

  // Safe interior XZ half-extents
  const interiorHalfX = Math.max(0.8, Math.min(dirDistances.posX || size.x * 0.28, dirDistances.negX || size.x * 0.28, size.x * 0.38));
  const interiorHalfZ = Math.max(0.8, Math.min(dirDistances.posZ || size.z * 0.28, dirDistances.negZ || size.z * 0.28, size.z * 0.38));

  // 3. Scan ALL 4 cardinal walls for window / balcony openings (ignoring transparent glass!)
  const detectedWindows = [];
  const cols = 7;
  const rows = 4;

  for (const d of directions) {
    const wallVec = d.vec;
    const perp = new THREE.Vector3(-wallVec.z, 0, wallVec.x);
    const alongZ = Math.abs(wallVec.z) > 0.5;
    const wallSpan = (alongZ ? size.x : size.z) * 0.82;
    const maxWallDist = (alongZ ? size.z : size.x) * 0.54;
    const minWinY = floorY + roomHeight * 0.22;
    const maxWinY = ceilingY - Math.max(0.14, roomHeight * 0.10);

    const openCoords = [];
    const wallSolidDists = [];

    for (let r = 0; r < rows; r++) {
      const py = THREE.MathUtils.lerp(minWinY, maxWinY, (r + 0.5) / rows);
      for (let c = 0; c < cols; c++) {
        const lat = ((c + 0.5) / cols - 0.5) * wallSpan;
        _origin.set(perp.x * lat, py, perp.z * lat);
        _raycaster.set(_origin, wallVec);
        _raycaster.near = 0.2;
        _raycaster.far = sceneRadius * 2.5;
        const hits = _raycaster.intersectObjects(rayMeshes, false);

        if (hits.length === 0 || hits[0].distance > maxWallDist * 1.15) {
          openCoords.push({ lat, py });
        } else {
          wallSolidDists.push(hits[0].distance);
        }
      }
    }

    const openFrac = openCoords.length / (cols * rows);
    if (openFrac >= 0.08 && !root.userData?.isCornellBox) {
      let minLat = Infinity;
      let maxLat = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const p of openCoords) {
        if (p.lat < minLat) minLat = p.lat;
        if (p.lat > maxLat) maxLat = p.lat;
        if (p.py < minY) minY = p.py;
        if (p.py > maxY) maxY = p.py;
      }

      const cellW = wallSpan / cols;
      const cellH = (maxWinY - minWinY) / rows;
      const winWidth = THREE.MathUtils.clamp((maxLat - minLat) + cellW, 0.7, wallSpan * 0.92);
      const winHeight = THREE.MathUtils.clamp((maxY - minY) + cellH, 0.7, roomHeight * 0.82);
      const latCenter = (minLat + maxLat) * 0.5;
      const centerY = (minY + maxY) * 0.5;

      wallSolidDists.sort((a, b) => a - b);
      const planeDist = wallSolidDists.length > 0
        ? wallSolidDists[Math.min(wallSolidDists.length - 1, Math.floor(wallSolidDists.length * 0.82))]
        : (alongZ ? interiorHalfZ : interiorHalfX);

      detectedWindows.push({
        key: d.key,
        dir: wallVec.clone(),
        perp: perp.clone(),
        planeDist,
        latCenter,
        centerY,
        width: winWidth,
        height: winHeight,
        area: winWidth * winHeight,
        openFrac
      });
    }
  }

  detectedWindows.sort((a, b) => b.area - a.area);

  // If a primary opening side was detected, ensure legacy openingDir aligns with largest opening
  if (detectedWindows.length > 0 && detectedWindows[0].openFrac > 0.25) {
    bestOpenDir = detectedWindows[0].dir.clone();
  }

  // 4. Primary aperture plane metrics (preserves exact fit for int_model.glb & open-sided rooms)
  const perpDir = new THREE.Vector3(-bestOpenDir.z, 0, bestOpenDir.x);
  const openAlongZ = Math.abs(bestOpenDir.z) > 0.5;
  const fallbackOpenDist = openAlongZ ? interiorHalfZ : interiorHalfX;

  const probeLateralWall = (sideDir) => {
    const hitsDist = [];
    for (const axOffset of [-0.4, 0.0, 0.4]) {
      _origin.set(bestOpenDir.x * axOffset, eyeY, bestOpenDir.z * axOffset);
      _raycaster.set(_origin, sideDir);
      _raycaster.near = 0.2;
      _raycaster.far = sceneRadius * 2.0;
      const hits = _raycaster.intersectObjects(rayMeshes, false);
      if (hits.length > 0 && hits[0].distance < sceneRadius * 1.4) {
        hitsDist.push(hits[0].distance);
      }
    }
    hitsDist.sort((a, b) => a - b);
    return hitsDist.length > 0 ? hitsDist[Math.floor(hitsDist.length * 0.5)] : (openAlongZ ? interiorHalfX : interiorHalfZ);
  };

  const latPosDist = probeLateralWall(perpDir);
  const latNegDist = probeLateralWall(perpDir.clone().negate());
  const interiorWidth = Math.max(1.4, Math.min(latPosDist + latNegDist, (openAlongZ ? size.x : size.z) * 0.85));
  const latCenter = (latPosDist - latNegDist) * 0.5;

  const lintelY = ceilingY - Math.min(0.20, roomHeight * 0.08);
  const frameY = floorY + roomHeight * 0.50;
  const planeHits = [];

  for (let s = -2; s <= 2; s++) {
    const latOffset = latCenter + s * (interiorWidth * 0.22);
    for (const probeY of [lintelY, frameY]) {
      _origin.set(perpDir.x * latOffset, probeY, perpDir.z * latOffset);
      _raycaster.set(_origin, bestOpenDir);
      _raycaster.near = 0.2;
      _raycaster.far = sceneRadius * 1.8;
      const hits = _raycaster.intersectObjects(rayMeshes, false);
      if (hits.length > 0 && hits[0].distance < sceneRadius * 1.15) {
        planeHits.push(hits[0].distance);
      }
    }
  }
  planeHits.sort((a, b) => a - b);
  const openingDist = planeHits.length > 0
    ? planeHits[Math.min(planeHits.length - 1, Math.floor(planeHits.length * 0.85))]
    : fallbackOpenDist;

  // 5. Automatic Interior vs Exterior Building Classification
  // Checks:
  //  - Multi-story scale (size.y >= 8.0m -> tower / multi-story exterior facade)
  //  - Enclosed sky-shielded interior ceiling cavity (ceilingHitRatio >= 0.40)
  //  - Open-perimeter outward escape vs sealed solid massing (all 4 sides completely solid & no glazing)
  const openDirCount = Object.values(dirOpenRatios).filter((r) => r >= 0.35).length;
  const totalWindowOpenArea = detectedWindows.reduce((acc, w) => acc + w.area, 0);
  const looksLikeSolidClosedMass = openDirCount === 0 && totalWindowOpenArea < 0.8 && glazingCount === 0;
  const looksLikeMultiStoryTower = size.y >= 8.0;
  const lacksInteriorCeiling = ceilingHitRatio < 0.40;
  const isOpenSculptureOrPavilion = openDirCount >= 3 && ceilingHitRatio < 0.75;

  const isExplicitCornell = Boolean(root.userData?.isCornellBox);
  const architectureType = isExplicitCornell
    ? 'interior'
    : (looksLikeMultiStoryTower || looksLikeSolidClosedMass || lacksInteriorCeiling || isOpenSculptureOrPavilion)
      ? 'exterior'
      : 'interior';

  // Build normalized window portal list (capped at 4 portals, preferring the classic fitted primary
  // opening for open-front rooms like int_model.glb, or every detected multi-wall window for enclosed rooms)
  let windows = [];
  if (architectureType === 'interior' && !isExplicitCornell) {
    if (detectedWindows.length > 0) {
      windows = detectedWindows.slice(0, 4).map((w, idx) => {
        if (idx === 0 && w.dir.dot(bestOpenDir) > 0.9 && w.openFrac > 0.35) {
          return {
            ...w,
            planeDist: openingDist,
            latCenter,
            width: THREE.MathUtils.clamp(interiorWidth - 0.34, 1.2, 3.8),
            height: THREE.MathUtils.clamp(roomHeight * 0.74, 1.2, 2.3),
            centerY: floorY + roomHeight * 0.50
          };
        }
        return w;
      });
    } else {
      windows = [{
        key: 'primary',
        dir: bestOpenDir.clone(),
        perp: perpDir.clone(),
        planeDist: openingDist,
        latCenter,
        centerY: floorY + roomHeight * 0.50,
        width: THREE.MathUtils.clamp(interiorWidth - 0.34, 1.2, 3.8),
        height: THREE.MathUtils.clamp(roomHeight * 0.74, 1.2, 2.3),
        area: interiorWidth * roomHeight * 0.65,
        openFrac: 0.5
      }];
    }
  }

  return {
    box,
    size,
    center: new THREE.Vector3(0, (floorY + ceilingY) * 0.5, 0),
    sceneRadius,
    floorY,
    ceilingY,
    roomHeight,
    interiorHalfX,
    interiorHalfZ,
    openingDir: bestOpenDir,
    openingDist,
    interiorWidth,
    apertureLatCenter: latCenter,
    architectureType,
    windows
  };
}

/**
 * Calibrates architectural PBR materials so matte plaster never exceeds physical
 * albedo limits (~0.80 sRGB), wood floors show soft satin reflections, fabric looks
 * matte and velvety, glass transmits light cleanly without casting opaque shadows,
 * and thin architectural walls cast solid shadows without light leaks.
 */
export function calibrateInteriorMaterials(root, meshMaterials) {
  meshMaterials.length = 0;
  const hsl = { h: 0, s: 0, l: 0 };

  root.traverse((object) => {
    if (!object.isMesh) return;

    const meshName = (object.name || '').toLowerCase();
    const mats = Array.isArray(object.material) ? object.material : [object.material];
    let isGlassMesh = false;

    mats.forEach((mat) => {
      if (!mat) return;
      const matName = (mat.name || '').toLowerCase();
      const combinedName = `${meshName} ${matName}`;

      const isGlass =
        mat.transparent === true && mat.opacity < 0.85 ||
        (mat.transmission !== undefined && mat.transmission > 0.2) ||
        /glass|window_pane|glazing/.test(combinedName);

      if (isGlass) {
        isGlassMesh = true;
        mat.transparent = true;
        mat.opacity = Math.min(mat.opacity ?? 0.22, 0.22);
        mat.roughness = 0.06;
        mat.metalness = 0.05;
        mat.depthWrite = false;
        mat.envMapIntensity = 1.1;
        mat.needsUpdate = true;
        return;
      }

      if (mat.userData?.preserveColor) {
        const origColor = mat.color ? mat.color.clone() : new THREE.Color(0xffffff);
        const origRoughness = mat.roughness !== undefined ? mat.roughness : 0.9;
        mat.shadowSide = THREE.DoubleSide;
        mat.needsUpdate = true;
        meshMaterials.push({
          material: mat,
          originalColor: origColor,
          fixedColor: origColor.clone(),
          originalRoughness: origRoughness,
          envScale: mat.userData.envScale ?? 0.12
        });
        return;
      }

      const origColor = mat.color ? mat.color.clone() : new THREE.Color(0xffffff);
      let calibratedColor = origColor.clone();
      const hasColorMap = Boolean(mat.map);
      let origRoughness = mat.roughness !== undefined ? mat.roughness : 0.65;
      let calibratedRoughness = origRoughness;
      let calibratedMetalness = mat.metalness !== undefined ? mat.metalness : 0.0;
      let envScale = 1.0;

      if (mat.color) {
        mat.color.getHSL(hsl);

        // Fix reddish tint artifacts in untextured source materials while keeping wood/leather natural
        if (!hasColorMap && (hsl.h < 0.09 || hsl.h > 0.91) && hsl.s > 0.22) {
          if (hsl.l > 0.55) {
            calibratedColor.setHex(0xe5e1d8);
          } else if (hsl.l > 0.3) {
            calibratedColor.setHex(0xbda68a);
          } else {
            calibratedColor.setHex(0x282623);
          }
        }

        // Physical albedo conservation: real white architectural paint reflects <= 82% light (#e3e0d8).
        // Pure #FFFFFF clips under direct sun and breaks GI energy conservation!
        calibratedColor.getHSL(hsl);
        if (!hasColorMap && hsl.l > 0.82 && hsl.s < 0.15) {
          calibratedColor.setHSL(0.11, 0.08, Math.min(hsl.l * 0.86, 0.81));
          calibratedRoughness = Math.max(origRoughness, 0.86);
          calibratedMetalness = 0.0;
          envScale = 0.65;
        } else if (hasColorMap) {
          // Textured surfaces (oak wood floor, fabric, marble tabletop)
          // Slightly lift specular response on wood/stone while keeping plaster/fabric soft
          if (/wood|floor|parquet|oak|plank/.test(combinedName)) {
            calibratedRoughness = THREE.MathUtils.clamp(origRoughness, 0.36, 0.52);
            calibratedMetalness = 0.02;
            envScale = 0.95;
          } else if (/fabric|cloth|sofa|chair|velvet|linen|cushion/.test(combinedName)) {
            calibratedRoughness = Math.max(origRoughness, 0.84);
            calibratedMetalness = 0.0;
            envScale = 0.55;
          } else if (/marble|stone|table|top/.test(combinedName)) {
            calibratedRoughness = THREE.MathUtils.clamp(origRoughness, 0.18, 0.35);
            calibratedMetalness = 0.02;
            envScale = 1.15;
          } else {
            // Generic textured material: ensure color multiplier isn't blowing out texture
            if (hsl.l > 0.9) {
              calibratedColor.setScalar(0.88);
            }
            calibratedRoughness = THREE.MathUtils.clamp(origRoughness, 0.35, 0.88);
            envScale = 0.85;
          }
        } else if (hsl.l < 0.22) {
          // Dark metal legs, door frames, hardware
          calibratedRoughness = THREE.MathUtils.clamp(origRoughness, 0.26, 0.44);
          calibratedMetalness = Math.max(calibratedMetalness, 0.35);
          envScale = 1.1;
        } else {
          // Painted trim, grey window mullions, plaster accents
          calibratedRoughness = THREE.MathUtils.clamp(origRoughness, 0.52, 0.85);
          envScale = 0.75;
        }
      }

      // Ensure textures use maximum anisotropy & proper sRGB color space
      if (mat.map) {
        mat.map.colorSpace = THREE.SRGBColorSpace;
        mat.map.anisotropy = 8;
      }

      // Thin architectural walls/ceilings must cast shadows from both faces to prevent sunlight leaks
      mat.shadowSide = THREE.DoubleSide;
      mat.roughness = calibratedRoughness;
      mat.metalness = calibratedMetalness;
      mat.needsUpdate = true;

      meshMaterials.push({
        material: mat,
        originalColor: origColor,
        fixedColor: calibratedColor,
        originalRoughness: calibratedRoughness,
        envScale
      });
    });

    object.castShadow = !isGlassMesh;
    object.receiveShadow = !isGlassMesh;
  });
}
