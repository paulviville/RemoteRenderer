/**
 * RemoteRenderer — answers HoloCube face requests over WebRTC DataChannels.
 *
 * For each request {eye, axis, sign, frameId, view, projection} (FaceRenderer):
 *   render with that camera -> quantize depth -> asynchronous read-back -> encode in a worker
 *   -> send the frame with the camera it was rendered with (protocol: HoloCube/src/remote/protocol.js).
 *
 * Several clients can connect (one DataChannel each).
 * Scheduling: only the latest request per (client, eye, axis) is kept; each face is rendered at most
 * `maxFps` times per second; up to `inFlight` frames are processed at once (GPU / read-back / encoding
 * overlap); a client is skipped while its send buffer is full. No timers are used (they are throttled
 * in background tabs): the scheduler runs when a request arrives or a frame completes.
 *
 * The page also shows the remote scene (SceneView): orbit view, the clients' face frusta, model loading
 * and a transform gizmo.
 *
 * URL parameters override the settings: ?room=default&resolution=1024&signal=http://host:8090
 */
import * as THREE from "../HoloCube/three/three.module.js";
import { GUI } from "../HoloCube/three/libs/lil-gui.module.min.js";
import { createRemoteScene } from "../HoloCube/src/scene/remoteScene.js";
import { addExtraContent } from "./content.js";
import { connectRenderer } from "../HoloCube/src/remote/peer.js";
import * as P from "../HoloCube/src/remote/protocol.js";
import FaceRenderer from "./faceRenderer.js";
import SceneView from "./sceneView.js";

const query = new URLSearchParams(location.search);
const settings = {
	// Same default as the clients: the signaling server on port 8090 of this host (works when the page
	// itself is served by another server, e.g. Live Server). Override with ?signal=.
	signalUrl: query.get("signal") ?? `${location.protocol}//${location.hostname}:8090`,
	room: query.get("room") ?? "default",
	resolution: Number(query.get("resolution") ?? 1024),
	colorFormat: "image/jpeg",
	quality: 0.8,      // image codecs
	videoBitrate: 4,   // Mbit/s per face stream (video codecs)
	keyInterval: 60,   // frames between video key frames
	depthFormat: "linear12",
	depthDelta: true,
	depthDeflate: true,
	maxFps: 30,   // per face
	inFlight: 2,  // frames processed concurrently (2: best throughput / latency trade-off measured, see docs)
	readback: "sync", // "sync" (blocking readPixels) or "async" (pixel-pack buffers + fence; Chrome reports fences late)
	view: "scene",
};
const stats = {
	state: "disconnected", clients: 0, displays: "–", requests: 0, keyRequests: 0, framesPerSecond: 0,
	renderMs: 0, readMs: 0, encodeMs: 0, kBPerFrame: 0, Mbps: 0, inFlight: 0, pending: 0, bufferedKB: 0,
};

/// Renderer, scene, view
const renderer = new THREE.WebGLRenderer({ antialias: false });
renderer.setPixelRatio(window.devicePixelRatio);
renderer.setSize(window.innerWidth, window.innerHeight);
document.body.prepend(renderer.domElement);
window.addEventListener("resize", () => renderer.setSize(window.innerWidth, window.innerHeight));

const remote = await createRemoteScene("../HoloCube/");
// Content: lungs, knots (HoloCube) and veniceMask (HoloSphere). ?content=veniceMask shows only the mask.
const requestedContent = (query.get("content") ?? "").split(",").filter(Boolean);
await addExtraContent(remote, requestedContent);

// Automatic content: until the user picks content (checkbox or ?content=), show the content that
// matches the connected displays — the Venice mask for spheres, the lungs for cubes.
let contentLocked = requestedContent.length > 0;
const AUTO_CONTENT = { 0: "lungs", 1: "veniceMask", 2: "veniceMask" };
function autoContent(types) {
	if (contentLocked || !types.size) return;
	const wanted = new Set([...types].map((d) => AUTO_CONTENT[d]).filter((n) => remote.content[n]));
	if (!wanted.size) return;
	let changed = false;
	for (const [name, object] of Object.entries(remote.content)) {
		const visible = wanted.has(name);
		if (object.visible !== visible) { object.visible = visible; changed = true; }
	}
	if (changed) refreshVisibility?.();
}
let refreshVisibility = null;
const faceRenderer = new FaceRenderer(renderer, remote.scene, { workers: 2 });
const sceneView = new SceneView(renderer, remote.scene, remote.content);

// Preview: the interactive scene view, or the last face rendered.
const blit = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({ depthTest: false, depthWrite: false }));
blit.frustumCulled = false;
const blitScene = new THREE.Scene().add(blit);
const blitCamera = new THREE.OrthographicCamera();
renderer.setAnimationLoop(() => {
	if (settings.view === "scene") { sceneView.render(); return; }
	if (blit.material.map !== faceRenderer.lastColor) {
		blit.material.map = faceRenderer.lastColor;
		blit.material.needsUpdate = true;
	}
	renderer.setRenderTarget(null);
	renderer.render(blitScene, blitCamera);
});

