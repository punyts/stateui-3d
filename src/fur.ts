import { Color, DataTexture, InstancedMesh, MeshStandardMaterial, NearestFilter, RedFormat, RepeatWrapping } from 'three';
import type { BufferGeometry, Mesh, WebGLProgramParametersWithUniforms } from 'three';
import type { ColorResolver, JsonValue } from './tree.js';

/** The fewest and most shells a fur draws (docs/design/stateui-3d-fur-and-speed.md) */
export const FUR_SHELLS_MIN = 8;
export const FUR_SHELLS_MAX = 32;
/** The side of the noise texture, in texels: one strand a texel */
const NOISE_SIZE = 64;

/** A mesh's `material.fur` as the renderer draws it: kept in bounds, colours resolved (unset: the mesh's) */
export interface FurParams {
    /** How far the outer shell stands off the surface, in scene units */
    readonly length: number;
    /** Strands a scene unit */
    readonly density: number;
    /** How much a strand turns as it rises, 0 (straight) to 1 (tight curls) */
    readonly curl: number;
    readonly shells: number;
    readonly color: string | undefined;
    readonly tipColor: string | undefined;
}

const clamp = (value: JsonValue | undefined, min: number, max: number, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

/** A material's `fur`, or undefined for none. Pure, apart from what `resolve` does */
export function furParams(value: JsonValue | undefined, resolve: ColorResolver): FurParams | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const fur = value.fur;
    if (typeof fur !== 'object' || fur === null || Array.isArray(fur)) return undefined;
    const color = fur.color ?? value.color;
    return {
        length: clamp(fur.length, 0, 10, 0.05),
        density: clamp(fur.density, 1, 1000, 60),
        curl: clamp(fur.curl, 0, 1, 0),
        shells: Math.round(clamp(fur.shells, FUR_SHELLS_MIN, FUR_SHELLS_MAX, 16)),
        color: color === undefined ? undefined : resolve(color),
        tipColor: fur.tipColor === undefined ? undefined : resolve(fur.tipColor)
    };
}

let noise: DataTexture | undefined;

/** The strand heights, one a texel, from a fixed seed: the same fur every time. Made once, on the first fur */
function noiseTexture(): DataTexture {
    if (noise !== undefined) return noise;
    const data = new Uint8Array(NOISE_SIZE * NOISE_SIZE);
    let seed = 0x9e3779b9;
    for (let index = 0; index < data.length; index++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        data[index] = seed >>> 24;
    }
    noise = new DataTexture(data, NOISE_SIZE, NOISE_SIZE, RedFormat);
    noise.wrapS = noise.wrapT = RepeatWrapping;
    noise.magFilter = noise.minFilter = NearestFilter;
    noise.needsUpdate = true;
    return noise;
}

const VERTEX = `uniform float furLen,furShells;varying float vFurH;varying vec3 vFurP,vFurN;
`;
// The shell is the instance: pushed out along the normal by its height, drooping a little
const BEGIN = `#include <begin_vertex>
vFurH=float(gl_InstanceID+1)/furShells;vFurP=position;vFurN=normal;
transformed+=normal*furLen*vFurH;transformed.y-=furLen*vFurH*vFurH*.3;`;
const FRAGMENT = `uniform sampler2D furNoise;uniform float furDen,furCurl;uniform vec3 furRoot,furTip;varying float vFurH;varying vec3 vFurP,vFurN;
`;
// A strand shows on a shell while its height is above the shell's; the lookup turns as it rises (curl), on the plane
// the surface faces most; the root is shaded darker than the tip
const COLOR = `#include <color_fragment>
vec3 fn=abs(vFurN),fq=vFurP*furDen/${NOISE_SIZE}.;float fa=vFurH*furCurl*25.;
vec2 fu=(fn.x>fn.y&&fn.x>fn.z?fq.yz:fn.y>fn.z?fq.zx:fq.xy)+furCurl*vec2(sin(fa),cos(fa))*1.5/${NOISE_SIZE}.;
if(texture2D(furNoise,fu).r<vFurH)discard;
diffuseColor.rgb=mix(furRoot,furTip,vFurH)*(.45+.55*vFurH);`;

