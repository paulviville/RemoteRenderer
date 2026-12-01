/**
 * SceneView — interactive view of the remote scene on the renderer page.
 *   - orbit camera (left drag orbit, wheel zoom, right drag pan),
 *   - the face frusta of the connected clients (one per client / eye / axis, from their last request):
 *     each frustum spans the facing face (near plane) to the opposite face (far plane), so together
 *     they outline the HoloCube viewport,
 *   - model loading (.glb / .gltf / .obj) and a transform gizmo to move / rotate / scale content.
 * Helpers (gizmo, frusta, grid) live in an overlay scene, so they never appear in face frames.
 */
import * as THREE from "../HoloCube/three/three.module.js";
import { OrbitControls } from "../HoloCube/three/controls/OrbitControls.js";
import { TransformControls } from "../HoloCube/three/controls/TransformControls.js";
import { GLTFLoader } from "../HoloCube/three/loaders/GLTFLoader.js";
import { OBJLoader } from "../HoloCube/three/loaders/OBJLoader.js";

const EYE_COLORS = [0xff8800, 0x00aaff]; // left, right
const NDC_CORNERS = [];
for (const z of [-1, 1]) for (const y of [-1, 1]) for (const x of [-1, 1]) NDC_CORNERS.push(new THREE.Vector3(x, y, z));
// 12 edges of the frustum, as pairs of corner indices (x fastest, then y, then z).
const EDGES = [0, 1, 2, 3, 0, 2, 1, 3, 4, 5, 6, 7, 4, 6, 5, 7, 0, 4, 1, 5, 2, 6, 3, 7];

export default class SceneView {
	camera = new THREE.PerspectiveCamera(50, 1, 0.01, 100);
	overlay = new THREE.Scene();
	/** name -> Object3D in the remote scene (built-in content and loaded models) */
	objects = new Map();

	#renderer;
	#scene;
	#controls;
	#gizmo;
	#frusta = new Map(); // key -> { lines, view, projection, dirty }

	constructor(renderer, scene, builtIn) {
		this.#renderer = renderer;
		this.#scene = scene;
		for (const [name, object] of Object.entries(builtIn)) this.objects.set(name, object);

		this.camera.position.set(1.2, 0.9, 1.6);
		this.#controls = new OrbitControls(this.camera, renderer.domElement);
		this.#controls.target.set(0, 0, 0);
		this.#controls.update();

		this.#gizmo = new TransformControls(this.camera, renderer.domElement);
		this.#gizmo.addEventListener("dragging-changed", (e) => (this.#controls.enabled = !e.value));
		this.overlay.add(this.#gizmo.getHelper());
		this.overlay.add(new THREE.GridHelper(4, 8, 0x888888, 0xcccccc));
		this.overlay.add(new THREE.AxesHelper(0.25));

		window.addEventListener("keydown", (e) => {
			if (e.target instanceof HTMLInputElement) return;
			const mode = { w: "translate", e: "rotate", r: "scale" }[e.key];
			if (mode) this.gizmoMode = mode;
		});
	}

	set gizmoMode(mode) { this.#gizmo.setMode(mode); }
	get gizmoMode() { return this.#gizmo.getMode(); }

	/** Attach the gizmo to a content object by name ("none" detaches). */
	edit(name) {
		const object = this.objects.get(name);
		if (object) this.#gizmo.attach(object);
		else this.#gizmo.detach();
	}

	/** Record the camera of a face request, to draw its frustum. */
	setFrustum(key, eye, view, projection) {
		let f = this.#frusta.get(key);
		if (!f) {
			const geometry = new THREE.BufferGeometry();
			geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(EDGES.length * 3), 3));
			const lines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: EYE_COLORS[eye] ?? 0xffffff }));
			lines.frustumCulled = false;
			this.overlay.add(lines);
			f = { lines, inverse: new THREE.Matrix4() };
			this.#frusta.set(key, f);
		}
		f.inverse.fromArray(projection).multiply(new THREE.Matrix4().fromArray(view)).invert();
		f.dirty = true;
	}

	/** Remove the frusta whose key starts with `prefix` (a client that left). */
	removeFrusta(prefix) {
		for (const [key, f] of this.#frusta) {
			if (!key.startsWith(prefix)) continue;
			this.overlay.remove(f.lines);
			f.lines.geometry.dispose();
			this.#frusta.delete(key);
		}
	}

	#updateFrusta() {
		const p = new THREE.Vector3();
		for (const f of this.#frusta.values()) {
			if (!f.dirty) continue;
			const positions = f.lines.geometry.attributes.position;
			EDGES.forEach((corner, i) => {
				p.copy(NDC_CORNERS[corner]).applyMatrix4(f.inverse);
				positions.setXYZ(i, p.x, p.y, p.z);
			});
			positions.needsUpdate = true;
			f.dirty = false;
		}
	}

	/**
	 * Load a model file and add it to the remote scene, scaled to fit `fitSize` and centred at the origin
	 * (the default viewport is the unit cube at the origin).
	 * @param {File} file  .glb, .gltf (embedded buffers only) or .obj
	 * @returns {Promise<string>} the object's name
	 */
	async load(file, fitSize = 0.8) {
		const ext = file.name.split(".").pop().toLowerCase();
		let model;
		if (ext === "glb" || ext === "gltf") {
			const data = ext === "glb" ? await file.arrayBuffer() : await file.text();
			model = (await new GLTFLoader().parseAsync(data, "")).scene;
		} else if (ext === "obj") {
			model = new OBJLoader().parse(await file.text());
			model.traverse((o) => { if (o.isMesh) o.material.side = THREE.DoubleSide; });
		} else {
			throw new Error(`Unsupported file type: .${ext} (use .glb, .gltf or .obj)`);
		}

		// Holder = the object moved by the gizmo; the model inside is centred and scaled to fit.
		const box = new THREE.Box3().setFromObject(model);
		const size = box.getSize(new THREE.Vector3());
		const center = box.getCenter(new THREE.Vector3());
		model.position.sub(center);
		const holder = new THREE.Group().add(model);
		holder.scale.setScalar(fitSize / Math.max(size.x, size.y, size.z, 1e-9));

		let name = file.name;
		for (let i = 2; this.objects.has(name); i++) name = `${file.name} (${i})`;
		holder.name = name;
		this.#scene.add(holder);
		this.objects.set(name, holder);
		return name;
	}

	render() {
		const renderer = this.#renderer;
		const canvas = renderer.domElement;
		this.camera.aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight);
		this.camera.updateProjectionMatrix();
		this.#updateFrusta();
		renderer.setRenderTarget(null);
		renderer.render(this.#scene, this.camera);
		const autoClear = renderer.autoClear;
		renderer.autoClear = false;
		renderer.render(this.overlay, this.camera);
		renderer.autoClear = autoClear;
	}
}
