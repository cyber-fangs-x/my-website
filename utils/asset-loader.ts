import * as THREE from "three/webgpu"
import { STLLoader } from "three/addons/loaders/STLLoader.js"
import { mergeVertices } from "three/addons/utils/BufferGeometryUtils.js"

// asset-loader.ts — turns an .obj file into the two structures a discrete-
// differential-geometry graphics script needs, kept index-aligned with each
// other: a renderable THREE.Mesh, and the vendored geometry-processing-js
// library's halfedge Mesh + Geometry (see public/lib/geometry-processing-js-
// master/). This file only instantiates those objects — it never wraps them
// in anything new, so a script gets the real THREE.Mesh/Mesh/Geometry
// instances to build TSL shaders and DDG algorithms directly against.
//
// The geometry-processing-js files under public/lib/... are plain classic
// scripts with no `export` statements — they were written to run as a
// sequence of <script> tags sharing one global scope, not as ES modules.
// That's why this file can't `import` Mesh/Geometry/MeshIO the normal way,
// and instead injects those <script> tags itself at runtime, via
// loadGeometryProcessingLib() below.
//
// One wrinkle that isn't obvious up front: `class Mesh {...}` etc. are
// top-level `class` declarations, and — unlike `var` or `function`
// declarations — a top-level `class`/`let`/`const` in a classic script does
// NOT become a `window` property. It creates a binding in the shared
// global *scope*, so any later classic <script> can reference the bare
// identifier `Mesh` directly (that's how the vendored library's own demo
// pages use it), but `window.Mesh` is still `undefined`. An ES module (this
// file included) has no access to that shared global scope at all — only
// to real properties on `window` — so reading `window.Mesh` right after
// injecting the scripts doesn't work. bridgeGlobals() below is the fix: one
// more tiny inline classic <script>, injected after the rest, that does
// `window.__bridge = { Mesh, Geometry, MeshIO }` — being a classic script
// itself, it can see those bare identifiers, and assigning them onto
// `window` finally makes them real properties this module can read.
// loadGeometryProcessingLib() and loadLinearAlgebraLib() are the only two
// places in this file that ever touch `window` — every other function
// below gets its classes as an ordinary local value from one of them, so
// this global-scope wrinkle stays contained to those two functions.
//
// The vendored library itself stays untouched, untyped .js under public/
// (out of scope for this project's TS port), so every shape below that
// ultimately comes from it — Mesh, Geometry, MeshIO, and the polygon-soup/
// vertex/face objects buildThreeMesh() reads — is deliberately `any`,
// matching this project's chosen "ambient any-shim" strategy for untyped
// external code (see types/three-shims.d.ts for the same approach applied
// to three/webgpu & three/tsl).

// One-off augmentation for the transient bridge property bridgeGlobals()
// stashes on `window` — see the file header above for why this needs to
// exist at all. Declared optional and deleted again by bridgeGlobals()
// itself immediately after reading it, so it's never actually present
// outside that one synchronous window.
declare global {
    interface Window {
        __gpLibBridge?: Record<string, any>;
    }
}

const GP_LIB_BASE = `${import.meta.env.BASE_URL}lib/geometry-processing-js-master/`;

// Loads one classic <script> and resolves once it has run (or rejects on a
// network/parse error). Scripts are awaited one at a time by the callers
// below rather than fired off in parallel, so dependency order between
// files (e.g. core/mesh.js referencing the bare `Vertex`/`Edge`/... globals
// core/vertex.js etc. define) is always respected.
function loadScript(src: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = src;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error(`asset-loader: failed to load script "${src}"`));
        document.head.appendChild(script);
    });
}

async function loadScriptsInOrder(paths: string[]): Promise<void> {
    for (const path of paths) {
        await loadScript(GP_LIB_BASE + path);
    }
}

