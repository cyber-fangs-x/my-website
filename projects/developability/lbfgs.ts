import type { PolygonSoup } from "../../utils/asset-loader.js"
import { axpy, flatDot, flatNorm, maxVertexNorm, scaleInPlace } from "../../utils/lin-alg-utils.js"
import { centroid, faceGeometry, flatMeshFrom, flattenField, incidentEdgeStats, meanEdgeLength, scaleAbout, surfaceArea, unitNormals, writePositions, type FlatMesh } from "../../utils/flat-mesh.js"
import { buildMeshSync, flipOrCollapseSmallAngles } from "../../utils/remesh-utils.js"
import { createIntrinsicEnergy } from "./developability-energy.js"

// lbfgs.ts — L-BFGS for the intrinsic developability energy (Stein, Grinspun &
// Crane 2018, Sec. 4.3; the energy is in developability-energy.ts), and nothing
// else. Runs inside lbfgs-worker.ts.
//
// API:
//   - setup(soup, classes): start on a new mesh.
//   - iterate(): one optimizer iteration.
// Both return a Result (the payload the worker posts to the page).
//
// Our additions to the authors' method sit in the Improvements section at the
// bottom, behind two switches; the core marks where each one plugs in.

// --- Switches -----------------------------------------------------------------
const GEOMETRY_IMPROVEMENTS = false;  // per-vertex step weights, speed limit, flip/crush trial check, area normalization
const OPTIMIZER_IMPROVEMENTS = false; // Armijo-only fallback, curvature guard, descent check

// --- Core settings ------------------------------------------------------------
const MEMORY_SIZE = 20;            // (s, y) pairs kept
const C1 = 1e-4;                   // sufficient decrease: E_trial ≤ E + C1·t·slope
const C2 = 0.9;                    // curvature: slope_trial ≥ C2·slope
const MAX_LINE_SEARCH_TRIES = 40;
const FIRST_STEP_DISTANCE = 0.1;   // this × mean edge: how far the farthest vertex moves on a step with an empty memory
const GRAD_LIMIT = 1e-5;           // this × ‖∇E‖ at setup: stop ("gradient small")
const STEPS_LIMIT = 1e-9;          // this × mean edge: stop when the last step moved no vertex farther ("steps negligible")
const AREA_MIN = 1e-10;            // this × mean edge²: setup refuses a face with a smaller twice-area
const MAX_REMESH_PASSES = 5;

// --- Improvement settings -----------------------------------------------------
const STEP_DISTANCE_MAX = 0.5;     // this × the vertex's shortest incident edge: the speed limit per step
const SHRINK_AREA_MIN = 0.1;       // this × the face's reference twice-area: a smaller trial face is crushed
const AREA_DRIFT_LIMIT = 0.01;     // relative to the target area: rescale beyond this drift
const CURVATURE_MIN = 1e-10;       // this × ‖s‖‖y‖: store a pair only if yᵀs is larger

// --- Types ----------------------------------------------------------------------
type Step = { t: number; positions: Float64Array; E: number; grad: Float64Array };
export type Result = {
    stopReason: string | null;
    iteration: number;
    energy: number;
    gradNorm: number;
    t: number;
    positions: Float64Array;
    faces: Int32Array | null; // only after the topology changed
    stats: typeof stats;
};

// --- Variables (camelCase: changed below) ----------------------------------------
let Mesh: any, Geometry: any, Vector: any;                // the vendored library's classes, set in setup
let gpHalfEdgeMesh: any, gpGeometry: any;                 // gpGeometry.positions is the energy's scratch pad
let energy: ReturnType<typeof createIntrinsicEnergy>;
let flatMesh: FlatMesh;                                   // flatMesh.positions: the official positions
let E = NaN;
let grad: Float64Array = new Float64Array(0);
let LB: { S: Float64Array[]; Y: Float64Array[]; rho: number[] } = { S: [], Y: [], rho: [] }; // oldest first
let g0 = NaN;                                             // ‖∇E‖ at setup
let lastStepMax = Infinity;                               // largest vertex move of the last step
let lastT = NaN;
let iterations = 0;
let topologyChanged = false;
let preconditionerWeights: Float64Array = new Float64Array(0); // one per vertex; all 1 without GEOMETRY_IMPROVEMENTS
let initialArea = NaN;
let refN: Float64Array = new Float64Array(0);             // unit face normals the trial check compares against
let refA2: Float64Array = new Float64Array(0);            // twice the face areas, likewise
const stats = {
    gradientEvals: 0,
    numInvalidTrials: 0,
    speedLimitHits: 0,
    armijo: 0,
    skippedPairs: 0,
    descentCheckMemClears: 0,
    lineSearchMemClears: 0,
};

