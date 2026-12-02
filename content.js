/**
 * Extra content for the remote scene, on top of HoloCube's scene (lungs, knots).
 *   veniceMask — HoloSphere's content: Draco-compressed glTF from ../HoloSphere/, placed for the
 *                sphere viewport (radius 1) as in HoloSphere/src/scene/remoteScene.js.
 * Uses HoloCube's three.js copy (the renderer's), which includes the Draco loader and decoder.
 */
import { GLTFLoader } from "../HoloCube/three/loaders/GLTFLoader.js";
import { DRACOLoader } from "../HoloCube/three/loaders/DRACOLoader.js";

export async function loadVeniceMask(url = new URL("../HoloSphere/venice_mask.glb", import.meta.url).href) {
	const draco = new DRACOLoader().setDecoderPath(new URL("../HoloCube/three/draco/gltf/", import.meta.url).href);
	const gltf = await new GLTFLoader().setDRACOLoader(draco).loadAsync(url);
	draco.dispose();
	const mask = gltf.scene;
	mask.name = "veniceMask";
	mask.position.y = -1.2;
	mask.scale.setScalar(40);
	mask.rotation.y = Math.PI / 2;
	return mask;
}

/**
 * Add the extra content to the scene, hidden unless named in `visible` (e.g. from ?content=veniceMask).
 * Missing files only produce a warning, so the renderer still starts without HoloSphere next to it.
 */
export async function addExtraContent(remote, visible = []) {
	try {
		const mask = await loadVeniceMask();
		mask.visible = visible.includes("veniceMask");
		remote.scene.add(mask);
		remote.content.veniceMask = mask;
	} catch (e) {
		console.warn("veniceMask not loaded (is HoloSphere next to RemoteRenderer?)", e);
	}
	if (visible.length) for (const [name, object] of Object.entries(remote.content)) object.visible = visible.includes(name);
}
