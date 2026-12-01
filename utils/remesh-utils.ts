import type { PolygonSoup } from "./asset-loader.js"

// remesh-utils.ts — topology changes for the vendored halfedge mesh: the
// small-angle cleanup by edge flips and collapses (flipOrCollapseSmallAngles),
// and buildMeshSync(), which builds the halfedge mesh from a polygon soup.
//
// Why soups in, soups out: geometry-processing-js's Mesh is build-once (Mesh.build()
// from a polygon soup; there are no mutation operators), so the cleanup reads the
// current halfedge Mesh + Geometry and returns a new PolygonSoup. The caller
// rebuilds with buildMeshSync(). That's O(n) per rebuild, and the cleanup pass
// returns no soup when nothing changed, so a rebuild only happens when the
// topology really changes. buildMeshSync() takes the already-loaded classes as
// arguments, which keeps everything here synchronous and free of the
// library-loading step.
//
// Every soup returned owns fresh Vector objects: a new Geometry keeps references
// to soup.v, so sharing Vectors with the old Geometry would let one mesh's edits
// leak into the other.

// A triangle with an angle below MIN_ANGLE gets cleaned up: two small angles
// make it a "cap" (flip), one makes it a "needle" (collapse), following the
// paper's Fig. 18. MIN_ANGLE itself is a conventional choice; we couldn't
// confirm the paper's value.
// DEGENERATE_EDGE (× mean edge length) marks an edge as zero-length, which
// gets collapsed whatever its angles (they're numerically meaningless).
const MIN_ANGLE = (5 * Math.PI) / 180;
const DEGENERATE_EDGE = 1e-8;

/**
 * buildMeshSync(soup, Mesh, Geometry)
 *
 * Why: an optimizer rebuilds its halfedge mesh mid-run after every remesh that
 * changed something, so it can't await asset-loader.ts's buildGpMesh() /
 * buildGpGeometry(). The caller passes the already-loaded classes in (a worker
 * gets them from worker-lib-loader.ts, the page from loadGeometryProcessingLib()).
 *
 * How: new Mesh().build(soup), then new Geometry(gpMesh, soup.v, false), so the
 * positions keep their size. Throws if the soup isn't a manifold mesh.
 */
export function buildMeshSync(soup: PolygonSoup, Mesh: any, Geometry: any): { gpMesh: any; gpGeometry: any } {
    const gpMesh = new Mesh();
    if (!gpMesh.build(soup)) throw new Error('remesh-utils: Mesh.build() failed: the soup is not a manifold mesh');
    return { gpMesh, gpGeometry: new Geometry(gpMesh, soup.v, false) };
}

/**
 * flipOrCollapseSmallAngles(gpMesh, gpGeometry, Vector)
 *
 * Why: the descent drives some triangles toward slivers. Their angle weights
 * and normals blow up the Eq. (9)/(8) gradient (both scale like 1/edge), and a
 * zero-area triangle has no normal at all. One cleanup pass after each step
 * keeps the mesh usable (paper Sec. 4.3).
 *
 * How: every triangle with an angle below MIN_ANGLE, worst first, by how many
 * of its angles are small (paper Fig. 18):
 *   - cap (two small angles, so the third is near 180°): flip the edge opposite
 *     the largest angle.
 *   - needle (one small angle, so the edge opposite it is short): collapse that
 *     edge to its midpoint.
 *   - zero-length edge (< DEGENERATE_EDGE × mean edge length): collapse it,
 *     whatever the angle count says.
 * Validity tests:
 *   - cap:
 *     The flip splits that edge's other triangle at the cap's flat vertex
 *     instead. Valid only if the edge is interior, its two opposite vertices aren't
 *     already joined (that would duplicate an edge), both endpoints keep degree
 *     ≥ 3, both new normals agree with both old ones, and the smallest angle of
 *     the pair improves.
 *   - needle: valid only if the edge and its endpoints are interior, the link condition holds (the
 *     endpoints share exactly their two opposite vertices; otherwise the collapse
 *     pinches the surface into a non-manifold edge), the two opposite vertices
 *     keep degree ≥ 3, the merged vertex has degree ≥ 3, more than 4 vertices
 *     remain, and no surviving triangle's normal turns over.
 * The halfedge mesh isn't updated during the pass, so each op claims its region
 * (its key vertices plus their 1-rings). An op whose region overlaps an earlier
 * one is deferred to the next pass. Ops with disjoint regions read and write
 * disjoint stars, so they can't invalidate each other. The caller repeats
 * passes (rebuilding in between) until soup comes back null.
 *
 * @returns the new soup, or null if no flip or collapse was applied.
 */