// See the file header comment for why this is needed: top-level `class`
// declarations in the classic scripts above never become `window`
// properties, so this bridges the requested names onto `window` via one
// more inline classic script that *can* see them as bare identifiers. Runs
// synchronously — an inline script (no `src`) executes immediately when
// inserted, so the bridged values are readable right after appendChild.
function bridgeGlobals(names: string[]): Record<string, any> {
    const script = document.createElement('script');
    script.textContent = `window.__gpLibBridge = { ${names.join(', ')} };`;
    document.head.appendChild(script);
    const bridged = window.__gpLibBridge;
    delete window.__gpLibBridge;
    document.head.removeChild(script);
    return bridged!;
}

let geometryProcessingLibPromise: Promise<{ Mesh: any; Geometry: any; MeshIO: any; Vector: any }> | null = null;

/**
 * loadGeometryProcessingLib()
 *
 * Idempotent: the first call injects the 9 vendored <script> tags this
 * loader needs (linear-algebra/vector.js, the core/*.js halfedge classes,
 * and utils/meshio.js) in dependency order and caches the resulting
 * promise; every later call — from this file or from a graphics script —
 * just awaits that same cached, already-resolved promise instead of
 * re-injecting anything. Safe to call as many times as needed.
 *
 * Only the classes this loader actually uses are loaded — Geometry's
 * laplaceMatrix()/massMatrix()/complexLaplaceMatrix() reference further
 * globals (SparseMatrix, Triplet, Complex, ...) inside their own method
 * bodies, but since this loader never calls those methods, that heavier
 * dependency chain is left to loadLinearAlgebraLib() (below) instead.
 *
 * @returns the vendored library's classes, read off `window` once its
 *   scripts have run. `Vector` is included so a script can build its own
 *   polygon soup `{ v: Vector[], f: number[] }`.
 */
export function loadGeometryProcessingLib(): Promise<{ Mesh: any; Geometry: any; MeshIO: any; Vector: any }> {
    if (!geometryProcessingLibPromise) {
        geometryProcessingLibPromise = loadScriptsInOrder([
            'linear-algebra/vector.js',
            'core/vertex.js',
            'core/edge.js',
            'core/face.js',
            'core/halfedge.js',
            'core/corner.js',
            'core/mesh.js',
            'core/geometry.js',
            'utils/meshio.js',
        ]).then(() => bridgeGlobals(['Mesh', 'Geometry', 'MeshIO', 'Vector'])) as Promise<{ Mesh: any; Geometry: any; MeshIO: any; Vector: any }>;
    }
    return geometryProcessingLibPromise;
}

let linearAlgebraLibPromise: Promise<{
    DenseMatrix: any; SparseMatrix: any; Triplet: any;
    Complex: any; ComplexSparseMatrix: any; ComplexTriplet: any;
    EmscriptenMemoryManager: any;
}> | null = null;

/**
 * loadLinearAlgebraLib()
 *
 * Idempotent, same pattern as loadGeometryProcessingLib() — but for the
 * separate, heavier dependency chain behind Geometry's laplaceMatrix()/
 * massMatrix()/complexLaplaceMatrix(): an Emscripten/asm.js-compiled
 * sparse-linear-algebra engine (linear-algebra-asm.js, which defines the
 * global `Module` those methods call into), plus the DenseMatrix/
 * SparseMatrix/Complex/ComplexSparseMatrix wrapper classes built on it.
 *
 * Not called by loadObjAsset() by default — only call this (directly, or
 * via loadObjAsset's `options.linearAlgebra`) from a script that actually
 * needs Laplacian-style matrix math. One thing this loader deliberately
 * does *not* set up: DenseMatrix/SparseMatrix/Complex constructors all
 * reference a bare `memoryManager` global (see emscripten-memory-manager.js)
 * that the *calling script* must create itself — e.g.
 * `window.memoryManager = new EmscriptenMemoryManager();` — and later call
 * `memoryManager.deleteExcept([...])` on to free heap-allocated matrices,
 * since the JS garbage collector can't reach them. That lifecycle is
 * algorithm-specific (which matrices to keep alive, and when to free the
 * rest), so it belongs in each algorithm script, not in a generic loader.
 */
