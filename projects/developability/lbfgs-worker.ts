/// <reference lib="webworker" />

import { loadClassicScriptBundleInWorker } from "../../utils/worker-lib-loader.js"
import type { ReadyMessage, SetRunningMessage } from "../../utils/worker-header.js"
import { iterate, setup, type Result } from "./lbfgs.js"

// lbfgs-worker.ts — runs lbfgs.ts in a Web Worker, so the page keeps
// drawing however long an iteration takes. Owns the messaging and the
// L-BFGS's logging; lbfgs.ts itself never posts or prints.
//
// Pacing: one iteration per "continue" signal. With Frame Cap on, the page
// sends FRAME_DRAWN after drawing a payload (at most one iteration per
// frame). With it off, the worker posts NEXT to itself through a
// MessageChannel, so Stop / Step / Frame Cap messages still get read between
// iterations. continuePending drops a duplicate or stale continue signal.
//
// API (the postMessage contract with developability.ts):
// MESH / SET_RUNNING / STEP / SET_FRAME_CAP / FRAME_DRAWN in, READY / STEP_DONE
// out. Every STEP_DONE carries a fresh (structured-clone) copy of the payload.

const LIB_BASE = `${import.meta.env.BASE_URL}lib/geometry-processing-js-master/`;
const LIBRARY_SCRIPTS = [
    'linear-algebra/vector.js',
    'core/vertex.js',
    'core/edge.js',
    'core/face.js',
    'core/halfedge.js',
    'core/corner.js',
    'core/mesh.js',
    'core/geometry.js',
].map(path => LIB_BASE + path);
const LOG_EVERY = 100;      // iterations between progress lines
const MAX_MILESTONES = 40;  // milestones are E₀/2, E₀/4, ... down to E₀/2^40

/** A new mesh to optimize; the worker drops everything it had. */
export type MeshMessage = { type: 'MESH'; meshNumber: number; positions: Float64Array; faces: Int32Array };
export type StepMessage = { type: 'STEP' };
export type SetFrameCapMessage = { type: 'SET_FRAME_CAP'; frameCap: boolean };
export type FrameDrawnMessage = { type: 'FRAME_DRAWN' };
export type StepDoneMessage = { type: 'STEP_DONE'; meshNumber: number; result: Result };
export type PageToWorkerMessage = MeshMessage | SetRunningMessage | StepMessage | SetFrameCapMessage | FrameDrawnMessage;
export type WorkerToPageMessage = ReadyMessage | StepDoneMessage;

let classes: { Mesh: any; Geometry: any; Vector: any };
let meshNumber = 0;
let running = false;
let frameCap = false;
let continuePending = false;
let firstEnergy = NaN;
let nextMilestone = NaN;
let milestones = 0;
let computeMs = 0;
const next = new MessageChannel();
next.port1.onmessage = () => onContinue();

function post(message: WorkerToPageMessage) {
    (self as any).postMessage(message);
}

function runOne() {
    const start = performance.now();
    const result = iterate();
    computeMs += performance.now() - start;
    log(result);
    if (result.stopReason) running = false;
    post({ type: 'STEP_DONE', meshNumber, result });
    if (!running) return;
    continuePending = true;
    if (!frameCap) next.port2.postMessage(null);
}

function onContinue() {
    if (!continuePending) return;
    continuePending = false;
    if (running) runOne();
}

function log(result: Result) {
    const { iteration, energy, gradNorm, t, stats } = result;
    const seconds = (computeMs / 1000).toFixed(1);
    if (!result.stopReason && iteration > 0 && iteration % LOG_EVERY === 0) {
        console.log(`[lbfgs] iter ${iteration}: E = ${energy.toPrecision(6)}, ‖∇E‖ = ${gradNorm.toExponential(2)}, t = ${t.toExponential(2)}, `
            + `${seconds} s computing (${(computeMs / iteration).toFixed(1)} ms/iteration) | ${JSON.stringify(stats)}`);
    }
    while (milestones < MAX_MILESTONES && energy <= nextMilestone) {
        console.log(`[lbfgs] milestone E ≤ E₀/${2 ** (milestones + 1)} (${nextMilestone.toPrecision(4)}): iter ${iteration}, `
            + `${stats.gradientEvals} evaluations, ${seconds} s computing`);
        nextMilestone /= 2;
        milestones++;
    }
}

function onMesh(message: MeshMessage) {
    running = false;
    continuePending = false;
    meshNumber = message.meshNumber;
    const { positions } = message;
    const v = [];
    for (let i = 0; i < positions.length; i += 3) v.push(new classes.Vector(positions[i], positions[i + 1], positions[i + 2]));
    const result = setup({ v, f: Array.from(message.faces) }, classes);
    firstEnergy = result.energy;
    nextMilestone = firstEnergy / 2;
    milestones = 0;
    computeMs = 0;
    console.log(`[lbfgs] mesh ${meshNumber}: ${positions.length / 3} vertices, ${message.faces.length / 3} faces, E₀ = ${firstEnergy.toPrecision(6)}`);
    post({ type: 'STEP_DONE', meshNumber, result });
}

(self as any).onmessage = (event: MessageEvent<PageToWorkerMessage>) => {
    const message = event.data;
    switch (message.type) {
        case 'MESH':
            onMesh(message);
            break;
        case 'SET_RUNNING':
            running = message.isRunning;
            if (running && !continuePending) runOne();
            break;
        case 'SET_FRAME_CAP': {
            const wasCapped = frameCap;
            frameCap = message.frameCap;
            if (running && wasCapped && !frameCap && continuePending) next.port2.postMessage(null);
            break;
        }
        case 'FRAME_DRAWN':
            onContinue();
            break;
        case 'STEP':
            running = false;
            runOne();
            break;
    }
};

async function bootstrap() {
    const start = performance.now();
    classes = await loadClassicScriptBundleInWorker(LIBRARY_SCRIPTS, ['Mesh', 'Geometry', 'Vector']) as typeof classes;
    post({ type: 'READY', loadTimeMs: performance.now() - start });
}

bootstrap();