export function flipOrCollapseSmallAngles(gpMesh: any, gpGeometry: any, Vector: any): PolygonSoup | null {
    const vertices: any[] = gpMesh.vertices;
    const position = (u: any) => gpGeometry.positions[u];


    // Bad triangles, worst first. Each halfedge h is paired with the angle
    // opposite it (at h.corner) and its edge's length.
    const bad: { face: any; smallest: number; corners: { h: any; angle: number; length: number }[] }[] = [];
    for (const face of gpMesh.faces) {
        let smallest = Infinity;
        const corners = [...face.adjacentHalfedges()].map((h: any) => {
            const angle = gpGeometry.angle(h.corner);
            const safe = Number.isNaN(angle) ? 0 : angle; // NaN: a zero-length edge
            smallest = Math.min(smallest, safe);
            return { h, angle: safe, length: 0 };
        });
        if (smallest >= MIN_ANGLE) continue;
        for (const c of corners) c.length = gpGeometry.length(c.h.edge);
        bad.push({ face, smallest, corners });
    }
    bad.sort((p, q) => p.smallest - q.smallest);

    if (bad.length === 0) return null; // the usual case: skip copying the mesh
    const newPositions: any[] = vertices.map(u => copyVector(position(u), Vector));
    const triangles: (number[] | null)[] = gpMesh.faces.map((f: any) => [...f.adjacentVertices()].map((u: any) => u.index));
    const alive = new Uint8Array(vertices.length).fill(1);
    const claimed = new Uint8Array(vertices.length);
    let aliveCount = vertices.length;
    let flips = 0, collapses = 0;
    const degenerateLength = DEGENERATE_EDGE * gpGeometry.meanEdgeLength();

    const regionOf = (keys: any[]) => {
        const region = new Set<number>();
        for (const u of keys) {
            region.add(u.index);
            for (const w of u.adjacentVertices()) region.add(w.index);
        }
        return region;
    };
    const isFree = (region: Set<number>) => [...region].every(i => !claimed[i]);
    const claim = (region: Set<number>) => { for (const i of region) claimed[i] = 1; };

    for (const { face, corners } of bad) {
        if (!triangles[face.index]) continue; // removed by an earlier collapse this pass
        const shortest = corners.reduce((p, q) => (q.length < p.length ? q : p));
        const largest = corners.reduce((p, q) => (q.angle > p.angle ? q : p));
        const smallestCorner = corners.reduce((p, q) => (q.angle < p.angle ? q : p));
        const smallCount = corners.filter(c => c.angle < MIN_ANGLE).length;
        const isCap = shortest.length >= degenerateLength && smallCount >= 2;
        const h = isCap ? largest.h : (shortest.length < degenerateLength ? shortest.h : smallestCorner.h);
        const a = h.vertex, b = h.next.vertex, c = h.prev.vertex;
        const t = h.twin;
        const d = t.prev.vertex;
        const region = regionOf(isCap ? [a, b, c, d] : [a, b]);
        if (!isFree(region)) continue; // retried next pass

        if (isCap) {
            if (!canFlipEdge(h, gpGeometry)) continue;
            // h's face is a→b→c and t's is b→a→d, so the quad is a, d, b, c in
            // order; the new diagonal c–d gives a→d→c and d→b→c.
            triangles[h.face.index] = [a.index, d.index, c.index];
            triangles[t.face.index] = [d.index, b.index, c.index];
            flips++;
        } else {
            const midpoint = position(a).plus(position(b)).over(2);
            if (!canCollapseEdge(h, midpoint, gpGeometry, aliveCount)) continue;
            triangles[h.face.index] = null;
            triangles[t.face.index] = null;
            for (const f of b.adjacentFaces()) {
                const tri = triangles[f.index];
                if (tri) triangles[f.index] = tri.map(i => (i === b.index ? a.index : i));
            }
            newPositions[a.index] = midpoint;
            alive[b.index] = 0;
            aliveCount--;
            collapses++;
        }
        claim(region);
    }

    if (flips + collapses === 0) return null;
    // vertexMap: old vertex index -> new index (-1 for a vertex collapsed away).
    const vertexMap = new Int32Array(vertices.length);
    const v: any[] = [];
    for (let i = 0; i < vertices.length; i++) {
        vertexMap[i] = alive[i] ? v.length : -1;
        if (alive[i]) v.push(newPositions[i]);
    }
    const f: number[] = [];
    for (const tri of triangles) {
        if (tri) f.push(vertexMap[tri[0]], vertexMap[tri[1]], vertexMap[tri[2]]);
    }
    return { v, f };

}

