import * as THREE from "three/webgpu"
import { color, float } from "three/tsl"
import { toCreasedNormals } from "three/addons/utils/BufferGeometryUtils.js"
import { Engine } from "../../utils/engine-utils.js"
import { createArcballControls } from "../../utils/arcball-utils.js"
import { initializeButton, initializeCheckbox, initializeRadioGroup, initializeWireframeToggle, setButtonToggled } from "../../utils/controls-utils.js"
import { loadEnvironmentHdr } from "../../utils/staging-utils.js"
import { loadObjAsset, weldGeometry } from "../../utils/asset-loader.js"
import { bufferGeometryFrom } from "../../utils/flat-mesh.js"
import type { PageToWorkerMessage, WorkerToPageMessage } from "./lbfgs-worker.js"

// developability.ts — the page script for the developability project: the
// input mesh (the sphere, or the crumpled paper with its boundary), its
// controls, and the link to the L-BFGS (lbfgs.ts), which runs in a Web Worker
// (lbfgs-worker.ts) so the page keeps drawing. The page never builds a
// halfedge mesh or evaluates the energy: it sends the worker the starting
// mesh and draws the positions the worker posts back.

const SPHERE_RADIUS = 5;    // the sphere's radius; the crumpled paper is scaled so its farthest vertex sits here too
const CRUMPLED_PAPER_PATH = 'assets/CrumpledPaper.obj'; // under public/: Keenan Crane's "Crumpled Developable" (open, one boundary)
const SPHERE_SEGMENTS: [number, number] = [32, 16]; // width × height segments (three's default); 2·w·(h−1) faces (960 here)
const MESH_COLOR = 0xb4b8be; // light gray
const MESH_METALNESS = 1.0;
const MESH_ROUGHNESS = 0.3;
// Shading normals are averaged only across edges folded less than this
// (degrees), so seams between developable pieces stay sharp.
const CREASE_SHADING = 15;