/// Scheduling
const MAX_BUFFERED = 8 * 1024 * 1024;
const pending = new Map(); // "client/eye/axis" -> latest request
const lastRender = new Map();
const channels = new Map(); // client id -> RTCDataChannel
let inFlight = 0;
const sendChain = new Map(); // "client/eye/axis" -> promise of the last frame sent

function pump() {
	while (pending.size && inFlight < settings.inFlight) {
		const now = performance.now();
		const interval = 1000 / settings.maxFps;
		let next = null;
		for (const [key, r] of pending) {
			if (r.channel.readyState !== "open") { pending.delete(key); continue; }
			if (r.channel.bufferedAmount > MAX_BUFFERED) continue; // this client is behind: skip it for now
			const due = (lastRender.get(key) ?? -Infinity) + interval;
			if (due <= now && (!next || r.receivedAt < next.receivedAt)) next = r;
		}
		if (!next) return; // nothing due: the next request or completed frame restarts the pump
		pending.delete(next.key);
		lastRender.set(next.key, now);
		inFlight++;
		// Frames of one face are sent in the order they were issued (video delta frames depend on it),
		// even when frames of the same face are in flight together and finish out of order.
		const result = faceRenderer.render(next, settings);
		const sent = (sendChain.get(next.key) ?? Promise.resolve()).then(() => result).then(({ message, renderMs, readMs, encodeMs }) => {
			if (next.channel.readyState === "open") P.sendChunked(next.channel, message);
			account(message.byteLength, renderMs, readMs, encodeMs);
		}).catch((e) => console.error(e)).finally(() => {
			inFlight--;
			pump();
		});
		sendChain.set(next.key, sent);
	}
}

/// Stats (1 s window)
const win = { start: performance.now(), frames: 0, bytes: 0, render: 0, read: 0, encode: 0 };
function account(bytes, renderMs, readMs, encodeMs) {
	win.frames++;
	win.bytes += bytes;
	win.render += renderMs;
	win.read += readMs;
	win.encode += encodeMs;
}
setInterval(() => {
	const seconds = (performance.now() - win.start) / 1000;
	const n = win.frames || 1;
	Object.assign(stats, {
		framesPerSecond: +(win.frames / seconds).toFixed(1),
		Mbps: +((win.bytes * 8) / 1e6 / seconds).toFixed(2),
		kBPerFrame: +(win.bytes / n / 1024).toFixed(1),
		renderMs: +(win.render / n).toFixed(1),
		readMs: +(win.read / n).toFixed(1),
		encodeMs: +(win.encode / n).toFixed(1),
		inFlight,
		pending: pending.size,
		bufferedKB: Math.round([...channels.values()].reduce((sum, c) => sum + c.bufferedAmount, 0) / 1024),
		clients: channels.size,
		displays: [...new Set(displayTypes.values())].map((d) => P.DISPLAY_TYPES[d] ?? d).join(" · ") || "–",
	});
	Object.assign(win, { start: performance.now(), frames: 0, bytes: 0, render: 0, read: 0, encode: 0 });
}, 1000);

const displayTypes = new Map(); // client id -> protocol display type (cube / sphere / scan)
function onMessage(buffer, clientId, channel) {
	if (P.messageType(buffer) === P.MSG_KEY_REQUEST) {
		const { eye, axis } = P.decodeKeyRequest(buffer);
		faceRenderer.video.forceKey(`${clientId}/${eye}/${axis}`);
		stats.keyRequests++;
		return;
	}
	if (P.messageType(buffer) !== P.MSG_REQUEST) return;
	const request = P.decodeRequest(buffer);
	request.key = `${clientId}/${request.eye}/${request.axis}`;
	if (displayTypes.get(clientId) !== request.displayType) {
		displayTypes.set(clientId, request.displayType);
		autoContent(new Set(displayTypes.values()));
	}
	request.channel = channel;
	request.receivedAt = performance.now();
	pending.set(request.key, request);
	sceneView.setFrustum(request.key, request.eye, request.view, request.projection);
	stats.requests++;
	pump();
}

/// Connection: one DataChannel per client
let peer = null;
function connect() {
	peer?.close();
	peer = connectRenderer({
		signalUrl: settings.signalUrl,
		room: settings.room,
		onState: (s) => (stats.state = s),
		onChannel: (channel, clientId) => {
			channels.set(clientId, channel);
			const reassembler = new P.Reassembler((buffer) => onMessage(buffer, clientId, channel));
			channel.onmessage = (e) => reassembler.push(e.data);
			stats.state = "serving";
		},
		onClientClosed: (clientId) => {
			displayTypes.delete(clientId);
			channels.delete(clientId);
			for (const key of [...lastRender.keys()]) if (key.startsWith(`${clientId}/`)) lastRender.delete(key);
			sceneView.removeFrusta(`${clientId}/`);
			faceRenderer.video.close(`${clientId}/`);
			for (const key of [...sendChain.keys()]) if (key.startsWith(`${clientId}/`)) sendChain.delete(key);
		},
	});
}