// --- Core -------------------------------------------------------------------------

// evaluate(positions): E and ∇E at positions. The energy reads only
// gpGeometry.positions, so the positions are written there first.
function evaluate(positions: Float64Array) {
    writePositions(gpHalfEdgeMesh, gpGeometry, positions);
    const { energy: value, gradient } = energy.energyAndGradient();
    stats.gradientEvals++;
    return { E: value, grad: flattenField(gradient) };
}

function buildMesh(soup: PolygonSoup) {
    ({ gpMesh: gpHalfEdgeMesh, gpGeometry } = buildMeshSync(soup, Mesh, Geometry));
    energy = createIntrinsicEnergy(Vector, gpHalfEdgeMesh, gpGeometry);
    flatMesh = flatMeshFrom(gpHalfEdgeMesh, gpGeometry);
}

// restart(): start over on the current mesh. The memory describes vertices
// that a remesh may have changed, so it's dropped.
function restart() {
    LB = { S: [], Y: [], rho: [] };
    if (GEOMETRY_IMPROVEMENTS) {
        rescaleToTargetArea();
        const FG = faceGeometry(flatMesh);
        refN = unitNormals(FG);
        refA2 = FG.A2;
    }
    preconditionerWeights = GEOMETRY_IMPROVEMENTS ? stepWeights() : new Float64Array(flatMesh.positions.length / 3).fill(1);
    ({ E, grad } = evaluate(flatMesh.positions));
    lastStepMax = Infinity;
}

// direction(): d = −H·∇E by the two-loop recursion (Nocedal & Wright, Alg. 7.4),
// with H0 = γ·P (P = the per-vertex step weights).
function direction(): Float64Array {
    const k = LB.S.length, w = preconditionerWeights;
    const q = grad.slice();
    const alpha = new Float64Array(k);
    for (let i = k - 1; i >= 0; i--) {
        alpha[i] = LB.rho[i] * flatDot(LB.S[i], q);
        for (let n = 0; n < q.length; n++) q[n] -= alpha[i] * LB.Y[i][n];
    }
    const r = q.map((x, n) => w[(n / 3) | 0] * x);
    let gamma: number;
    if (k === 0) {
        gamma = FIRST_STEP_DISTANCE * meanEdgeLength(flatMesh) / maxVertexNorm(r);
    } else {
        const s = LB.S[k - 1], y = LB.Y[k - 1];
        let yPy = 0;
        for (let n = 0; n < y.length; n++) yPy += w[(n / 3) | 0] * y[n] * y[n];
        gamma = flatDot(s, y) / yPy;
    }
    scaleInPlace(r, gamma);
    for (let i = 0; i < k; i++) {
        const beta = LB.rho[i] * flatDot(LB.Y[i], r);
        for (let n = 0; n < r.length; n++) r[n] += (alpha[i] - beta) * LB.S[i][n];
    }
    scaleInPlace(r, -1);
    if (OPTIMIZER_IMPROVEMENTS && !isDownhill(r)) {
        LB = { S: [], Y: [], rho: [] };
        stats.descentCheckMemClears++;
        return direction();
    }
    return r;
}