async function init() {
    const engine = await new Engine().init('developability-container', {
        cameraPosition: [0, 0, 1.6 * SPHERE_RADIUS],
        toneMapping: THREE.ACESFilmicToneMapping,
    });
    const { renderer, camera, scene } = engine;

    loadEnvironmentHdr(scene);  // HDR environment (utils/staging-utils.ts)

    const material = new THREE.MeshStandardNodeMaterial();
    material.colorNode = color(MESH_COLOR);
    material.roughnessNode = float(MESH_ROUGHNESS);
    material.metalnessNode = float(MESH_METALNESS);
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), material);
    scene.add(mesh);

    // The starting mesh, as flat arrays (the worker's MESH message): the
    // sphere welded, since three keeps separate copies of the vertices along
    // its seam and at its poles. Reset sends it again; the Mesh radio swaps it.
    const sphere = new THREE.SphereGeometry(SPHERE_RADIUS, ...SPHERE_SEGMENTS);
    const welded = weldGeometry(sphere);
    const sphereMesh = {
        positions: Float64Array.from(welded.attributes.position.array as ArrayLike<number>),
        faces: Int32Array.from(welded.index.array as ArrayLike<number>),
    };
    sphere.dispose();
    welded.dispose();
    let startingMesh = sphereMesh;

    // The worker link (lbfgs-worker.ts). Every STEP_DONE carries the latest
    // positions (and faces, after a topology change); they're kept here and
    // drawn by the next frame.
    const worker = new Worker(new URL('./lbfgs-worker.ts', import.meta.url), { type: 'module' });
    const postToWorker = (message: PageToWorkerMessage) => worker.postMessage(message);
    let workerReady = false;
    let meshNumber = 0;                        // the mesh the worker is on (0 = none yet)
    let latestPositions: Float64Array = startingMesh.positions; // the starting mesh until the worker posts
    let latestFaces: Int32Array = startingMesh.faces;
    let latestFacesChanged = true;             // a new face list hasn't been drawn yet
    let redrawNeeded = false;                  // a new payload hasn't been drawn yet
    let frameCap = false;
    let running = false;
    const runButton = document.getElementById('developability-run-button');
    const setRunning = (on: boolean) => {
        running = on;
        setButtonToggled(runButton, on);
    };

    // What's drawn: `source` is the indexed copy of the latest mesh (topology +
    // positions). A non-indexed copy from toCreasedNormals() (three/addons
    // BufferGeometryUtils) is drawn instead, whose normals are averaged only
    // across edges folded less than CREASE_SHADING.
    let source = mesh.geometry;
    let creased: any = null;

    // syncRender(): copies the latest positions + faces into `source` (a
    // topology change needs a new BufferGeometry; otherwise the positions are
    // updated in place), then rebuilds the creased copy, so it follows the run.
    function syncRender() {
        if (latestFacesChanged) {
            const old = source;
            source = bufferGeometryFrom(latestPositions, latestFaces);
            old.dispose();
            latestFacesChanged = false;
        } else {
            const attribute = source.attributes.position;
            attribute.array.set(latestPositions);
            attribute.needsUpdate = true;
        }
        creased?.dispose();
        creased = toCreasedNormals(source, THREE.MathUtils.degToRad(CREASE_SHADING));
        mesh.geometry = creased;
    }
    syncRender();

    // sendMesh(): the starting mesh becomes the worker's (it drops what it had).
    function sendMesh() {
        if (!workerReady) return; // READY sends it
        meshNumber++;
        latestPositions = startingMesh.positions;
        latestFaces = startingMesh.faces;
        latestFacesChanged = true;
        postToWorker({ type: 'MESH', meshNumber, positions: startingMesh.positions, faces: startingMesh.faces });
    }

    worker.onerror = (event: ErrorEvent) => console.error(`[developability] L-BFGS worker error: ${event.message} (${event.filename}:${event.lineno})`);
    worker.onmessage = (event: MessageEvent<WorkerToPageMessage>) => {
        const message = event.data;
        if (message.type === 'READY') {
            workerReady = true;
            console.log(`[developability] L-BFGS worker ready (${message.loadTimeMs.toFixed(0)} ms)`);
            sendMesh();
            return;
        }
        if (message.meshNumber !== meshNumber) return; // stale: posted before a Reset
        const { result } = message;
        latestPositions = result.positions;
        if (result.faces) { latestFaces = result.faces; latestFacesChanged = true; }
        redrawNeeded = true;
        if (result.stopReason) {
            console.log(`[developability] lbfgs stopped: ${result.stopReason} at iteration ${result.iteration}, E = ${result.energy.toPrecision(8)}`);
            if (running) setRunning(false);
        }
    };

    // Run / Stop / Step / Reset. Run stays latched until Stop or the worker's
    // own stop; Step advances exactly one iteration (drawn when its payload
    // arrives); Reset sends the starting mesh again.
    const stop = () => {
        setRunning(false);
        if (workerReady) postToWorker({ type: 'SET_RUNNING', isRunning: false });
    };
    initializeButton(runButton, () => {
        if (meshNumber === 0) { console.log('[developability] L-BFGS worker is still loading'); return; }
        setRunning(true);
        postToWorker({ type: 'SET_RUNNING', isRunning: true });
    });
    initializeButton(document.getElementById('developability-stop-button'), stop);
    initializeButton(document.getElementById('developability-step-button'), () => {
        setRunning(false);
        if (meshNumber > 0) postToWorker({ type: 'STEP' });
    });
    const reset = () => {
        stop();
        sendMesh();
        syncRender();
    };
    initializeButton(document.getElementById('developability-reset-button'), reset);

    // Mesh: switching swaps the starting mesh and resets. The crumpled paper
    // is loaded once (loadObjAsset() centers it and puts its farthest vertex
    // at radius 1; its polygon soup keeps the positions in double precision)
    // and scaled to SPHERE_RADIUS. Only the latest of overlapping switches
    // applies; a failed load keeps the current mesh.
    const sceneTitle = document.getElementById('developability-scene-title');
    let meshChoice = 'sphere';
    let paperMesh: typeof sphereMesh | null = null;
    async function selectMesh(choice: string, label: string) {
        if (choice === meshChoice) return;
        const previous = meshChoice;
        meshChoice = choice;
        let next = sphereMesh;
        if (choice === 'crumpled-paper') {
            try {
                if (!paperMesh) {
                    const { polygonSoup } = await loadObjAsset(CRUMPLED_PAPER_PATH);
                    paperMesh = {
                        positions: Float64Array.from(polygonSoup.v.flatMap((p: any) => [p.x, p.y, p.z]), x => SPHERE_RADIUS * x),
                        faces: Int32Array.from(polygonSoup.f),
                    };
                }
                next = paperMesh;
            } catch (err) {
                console.error('[developability] could not load the crumpled paper:', err);
                if (meshChoice === choice) {
                    meshChoice = previous;
                    (document.getElementById(`mesh-${previous}`) as HTMLInputElement | null)?.click();
                }
                return;
            }
        }
        if (choice !== meshChoice) return; // a later switch won
        startingMesh = next;
        if (sceneTitle) sceneTitle.textContent = `Scene: ${label}`;
        reset();
    }
    initializeRadioGroup(document.getElementById('mesh-radios'), {
        sphere: { onSelect: () => { void selectMesh('sphere', 'sphere'); } },
        'crumpled-paper': { onSelect: () => { void selectMesh('crumpled-paper', 'crumpled paper'); } },
    });

    // Frame Cap: on, the worker waits for FRAME_DRAWN (posted by the frame
    // loop below once it has drawn a new payload) before each iteration; off
    // (the default), it runs as fast as it computes.
    initializeCheckbox(document.getElementById('frame-cap-checkbox') as HTMLInputElement | null, on => {
        frameCap = on;
        if (workerReady) postToWorker({ type: 'SET_FRAME_CAP', frameCap: on });
    });

    // Wireframe toggle — the Control Panel's standard Display checkbox.
    initializeWireframeToggle(document.getElementById('wireframe-checkbox') as HTMLInputElement | null, [material]);

    // Arcball drag-to-orbit, always on. ArcballControls, not OrbitControls:
    // it has no fixed up-axis, so it doesn't fight an arbitrarily oriented mesh.
    // min/maxDistance are heat-method.ts's, scaled by SPHERE_RADIUS.
    const controls = createArcballControls(camera, renderer.domElement, scene, {
        minDistance: 1.3 * SPHERE_RADIUS,
        maxDistance: 8 * SPHERE_RADIUS,
        enabled: true,
    });

    engine.run(() => {
        const drew = redrawNeeded;
        redrawNeeded = false;
        if (drew) syncRender();
        if (frameCap && drew) postToWorker({ type: 'FRAME_DRAWN' });
        if (controls.enabled) controls.update();
    });
    console.log('[developability] ready');
}

init().catch((err) => console.error('[developability] init() failed:', err));
