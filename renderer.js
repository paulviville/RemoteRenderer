/**
 * RemoteRenderer — answers HoloCube face requests over a WebRTC DataChannel.
 *
 * For each request {eye, axis, sign, frameId, view, projection}:
 *   1. render the remote scene with that camera into a colour (sRGB8) + float depth render target,
 *   2. pack the depth into 16 bits (RG8) with a full-screen pass and read both back,
 *   3. encode colour as JPEG / WebP / PNG and depth as Uint16 (optionally deflated),
 *   4. send the frame with the camera it was rendered with (protocol: HoloCube/src/remote/protocol.js).
 *
 * Several clients can connect (one DataChannel each).
 * Scheduling: only the latest request per (client, eye, axis) is kept; each face is rendered at most
 * `maxFps` times per second, and a client is skipped while its send buffer is full.
 *
 * URL parameters override the settings: ?room=default&resolution=1024&signal=http://host:8090
 */
import * as THREE from "../HoloCube/three/three.module.js";
import { GUI } from "../HoloCube/three/libs/lil-gui.module.min.js";
import { createRemoteScene } from "../HoloCube/src/scene/remoteScene.js";
import { connectRenderer } from "../HoloCube/src/remote/peer.js";
import * as P from "../HoloCube/src/remote/protocol.js";

const query = new URLSearchParams(location.search);
const settings = {
	signalUrl: query.get("signal") ?? location.origin,
	room: query.get("room") ?? "default",
	resolution: Number(query.get("resolution") ?? 1024),
	colorFormat: "image/jpeg",
	quality: 0.85,
	depthDeflate: true,
	maxFps: 30, // per face
	content: "lungs",
};
const stats = { state: "disconnected", clients: 0, requests: 0, framesPerSecond: 0, renderMs: 0, encodeMs: 0, kBPerFrame: 0, Mbps: 0, pending: 0, bufferedKB: 0 };

/// Renderer and scene
const renderer = new THREE.WebGLRenderer({ antialias: false });
renderer.setPixelRatio(1);
const previewSize = () => Math.min(window.innerWidth, window.innerHeight);
renderer.setSize(previewSize(), previewSize());
document.body.prepend(renderer.domElement);
window.addEventListener("resize", () => renderer.setSize(previewSize(), previewSize()));

const remote = await createRemoteScene("../HoloCube/");
const camera = new THREE.PerspectiveCamera();
camera.matrixAutoUpdate = false;

/// Render targets: colour + depth, and the packed-depth target
let colorTarget, packedTarget;
function allocate(size) {
	colorTarget?.depthTexture.dispose();
	colorTarget?.dispose();
	packedTarget?.dispose();
	const nearest = { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false };
	colorTarget = new THREE.WebGLRenderTarget(size, size, { ...nearest, colorSpace: THREE.SRGBColorSpace });
	colorTarget.depthTexture = new THREE.DepthTexture(size, size, THREE.FloatType);
	packedTarget = new THREE.WebGLRenderTarget(size, size, nearest);
}
allocate(settings.resolution);

// Full-screen passes: depth packing (window depth -> 16-bit integer in R (high byte) and G (low byte)) and preview.
const fullScreenVertex = /* glsl */ `varying vec2 vUv; void main () { vUv = uv; gl_Position = vec4( position.xy, 0.0, 1.0 ); }`;
const packMaterial = new THREE.ShaderMaterial({
	uniforms: { tDepth: { value: null } },
	vertexShader: fullScreenVertex,
	fragmentShader: /* glsl */ `
		uniform sampler2D tDepth;
		varying vec2 vUv;
		void main () {
			float q = floor( texture2D( tDepth, vUv ).r * 65535.0 + 0.5 );
			float hi = floor( q / 256.0 );
			gl_FragColor = vec4( hi / 255.0, ( q - hi * 256.0 ) / 255.0, 0.0, 1.0 );
		}`,
	depthTest: false,
	depthWrite: false,
});
const previewMaterial = new THREE.MeshBasicMaterial({ depthTest: false, depthWrite: false });
const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), packMaterial);
const quadScene = new THREE.Scene().add(quad);
const quadCamera = new THREE.OrthographicCamera();

// Encoding runs in a worker (see encoder.worker.js for why).
const encoder = new Worker(new URL("./encoder.worker.js", import.meta.url), { type: "module" });
const encodeJobs = new Map();
let nextJob = 0;
encoder.onmessage = ({ data }) => { encodeJobs.get(data.id)(data); encodeJobs.delete(data.id); };
const encode = (job) => new Promise((resolve) => {
	const id = nextJob++;
	encodeJobs.set(id, resolve);
	encoder.postMessage({ id, ...job }, [job.colorPixels.buffer, job.packedPixels.buffer]);
});