// lineSearch(d): weak Wolfe by bracketing (the paper's Lewis–Overton search).
// A trial that goes too far becomes hi, one too timid becomes lo; the next t
// bisects [lo, hi], or doubles while hi is still ∞.
function lineSearch(d: Float64Array): Step | null {
    const slope = flatDot(grad, d);
    const tMax = GEOMETRY_IMPROVEMENTS ? speedLimit(d) : Infinity;
    let lo = 0, hi = Infinity, t = Math.min(1, tMax);
    let best: Step | null = null;
    for (let tries = 0; tries < MAX_LINE_SEARCH_TRIES; tries++) {
        const positions = axpy(flatMesh.positions, t, d);
        if (GEOMETRY_IMPROVEMENTS && !trialIsValid(positions)) {
            hi = t;
            stats.numInvalidTrials++;
        } else {
            const trial: Step = { t, positions, ...evaluate(positions) };
            if (!(trial.E <= E + C1 * t * slope)) {
                hi = t; // too far (a NaN energy fails here too)
            } else {
                if (OPTIMIZER_IMPROVEMENTS) best = bestSufficientDecrease(best, trial);
                if (flatDot(trial.grad, d) >= C2 * slope) return trial;
                if (GEOMETRY_IMPROVEMENTS && t >= tMax) {
                    stats.speedLimitHits++;
                    return trial;
                }
                lo = t;
            }
        }
        t = hi < Infinity ? (lo + hi) / 2 : Math.min(2 * t, tMax);
    }
    if (best) stats.armijo++; // best is only ever set with OPTIMIZER_IMPROVEMENTS
    return best;
}

// accept(step, d): the found step becomes official, and its pair is remembered.
function accept(step: Step, d: Float64Array) {
    const s = d.map(x => step.t * x);
    const y = step.grad.map((g, n) => g - grad[n]);
    if (OPTIMIZER_IMPROVEMENTS && !pairIsUsable(s, y)) {
        stats.skippedPairs++;
    } else {
        LB.S.push(s); LB.Y.push(y); LB.rho.push(1 / flatDot(y, s));
        if (LB.S.length > MEMORY_SIZE) { LB.S.shift(); LB.Y.shift(); LB.rho.shift(); }
    }
    flatMesh.positions = step.positions;
    E = step.E;
    grad = step.grad;
    lastStepMax = step.t * maxVertexNorm(d);
    lastT = step.t;
    if (GEOMETRY_IMPROVEMENTS) {
        const FG = faceGeometry(flatMesh);
        refN = unitNormals(FG);
        refA2 = FG.A2;
        rescaleOnDrift();
    }
}

// remesh(): small-angle cleanup (paper Sec. 4.3) until nothing changes; a
// changed mesh is a new problem, so the optimizer restarts on it.
function remesh() {
    let changed = false;
    for (let pass = 0; pass < MAX_REMESH_PASSES; pass++) {
        const soup = flipOrCollapseSmallAngles(gpHalfEdgeMesh, gpGeometry, Vector);
        if (!soup) break;
        buildMesh(soup);
        changed = true;
    }
    if (changed) {
        topologyChanged = true;
        restart();
    }
}

function result(stopReason: string | null): Result {
    return {
        stopReason,
        iteration: iterations,
        energy: E,
        gradNorm: flatNorm(grad),
        t: lastT,
        positions: flatMesh.positions,
        faces: topologyChanged ? flatMesh.faces : null,
        stats: { ...stats },
    };
}

export function setup(soup: PolygonSoup, classes: { Mesh: any; Geometry: any; Vector: any }): Result {
    ({ Mesh, Geometry, Vector } = classes);
    buildMesh(soup);
    const areaMin = AREA_MIN * meanEdgeLength(flatMesh) ** 2;
    if (faceGeometry(flatMesh).A2.some(a => !(a >= areaMin))) throw new Error('[lbfgs] setup: the mesh has a degenerate face');
    if (GEOMETRY_IMPROVEMENTS) initialArea = surfaceArea(flatMesh);
    for (const key in stats) stats[key as keyof typeof stats] = 0;
    iterations = 0;
    lastT = NaN;
    topologyChanged = true; // the first payload carries the faces
    restart();
    g0 = flatNorm(grad);
    return result(null);
}

