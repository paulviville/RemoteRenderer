/**
 * VideoEncoders — one WebCodecs VideoEncoder per face stream (client / eye / axis).
 * Frames of a stream must be encoded and sent in order (delta frames reference the previous ones);
 * outputs come back in input order, so each encode() call resolves with its own chunk.
 * A key frame is forced on the first frame, every `keyInterval` frames, and after a reconfiguration
 * (resolution, codec or bitrate change).
 */
import * as P from "../HoloCube/src/remote/protocol.js";

export default class VideoEncoders {
	#streams = new Map(); // key -> { signature, ready: Promise<{ encoder, signature, count, waiting }> }

	/** The stream for `key`, (re)created when its settings change. Memoized as a promise so that
	 *  concurrent calls share one encoder and keep their order. */
	#stream(key, format, size, bitrateMbps, fps) {
		const signature = `${format}/${size}/${bitrateMbps}`;
		const current = this.#streams.get(key);
		if (current?.signature === signature) return current.ready;
		const ready = (async () => {
			const old = await current?.ready.catch(() => null);
			if (old && old.encoder.state !== "closed") old.encoder.close();
			return this.#create(format, size, bitrateMbps, fps, signature);
		})();
		this.#streams.set(key, { signature, ready });
		return ready;
	}

	async #create(format, size, bitrateMbps, fps, signature) {
		let s;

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

		s = { signature, count: 0, waiting: [] };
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
	 * @param {string} key  stream id ("client/eye/axis")
	 * @param {Uint8Array} pixels  RGBA, size × size
	 * @returns {Promise<{data: Uint8Array, key: boolean}>}
	 */
	async encode(key, pixels, size, { format, bitrateMbps, fps, keyInterval }) {
		const s = await this.#stream(key, format, size, bitrateMbps, fps);
		const frame = new VideoFrame(pixels, { format: "RGBA", codedWidth: size, codedHeight: size, timestamp: Math.round((s.count * 1e6) / fps) });
		const result = new Promise((resolve, reject) => s.waiting.push({ resolve, reject }));
		s.encoder.encode(frame, { keyFrame: s.count % keyInterval === 0 });
		frame.close();
		s.count++;
		return result;
	}

	/** Close the streams whose key starts with `prefix` (a client that left). */
	close(prefix) {
		for (const [key, entry] of this.#streams) {
			if (!key.startsWith(prefix)) continue;
			entry.ready.then((s) => { if (s.encoder.state !== "closed") s.encoder.close(); }).catch(() => {});
			this.#streams.delete(key);
		}
	}
}