export function loadLinearAlgebraLib(): Promise<{
    DenseMatrix: any; SparseMatrix: any; Triplet: any;
    Complex: any; ComplexSparseMatrix: any; ComplexTriplet: any;
    EmscriptenMemoryManager: any;
}> {
    if (!linearAlgebraLibPromise) {
        linearAlgebraLibPromise = loadScriptsInOrder([
            'linear-algebra/linear-algebra-asm.js',
            'linear-algebra/emscripten-memory-manager.js',
            'linear-algebra/dense-matrix.js',
            'linear-algebra/sparse-matrix.js',
            'linear-algebra/complex.js',
            'linear-algebra/complex-sparse-matrix.js',
        ]).then(() => bridgeGlobals([
            'DenseMatrix', 'SparseMatrix', 'Triplet',
            'Complex', 'ComplexSparseMatrix', 'ComplexTriplet',
            'EmscriptenMemoryManager',
        ])) as Promise<{
            DenseMatrix: any; SparseMatrix: any; Triplet: any;
            Complex: any; ComplexSparseMatrix: any; ComplexTriplet: any;
            EmscriptenMemoryManager: any;
        }>;
    }
    return linearAlgebraLibPromise;
}

let heatMethodLibPromise: Promise<{ HeatMethod: any }> | null = null;

/**
 * loadHeatMethodLib()
 *
 * Idempotent, same pattern as loadGeometryProcessingLib()/loadLinearAlgebraLib() above — injects
 * projects/geodesic-distance/heat-method.js (defines `class HeatMethod`), after first awaiting
 * both of its dependency chains: the halfedge Mesh/Geometry classes (HeatMethod's constructor
 * calls geometry.massMatrix()/laplaceMatrix()) and the WASM-backed linear-algebra classes those
 * methods reference (SparseMatrix, Triplet) plus the ones HeatMethod.compute() itself uses
 * (DenseMatrix, Cholesky via SparseMatrix#chol()).
 *
 * As with loadLinearAlgebraLib(), the calling script must still create
 * `(window as any).memoryManager = new EmscriptenMemoryManager()` itself before constructing any
 * DenseMatrix — that lifecycle stays algorithm-specific, not this loader's job.
 */
export function loadHeatMethodLib(): Promise<{ HeatMethod: any }> {
    if (!heatMethodLibPromise) {
        heatMethodLibPromise = Promise.all([loadGeometryProcessingLib(), loadLinearAlgebraLib()])
            .then(() => loadScript(GP_LIB_BASE + 'projects/geodesic-distance/heat-method.js'))
            .then(() => bridgeGlobals(['HeatMethod'])) as Promise<{ HeatMethod: any }>;
    }
    return heatMethodLibPromise;
}

/**
 * fetchObjText(filepath)
 *
 * Fetches the raw text of an .obj file. `filepath` is resolved against
 * `import.meta.env.BASE_URL` (Vite's configured site-root prefix — '/' in
 * dev, '/my-website/' in the GitHub Pages build) rather than the calling
 * page's own URL, so the same relative path (e.g. 'assets/bunny.obj') works
 * identically no matter which page a graphics script runs on, and survives
 * `npm run build` unchanged as long as the file lives under public/.
 *
 * @param filepath - path under the site root, e.g. 'assets/bunny.obj'.
 * @returns the file's contents.
 */
export async function fetchObjText(filepath: string): Promise<string> {
    const url = import.meta.env.BASE_URL + filepath;
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`asset-loader: failed to fetch "${url}" (${response.status} ${response.statusText})`);
    }
    return response.text();
}

/** A polygon soup: a flat, 0-indexed triangle list read from an .obj file. */
export interface PolygonSoup {
    v: any[];
    f: number[];
}

