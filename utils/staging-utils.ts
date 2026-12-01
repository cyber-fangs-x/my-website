import * as THREE from "three/webgpu"
import { HDRLoader } from "three/addons/loaders/HDRLoader.js"

// staging-utils.ts — the shared look of the 3D scenes: a black background
// (Engine's default) lit only by an HDR environment map. Each graphics
// script calls loadEnvironmentHdr() instead of re-typing it; anything
// scene-specific (camera, tone mapping, extra lights) stays in the script.

/** three's example night-sky panorama, served from public/assets/. */
const ENVIRONMENT_HDR_PATH = 'assets/moonless_golf_1k.hdr';

/**
 * loadEnvironmentHdr(scene)
 *
 * Why: metals and transmissive materials show almost nothing but what they
 * reflect or refract. With no environment they render black or invisible.
 * The HDR gives them something to mirror, and lights diffuse surfaces too.
 * Only scene.environment is set: the visible background stays black.
 *
 * How: HDRLoader decodes the .hdr into a float texture. Marking it as an
 * equirectangular (lat-long) panorama is all three needs: the WebGPU
 * renderer pre-filters a Texture environment into its PMREM on first use,
 * so there's no manual PMREMGenerator. The load is fire-and-forget; frames
 * drawn before the file arrives just have no environment.
 */
export function loadEnvironmentHdr(scene: any): void {
    // BASE_URL (Vite's site root), so the path works from any page depth.
    new HDRLoader().load(import.meta.env.BASE_URL + ENVIRONMENT_HDR_PATH, (texture: any) => {
        texture.mapping = THREE.EquirectangularReflectionMapping;
        scene.environment = texture;
        // Elevates the brightness of all HDR reflections globally
        scene.environmentIntensity = 2.5; 
    });
}
