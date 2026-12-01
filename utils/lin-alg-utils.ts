// lin-alg-utils.ts — small dense linear-algebra helpers, in plain
// TypeScript on number arrays and {x, y, z} vectors.
//
// Why a separate file instead of the vendored library: geometry-processing-
// js's Eigen build (linear-algebra-asm.js, loaded by asset-loader.ts's
// loadLinearAlgebraLib()) exposes sparse/dense arithmetic and solvers, but no
// SVD or eigen solver, and every DenseMatrix lives on the WASM heap and must
// be freed through memoryManager. The helpers here cover what the
// developability energy and its optimizer need (a symmetric 2×2
// eigendecomposition per vertex, and vector operations on the whole mesh as
// one point in R^(3V)), with no heap bookkeeping at all.

/** Anything with numeric x/y/z: geometry-processing-js Vector, THREE.Vector3, plain objects. */
export interface Vec3 {
    x: number;
    y: number;
    z: number;
}

/**
 * symmetricEigen2(a, b, c)
 *
 * Why: the intrinsic covariance energy needs the smallest eigenpair of a
 * symmetric 2×2 matrix [[a, b], [b, c]] at every vertex, and its λ is often
 * tiny. The closed form (a + c)/2 − √(...) subtracts two nearly equal numbers
 * there and loses digits; a rotation doesn't.
 *
 * How: one Jacobi rotation diagonalizes a 2×2 exactly. The rotation J by
 * angle ϑ gives JᵀAJ a zero off-diagonal when t = tan ϑ solves
 * t² + 2τt − 1 = 0 with τ = (c − a)/(2b); the smaller root
 * t = sign(τ)/(|τ| + √(1+τ²)) keeps the rotation under 45°, for stability
 * (Numerical Recipes §11.1). The rotated diagonal is a − t·b and c + t·b; the
 * rotation's columns (cos, −sin) and (sin, cos) are the matching unit
 * eigenvectors.
 *
 * @returns eigenvalues sorted ascending, and the matching unit eigenvectors.
 */
export function symmetricEigen2(a: number, b: number, c: number): { values: [number, number]; vectors: [number[], number[]] } {
    if (b === 0) {
        return a <= c
            ? { values: [a, c], vectors: [[1, 0], [0, 1]] }
            : { values: [c, a], vectors: [[0, 1], [1, 0]] };
    }
    const tau = (c - a) / (2 * b);
    const t = (tau >= 0 ? 1 : -1) / (Math.abs(tau) + Math.sqrt(1 + tau * tau));
    const cs = 1 / Math.sqrt(1 + t * t);
    const sn = t * cs;
    const lp = a - t * b, lq = c + t * b;
    return lp <= lq
        ? { values: [lp, lq], vectors: [[cs, -sn], [sn, cs]] }
        : { values: [lq, lp], vectors: [[sn, cs], [cs, -sn]] };
}

/**
 * flatDot / flatNorm / axpy / scaleInPlace / maxVertexNorm
 *
 * Why: an optimizer works on the whole mesh as one point in R^(3V), stored as
 * one Float64Array with 3 entries per vertex (x0, y0, z0, x1, ...). These are
 * the few vector operations it needs on that layout, without allocating a
 * Vector per vertex.
 *
 * How: plain loops. axpy returns a new array; scaleInPlace overwrites its
 * argument. maxVertexNorm is the largest per-vertex 3-vector length (how far
 * the farthest-moving vertex goes along a direction).
 */
export function flatDot(a: Float64Array, b: Float64Array): number {
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
    return sum;
}

export function flatNorm(a: Float64Array): number {
    return Math.sqrt(flatDot(a, a));
}

// axpy(x, alpha, y) = x + α·y, as a new array.
export function axpy(x: Float64Array, alpha: number, y: Float64Array): Float64Array {
    const out = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) out[i] = x[i] + alpha * y[i];
    return out;
}

export function scaleInPlace(x: Float64Array, alpha: number): void {
    for (let i = 0; i < x.length; i++) x[i] *= alpha;
}

export function maxVertexNorm(v: Float64Array): number {
    let max = 0;
    for (let i = 0; i < v.length; i += 3) max = Math.max(max, Math.hypot(v[i], v[i + 1], v[i + 2]));
    return max;
}
