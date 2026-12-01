import { symmetricEigen2 } from "../../utils/lin-alg-utils.js"

// developability-energy.ts — the intrinsic covariance energy E^λ and its
// gradient (Stein, Grinspun & Crane 2018, App. B.5): createIntrinsicEnergy().
//
// Why a file of its own: the L-BFGS runs in a Web Worker (lbfgs-worker.ts →
// lbfgs.ts), which can't import developability.ts (importing that file runs
// init(), which touches `document`). Nothing here touches the page.
//
// API: createIntrinsicEnergy(Vector, gpMesh, gpGeometry) → { energyAndGradient }.

const FOLD_LIMIT = 1e-6;     // a face normal within this (radians) of antipodal to N_i is out of the domain
const SMALL_SIN_PHI = 1e-12; // below this sin φ a face normal counts as equal to N_i (Ñ = 0)


// Equation (8)/(9) helpers. Notation: vertex i's star is the triangles ijk ∋ i,
// oriented ij, jk, ki; on the halfedge mesh that's one outgoing halfedge h per
// triangle, with h: i -> j, so j = h.next.vertex and k = h.prev.vertex
// (h.vertex is a halfedge's tail).

// cornerAngleGradients(fi, fj, fk, N): Equation (9), the gradients of the
// interior angle θ_i^jk with respect to f_j, f_k and f_i.
// Correction: the paper prints the first two as N × (f_i − f_j) / |f_i − f_j|
// (and likewise for k), whose length is always 1. The true gradient
// has length 1/|f_i − f_j|: sliding f_j sideways by δ turns the edge ij
// by δ/|f_i − f_j| radians. So the denominator here is |·|².
// The directions are the paper's: N × (f_i − f_j) is in-plane and
// perpendicular to edge ij, pointing away from k (it opens the angle);
// gθ_i = −(gθ_j + gθ_k) because translating all three corners together
// leaves θ unchanged.
function cornerAngleGradients(fi: any, fj: any, fk: any, N: any) {
    const eij = fi.minus(fj);
    const eki = fk.minus(fi);
    const gj = N.cross(eij).over(eij.norm2());
    const gk = N.cross(eki).over(eki.norm2());
    const gi = gj.plus(gk).negated();
    return { gi, gj, gk };
}

// normalGradDotX(e, N, area, x): (∇_{f_p} N_ijk)ᵀ x, using Equation (8)
// ∇_{f_i} N_ijk = ((f_k − f_j) × N_ijk) N_ijkᵀ / (2·area) (corrected).
// Only motion of f_p out of the triangle's plane tilts N, so the
// Jacobian is rank 1, and its transpose times x is N · ⟨e × N, x⟩/(2·area).
// e is the edge opposite p, taken as f[prev] − f[next] in the oriented
// triangle — exactly the paper's (f_k − f_j) for p = i, cyclically
// (f_i − f_k) for j and (f_j − f_i) for k.
// Correction: the paper prints the factor as 1/A_ijk. N = n/|n| with
// n = (f_j − f_i) × (f_k − f_i) and |n| = 2·area, and Equation (7)
// (∇A = ½ N × (f_k − f_j)) confirms A_ijk is the true area, so the
// factor is 1/(2·area).
function normalGradDotX(e: any, N: any, area: number, x: any) {
    return N.times(e.cross(N).dot(x) / (2 * area));
}

