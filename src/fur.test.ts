import { InstancedMesh, Raycaster, Vector3 } from 'three';
import type { Mesh, MeshStandardMaterial } from 'three';
import { describe, expect, it } from 'vitest';
import { FUR_SHELLS_MAX, FUR_SHELLS_MIN, furParams, furScales } from './fur.js';
import { createColorConverter } from './materials.js';
import { SceneGraph } from './scene.js';
import type { JsonValue, Scene3dTree } from './tree.js';

const literal = (value: JsonValue): string | undefined => (typeof value === 'string' && value.startsWith('#') ? value : undefined);
const PATH = '$.app.children.dog';
const mesh = (properties: Record<string, JsonValue>): Scene3dTree => ({ kind: 'mesh', key: 'dog', path: PATH, properties: { geometry: { kind: 'sphere' }, ...properties }, children: [] });
const shellsOf = (object: Mesh | undefined): InstancedMesh[] => (object?.children ?? []).filter((child): child is InstancedMesh => child instanceof InstancedMesh);

describe('furParams (docs/design/stateui-3d-fur-and-speed.md)', () => {
    it('should keep the shells within 8 to 32 and the other values in bounds, with defaults', () => {
        // Act
        const few = furParams({ fur: { shells: 2, length: -1, density: 0, curl: 3, droop: 2, bones: { neck: -1, snout: 0.25 } } }, literal);
        const many = furParams({ fur: { shells: 99.4 } }, literal);
        const plain = furParams({ fur: {} }, literal);

        // Assert
        expect([FUR_SHELLS_MIN, FUR_SHELLS_MAX]).toEqual([8, 32]);
        expect(few).toMatchObject({ shells: 8, length: 0, density: 1, curl: 1, droop: 1 });
        expect([...(few?.bones ?? [])]).toEqual([['neck', 0], ['snout', 0.25]]);
        expect(many?.shells).toBe(32);
        expect(plain).toEqual({ length: 0.05, density: 60, curl: 0, droop: 0.3, bones: undefined, shells: 16, color: undefined, tipColor: undefined });
        expect(furParams({ color: '#ffffff' }, literal)).toBeUndefined();
    });

    it('should take the material colour for the root when the fur names none', () => {
        // Act
        const params = furParams({ color: '#f0e0d0', fur: { tipColor: '#ffffff' } }, literal);

        // Assert
        expect([params?.color, params?.tipColor]).toEqual(['#f0e0d0', '#ffffff']);
    });
});

describe('furScales', () => {
    it('should weigh each vertex by its bones scales, 1 for a bone not named, and all 1 without bones or a matching skin', () => {
        // Arrange
        const skin = { bones: [{ name: 'neck', parent: -1, head: [0, 0, 0], tail: [0, 1, 0] }, { name: 'ear', parent: 0, head: [0, 1, 0], tail: [0, 2, 0] }] as const, indices: new Uint8Array([0, 1, 0, 0, 1, 0, 0, 0]), weights: new Float32Array([0.5, 0.5, 0, 0, 1, 0, 0, 0]) };
        const bones = new Map([['neck', 0.2]]);

        // Act
        const scales = furScales(2, bones, skin);

        // Assert
        expect([...scales].map((scale) => Number(scale.toFixed(3)))).toEqual([0.6, 1]);
        expect([...furScales(2, undefined, skin)]).toEqual([1, 1]);
        expect([...furScales(3, bones, skin)]).toEqual([1, 1, 1]);
    });
});

describe('A mesh with fur (Node, no WebGL)', () => {
    it('should draw the shells as one instanced mesh of the mesh geometry, one instance a shell', () => {
        // Arrange
        const scene = new SceneGraph(literal, createColorConverter(undefined));

        // Act
        scene.sync([mesh({ material: { color: '#ffffff', fur: { length: 0.1, shells: 24, curl: 0.8 } } })]);

        // Assert
        const object = scene.objectOf(PATH) as Mesh;
        const shells = shellsOf(object);
        expect(shells).toHaveLength(1);
        expect(shells[0]?.count).toBe(24);
        expect(shells[0]?.geometry).toBe(object.geometry);
        expect((shells[0]?.material as MeshStandardMaterial).customProgramCacheKey()).toBe('fur');
    });

    it('should follow a new geometry, change the shells in place and free them when the fur goes', () => {
        // Arrange
        const scene = new SceneGraph(literal, createColorConverter(undefined));
        scene.sync([mesh({ material: { fur: { length: 0.1 } } })]);
        const object = scene.objectOf(PATH) as Mesh;
        const first = shellsOf(object)[0];

        // Act
        scene.sync([mesh({ geometry: { kind: 'box' }, material: { fur: { length: 0.1, shells: 8 } } })]);
        const after = shellsOf(object);
        scene.sync([mesh({ geometry: { kind: 'box' }, material: {} })]);

        // Assert
        expect(after).toEqual([first]);
        expect(after[0]?.count).toBe(8);
        expect(after[0]?.geometry).toBe(object.geometry);
        expect(object.geometry.type).toBe('BoxGeometry');
        expect(shellsOf(object)).toEqual([]);
    });

    it('should give a skinned mesh a furScale attribute from fur.bones, and full length to a mesh without bones', () => {
        // Arrange
        const scene = new SceneGraph(literal, createColorConverter(undefined));
        const skin = { bones: { neck: { head: [0, -2, 0], tail: [0, 2, 0] } } };

        // Act
        scene.sync([mesh({ skin, material: { fur: { length: 0.1, bones: { neck: 0.25 } } } })]);
        const scaled = [...((scene.objectOf(PATH) as Mesh).geometry.getAttribute('furScale').array as Float32Array)];
        scene.sync([mesh({ skin, material: { fur: { length: 0.1 } } })]);
        const full = [...((scene.objectOf(PATH) as Mesh).geometry.getAttribute('furScale').array as Float32Array)];

        // Assert
        expect(scaled.length).toBeGreaterThan(0);
        expect(scaled.every((scale) => scale === 0.25)).toBe(true);
        expect(full.every((scale) => scale === 1)).toBe(true);
    });

    it('should not be what a ray hits', () => {
        // Arrange
        const scene = new SceneGraph(literal, createColorConverter(undefined));
        scene.sync([mesh({ material: { fur: { length: 0.5 } } })]);
        scene.root.updateMatrixWorld(true);

        // Act
        const hits = new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1)).intersectObject(scene.root, true);

        // Assert
        expect(hits.length).toBeGreaterThan(0);
        expect(hits.every((hit) => !(hit.object instanceof InstancedMesh))).toBe(true);
    });
});
