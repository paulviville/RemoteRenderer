# RemoteRenderer

Renders HoloCube face frames on request and streams colour + depth back over WebRTC DataChannels.
Also shows the remote scene: orbit view, the clients' face frusta, model loading and a transform gizmo.

```
node RemoteRenderer/server.mjs [port]     # default 8090; run from the workspace folder or anywhere
```

Then open http://localhost:8090/RemoteRenderer/ (renderer) and HoloCube with *Frame source › remote*
(e.g. http://localhost:8090/HoloCube/?source=remote&signal=http://localhost:8090).

| File | Role |
|---|---|
| `server.mjs` | Static files (serves the workspace folder) + signaling (SSE + POST, one renderer and many clients per room). No dependencies. |
| `index.html`, `renderer.js` | Renderer page: scheduler (latest request per face, max fps, frames in flight), connection, GUI and stats. |
| `faceRenderer.js` | Render one face request: scene → colour + quantized depth, read-back (sync or async), encoding in a worker pool. |
| `encoder.worker.js` | Colour (JPEG/WebP/PNG) and depth (packing, delta, deflate) encoding off the main thread. |
| `sceneView.js` | Interactive scene view: orbit camera, face frusta, model loading (.glb/.gltf/.obj), transform gizmo. |

Shared with HoloCube (imported from `../HoloCube/`): three.js, `src/scene/remoteScene.js`, `src/remote/protocol.js`, `src/remote/peer.js`.
Protocol, settings and measurements: `../HoloCube/docs/REMOTE.md`.