/// GUI
const gui = new GUI({ title: "RemoteRenderer", width: 320 });
const connection = gui.addFolder("Connection");
connection.add(settings, "signalUrl").name("signaling URL");
connection.add(settings, "room");
connection.add({ connect }, "connect").name("(re)connect");
connection.add(stats, "state").listen().disable();
connection.add(stats, "clients").listen().disable();
connection.add(stats, "displays").name("displays (cube / sphere / scan)").listen().disable();

const encoding = gui.addFolder("Encoding");
encoding.add(settings, "resolution", [256, 512, 768, 1024, 2048]).name("face resolution (px)");
encoding.add(settings, "colorFormat", {
	JPEG: "image/jpeg", WebP: "image/webp", PNG: "image/png",
	"H.264 video (WebCodecs)": "video/h264", "VP9 video (WebCodecs)": "video/vp9", "AV1 video (WebCodecs)": "video/av1",
}).name("colour codec");
encoding.add(settings, "quality", 0.1, 1, 0.05).name("image quality");
encoding.add(settings, "videoBitrate", 0.5, 30, 0.5).name("video bitrate per face (Mbit/s)");
encoding.add(settings, "keyInterval", 1, 300, 1).name("video key-frame interval");
encoding.add(settings, "depthFormat", {
	"window, 16 bit": "window16", "linear in box, 16 bit": "linear16", "linear in box, 12 bit": "linear12", "linear in box, 8 bit": "linear8",
}).name("depth format");
encoding.add(settings, "depthDelta").name("depth delta coding");
encoding.add(settings, "depthDeflate").name("deflate depth");

const rate = gui.addFolder("Rate");
rate.add(settings, "maxFps", 1, 90, 1).name("max fps per face");
rate.add(settings, "inFlight", 1, 6, 1).name("frames in flight");
rate.add(settings, "readback", ["async", "sync"]).name("GPU read-back");

/// Scene: view, content visibility, model loading, gizmo
const sceneFolder = gui.addFolder("Scene");
sceneFolder.add(settings, "view", { "scene (orbit)": "scene", "last face": "face" }).name("view");
const visibility = sceneFolder.addFolder("content (visible)");
const editState = { target: "none", mode: "translate" };
let editController;
const refreshEditTargets = () => {
	editController?.destroy();
	editController = sceneFolder.add(editState, "target", ["none", ...sceneView.objects.keys()]).name("edit (gizmo)").onChange((v) => sceneView.edit(v));
};
const addVisibility = (name, object) => visibility.add(object, "visible").name(name).onChange(() => { contentLocked = true; });
refreshVisibility = () => visibility.controllers.forEach((c) => c.updateDisplay());
for (const [name, object] of sceneView.objects) addVisibility(name, object);

const fileInput = Object.assign(document.createElement("input"), { type: "file", accept: ".glb,.gltf,.obj", hidden: true });
document.body.append(fileInput);
fileInput.onchange = async () => {
	const file = fileInput.files[0];
	fileInput.value = "";
	if (!file) return;
	try {
		const name = await sceneView.load(file);
		for (const object of sceneView.objects.values()) object.visible = false; // show the new model alone
		sceneView.objects.get(name).visible = true;
		addVisibility(name, sceneView.objects.get(name));
		visibility.controllers.forEach((c) => c.updateDisplay());
		refreshEditTargets();
		editState.target = name;
		editController.updateDisplay();
		sceneView.edit(name);
	} catch (e) {
		alert(e.message);
	}
};
sceneFolder.add({ load: () => fileInput.click() }, "load").name("load model (.glb .gltf .obj)…");
sceneFolder.add(editState, "mode", ["translate", "rotate", "scale"]).name("gizmo mode (W/E/R)").onChange((m) => (sceneView.gizmoMode = m)).listen();
refreshEditTargets();
// Keep the GUI in sync with the W/E/R shortcuts.
setInterval(() => (editState.mode = sceneView.gizmoMode), 250);

const statsFolder = gui.addFolder("Stats (last second)");
for (const key of ["requests", "keyRequests", "framesPerSecond", "renderMs", "readMs", "encodeMs", "kBPerFrame", "Mbps", "inFlight", "pending", "bufferedKB"]) {
	statsFolder.add(stats, key).listen().disable();
}

connect();
window.remoteRenderer = { renderer, remote, settings, stats, faceRenderer, sceneView };