export function iterate(): Result {
    if (flatNorm(grad) <= GRAD_LIMIT * g0) return result('gradient small');
    if (lastStepMax <= STEPS_LIMIT * meanEdgeLength(flatMesh)) return result('steps negligible');
    iterations++;
    topologyChanged = false;
    const d = direction();
    const step = lineSearch(d);
    if (step) accept(step, d);
    writePositions(gpHalfEdgeMesh, gpGeometry, flatMesh.positions); // erase the scratch pad
    if (!step) {
        if (LB.S.length > 0) {
            LB = { S: [], Y: [], rho: [] };
            stats.lineSearchMemClears++;
            return result(null);
        }
        return result('line search failed');
    }
    remesh();
    return result(null);
}

// --- Improvements ---------------------------------------------------------------
// Geometry (GEOMETRY_IMPROVEMENTS)

// stepWeights(): (mean incident edge / mean edge)² per vertex, so vertices of
// small triangles take small steps. Unitless, so a rescale keeps it valid.
function stepWeights(): Float64Array {
    const { mean } = incidentEdgeStats(flatMesh);
    const edge = meanEdgeLength(flatMesh);
    return mean.map(m => (m / edge) ** 2);
}

// speedLimit(d): the largest t that moves no vertex more than
// STEP_DISTANCE_MAX × its shortest incident edge.
function speedLimit(d: Float64Array): number {
    const { min } = incidentEdgeStats(flatMesh);
    let tMax = Infinity;
    for (let v = 0; v < min.length; v++) {
        const length = Math.hypot(d[3 * v], d[3 * v + 1], d[3 * v + 2]);
        if (length > 0) tMax = Math.min(tMax, STEP_DISTANCE_MAX * min[v] / length);
    }
    return tMax;
}

// trialIsValid(positions): no face turned 90° or more, or shrank below
// SHRINK_AREA_MIN of its reference. The energy can't see a face turn over
// (it only uses N Nᵀ), so this is the only thing that does.
function trialIsValid(positions: Float64Array): boolean {
    const FG = faceGeometry(flatMesh, positions);
    if (FG.invalid) return false;
    for (let F = 0; F < FG.A2.length; F++) {
        const d = FG.n[3 * F] * refN[3 * F] + FG.n[3 * F + 1] * refN[3 * F + 1] + FG.n[3 * F + 2] * refN[3 * F + 2];
        if (!(d > 0) || !(FG.A2[F] >= SHRINK_AREA_MIN * refA2[F])) return false;
    }
    return true;
}

function rescaleToTargetArea() {
    const positions = flatMesh.positions;
    scaleAbout(positions, centroid(positions), Math.sqrt(initialArea / surfaceArea(flatMesh)));
}

// rescaleOnDrift(): finite steps make the mesh grow. E is scale-invariant, so
// a rescale by α keeps E and the memory valid if ∇E → ∇E/α, s → αs, y → y/α.
function rescaleOnDrift() {
    const area = surfaceArea(flatMesh);
    if (Math.abs(area / initialArea - 1) <= AREA_DRIFT_LIMIT) return;
    const alpha = Math.sqrt(initialArea / area);
    scaleAbout(flatMesh.positions, centroid(flatMesh.positions), alpha);
    scaleInPlace(grad, 1 / alpha);
    for (const s of LB.S) scaleInPlace(s, alpha);
    for (const y of LB.Y) scaleInPlace(y, 1 / alpha);
    scaleInPlace(refA2, alpha * alpha);
}

// Optimizer (OPTIMIZER_IMPROVEMENTS)

// pairIsUsable(s, y): yᵀs > 0 keeps H positive definite (so −H·∇E is downhill).
function pairIsUsable(s: Float64Array, y: Float64Array): boolean {
    return flatDot(y, s) > CURVATURE_MIN * flatNorm(s) * flatNorm(y);
}

function isDownhill(d: Float64Array): boolean {
    return flatDot(grad, d) < 0;
}

// bestSufficientDecrease(best, trial): the lower-energy one; accepted if the
// line search runs out of tries.
function bestSufficientDecrease(best: Step | null, trial: Step): Step {
    return !best || trial.E < best.E ? trial : best;
}
