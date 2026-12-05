import * as THREE from 'three';

// Add bloom RGB while retaining the original RenderPass alpha. The default
// additive pass overwrites that alpha, which loses opaque graphite surfaces in
// a transparent native window. No extra scene render or framebuffer is needed.
export function preserveBloomCoverage(bloom){
  const material=bloom.blendMaterial;
  material.blending=THREE.CustomBlending;
  material.blendEquation=THREE.AddEquation;
  material.blendSrc=THREE.OneFactor;
  material.blendDst=THREE.OneFactor;
  material.blendEquationAlpha=THREE.AddEquation;
  material.blendSrcAlpha=THREE.ZeroFactor;
  material.blendDstAlpha=THREE.OneFactor;
  material.needsUpdate=true;
}

// Preserve dark opaque graphite while keying the low-energy translucent fringe,
// including the broad glow sprites. RGB must fade with alpha: a premultiplied
// desktop canvas can still show nonzero RGB even when its alpha is zero.
export const COMPANION_COVERAGE_FRAGMENT=`
uniform sampler2D tDiffuse;
varying vec2 vUv;
void main(){
  vec4 texel=texture2D(tDiffuse,vUv);
  float sceneCoverage=clamp(texel.a,0.0,1.0);
  float peak=max(texel.r,max(texel.g,texel.b));
  float fringe=sceneCoverage>=0.999?1.0:smoothstep(0.06,0.18,peak);
  vec3 light=texel.rgb*fringe;
  float coverage=clamp(max(sceneCoverage,peak)*fringe,0.0,1.0);
  gl_FragColor=vec4(light,coverage);
}`;
