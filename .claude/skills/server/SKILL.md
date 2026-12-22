---
name: server
description: Start, restart, stop or find the Optymo server (recorder + API + built frontend), and choose its port. Use when asked to allumer, rallumer, redémarrer, éteindre or lancer the server, to change its port, to know whether it runs, or to attach to the one already running.
argument-hint: "[status | start | stop | restart] [port]"
---

Run from the repository root (PowerShell), with the action and port the user asked for (`status` if none):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .claude/skills/server/server.ps1 <action> [port]
```

- `status`: every running server, with PID, port and start time.
- `start [port]` (default 8000): if a server already runs, however it was launched, starts nothing and gives its address. Two servers would poll Optymo twice.
- `restart [port]`: same port unless another is given; this is how to change port. Starts the server if none runs.
- `stop [port]`: the port is only needed when several servers run.

The server runs detached (`deno task start`): it outlives the session and does not reload by itself. A backend change needs `restart`, which interrupts collection, so only when the user asks for it. Its output goes to `data/server.log`, overwritten at each start. A server launched another way keeps its output where it was launched.

- Attach: after `start` or `status`, open the address with `preview_start {url}` if the user wants to see the app. Do not use `preview_start {name: "optymo"}` while a server runs.
- Stopping interrupts data collection: `stop` and `restart` only when the user asks for it.
- A server without a port is still starting or stuck: read the log. With several servers, ask the user which one to stop; one may belong to a worktree.
- Frontend dev server (5173) on another backend port: `$env:OPTYMO_PORT = <port>; npm --prefix web run dev`.