// canFlipEdge(h, gpGeometry): the cap-flip validity tests (listed in
// flipOrCollapseSmallAngles' header), for flipping h's edge ab of faces
// a→b→c and b→a→d to the diagonal c–d.
function canFlipEdge(h: any, gpGeometry: any): boolean {
    const position = (u: any) => gpGeometry.positions[u];
    const t = h.twin;
    if (h.onBoundary || t.onBoundary) return false;
    const a = h.vertex, b = h.next.vertex, c = h.prev.vertex, d = t.prev.vertex;
    if (c === d) return false;
    for (const u of c.adjacentVertices()) if (u === d) return false;
    if (a.degree() <= 3 || b.degree() <= 3) return false;
    const pa = position(a), pb = position(b), pc = position(c), pd = position(d);
    if (!flipKeepsOrientation(pa, pb, pc, pd, gpGeometry.faceNormal(h.face), gpGeometry.faceNormal(t.face))) return false;
    const before = Math.min(triangleMinAngle(pa, pb, pc), triangleMinAngle(pb, pa, pd));
    const after = Math.min(triangleMinAngle(pa, pd, pc), triangleMinAngle(pd, pb, pc));
    return after > before;
}

// canCollapseEdge(h, midpoint, gpGeometry, aliveCount): the needle-collapse
// validity tests (listed in flipOrCollapseSmallAngles' header), for collapsing
// h's edge ab to midpoint with aliveCount vertices still alive in the pass.
function canCollapseEdge(h: any, midpoint: any, gpGeometry: any, aliveCount: number): boolean {
    const position = (u: any) => gpGeometry.positions[u];
    const t = h.twin;
    if (h.onBoundary || t.onBoundary) return false;
    const a = h.vertex, b = h.next.vertex, c = h.prev.vertex, d = t.prev.vertex;
    if (a.onBoundary() || b.onBoundary()) return false;
    if (aliveCount <= 4) return false;
    const neighborsOfA = new Set<any>(a.adjacentVertices());
    let shared = 0;
    for (const u of b.adjacentVertices()) if (neighborsOfA.has(u)) shared++;
    if (shared !== 2) return false;
    if (c.degree() <= 3 || d.degree() <= 3) return false;
    if (a.degree() + b.degree() - 4 < 3) return false;
    for (const u of [a, b]) {
        for (const f of u.adjacentFaces()) {
            if (f === h.face || f === t.face) continue;
            const p = [...f.adjacentVertices()].map((w: any) => (w === a || w === b ? midpoint : position(w)));
            const n = p[1].minus(p[0]).cross(p[2].minus(p[0]));
            if (!(n.dot(gpGeometry.faceNormal(f)) > 0)) return false;
        }
    }
    return true;
}

// flipKeepsOrientation(pa, pb, pc, pd, N1, N2): whether flipping edge ab of
// faces a→b→c (normal N1) and b→a→d (normal N2) to c–d keeps both new faces,
// a→d→c and d→b→c, facing the same side as both old ones (every pairwise dot
// product positive). A flip across a non-convex or sharply folded quad fails it.
function flipKeepsOrientation(pa: any, pb: any, pc: any, pd: any, N1: any, N2: any): boolean {
    const n1 = pd.minus(pa).cross(pc.minus(pa)); // a→d→c
    const n2 = pb.minus(pd).cross(pc.minus(pd)); // d→b→c
    return n1.dot(N1) > 0 && n1.dot(N2) > 0 && n2.dot(N1) > 0 && n2.dot(N2) > 0;
}

function copyVector(p: any, Vector: any): any {
    return new Vector(p.x, p.y, p.z);
}

// The interior angle at p of triangle pqr.
function angleAt(p: any, q: any, r: any): number {
    const u = q.minus(p).unit(), w = r.minus(p).unit();
    return Math.acos(Math.max(-1, Math.min(1, u.dot(w))));
}

function triangleMinAngle(p: any, q: any, r: any): number {
    return Math.min(angleAt(p, q, r), angleAt(q, r, p), angleAt(r, p, q));
}