/**
 * parsePolygonSoup(objText)
 *
 * Thin call to MeshIO.readOBJ(), which turns raw .obj text into a "polygon
 * soup" — `{ v: Vector[], f: number[] }`, a flat 0-indexed triangle list.
 * Only triangulated meshes are supported; the library itself only reports
 * that failure via a browser `alert()` and returns `undefined`, so this
 * turns that into a real, catchable Error instead.
 *
 * @returns the polygon soup.
 */
export async function parsePolygonSoup(objText: string): Promise<PolygonSoup> {
    const { MeshIO } = await loadGeometryProcessingLib();
    const polygonSoup = MeshIO.readOBJ(objText);
    if (!polygonSoup) {
        throw new Error('asset-loader: MeshIO.readOBJ() failed to parse this .obj text — only triangulated meshes are supported.');
    }
    return polygonSoup;
}

/**
 * buildGpMesh(polygonSoup)
 *
 * Builds geometry-processing-js's halfedge Mesh — pure connectivity
 * (vertices/edges/faces/halfedges/corners and how they link), with no
 * coordinates at all. On success every element gets a 0-based `.index`,
 * which is what keeps this mesh, its eventual Geometry, and the THREE.Mesh
 * built from them all aligned to the same vertex/face numbering.
 *
 * @returns the built Mesh instance.
 */
export async function buildGpMesh(polygonSoup: PolygonSoup): Promise<any> {
    const { Mesh } = await loadGeometryProcessingLib();
    const gpMesh = new Mesh();
    const ok = gpMesh.build(polygonSoup);
    if (!ok) {
        throw new Error('asset-loader: Mesh.build() failed — not a valid manifold mesh (non-manifold or isolated vertices/faces).');
    }
    return gpMesh;
}

/**
 * buildGpGeometry(gpMesh, polygonSoup, normalizePositions)
 *
 * Builds geometry-processing-js's Geometry — the geometric realization laid
 * on top of a built Mesh, holding actual vertex positions and every method
 * that needs them (lengths, areas, normals, curvatures, Laplacians). Kept
 * separate from Mesh because a Mesh's combinatorics don't need positions at
 * all, and (elsewhere in the library) the same Mesh can carry more than one
 * Geometry — e.g. a second, flattened (u,v) one.
 *
 * When `normalizePositions` is true (the library's own default), the
 * constructor re-centers and rescales `polygonSoup.v`'s Vector objects *in
 * place* to fit a unit sphere — buildThreeMesh() below must run after this,
 * reading positions from `gpGeometry.positions`, never `polygonSoup.v`
 * directly, so it always sees the final, post-normalization coordinates.
 *
 * @param gpMesh - a Mesh already built via buildGpMesh().
 * @param polygonSoup - the same polygon soup gpMesh was built from.
 * @returns the built Geometry instance.
 */
export async function buildGpGeometry(
    gpMesh: any,
    polygonSoup: PolygonSoup,
    normalizePositions: boolean = true,
): Promise<any> {
    const { Geometry } = await loadGeometryProcessingLib();
    return new Geometry(gpMesh, polygonSoup.v, normalizePositions);
}

/**
 * buildThreeMesh(gpMesh, gpGeometry)
 *
 * Builds a plain THREE.Mesh from gpMesh/gpGeometry: one position per vertex
 * (from `gpGeometry.positions[v]`, written at that vertex's `.index` so the
 * buffer offsets line up with gpMesh.vertices/gpGeometry.positions), one
 * triangle per face (from `f.adjacentVertices()`), and normals computed by
 * three's own `computeVertexNormals()` — not a geometry-processing-js
 * normal formula, so this step stays independent of whichever discrete
 * normal convention (equally-weighted, area-weighted, ...) an algorithm
 * script wants to study or compare against later.
 *
 * No material is assigned — this project's materials are always an
 * explicit TSL `*NodeMaterial` graph (see cube.ts), which the calling
 * script builds and assigns itself; a generic loader has no business
 * guessing one.
 *
 * @param gpMesh - a Mesh already built via buildGpMesh().
 * @param gpGeometry - a Geometry already built via buildGpGeometry() for gpMesh.
 */
