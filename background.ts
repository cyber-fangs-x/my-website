import * as THREE from "three/webgpu"
import { bloom } from "three/addons/tsl/display/BloomNode.js";
import { Engine } from "./utils/engine-utils.js"
import { getAccentColor } from "./ui_design/theme.js"

const BLACK = 0x000000;

async function init() {
    // The grid is drawn in the page's accent color (see ui_design/theme.ts).
    const accentColor = getAccentColor();

    // buildOutputNode layers this scene's bloom on top of the plain render,
    // through Engine's own RenderPipeline setup rather than around it.
    const engine = await new Engine().init('background-container', {
        backgroundColor: BLACK,
        buildOutputNode: (sceneColor) => sceneColor.add(bloom(sceneColor, 0.5, 0.4, 0.01)),
    });
    const { camera, scene } = engine;

    // Grid Background
    const bottom_grid = new THREE.GridHelper(1000, 100, accentColor, accentColor);
    bottom_grid.position.z = -500;
    scene.add(bottom_grid);

    const top_grid = new THREE.GridHelper(1000, 100, accentColor, accentColor);
    top_grid.position.z = -500;
    top_grid.position.y = 100;
    top_grid.material.side = THREE.DoubleSide;
    top_grid.material.depthWrite = false;
    scene.add(top_grid);

    const fog = new THREE.FogExp2(0x000000, 0.005);
    scene.fog = fog;

    // Camera Scroll Effect
    function updateCameraPosition() {
        const scroll_max = document.documentElement.scrollHeight - document.documentElement.clientHeight;
        const scroll_position = document.documentElement.scrollTop;
        const scroll_ratio = document.documentElement.clientHeight / document.documentElement.scrollHeight;
        const scroll_percentage = scroll_max > 0 ? scroll_position / scroll_max : 0;
        const scroll_amount = 50 * (1 - scroll_ratio);
        camera.position.y = 50 - scroll_percentage * scroll_amount;
    }

    engine.run(() => updateCameraPosition());
}

init().catch((err) => console.error('[background] init() failed:', err));
