/** GPU ownership for an orb scene. These resources are private to one renderer. */
export function documentIsVisible(target) {
  return target?.hidden !== true;
}

export function observeDocumentVisibility(target, onChange) {
  let visible = documentIsVisible(target), stopped = false;
  const changed = () => {
    if (stopped) return;
    const next = documentIsVisible(target);
    if (next !== visible) { visible = next; onChange(next); }
  };
  target?.addEventListener('visibilitychange', changed);
  // Close the gap between the component's initial render and subscription.
  onChange(visible);
  return () => { stopped = true; target?.removeEventListener('visibilitychange', changed); };
}

export function disposeOrbScene(scene) {
  const geometries = new Set(), materials = new Set(), textures = new Set(), seen = new Set();
  const collectTextures = value => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (value.isTexture) { textures.add(value); return; }
    if (Array.isArray(value)) { value.forEach(collectTextures); return; }
    if (Object.getPrototypeOf(value) === Object.prototype) Object.values(value).forEach(collectTextures);
  };
  scene.traverse(child => {
    if (child.isInstancedMesh) child.dispose();
    if (child.geometry) geometries.add(child.geometry);
    for (const material of (Array.isArray(child.material) ? child.material : child.material ? [child.material] : [])) {
      materials.add(material);
      // Includes map/alphaMap/envMap and texture-bearing shader uniforms.
      Object.values(material).forEach(collectTextures);
    }
  });
  collectTextures(scene.background); collectTextures(scene.environment);
  geometries.forEach(geometry => geometry.dispose());
  materials.forEach(material => material.dispose());
  textures.forEach(texture => {
    texture.dispose();
    // Do not keep canvas-backed words or images alive through disposed textures.
    texture.image = null;
    if (texture.source) texture.source.data = null;
  });
  scene.clear();
}

const released = new WeakSet();

export function releaseOrbGraphics({renderer, composer, passes = [], scene, layers = []}) {
  if (released.has(renderer)) return;
  released.add(renderer);
  try {
    // Semantic layers own their shader atlases; dispose them before the
    // remaining scene, as each layer removes its own children/resources.
    layers.forEach(layer => layer?.dispose());
    disposeOrbScene(scene);
    passes.forEach(pass => {
      pass?.dispose();
      // Three r186's UnrealBloomPass.dispose omits its high-pass material.
      pass?.materialHighPassFilter?.dispose();
    });
    composer.dispose();
  } finally {
    try { renderer.dispose(); }
    finally {
      // dispose() alone leaves an ANGLE context alive until garbage collection.
      // A hidden/rebuilt orb must relinquish its framebuffer/atlas allocations
      // immediately, without waiting for the obsolete canvas to be collected.
      renderer.forceContextLoss?.();
      const canvas = renderer.domElement;
      canvas.width = canvas.height = 1;
      if (canvas.parentNode) canvas.parentNode.removeChild(canvas);
    }
  }
}