export function buildThreeMesh(gpMesh: any, gpGeometry: any): any {
    const vertexCount = gpMesh.vertices.length;
    const positions = new Float32Array(vertexCount * 3);
    for (const v of gpMesh.vertices) {
        const p = gpGeometry.positions[v];
        positions[3 * v.index + 0] = p.x;
        positions[3 * v.index + 1] = p.y;
        positions[3 * v.index + 2] = p.z;
    }

    const faceCount = gpMesh.faces.length;
    const indices = new Uint32Array(faceCount * 3);
    for (const f of gpMesh.faces) {
        let i = 0;
        for (const v of f.adjacentVertices()) {
            indices[3 * f.index + i] = v.index;
            i++;
        }
    }

    const bufferGeometry = new THREE.BufferGeometry();
    bufferGeometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    bufferGeometry.setIndex(new THREE.BufferAttribute(indices, 1));
    bufferGeometry.computeVertexNormals();

    return new THREE.Mesh(bufferGeometry);
}

/** Options accepted by {@link loadObjAsset}. */
export interface LoadObjAssetOptions {
    /** forwarded to buildGpGeometry(). @default true */
    normalizePositions?: boolean;
    /**
     * also await loadLinearAlgebraLib() before returning, for a script that
     * will call gpGeometry.laplaceMatrix()/massMatrix()/complexLaplaceMatrix().
     * @default false
     */
    linearAlgebra?: boolean;
}

/**
 * Everything {@link loadObjAsset} builds from one .obj file. `threeMesh` is
 * untyped (`any`): its real runtime type is THREE.Mesh, but three ships no
 * types for three/webgpu at all (see types/three-shims.d.ts).
 */
export interface LoadedObjAsset {
    threeMesh: any;
    gpMesh: any;
    gpGeometry: any;
    polygonSoup: PolygonSoup;
}

/**
 * loadObjAsset(filepath, options)
 *
 * The master function: loads an .obj file and builds every structure a
 * graphics script needs from it, in as few lines as this file can manage:
 *
 *   const { threeMesh, gpMesh, gpGeometry } = await loadObjAsset('assets/bunny.obj');
 *
 * Internally this is just steps 1-6 above run in the order their data
 * dependencies require (fetch → parse → build Mesh → build Geometry →
 * build THREE.Mesh) — call the individual functions directly instead if a
 * script only needs one step, or needs to re-run just one of them.
 *
 * @param filepath - path under the site root, e.g. 'assets/bunny.obj'.
 */
export async function loadObjAsset(filepath: string, options: LoadObjAssetOptions = {}): Promise<LoadedObjAsset> {
    const { normalizePositions = true, linearAlgebra = false } = options;

    await loadGeometryProcessingLib();
    if (linearAlgebra) await loadLinearAlgebraLib();

    const objText = await fetchObjText(filepath);
    const polygonSoup = await parsePolygonSoup(objText);
    const gpMesh = await buildGpMesh(polygonSoup);
    const gpGeometry = await buildGpGeometry(gpMesh, polygonSoup, normalizePositions);
    const threeMesh = buildThreeMesh(gpMesh, gpGeometry);

    return { threeMesh, gpMesh, gpGeometry, polygonSoup };
}