/** The uniforms of a fur's shader, set from its params */
interface FurUniforms {
    readonly furLen: { value: number };
    readonly furShells: { value: number };
    readonly furDen: { value: number };
    readonly furCurl: { value: number };
    readonly furRoot: { value: Color };
    readonly furTip: { value: Color };
    readonly furNoise: { value: DataTexture };
}

/**
 * The shells of a mesh's fur: one `InstancedMesh` of the mesh's own geometry, a child of the mesh, with one instance per
 * shell, so the whole fur is one draw. Its material is a `MeshStandardMaterial` (lit as the scene is) whose shader
 * (`onBeforeCompile`) pushes shell `i` out along the normals by `length * i / shells` and drops the pixels whose strand
 * in the noise texture is shorter than that. It is not picked, not exported and casts no shadow
 */
function makeShells(mesh: Mesh): InstancedMesh {
    const uniforms: FurUniforms = {
        furLen: { value: 0 },
        furShells: { value: FUR_SHELLS_MIN },
        furDen: { value: 1 },
        furCurl: { value: 0 },
        furRoot: { value: new Color() },
        furTip: { value: new Color() },
        furNoise: { value: noiseTexture() }
    };
    const material = new MeshStandardMaterial({ roughness: 1 });
    material.onBeforeCompile = (shader: WebGLProgramParametersWithUniforms) => {
        Object.assign(shader.uniforms, uniforms);
        shader.vertexShader = VERTEX + shader.vertexShader.replace('#include <begin_vertex>', BEGIN);
        shader.fragmentShader = FRAGMENT + shader.fragmentShader.replace('#include <color_fragment>', COLOR);
    };
    material.customProgramCacheKey = () => 'fur';
    const shells = new InstancedMesh(mesh.geometry as BufferGeometry, material, FUR_SHELLS_MAX);
    shells.userData.fur = uniforms;
    shells.frustumCulled = false;
    shells.raycast = () => undefined;
    mesh.add(shells);
    return shells;
}

const shellsOf = (mesh: Mesh): InstancedMesh | undefined => mesh.children.find((child): child is InstancedMesh => child.userData.fur !== undefined);

/**
 * Draws a mesh's fur (`furParams`), or frees it for none. `convert` turns a resolved colour into a three.js colour; the
 * mesh's own colour is the root's when the fur names none, and the root's the tip's
 */
export function setFur(mesh: Mesh, params: FurParams | undefined, base: Color, convert: (css: string) => Color | undefined): void {
    let shells = shellsOf(mesh);
    if (params === undefined || params.length === 0) {
        if (shells !== undefined) releaseFur(mesh);
        return;
    }
    shells ??= makeShells(mesh);
    const uniforms = shells.userData.fur as FurUniforms;
    const root = (params.color === undefined ? undefined : convert(params.color)) ?? base;
    uniforms.furLen.value = params.length;
    uniforms.furShells.value = params.shells;
    uniforms.furDen.value = params.density;
    uniforms.furCurl.value = params.curl;
    uniforms.furRoot.value.copy(root);
    uniforms.furTip.value.copy((params.tipColor === undefined ? undefined : convert(params.tipColor)) ?? root);
    shells.count = params.shells;
    shells.geometry = mesh.geometry as BufferGeometry;
    shells.receiveShadow = mesh.receiveShadow;
}

/** The fur follows its mesh's new geometry */
export function followGeometry(mesh: Mesh): void {
    const shells = shellsOf(mesh);
    if (shells !== undefined) shells.geometry = mesh.geometry as BufferGeometry;
}

/** Frees a mesh's fur: its instance buffer and material, not the geometry, which is the mesh's */
export function releaseFur(mesh: Mesh): void {
    const shells = shellsOf(mesh);
    if (shells === undefined) return;
    shells.removeFromParent();
    shells.dispose();
    (shells.material as MeshStandardMaterial).dispose();
}
