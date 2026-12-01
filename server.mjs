/**
 * RemoteRenderer server — static files + WebRTC signaling. No dependencies (Node ≥ 18).
 *
 *   node RemoteRenderer/server.mjs [port]        (default 8090, or $PORT)
 *
 * Static: serves the workspace folder (parent of RemoteRenderer/), so the renderer page can import
 * HoloCube's three.js copy, remote scene and protocol:  /RemoteRenderer/  and  /HoloCube/.
 *
 * Signaling (only used to set up the peer connections; frames go over DataChannels).
 * A room has one renderer and any number of clients (e.g. a desktop page and a headset).
 *   GET  /signal/events?room=R&role=renderer|client   Server-Sent Events stream of messages for this peer.
 *                                                      First message: {type:"hello", id}.
 *   POST /signal/send?room=R&role=...&id=ID            JSON body. From a client: forwarded to the renderer
 *                                                      with `from` = client id. From the renderer: forwarded
 *                                                      to the client named by `to`.
 * Events: the renderer receives {type:"peer", role:"client", id} / {type:"peer-left", role:"client", id};
 * clients receive {type:"peer", role:"renderer"} / {type:"peer-left", role:"renderer"}.
 * A second renderer page replaces the first, which receives {type:"replaced"} and must stop.
 * CORS is open so a HoloCube page served from another origin can connect.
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

/** room -> { renderer: {id, res} | null, clients: Map<id, res> } */
const rooms = new Map();
let nextId = 1;

function push(res, message) {
	res?.write(`data: ${JSON.stringify(message)}\n\n`);
}

function openEvents(req, res, room, role, peers) {
	res.writeHead(200, { ...CORS, "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
	const id = String(nextId++);
	push(res, { type: "hello", id });

	if (role === "renderer") {
		if (peers.renderer) { push(peers.renderer.res, { type: "replaced" }); peers.renderer.res.end(); }
		peers.renderer = { id, res };
		for (const client of peers.clients.values()) push(client, { type: "peer", role: "renderer" });
	} else {
		peers.clients.set(id, res);
		if (peers.renderer) {
			push(peers.renderer.res, { type: "peer", role: "client", id });
			push(res, { type: "peer", role: "renderer" });
		}
	}
	console.log(`[${room}] ${role} ${id} connected (${peers.clients.size} client(s), renderer ${peers.renderer ? "on" : "off"})`);

	const keepAlive = setInterval(() => res.write(": ping\n\n"), 15000);
	req.on("close", () => {
		clearInterval(keepAlive);
		if (role === "renderer" && peers.renderer?.id === id) {
			peers.renderer = null;
			for (const client of peers.clients.values()) push(client, { type: "peer-left", role: "renderer" });
		} else if (role === "client" && peers.clients.delete(id)) {
			push(peers.renderer?.res, { type: "peer-left", role: "client", id });
		} else return;
		console.log(`[${room}] ${role} ${id} left`);
	});
}

function signal(req, res, url) {
	const room = url.searchParams.get("room") || "default";
	const role = url.searchParams.get("role");
	if (role !== "renderer" && role !== "client") { res.writeHead(400, CORS).end("role must be renderer or client"); return; }
	if (!rooms.has(room)) rooms.set(room, { renderer: null, clients: new Map() });
	const peers = rooms.get(room);

	if (url.pathname === "/signal/events") { openEvents(req, res, room, role, peers); return; }

	if (url.pathname === "/signal/send" && req.method === "POST") {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			let message;
			try { message = JSON.parse(body); } catch { res.writeHead(400, CORS).end("bad json"); return; }
			const target = role === "client" ? peers.renderer?.res : peers.clients.get(String(message.to));
			if (!target) { res.writeHead(409, CORS).end("peer not connected"); return; }
			if (role === "client") message.from = url.searchParams.get("id");
			push(target, message);
			res.writeHead(204, CORS).end();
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
