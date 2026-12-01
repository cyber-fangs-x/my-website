import * as THREE from "three/webgpu"
import type { Vec3 } from "./lin-alg-utils.js"

// flat-mesh.ts — a triangle mesh as three flat typed arrays, and the
// measurements an optimizer needs on it.
//
// Why: an optimizer treats the mesh as one point in R^(3V) (positions packed
// x0, y0, z0, x1, ...), and it measures trial positions that the halfedge
// mesh isn't at. geometry-processing-js's Geometry reads only its own stored
// positions and allocates a Vector per operation; these functions take the
// positions as an argument and allocate nothing per face.
//
// API:
//   - FlatMesh { positions, faces, edges }: 3 numbers per vertex, 3 vertex
//     indices per face (halfedge/CCW order), 2 per edge.
//   - flatMeshFrom(gpMesh, gpGeometry), readPositions / writePositions(gpMesh,
//     gpGeometry[, positions]), flattenField(vectors): the bridge to and from
//     the halfedge mesh.
//   - faceGeometry, unitNormals: per-face normals and areas.
//   - surfaceArea, meanEdgeLength, incidentEdgeStats: sizes.
//   - centroid, scaleAbout: the whole shape.
//   - bufferGeometryFrom(positions, faces): a THREE.BufferGeometry to draw.
// Functions that need connectivity take a FlatMesh, plus optional positions
// (default: the mesh's own) so trial positions can be measured too.

export interface FlatMesh {
    positions: Float64Array;
    faces: Int32Array;
    edges: Int32Array;
}

/** Per-face unnormalized normals n = (p_b − p_a) × (p_c − p_a) and their lengths A2 = |n| = 2·area. */
export interface FaceGeometry {
    n: Float64Array;
    A2: Float64Array;
    invalid: boolean; // some face has zero or non-finite area
}

export function flatMeshFrom(gpMesh: any, gpGeometry: any): FlatMesh {
    const positions = readPositions(gpMesh, gpGeometry);
    const faces = new Int32Array(3 * gpMesh.faces.length);
    for (const f of gpMesh.faces) {
        let i = 0;
        for (const v of f.adjacentVertices()) faces[3 * f.index + i++] = v.index;
    }
    const edges = new Int32Array(2 * gpMesh.edges.length);
    for (const e of gpMesh.edges) {
        edges[2 * e.index] = e.halfedge.vertex.index;
        edges[2 * e.index + 1] = e.halfedge.twin.vertex.index;
    }
    return { positions, faces, edges };
}

export function readPositions(gpMesh: any, gpGeometry: any): Float64Array {
    const positions = new Float64Array(3 * gpMesh.vertices.length);
    for (const v of gpMesh.vertices) {
        const p = gpGeometry.positions[v];
        positions[3 * v.index] = p.x; positions[3 * v.index + 1] = p.y; positions[3 * v.index + 2] = p.z;
    }
    return positions;
}

export function writePositions(gpMesh: any, gpGeometry: any, positions: Float64Array): void {
    for (const v of gpMesh.vertices) {
        const p = gpGeometry.positions[v];
        p.x = positions[3 * v.index]; p.y = positions[3 * v.index + 1]; p.z = positions[3 * v.index + 2];
    }
}

// flattenField(vectors): a per-vertex Vector field (indexed by vertex) as a flat array.
export function flattenField(vectors: Vec3[]): Float64Array {
    const out = new Float64Array(3 * vectors.length);
    for (let i = 0; i < vectors.length; i++) {
        out[3 * i] = vectors[i].x; out[3 * i + 1] = vectors[i].y; out[3 * i + 2] = vectors[i].z;
    }
    return out;
}

export function faceGeometry(mesh: FlatMesh, positions: Float64Array = mesh.positions): FaceGeometry {
    const { faces } = mesh, f = positions;
    const count = faces.length / 3;
    const n = new Float64Array(3 * count), A2 = new Float64Array(count);
    let invalid = false;
    for (let F = 0; F < count; F++) {
        const a = 3 * faces[3 * F], b = 3 * faces[3 * F + 1], c = 3 * faces[3 * F + 2];
        const ux = f[b] - f[a], uy = f[b + 1] - f[a + 1], uz = f[b + 2] - f[a + 2];
        const wx = f[c] - f[a], wy = f[c + 1] - f[a + 1], wz = f[c + 2] - f[a + 2];
        const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
        n[3 * F] = nx; n[3 * F + 1] = ny; n[3 * F + 2] = nz;
        A2[F] = Math.hypot(nx, ny, nz);
        if (!(A2[F] > 0) || !Number.isFinite(A2[F])) invalid = true;
    }
    return { n, A2, invalid };
}

export function unitNormals(FG: FaceGeometry): Float64Array {
    const N = new Float64Array(FG.n.length);
    for (let F = 0; F < FG.A2.length; F++) {
        for (let k = 0; k < 3; k++) N[3 * F + k] = FG.n[3 * F + k] / FG.A2[F];
    }
    return N;
}

export function surfaceArea(mesh: FlatMesh, positions: Float64Array = mesh.positions): number {
    let sum = 0;
    for (const a of faceGeometry(mesh, positions).A2) sum += a / 2;
    return sum;
}

export function meanEdgeLength(mesh: FlatMesh, positions: Float64Array = mesh.positions): number {
    const { edges } = mesh, f = positions;
    let sum = 0;
    for (let e = 0; e < edges.length; e += 2) {
        const a = 3 * edges[e], b = 3 * edges[e + 1];
        sum += Math.hypot(f[b] - f[a], f[b + 1] - f[a + 1], f[b + 2] - f[a + 2]);
    }
    return sum / (edges.length / 2);
}

// incidentEdgeStats(mesh, positions): per vertex, the shortest and the mean
// length of its incident edges.
export function incidentEdgeStats(mesh: FlatMesh, positions: Float64Array = mesh.positions) {
    const { edges } = mesh, f = positions;
    const vertexCount = f.length / 3;
    const min = new Float64Array(vertexCount).fill(Infinity);
    const sum = new Float64Array(vertexCount), count = new Float64Array(vertexCount);
    for (let e = 0; e < edges.length; e += 2) {
        const i = edges[e], j = edges[e + 1];
        const length = Math.hypot(f[3 * j] - f[3 * i], f[3 * j + 1] - f[3 * i + 1], f[3 * j + 2] - f[3 * i + 2]);
        for (const v of [i, j]) {
            min[v] = Math.min(min[v], length);
            sum[v] += length;
            count[v]++;
        }
    }
    return { min, mean: sum.map((s, v) => s / count[v]) };
}

export function centroid(positions: Float64Array): [number, number, number] {
    const c: [number, number, number] = [0, 0, 0];
    for (let i = 0; i < positions.length; i++) c[i % 3] += positions[i];
    const count = positions.length / 3;
    return [c[0] / count, c[1] / count, c[2] / count];
}

// scaleAbout(positions, c, alpha): positions ← c + α(positions − c), in place.
export function scaleAbout(positions: Float64Array, c: [number, number, number], alpha: number): void {
    for (let i = 0; i < positions.length; i++) positions[i] = c[i % 3] + alpha * (positions[i] - c[i % 3]);
}

// bufferGeometryFrom(positions, faces): an indexed THREE.BufferGeometry for
// drawing (float32, as the GPU uses). Normals are left to the caller.
export function bufferGeometryFrom(positions: Float64Array, faces: Int32Array): any {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(positions), 3));
    geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(faces), 1));
    return geometry;
}
