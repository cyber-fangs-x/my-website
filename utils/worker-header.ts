// worker-header.ts — the postMessage types every worker-backed graphics script
// shares with its main thread: the worker announcing it's ready, and Run on/off.
// Type-only: erased at build time. Each worker defines its own project-specific
// messages (its mesh/setup message, its step result) next to its code, and
// builds its message unions from these plus its own:
//   - projects/minimal-surface/flow-worker.ts (INIT / BUFFER_RETURN / STEP_DONE)
//   - projects/developability/lbfgs-worker.ts (MESH / STEP / SET_FRAME_CAP / FRAME_DRAWN / STEP_DONE)

/** The vendored library finished loading; the worker is ready for its setup message. */
export interface ReadyMessage {
    type: 'READY';
    loadTimeMs: number;
}

/**
 * Starts or stops the worker's run. Idempotent: sending the state the worker
 * is already in does nothing.
 */
export interface SetRunningMessage {
    type: 'SET_RUNNING';
    isRunning: boolean;
}
