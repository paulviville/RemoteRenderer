/**
 * RemoteRenderer server — static files + WebRTC signaling. No dependencies (Node ≥ 18).
 *
 *   node RemoteRenderer/server.mjs [port]        (default 8090, or $PORT)
 *
 * Static: serves the workspace folder (parent of RemoteRenderer/), so the renderer page can import
 * HoloCube's three.js copy, remote scene and protocol:  /RemoteRenderer/  and  /HoloCube/.
 *
 * Signaling (only used to set up the peer connection; frames go over the DataChannel):
 *   GET  /signal/events?room=R&role=renderer|client   Server-Sent Events stream of messages for this peer
 *   POST /signal/send?room=R&role=renderer|client     JSON body, forwarded to the other role of the room
 * When a peer connects, the other one receives {type:"peer", role}. CORS is open so a HoloCube page
 * served from another origin (e.g. tools/serve.mjs) can connect.
 */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.PORT ?? process.argv[2] ?? 8090);
const types = {
	".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json",
	".css": "text/css", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".obj": "text/plain",
	".glb": "model/gltf-binary", ".md": "text/markdown",
};
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type" };

/** room -> { renderer?: ServerResponse, client?: ServerResponse } */
const rooms = new Map();
const other = (role) => (role === "renderer" ? "client" : "renderer");

function push(res, message) {
	res?.write(`data: ${JSON.stringify(message)}\n\n`);
}

function signal(req, res, url) {
	const room = url.searchParams.get("room") || "default";
	const role = url.searchParams.get("role");
	if (role !== "renderer" && role !== "client") { res.writeHead(400, CORS).end("role must be renderer or client"); return; }
	if (!rooms.has(room)) rooms.set(room, {});
	const peers = rooms.get(room);

	if (url.pathname === "/signal/events") {
		res.writeHead(200, { ...CORS, "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
		res.write(": connected\n\n");
		peers[role]?.end(); // a newer page replaces the previous one
		peers[role] = res;
		console.log(`[${room}] ${role} connected`);
		push(peers[other(role)], { type: "peer", role });
		if (peers[other(role)]) push(res, { type: "peer", role: other(role) });
		const keepAlive = setInterval(() => res.write(": ping\n\n"), 15000);
		req.on("close", () => {
			clearInterval(keepAlive);
			if (peers[role] === res) {
				delete peers[role];
				console.log(`[${room}] ${role} left`);
				push(peers[other(role)], { type: "peer-left", role });
			}
		});
		return;
	}

	if (url.pathname === "/signal/send" && req.method === "POST") {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			try {
				const target = peers[other(role)];
				if (!target) { res.writeHead(409, CORS).end("peer not connected"); return; }
				push(target, JSON.parse(body));
				res.writeHead(204, CORS).end();
			} catch {
				res.writeHead(400, CORS).end("bad json");
			}
		});
		return;
	}
	res.writeHead(404, CORS).end();
}

async function serveFile(req, res, url) {
	if (url.pathname === "/") { res.writeHead(302, { Location: "/RemoteRenderer/" }).end(); return; }
	const path = normalize(decodeURIComponent(url.pathname));
	let file = join(root, path);
	if (!file.startsWith(root)) { res.writeHead(403).end(); return; }
	if (path.endsWith("/") || path.endsWith("\\")) file = join(file, "index.html");
	try {
		const data = await readFile(file);
		res.writeHead(200, { ...CORS, "Content-Type": types[extname(file)] ?? "application/octet-stream", "Cache-Control": "no-store" });
		res.end(data);
	} catch {
		res.writeHead(404).end("not found");
	}
}

createServer((req, res) => {
	const url = new URL(req.url, "http://x");
	if (req.method === "OPTIONS") { res.writeHead(204, CORS).end(); return; }
	if (url.pathname.startsWith("/signal/")) signal(req, res, url);
	else serveFile(req, res, url);
}).listen(port, () => {
	console.log(`RemoteRenderer server on http://localhost:${port}`);
	console.log(`  renderer page: http://localhost:${port}/RemoteRenderer/`);
	console.log(`  HoloCube:      http://localhost:${port}/HoloCube/`);
});
