/**
 * FaceRenderer — renders one face request and produces the encoded face-frame message.
 *
 * Pipeline per request (several requests can be in flight):
 *   1. GPU: render the remote scene with the requested camera into colour (sRGB8) + float depth,
 *      then a full-screen pass quantizes the depth (window or linear, see protocol DEPTH_FORMATS)
 *      into 16-bit integers packed in R (high byte) and G (low byte).
 *   2. GPU -> CPU: asynchronous read-back into pixel-pack buffers, completion tested with a fence.
 *      The fence is polled with MessageChannel tasks, not timers (timers are throttled to 1 Hz in
 *      background tabs; three's readRenderTargetPixelsAsync polls with setTimeout).
 *   3. Encoding in a pool of workers (encoder.worker.js): colour image, depth packing + deflate.
 * The render targets are reused at once: GL executes commands in order, so the read-back of a frame
 * is done before the next frame overwrites the targets.
 */
import * as THREE from "../HoloCube/three/three.module.js";
import * as P from "../HoloCube/src/remote/protocol.js";
import VideoEncoders from "./videoEncoders.js";

const fullScreenVertex = /* glsl */ `varying vec2 vUv; void main () { vUv = uv; gl_Position = vec4( position.xy, 0.0, 1.0 ); }`;

const packFragment = /* glsl */ `
	uniform sampler2D tDepth;
	uniform bool linearDepth;
	uniform float maxValue;            // 2^bits - 1, reserved for the background
	uniform float A, B, near, far;     // projection[10], projection[14], and the face camera's near / far
	varying vec2 vUv;
	void main () {
		float d = texture2D( tDepth, vUv ).r;
		float q;
		if ( !linearDepth ) {
			q = floor( d * 65535.0 + 0.5 );
		} else if ( d >= 1.0 ) {
			q = maxValue;
		} else {
			float distance = B / ( d * 2.0 - 1.0 + A ); // distance along the face normal
			float t = ( distance - near ) / ( far - near );
			q = clamp( floor( t * ( maxValue - 1.0 ) + 0.5 ), 0.0, maxValue - 1.0 );
		}
		float hi = floor( q / 256.0 );
		gl_FragColor = vec4( hi / 255.0, ( q - hi * 256.0 ) / 255.0, 0.0, 1.0 );
	}
`;

/** Resolve on the next task (not throttled like timers in background tabs). */
const nextTask = (() => {
	const channel = new MessageChannel();
	const waiters = [];
	channel.port1.onmessage = () => waiters.shift()?.();
	return () => new Promise((resolve) => { waiters.push(resolve); channel.port2.postMessage(0); });
})();