// Intrinsic covariance energy, paper Appendix B.5 (and the authors' code,
// github.com/odedstein/DevelopabilityOfTriangleMeshes, hinge_energy.cpp).
// The extrinsic λ_i (paper Sec. 4.1.2) measures how far vertex i's face
// normals are from a great circle of the unit sphere. At a sharp cone tip they
// all sit near one, so spikes and tubes are cheap (Sec. 4.1.2 warns about
// this). The intrinsic λ_i looks at the normals from the vertex normal N_i
// instead: each face normal N_ijk is mapped into N_i's tangent plane by the
// sphere's log map, a vector Ñ of length φ = ∠(N_i, N_ijk) pointing toward
// N_ijk, and λ_i is the smallest eigenvalue of the 2×2 covariance
// Ã_i = Σ θ Ñ Ñᵀ ("mirroring Equation 4"). A spike's normals then form a wide
// ring (φ ≈ 90° all around), so λ is large. A hinge's normals lie on a great
// circle through N_i, which maps to a line through the origin, so λ is still 0.
// Valence-3 vertices are skipped: per Section 4.1.4 ("Triple Points") and
// Proposition A.3, a valence-3 hinge must be flat, so the paper omits them.
// Boundary vertices are skipped too (zero energy, no gradient term of their
// own; they still move with their neighbors' stars), as in the authors' code
// (hinge_energy.cpp: `if(isB[vert]) { energy(vert) = 0; return; }`).
//
// createIntrinsicEnergy() builds the energy for one mesh. The optimizer
// changes topology (flips, collapses) by rebuilding the mesh, and then calls
// this again for the new one.
export function createIntrinsicEnergy(Vector: any, gpMesh: any, gpGeometry: any) {
    const vertices: any[] = gpMesh.vertices;
    const positions = gpGeometry.positions;

    /** One face of a star, seen from the vertex normal. */
    interface StarFace {
        h: any;          // the outgoing halfedge i -> j of this face
        theta: number;   // θ_i^jk
        m: any;          // the unit face normal N_ijk
        area: number;
        phi: number;     // ∠(N_i, N_ijk)
        sinPhi: number;
        cosPhi: number;
        mu: any;         // unit tangent at N_i toward N_ijk (μ_i in Eq. 11); 0 when φ ≈ 0
        Ntilde: any;     // Ñ = φ·μ, the log map of N_ijk at N_i
    }
    type InDomainFrame = { outOfDomain: false; Nv: any; lengthS: number; faces: StarFace[] };
    type StarFrame = { outOfDomain: true } | InDomainFrame;

    // starFrame(v): the vertex normal and each face's log-map data, or null for
    // a skipped (valence-3 or boundary) vertex. N_i is the unit vector along Σ A_ijk N_ijk
    // (App. B.5); summing the raw cross products n = (f_j − f_i) × (f_k − f_i) =
    // 2A·N gives the same direction. Out of the energy's domain (λ = +∞, so a
    // line search rejects it): Σ n = 0, or a face normal within FOLD_LIMIT of
    // antipodal to N_i, where the log map breaks down. Both mean a folded star.
    function starFrame(v: any): StarFrame | null {
        if (v.degree() === 3 || v.onBoundary()) return null;
        const S = new Vector();
        const halfedges: any[] = [];
        for (const h of v.adjacentHalfedges()) {
            if (h.onBoundary) continue;
            const fi = positions[v], fj = positions[h.next.vertex], fk = positions[h.prev.vertex];
            S.incrementBy(fj.minus(fi).cross(fk.minus(fi)));
            halfedges.push(h);
        }
        const lengthS = S.norm();
        if (!(lengthS > 0)) return { outOfDomain: true };
        const Nv = S.over(lengthS);
        const faces: StarFace[] = [];
        for (const h of halfedges) {
            const m = gpGeometry.faceNormal(h.face);
            const cosPhi = Math.max(-1, Math.min(1, m.dot(Nv)));
            const tangent = m.minus(Nv.times(cosPhi));
            const sinPhi = tangent.norm();
            const phi = Math.atan2(sinPhi, cosPhi); // stabler than acos near 0 and π
            if (phi > Math.PI - FOLD_LIMIT) return { outOfDomain: true };
            const mu = sinPhi > SMALL_SIN_PHI ? tangent.over(sinPhi) : new Vector();
            faces.push({
                h, theta: gpGeometry.angle(h.next.corner), m, area: gpGeometry.area(h.face),
                phi, sinPhi, cosPhi, mu, Ntilde: mu.times(phi),
            });
        }
        return { outOfDomain: false, Nv, lengthS, faces };
    }

    // tangentBasis(n): an orthonormal pair spanning n's tangent plane. Any
    // choice works: λ is basis-independent, and the gradient below works with
    // 3D vectors only.
    function tangentBasis(n: any) {
        const helper = Math.abs(n.x) < 0.9 ? new Vector(1, 0, 0) : new Vector(0, 1, 0);
        const t1 = n.cross(helper).unit();
        return { t1, t2: n.cross(t1) };
    }

    // vertexEnergy(v): λ_i, the smallest eigenvalue of Ã_i, its eigenvector x
    // lifted back to a 3D tangent vector, and the star frame the gradient
    // reuses. null for a skipped vertex; λ = +∞ out of domain.
    function vertexEnergy(v: any) {
        const frame = starFrame(v);
        if (!frame) return null;
        if (frame.outOfDomain) return { lambda: Infinity, x: null, frame };
        const { t1, t2 } = tangentBasis(frame.Nv);
        let a = 0, b = 0, c = 0;
        for (const f of frame.faces) {
            const u = f.Ntilde.dot(t1), w = f.Ntilde.dot(t2);
            a += f.theta * u * u; b += f.theta * u * w; c += f.theta * w * w;
        }
        const { values, vectors } = symmetricEigen2(a, b, c);
        const e = vectors[0];
        return { lambda: values[0], x: t1.times(e[0]).plus(t2.times(e[1])), frame };
    }

    // starGradient(frame, v, x, grad): adds ∇(xᵀ B x), x held fixed, into grad,
    // where B = Σ θ Ñ Ñᵀ is Ã embedded in 3D (each Ñ as a 3-vector ⊥ N_i).
    // With x = the λ_min eigenvector this is ∇λ_i: λ = min over unit tangent u
    // of uᵀBu, and the multiplier of the tangency constraint u·N_i = 0 is
    // N_iᵀBx = 0 because B·N_i = 0. Eq. 10 with Ñ in place of N:
    //   Σ (xᵀÑ)² ∇θ  +  2θ (xᵀÑ) (∇Ñ)ᵀ x,
    // and Eq. 11, dÑ = B1·dN_ijk − B2·dN_i, in the frame μ (μ_i), ν = N_i ×̂ N_ijk,
    // μ_f = ν ×̂ N_ijk = cos φ·μ − sin φ·N_i:
    //   B1 = μ μ_fᵀ + (φ/sin φ) ν νᵀ,
    //   B2 = μ μᵀ + φ N_i μᵀ + (φ/tan φ) ν νᵀ.
    // Correction: the paper prints B2's first term as μ μ_fᵀ. Rotating N_i toward
    // N_ijk by δ must shorten Ñ by exactly δ, which only μ μᵀ gives (μ μ_fᵀ gives
    // δ·cos φ). The finite-difference checks confirmed the form used here.
    // The B1 path reaches F's corners through ∇N_ijk (Eq. 8, normalGradDotX).
    // The B2 path reaches every vertex of the star through N_i = S/|S|:
    // dN_i = (I − N_i N_iᵀ) dS/|S|, and moving corner p of face G by δ changes
    // G's n by e_p × δ (e_p the edge opposite p, along the face cycle), so the
    // pull-back of W is Σ u × e_p with u = (I − N_i N_iᵀ) W/|S|. W collects
    // every face's B2ᵀx first, so the star costs O(valence).
    // Faces with Ñ = 0 (φ ≈ 0) have xᵀÑ = 0 and contribute nothing.
    function starGradient(frame: InDomainFrame, v: any, x: any, grad: any[]) {
        const { Nv, lengthS, faces } = frame;
        const W = new Vector();
        for (const f of faces) {
            const s = x.dot(f.Ntilde);
            if (s === 0) continue;
            const vj = f.h.next.vertex, vk = f.h.prev.vertex;
            const fi = positions[v], fj = positions[vj], fk = positions[vk];

            // Term 1: the angle weight θ changes (Eq. 9).
            const { gi, gj, gk } = cornerAngleGradients(fi, fj, fk, f.m);
            grad[v.index].incrementBy(gi.times(s * s));
            grad[vj.index].incrementBy(gj.times(s * s));
            grad[vk.index].incrementBy(gk.times(s * s));

            // Term 2: Ñ changes, through N_ijk (B1) and through N_i (B2).
            const coef = 2 * f.theta * s;
            const nu = Nv.cross(f.m).over(f.sinPhi);
            const muF = f.mu.times(f.cosPhi).minus(Nv.times(f.sinPhi));
            const w1 = muF.times(f.mu.dot(x)).plus(nu.times((f.phi / f.sinPhi) * nu.dot(x)));        // B1ᵀ x
            grad[v.index].incrementBy(normalGradDotX(fk.minus(fj), f.m, f.area, w1).times(coef));
            grad[vj.index].incrementBy(normalGradDotX(fi.minus(fk), f.m, f.area, w1).times(coef));
            grad[vk.index].incrementBy(normalGradDotX(fj.minus(fi), f.m, f.area, w1).times(coef));
            const w2 = f.mu.times(f.mu.dot(x) + f.phi * Nv.dot(x)).plus(nu.times((f.phi / Math.tan(f.phi)) * nu.dot(x))); // B2ᵀ x
            W.incrementBy(w2.times(coef));
        }

        // −(∇N_i)ᵀ W, to every corner of every face of the star.
        const u = W.minus(Nv.times(W.dot(Nv))).over(lengthS);
        for (const f of faces) {
            const vj = f.h.next.vertex, vk = f.h.prev.vertex;
            const fi = positions[v], fj = positions[vj], fk = positions[vk];
            grad[v.index].decrementBy(u.cross(fk.minus(fj)));
            grad[vj.index].decrementBy(u.cross(fi.minus(fk)));
            grad[vk.index].decrementBy(u.cross(fj.minus(fi)));
        }
    }

    // energyAndGradient(): E^λ := Σ_i λ_i and ∇E^λ, from one star frame and
    // eigen-solve per vertex. An out-of-domain star adds λ = +∞ and no gradient.
    function energyAndGradient(): { energy: number; gradient: any[] } {
        let energy = 0;
        const gradient = zeroField();
        for (const v of vertices) {
            const e = vertexEnergy(v);
            if (!e) continue;
            energy += e.lambda;
            if (Number.isFinite(e.lambda)) starGradient(e.frame as InDomainFrame, v, e.x, gradient);
        }
        return { energy, gradient };
    }

    // zeroField(): one zero Vector per vertex index, the accumulator the
    // gradient is summed into.
    function zeroField(): any[] {
        return vertices.map(() => new Vector());
    }

    return { energyAndGradient };
}
