import { BufferAttribute, Color, DataTexture, InstancedMesh, MeshStandardMaterial, NearestFilter, RedFormat, RepeatWrapping } from 'three';
import type { BufferGeometry, Mesh, WebGLProgramParametersWithUniforms } from 'three';
import { BONES_PER_VERTEX } from './skinning.js';
import type { Bone } from './skinning.js';
import type { ColorResolver, JsonValue } from './tree.js';

/** The fewest and most shells a fur draws (docs/design/stateui-3d-fur-and-speed.md) */
export const FUR_SHELLS_MIN = 8;
export const FUR_SHELLS_MAX = 32;
/** The side of the noise texture, in texels: one strand a texel, its height */
const NOISE_SIZE = 64;

/** A mesh's `material.fur` as the renderer draws it: kept in bounds, colours resolved (unset: the mesh's) */
export interface FurParams {
    /** How far the outer shell stands off the surface, in scene units */
    readonly length: number;
    /** Strands a scene unit */
    readonly density: number;
    /** How much a strand turns as it rises, 0 (straight) to 1 (tight curls) */
    readonly curl: number;
    /** How far a strand hangs at its tip, as a part of its length, 0 (stands straight out) to 1 */
    readonly droop: number;
    /** Bone name to the part of the length the vertices it moves grow (0 to 1); a skinned mesh's other vertices grow all of it */
    readonly bones: ReadonlyMap<string, number> | undefined;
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
        droop: clamp(fur.droop, 0, 1, 0.3),
        bones: furBones(fur.bones),
        shells: Math.round(clamp(fur.shells, FUR_SHELLS_MIN, FUR_SHELLS_MAX, 16)),
        color: color === undefined ? undefined : resolve(color),
        tipColor: fur.tipColor === undefined ? undefined : resolve(fur.tipColor)
    };
}

/** `fur.bones`: the scale of each named bone, kept in bounds; undefined for none */
function furBones(value: JsonValue | undefined): ReadonlyMap<string, number> | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const bones = new Map(Object.entries(value).map(([name, scale]) => [name, clamp(scale, 0, 1, 1)] as const));
    return bones.size === 0 ? undefined : bones;
}

/** A skin's bones and each vertex's bones and weights, as `MeshSkin.exported` gives them */
export interface FurSkin {
    readonly bones: readonly Bone[];
    readonly indices: Uint8Array;
    readonly weights: Float32Array;
}

/**
 * The part of the fur's length each vertex grows: the weighted sum of its bones' scales in `bones` (1 for a bone not
 * named). All 1 without bones or a skin, or when the skin was bound to another vertex count. Pure
 */
