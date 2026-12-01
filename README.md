# RemoteRenderer

Renders HoloCube face frames on request and streams colour + depth back over a WebRTC DataChannel.

```
node RemoteRenderer/server.mjs [port]     # default 8090; run from the workspace folder or anywhere
```

Then open http://localhost:8090/RemoteRenderer/ (renderer) and HoloCube with *Frame source › remote*
(e.g. http://localhost:8090/HoloCube/?source=remote&signal=http://localhost:8090).

| File | Role |
|---|---|
| `server.mjs` | Static files (serves the workspace folder) + signaling (SSE + POST). No dependencies. |
| `index.html`, `renderer.js` | Renderer page: three.js render of the shared remote scene, depth packing, scheduler, GUI and stats. |
| `encoder.worker.js` | Colour (JPEG/WebP/PNG) and depth (Uint16, deflate) encoding off the main thread. |

Shared with HoloCube (imported from `../HoloCube/`): three.js, `src/scene/remoteScene.js`, `src/remote/protocol.js`, `src/remote/peer.js`.
Protocol, settings and measurements: `../HoloCube/docs/REMOTE.md`.