/**
 * weldGeometry(geometry)
 *
 * Why: three keeps a separate copy of a vertex wherever its attributes
 * differ, even when its position is the same: a parametric geometry's
 * u = 0 / u = 1 seam (the uv's differ), a sphere's poles, every corner of
 * an .stl triangle soup (the face normals differ). Anything built on
 * halfedge connectivity would read each copy as a boundary, a slit, or a
 * disconnected triangle. Welding merges them back into one vertex each.
 *
 * How: clones the geometry and deletes its uv/normal attributes, so
 * mergeVertices() compares positions only, then lets mergeVertices()
 * collapse the duplicates into one indexed vertex. The tolerance is three's
 * default, 1e-4, in absolute units, so a caller with a tiny or huge model
 * should rescale it first (as loadStlMesh() does). A tolerance larger than the
 * model's shortest edges merges distinct vertices and leaves degenerate
 * triangles. The result has no normals; call computeVertexNormals() if it
 * will be rendered.
 *
 * @param geometry - an indexed or non-indexed THREE.BufferGeometry; not modified.
 * @returns a new, indexed BufferGeometry with positions only.
 */
export function weldGeometry(geometry: any): any {
    const soup = geometry.clone();
    soup.deleteAttribute('uv');
    soup.deleteAttribute('normal');
    const welded = mergeVertices(soup);
    soup.dispose();
    return welded;
}

/**
 * loadStlMesh(filepath)
 *
 * Why: an .stl file is a raw triangle soup. Each triangle stores its own
 * three corner positions, so a vertex shared by six triangles appears six
 * times, and no triangle knows its neighbours. Anything built on halfedge
 * connectivity (the flow worker's Mesh.build(), a cotan Laplacian) would see
 * every triangle as its own disconnected island. This welds the soup back
 * into an indexed mesh, so it can be used just like loadObjAsset()'s
 * threeMesh. Only the THREE.Mesh is built; unlike loadObjAsset(), there is
 * no gpMesh/gpGeometry. A script that needs those builds them from the
 * flattened arrays, as minimal-surface's flow worker does.
 *
 * How:
 *   1. three's STLLoader parses the file (binary or ASCII).
 *   2. weldGeometry() collapses the duplicates into one indexed vertex. The
 *      soup is first scaled to a unit bounding sphere, so the weld tolerance
 *      (1e-4) is relative to the model's size, whatever units it was exported
 *      in.
 *   3. Positions are normalized the same way Geometry's normalize() does it
 *      for loadObjAsset(): the vertex centroid moves to the origin and the
 *      farthest vertex lands at radius 1. That way an .stl and an .obj come
 *      out at the same scale and are interchangeable in a scene.
 *   4. Normals are computed by three's computeVertexNormals(), as in
 *      buildThreeMesh().
 *
 * @param filepath - path under the site root, e.g. 'assets/bumpysphere.stl'.
 * @returns a THREE.Mesh with an indexed geometry and no material.
 */
export async function loadStlMesh(filepath: string): Promise<any> {
    const url = import.meta.env.BASE_URL + filepath;
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`asset-loader: failed to fetch "${url}" (${response.status} ${response.statusText})`);
    }
    const soup = new STLLoader().parse(await response.arrayBuffer());

    soup.computeBoundingSphere();
    const { center, radius } = soup.boundingSphere;
    soup.translate(-center.x, -center.y, -center.z);
    soup.scale(1 / radius, 1 / radius, 1 / radius);
    const geometry = weldGeometry(soup);
    soup.dispose();

    const position = geometry.attributes.position;
    const centroid = new THREE.Vector3();
    const p = new THREE.Vector3();
    for (let i = 0; i < position.count; i++) centroid.add(p.fromBufferAttribute(position, i));
    centroid.divideScalar(position.count);
    geometry.translate(-centroid.x, -centroid.y, -centroid.z);
    let maxRadius = 0;
    for (let i = 0; i < position.count; i++) maxRadius = Math.max(maxRadius, p.fromBufferAttribute(position, i).length());
    geometry.scale(1 / maxRadius, 1 / maxRadius, 1 / maxRadius);

    geometry.computeVertexNormals();
    return new THREE.Mesh(geometry);
}
