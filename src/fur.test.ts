import { InstancedMesh, Raycaster, Vector3 } from 'three';
import type { Mesh, MeshStandardMaterial } from 'three';
import { describe, expect, it } from 'vitest';
import { FUR_SHELLS_MAX, FUR_SHELLS_MIN, furParams } from './fur.js';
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
        const few = furParams({ fur: { shells: 2, length: -1, density: 0, curl: 3 } }, literal);
        const many = furParams({ fur: { shells: 99.4 } }, literal);
        const plain = furParams({ fur: {} }, literal);

        // Assert
        expect([FUR_SHELLS_MIN, FUR_SHELLS_MAX]).toEqual([8, 32]);
        expect(few).toMatchObject({ shells: 8, length: 0, density: 1, curl: 1 });
        expect(many?.shells).toBe(32);
        expect(plain).toEqual({ length: 0.05, density: 60, curl: 0, shells: 16, color: undefined, tipColor: undefined });
        expect(furParams({ color: '#ffffff' }, literal)).toBeUndefined();
    });

    it('should take the material colour for the root when the fur names none', () => {
        // Act
        const params = furParams({ color: '#f0e0d0', fur: { tipColor: '#ffffff' } }, literal);

        // Assert
        expect([params?.color, params?.tipColor]).toEqual(['#f0e0d0', '#ffffff']);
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
