/**
 * VideoEncoders — one WebCodecs VideoEncoder per face stream (client / eye / axis).
 *
 * Order: frames of a stream must enter their encoder in request order (delta frames reference the
 * previous ones). A slot is reserved synchronously when the frame is issued (`reserve`); its frame is
 * submitted only after every earlier slot of the stream has been submitted or cancelled, whatever
 * order the GPU read-backs complete in. Outputs come back in input order, so each submission resolves
 * with its own chunk.
 *
 * Key frames: on the first frame, every `keyInterval` frames, after a reconfiguration (resolution,
 * codec or bitrate change), when the face changes side (`sign`: a different image, nothing to predict
 * from), and on request (`forceKey`, sent by a client whose decoder lost the stream).
 */
import * as P from "../HoloCube/src/remote/protocol.js";

const CHUNK_TIMEOUT_MS = 2000; // no output for a frame after this long: the encoder is abandoned

export default class VideoEncoders {
	#streams = new Map(); // key -> { signature, ready: Promise<stream> }
	#tails = new Map();   // key -> promise resolved when the last reserved slot is submitted or cancelled
	#forced = new Set();  // keys whose next frame must be a key frame

	/** The stream for `key`, (re)created when its settings change. Memoized as a promise so that
	 *  concurrent calls share one encoder. */
	#stream(key, format, size, bitrateMbps, fps) {
		const signature = `${format}/${size}/${bitrateMbps}`;
		const current = this.#streams.get(key);
		// Reuse only a live encoder: Chrome reclaims idle codecs in background pages, and an encoder
		// that hit an error is closed. A closed one is replaced (its first frame is then a key frame).
		const alive = current && current.stream?.encoder.state !== "closed" && !current.stream?.broken;
		if (current?.signature === signature && alive) return current.ready;
		const ready = (async () => {
			const old = await current?.ready.catch(() => null);
			if (old) await VideoEncoders.#retire(old);
			return this.#create(format, size, bitrateMbps, fps, signature);
		})();
		const entry = { signature, ready, stream: null };
		ready.then((s) => (entry.stream = s), () => {});
		this.#streams.set(key, entry);
		return ready;
	}

	/**
	 * Stop an encoder without losing its queued frames: flush (emits their chunks), then close.
	 * VideoEncoder.close() alone discards queued frames without calling output or error, which would
	 * leave their callers waiting forever.
	 */
	static async #retire(s) {
		try {
			if (s.encoder.state === "configured") await s.encoder.flush();
		} catch { /* reported by the error callback */ }
		if (s.encoder.state !== "closed") s.encoder.close();
		for (const w of s.waiting.splice(0)) w.reject(new Error("video encoder closed"));
	}

	/** Give up on a stuck encoder: close it, fail its pending frames; the next frame recreates the stream. */
	static #abandon(s) {
		s.broken = true;
		if (s.encoder.state !== "closed") s.encoder.close();
		for (const w of s.waiting.splice(0)) w.reject(new Error("video encoder stopped answering"));
	}

	async #create(format, size, bitrateMbps, fps, signature) {
		const config = {
			codec: P.VIDEO_CODECS[format],
			width: size,
			height: size,
			bitrate: bitrateMbps * 1e6,
			framerate: fps,
			latencyMode: "realtime",
			...(format === "video/h264" ? { avc: { format: "annexb" } } : {}),
		};
		const { supported } = await VideoEncoder.isConfigSupported(config);
		if (!supported) throw new Error(`${format} (${config.codec}) at ${size}² is not supported by this browser`);

		const s = { signature, count: 0, sign: 0, waiting: [] };
		s.encoder = new VideoEncoder({
			output: (chunk) => {
				const data = new Uint8Array(chunk.byteLength);
				chunk.copyTo(data);
				s.waiting.shift()?.resolve({ data, key: chunk.type === "key" });
			},
			error: (e) => {
				console.error("VideoEncoder", e);
				for (const w of s.waiting.splice(0)) w.reject(e);
			},
		});
		s.encoder.configure(config);
		return s;
	}

	/**
	 * Reserve the next position of stream `key`. Call synchronously when the frame is issued, then
	 * exactly one of `submit` or `cancel` on the returned slot.
	 * @returns {{ submit: (pixels: Uint8Array, size: number, o: {format: string, bitrateMbps: number, fps: number, keyInterval: number, sign: number}) => Promise<{data: Uint8Array, key: boolean}>, cancel: () => void }}
	 */
	reserve(key) {
		const previous = this.#tails.get(key) ?? Promise.resolve();
		let release;
		const done = new Promise((resolve) => (release = resolve));
		this.#tails.set(key, done);
		let used = false;
		return {
			submit: async (pixels, size, { format, bitrateMbps, fps, keyInterval, sign }) => {
				used = true;
				let result;
				try {
					await previous;
					const s = await this.#stream(key, format, size, bitrateMbps, fps);
					const keyFrame = s.count % keyInterval === 0 || sign !== s.sign || this.#forced.delete(key);
					s.sign = sign;
					const frame = new VideoFrame(pixels, { format: "RGBA", codedWidth: size, codedHeight: size, timestamp: Math.round((s.count * 1e6) / fps) });
					result = new Promise((resolve, reject) => {
						s.waiting.push({ resolve, reject });
						// A codec that stops answering must not hold this frame (and the renderer) forever.
						setTimeout(() => {
							if (!s.waiting.some((w) => w.resolve === resolve)) return;
							VideoEncoders.#abandon(s);
						}, CHUNK_TIMEOUT_MS);
					});
					s.encoder.encode(frame, { keyFrame });
					frame.close();
					s.count++;
				} finally {
					release(); // the next slot may submit (its frame is now behind this one in the encoder)
				}
				return result;
			},
			cancel: () => { if (!used) { used = true; release(); } },
		};
	}

	/** Make the next frame of stream `key` a key frame. */
	forceKey(key) {
		this.#forced.add(key);
	}

	/** Close the streams whose key starts with `prefix` (a client that left). */
	close(prefix) {
		for (const [key, entry] of this.#streams) {
			if (!key.startsWith(prefix)) continue;
			entry.ready.then((s) => VideoEncoders.#retire(s)).catch(() => {});
			this.#streams.delete(key);
			this.#tails.delete(key);
			this.#forced.delete(key);
		}
	}
}