export function furScales(count: number, bones: ReadonlyMap<string, number> | undefined, skin: FurSkin | undefined): Float32Array {
    const scales = new Float32Array(count).fill(1);
    if (bones === undefined || skin === undefined || skin.indices.length !== count * BONES_PER_VERTEX) return scales;
    for (let vertex = 0; vertex < count; vertex++) {
        let scale = 0;
        for (let slot = 0; slot < BONES_PER_VERTEX; slot++) {
            const at = vertex * BONES_PER_VERTEX + slot;
            scale += skin.weights[at]! * (bones.get(skin.bones[skin.indices[at]!]?.name ?? '') ?? 1);
        }
        scales[vertex] = scale;
    }
    return scales;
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

const VERTEX = `attribute float furScale;uniform float furLen,furShells,furDroop;varying float vFurH;varying vec3 vFurP,vFurN;
`;
// The shell is the instance: pushed out along the normal by its height times the vertex's length, hanging by droop
const BEGIN = `#include <begin_vertex>
vFurH=float(gl_InstanceID+1)/furShells;vFurP=position;vFurN=normal;float fl=furLen*furScale;
transformed+=normal*fl*vFurH;transformed.y-=fl*vFurH*vFurH*furDroop;`;
const FRAGMENT = `uniform sampler2D furNoise;uniform float furDen,furCurl;uniform vec3 furRoot,furTip;varying float vFurH;varying vec3 vFurP,vFurN;
float furHash(vec2 c){return fract(sin(dot(c,vec2(12.9898,78.233)))*43758.5453);}
`;
// Each cell of the strand grid holds one strand, its height from the noise and its centre moved by a hash. A strand is
// round and tapers to a point at its height, so it shows on a shell where the pixel is within its radius there; the
// lookup turns as it rises (curl), on the plane the surface faces most. Each strand goes from root to tip colour along
// its own length, is shaded darker near the skin, and is a little lighter or darker than its neighbours
const COLOR = `#include <color_fragment>
vec3 fn=abs(vFurN),fq=vFurP*furDen;float fa=vFurH*furCurl*25.;
vec2 fu=(fn.x>fn.y&&fn.x>fn.z?fq.yz:fn.y>fn.z?fq.zx:fq.xy)+furCurl*vec2(sin(fa),cos(fa))*1.5;
vec2 fc=floor(fu);float fh=texture2D(furNoise,(fc+.5)/${NOISE_SIZE}.).r,fj=furHash(fc);
vec2 fo=fract(fu)-.5-(vec2(fj,fract(fj*7.13))-.5)*.4;
if(fh<vFurH||length(fo)>.5*(1.-vFurH/fh))discard;
diffuseColor.rgb=mix(furRoot,furTip,vFurH/fh)*(.4+.6*vFurH)*(.85+.3*fj);`;

/** The uniforms of a fur's shader, set from its params */
interface FurUniforms {
    readonly furLen: { value: number };
    readonly furShells: { value: number };
    readonly furDen: { value: number };
    readonly furCurl: { value: number };
    readonly furDroop: { value: number };
    readonly furRoot: { value: Color };
    readonly furTip: { value: Color };
    readonly furNoise: { value: DataTexture };
}

/**
 * The shells of a mesh's fur: one `InstancedMesh` of the mesh's own geometry, a child of the mesh, with one instance per
 * shell, so the whole fur is one draw. Its material is a `MeshStandardMaterial` (lit as the scene is) whose shader
 * (`onBeforeCompile`) pushes shell `i` out along the normals by `length * furScale * i / shells` (`furScale`, a vertex
 * attribute, from `furScales`) and keeps the pixels within a strand's tapering radius at that height. It is not picked, not exported and casts no shadow
 */
function makeShells(mesh: Mesh): InstancedMesh {
    const uniforms: FurUniforms = {
        furLen: { value: 0 },
        furShells: { value: FUR_SHELLS_MIN },
        furDen: { value: 1 },
        furCurl: { value: 0 },
        furDroop: { value: 0 },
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
 * Gives the geometry its `furScale` attribute: `furScales` of the fur's bones over the skin. Made again only when the
 * geometry, the skin's binding or the bones changed
 */
function scaleFur(shells: InstancedMesh, geometry: BufferGeometry, bones: ReadonlyMap<string, number> | undefined, skin: FurSkin | undefined): void {
    const key = JSON.stringify(bones === undefined || skin === undefined ? null : [...bones]);
    const made = shells.userData.scaled as { geometry: BufferGeometry; indices: Uint8Array | undefined; key: string } | undefined;
    if (made !== undefined && made.geometry === geometry && made.indices === skin?.indices && made.key === key && geometry.getAttribute('furScale') !== undefined) return;
    geometry.setAttribute('furScale', new BufferAttribute(furScales(geometry.getAttribute('position').count, bones, skin), 1));
    shells.userData.scaled = { geometry, indices: skin?.indices, key };
}

/**
 * Draws a mesh's fur (`furParams`), or frees it for none. `convert` turns a resolved colour into a three.js colour; the
 * mesh's own colour is the root's when the fur names none, and the root's the tip's. `skin`, a skinned mesh's binding,
 * lets `bones` scale the length
 */
export function setFur(mesh: Mesh, params: FurParams | undefined, base: Color, convert: (css: string) => Color | undefined, skin?: FurSkin): void {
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
    uniforms.furDroop.value = params.droop;
    uniforms.furRoot.value.copy(root);
    uniforms.furTip.value.copy((params.tipColor === undefined ? undefined : convert(params.tipColor)) ?? root);
    shells.count = params.shells;
    shells.geometry = mesh.geometry as BufferGeometry;
    scaleFur(shells, shells.geometry, params.bones, skin);
    shells.receiveShadow = mesh.receiveShadow;
}

/** The fur follows its mesh's new geometry, at full length until `setFur` scales it again */
export function followGeometry(mesh: Mesh): void {
    const shells = shellsOf(mesh);
    if (shells === undefined) return;
    shells.geometry = mesh.geometry as BufferGeometry;
    scaleFur(shells, shells.geometry, undefined, undefined);
}

/** Frees a mesh's fur: its instance buffer and material, not the geometry, which is the mesh's */
export function releaseFur(mesh: Mesh): void {
    const shells = shellsOf(mesh);
    if (shells === undefined) return;
    shells.removeFromParent();
    shells.dispose();
    (shells.material as MeshStandardMaterial).dispose();
}
