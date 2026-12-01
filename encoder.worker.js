/**
 * Encoder worker: colour pixels -> JPEG/WebP/PNG, packed depth (RG8) -> Uint16 (optionally deflated).
 * Runs off the main thread because OffscreenCanvas.convertToBlob on the main thread of a background
 * tab waits for a frame that never comes (~1 s per call); in a worker it takes milliseconds.
 *
 * in:  { id, size, colorPixels: Uint8Array (RGBA, sRGB), packedPixels: Uint8Array (R = high byte, G = low byte),
 *        colorFormat, quality, deflate }
 * out: { id, color: Uint8Array, depth: Uint8Array, encodeMs }
 */
import { deflate } from "../HoloCube/src/remote/protocol.js";

const canvas = new OffscreenCanvas(1, 1);
const context = canvas.getContext("2d", { willReadFrequently: true });

onmessage = async ({ data }) => {
	const t0 = performance.now();
	const { id, size, colorPixels, packedPixels, colorFormat, quality } = data;

	if (canvas.width !== size) { canvas.width = size; canvas.height = size; }
	context.putImageData(new ImageData(new Uint8ClampedArray(colorPixels.buffer), size, size), 0, 0);
	const blob = await canvas.convertToBlob({ type: colorFormat, quality });
	const color = new Uint8Array(await blob.arrayBuffer());

	const depth16 = new Uint16Array(size * size);
	for (let i = 0, j = 0; i < depth16.length; i++, j += 4) depth16[i] = (packedPixels[j] << 8) | packedPixels[j + 1];
	let depth = new Uint8Array(depth16.buffer);
	if (data.deflate) depth = await deflate(depth);

	postMessage({ id, color, depth, encodeMs: performance.now() - t0 }, [color.buffer, depth.buffer]);
};