export default class FaceRenderer {
	#renderer;
	#gl;
	#scene;
	#camera = new THREE.PerspectiveCamera();
	#colorTarget = null;
	#packedTarget = null;
	#packMaterial = new THREE.ShaderMaterial({
		uniforms: { tDepth: { value: null }, linearDepth: { value: true }, maxValue: { value: 4095 }, A: { value: 0 }, B: { value: 0 }, near: { value: 0 }, far: { value: 1 } },
		vertexShader: fullScreenVertex,
		fragmentShader: packFragment,
		depthTest: false,
		depthWrite: false,
	});
	#quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.#packMaterial);
	#quadScene = new THREE.Scene().add(this.#quad);
	#quadCamera = new THREE.OrthographicCamera();
	#workers = [];
	#jobs = new Map();
	#nextJob = 0;
	/** WebCodecs encoders for video colour formats (one per face stream). */
	video = new VideoEncoders();

	/** Colour texture of the last rendered face (for the preview). */
	get lastColor() { return this.#colorTarget?.texture ?? null; }

	constructor(renderer, scene, { workers = 2 } = {}) {
		this.#renderer = renderer;
		this.#gl = renderer.getContext();
		this.#scene = scene;
		this.#camera.matrixAutoUpdate = false;
		for (let i = 0; i < workers; i++) {
			const worker = new Worker(new URL("./encoder.worker.js", import.meta.url), { type: "module" });
			worker.busy = 0;
			worker.onmessage = ({ data }) => {
				worker.busy--;
				this.#jobs.get(data.id)(data);
				this.#jobs.delete(data.id);
			};
			this.#workers.push(worker);
		}
	}

	#allocate(size) {
		this.#colorTarget?.depthTexture.dispose();
		this.#colorTarget?.dispose();
		this.#packedTarget?.dispose();
		const nearest = { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false };
		this.#colorTarget = new THREE.WebGLRenderTarget(size, size, { ...nearest, colorSpace: THREE.SRGBColorSpace });
		this.#colorTarget.depthTexture = new THREE.DepthTexture(size, size, THREE.FloatType);
		this.#packedTarget = new THREE.WebGLRenderTarget(size, size, nearest);
	}

	/** Queue a read-back of the whole target into a new pixel-pack buffer. */
	#readBack(target, size) {
		const gl = this.#gl;
		this.#renderer.setRenderTarget(target);
		const buffer = gl.createBuffer();
		gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
		gl.bufferData(gl.PIXEL_PACK_BUFFER, size * size * 4, gl.STREAM_READ);
		gl.readPixels(0, 0, size, size, gl.RGBA, gl.UNSIGNED_BYTE, 0);
		gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
		return buffer;
	}

	async #collect(sync, buffers, size) {
		const gl = this.#gl;
		while (gl.clientWaitSync(sync, 0, 0) === gl.TIMEOUT_EXPIRED) await nextTask();
		gl.deleteSync(sync);
		return buffers.map((buffer) => {
			const pixels = new Uint8Array(size * size * 4);
			gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
			gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, pixels);
			gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
			gl.deleteBuffer(buffer);
			return pixels;
		});
	}

	#encode(job) {
		const worker = this.#workers.reduce((a, b) => (b.busy < a.busy ? b : a));
		worker.busy++;
		const id = this.#nextJob++;
		return new Promise((resolve) => {
			this.#jobs.set(id, resolve);
			worker.postMessage({ id, ...job }, [job.colorPixels?.buffer, job.packedPixels.buffer].filter(Boolean));
		});
	}

	/**
	 * Issue the GPU work for one request now; resolve with the encoded message later.
	 * @param {object} request  decoded face request
	 * @param {{resolution: number, colorFormat: string, quality: number, depthFormat: string, depthDelta: boolean, depthDeflate: boolean, readback: "async"|"sync"}} s
	 * @returns {Promise<{message: ArrayBuffer, renderMs: number, readMs: number, encodeMs: number}>}
	 */
	async render(request, s) {
		const size = s.resolution;
		if (this.#colorTarget?.width !== size) this.#allocate(size);
		const t0 = performance.now();
		// Video: reserve this frame's place in its stream now (render() is called in request order;
		// the read-backs below may complete in another order).
		const colorFormat = P.COLOR_FORMATS.indexOf(s.colorFormat);
		const videoSlot = P.isVideoFormat(colorFormat) ? this.video.reserve(request.key) : null;
		try {
			return await this.#render(request, s, size, t0, colorFormat, videoSlot);
		} finally {
			videoSlot?.cancel(); // no-op once submitted
		}
	}

	async #render(request, s, size, t0, colorFormat, videoSlot) {
		const camera = this.#camera;
		camera.matrixWorldInverse.fromArray(request.view);
		camera.matrixWorld.copy(camera.matrixWorldInverse).invert();
		camera.projectionMatrix.fromArray(request.projection);
		camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();

		const format = P.DEPTH_FORMATS.indexOf(s.depthFormat);
		const bits = P.DEPTH_BITS[format];
		const { near, far, A, B } = P.projectionNearFar(request.projection);
		const u = this.#packMaterial.uniforms;
		u.A.value = A;
		u.B.value = B;
		u.near.value = near;
		u.far.value = far;
		u.linearDepth.value = s.depthFormat !== "window16";
		u.maxValue.value = 2 ** bits - 1;
		u.tDepth.value = this.#colorTarget.depthTexture;

		const renderer = this.#renderer;
		const previous = renderer.getRenderTarget();
		renderer.setRenderTarget(this.#colorTarget);
		renderer.render(this.#scene, camera);
		renderer.setRenderTarget(this.#packedTarget);
		renderer.render(this.#quadScene, this.#quadCamera);
		let colorPixels, packedPixels, t1;
		if (s.readback === "async") {
			const buffers = [this.#readBack(this.#colorTarget, size), this.#readBack(this.#packedTarget, size)];
			const sync = this.#gl.fenceSync(this.#gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
			this.#gl.flush();
			renderer.setRenderTarget(previous);
			t1 = performance.now();
			[colorPixels, packedPixels] = await this.#collect(sync, buffers, size);
		} else {
			// Blocking read-back: stalls until the GPU is done, but has no completion-notification delay.
			colorPixels = new Uint8Array(size * size * 4);
			packedPixels = new Uint8Array(size * size * 4);
			renderer.readRenderTargetPixels(this.#colorTarget, 0, 0, size, size, colorPixels);
			renderer.readRenderTargetPixels(this.#packedTarget, 0, 0, size, size, packedPixels);
			renderer.setRenderTarget(previous);
			t1 = performance.now();
		}
		const t2 = performance.now();

		// Colour rows stay bottom-to-top (GL order); the client uploads them without flipping.
		const flags = (s.depthDeflate ? P.DEPTH_DEFLATE : 0) | (s.depthDelta && bits > 8 ? P.DEPTH_DELTA : 0);
		const isVideo = videoSlot !== null;
		// Video: encoded on this thread (WebCodecs), in stream order thanks to the reserved slot.
		const videoChunk = isVideo
			? videoSlot.submit(colorPixels, size, { format: s.colorFormat, bitrateMbps: s.videoBitrate, fps: s.maxFps, keyInterval: s.keyInterval, sign: request.sign })
			: null;
		const tv = performance.now();
		const encoded = await this.#encode({
			size, colorPixels: isVideo ? null : colorPixels, packedPixels, colorFormat: s.colorFormat, quality: s.quality, bits, flags,
		});
		let { color, depth, encodeMs } = encoded;
		let colorFlags = 0;
		if (videoChunk) {
			const chunk = await videoChunk;
			color = chunk.data;
			colorFlags = chunk.key ? P.COLOR_KEYFRAME : 0;
			encodeMs = Math.max(encodeMs, performance.now() - tv);
		}
		const message = P.encodeFrame({
			...request,
			renderMs: t1 - t0,
			encodeMs,
			width: size,
			height: size,
			colorFormat,
			colorFlags,
			depthFormat: format,
			depthFlags: flags,
		}, color, depth);
		return { message, renderMs: t1 - t0, readMs: t2 - t1, encodeMs };
	}
}
