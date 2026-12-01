/**
 * Encoder worker: colour pixels -> JPEG/WebP/PNG; packed depth (RG8) -> quantized values -> bytes
 * (optional row delta + byte planes, optional deflate), see DEPTH_FORMATS in protocol.js.
 * Runs off the main thread because OffscreenCanvas.convertToBlob on the main thread of a background
 * tab waits for a frame that never comes (~1 s per call); in a worker it takes milliseconds.
 *
 * in:  { id, size, colorPixels: Uint8Array (RGBA, sRGB), packedPixels: Uint8Array (R = high byte, G = low byte),
 *        colorFormat, quality, bits, flags }   (colorPixels omitted for video formats: colour left empty)
 * out: { id, color: Uint8Array, depth: Uint8Array, encodeMs }
 */
import { deflate, packDepth, DEPTH_DEFLATE, DEPTH_DELTA } from "../HoloCube/src/remote/protocol.js";

const canvas = new OffscreenCanvas(1, 1);
const context = canvas.getContext("2d", { willReadFrequently: true });

onmessage = async ({ data }) => {
	const t0 = performance.now();
	const { id, size, colorPixels, packedPixels, colorFormat, quality, bits, flags } = data;

	let color = new Uint8Array(0); // video formats are encoded on the main thread (WebCodecs)
	if (colorPixels) {
		if (canvas.width !== size) { canvas.width = size; canvas.height = size; }
		context.putImageData(new ImageData(new Uint8ClampedArray(colorPixels.buffer), size, size), 0, 0);
		const blob = await canvas.convertToBlob({ type: colorFormat, quality });
		color = new Uint8Array(await blob.arrayBuffer());
	}

	const q = new Uint16Array(size * size);
	for (let i = 0, j = 0; i < q.length; i++, j += 4) q[i] = (packedPixels[j] << 8) | packedPixels[j + 1];
	let depth = packDepth(q, size, bits, (flags & DEPTH_DELTA) !== 0);
	if (flags & DEPTH_DEFLATE) depth = await deflate(depth);

	postMessage({ id, color, depth, encodeMs: performance.now() - t0 }, [color.buffer, depth.buffer]);
};