/** Render one request and return the encoded frame message. */
async function renderFrame(request) {
	const size = settings.resolution;
	if (colorTarget.width !== size) allocate(size);

	const t0 = performance.now();
	camera.matrixWorldInverse.fromArray(request.view);
	camera.matrixWorld.copy(camera.matrixWorldInverse).invert();
	camera.projectionMatrix.fromArray(request.projection);
	camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();

	renderer.setRenderTarget(colorTarget);
	renderer.render(remote.scene, camera);
	quad.material = packMaterial;
	packMaterial.uniforms.tDepth.value = colorTarget.depthTexture;
	renderer.setRenderTarget(packedTarget);
	renderer.render(quadScene, quadCamera);
	const colorPixels = new Uint8Array(size * size * 4);
	const packedPixels = new Uint8Array(size * size * 4);
	renderer.readRenderTargetPixels(colorTarget, 0, 0, size, size, colorPixels);
	renderer.readRenderTargetPixels(packedTarget, 0, 0, size, size, packedPixels);

	// Preview on the canvas.
	renderer.setRenderTarget(null);
	quad.material = previewMaterial;
	previewMaterial.map = colorTarget.texture;
	renderer.render(quadScene, quadCamera);
	const t1 = performance.now();

	// Colour rows stay bottom-to-top (GL order); the client uploads them without flipping.
	// Depth: Uint16 window depth, 65535 = far plane (background).
	const { color, depth, encodeMs } = await encode({
		size, colorPixels, packedPixels,
		colorFormat: settings.colorFormat, quality: settings.quality, deflate: settings.depthDeflate,
	});
	const renderMs = t1 - t0;
	const message = P.encodeFrame({
		...request,
		renderMs,
		encodeMs,
		width: size,
		height: size,
		colorFormat: P.COLOR_FORMATS.indexOf(settings.colorFormat),
		depthFormat: settings.depthDeflate ? 1 : 0,
	}, color, depth);
	return { message, renderMs, encodeMs };
}

/// Scheduling: latest request per face, max fps per face, back-pressure on the send buffer
const MAX_BUFFERED = 8 * 1024 * 1024;
const pending = new Map(); // "client/eye/axis" -> request (latest only)
const lastRender = new Map();
const channels = new Map(); // client id -> RTCDataChannel
let busy = false;

async function pump() {
	if (busy) return;
	busy = true;
	try {
		while (pending.size) {
			const now = performance.now();
			const interval = 1000 / settings.maxFps;
			let next = null;
			for (const [key, r] of pending) {
				if (r.channel.readyState !== "open") { pending.delete(key); continue; }
				if (r.channel.bufferedAmount > MAX_BUFFERED) continue; // this client is behind: skip it for now
				const due = (lastRender.get(key) ?? -Infinity) + interval;
				if (due <= now && (!next || r.receivedAt < next.receivedAt)) next = r;
			}
			// Nothing due yet: stop; the next incoming request restarts the pump. (No timers: they are
			// throttled to 1 Hz in background tabs.)
			if (!next) break;
			pending.delete(next.key);
			lastRender.set(next.key, now);
			const { message, renderMs, encodeMs } = await renderFrame(next);
			if (next.channel.readyState !== "open") continue;
			P.sendChunked(next.channel, message);
			account(message.byteLength, renderMs, encodeMs);
		}
	} catch (e) {
		console.error(e);
	} finally {
		busy = false;
	}
}

/// Stats (1 s window)
let windowStart = performance.now(), windowFrames = 0, windowBytes = 0, windowRender = 0, windowEncode = 0;
function account(bytes, renderMs, encodeMs) {
	windowFrames++;
	windowBytes += bytes;
	windowRender += renderMs;
	windowEncode += encodeMs;
}
setInterval(() => {
	const seconds = (performance.now() - windowStart) / 1000;
	const n = windowFrames || 1;
	stats.framesPerSecond = +(windowFrames / seconds).toFixed(1);
	stats.Mbps = +((windowBytes * 8) / 1e6 / seconds).toFixed(2);
	stats.kBPerFrame = +(windowBytes / n / 1024).toFixed(1);
	stats.renderMs = +(windowRender / n).toFixed(1);
	stats.encodeMs = +(windowEncode / n).toFixed(1);
	stats.pending = pending.size;
	stats.bufferedKB = Math.round([...channels.values()].reduce((sum, c) => sum + c.bufferedAmount, 0) / 1024);
	stats.clients = channels.size;
	windowStart = performance.now();
	windowFrames = windowBytes = windowRender = windowEncode = 0;
}, 1000);

function onMessage(buffer, clientId, channel) {
	if (P.messageType(buffer) !== P.MSG_REQUEST) return;
	const request = P.decodeRequest(buffer);
	request.key = `${clientId}/${request.eye}/${request.axis}`;
	request.channel = channel;
	request.receivedAt = performance.now();
	pending.set(request.key, request);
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
			channels.delete(clientId);
			for (const key of [...lastRender.keys()]) if (key.startsWith(`${clientId}/`)) lastRender.delete(key);
		},
	});
}

/// GUI
const gui = new GUI({ title: "RemoteRenderer", width: 300 });
const connection = gui.addFolder("Connection");
connection.add(settings, "signalUrl").name("signaling URL");
connection.add(settings, "room");
connection.add({ connect }, "connect").name("(re)connect");
connection.add(stats, "state").listen().disable();
connection.add(stats, "clients").listen().disable();

const encoding = gui.addFolder("Encoding");
encoding.add(settings, "resolution", [256, 512, 1024, 2048]).name("face resolution (px)");
encoding.add(settings, "colorFormat", { JPEG: "image/jpeg", WebP: "image/webp", PNG: "image/png" }).name("colour codec");
encoding.add(settings, "quality", 0.1, 1, 0.05).name("colour quality");
encoding.add(settings, "depthDeflate").name("deflate depth (16-bit)");
gui.add(settings, "maxFps", 1, 90, 1).name("max fps per face");
gui.add(settings, "content", ["lungs", "knots"]).name("remote content").onChange((v) => {
	remote.content.lungs.visible = v === "lungs";
	remote.content.knots.visible = v === "knots";
});

const statsFolder = gui.addFolder("Stats (last second)");
for (const key of ["requests", "framesPerSecond", "renderMs", "encodeMs", "kBPerFrame", "Mbps", "pending", "bufferedKB"]) {
	statsFolder.add(stats, key).listen().disable();
}

connect();
window.remoteRenderer = { renderer, remote, settings, stats, renderFrame };
