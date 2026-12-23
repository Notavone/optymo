---
name: tunnel
description: Open, find or close a temporary public HTTPS address (Cloudflare quick tunnel) to the local Optymo server, to test the site on a phone away from home without touching production. Use when asked for a tunnel, a public link to the local site, or to test the dev version on a phone over 4G.
argument-hint: "[status | start | stop | install] [port]"
---

Run from the repository root (PowerShell), with the action and port the user asked for (`status` if none):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .claude/skills/tunnel/tunnel.ps1 <action> [port]
```

- `status`: every open tunnel, with its address, local port, PID and start time.
- `start [port]` (default 8000): needs a running Optymo server on that port (`/server start` first). If a tunnel is already open, starts nothing and gives its address.
- `stop`: closes every tunnel opened by this skill. The address stops working for good: the next `start` gives another one.
- `install`: downloads `cloudflared.exe` (Cloudflare's GitHub, latest version) into `data/`, without admin rights. Only needed when `start` says it is missing.

The tunnel runs detached: it outlives the session. Its output goes to `data/tunnel.log`, overwritten at each start.

- The address is public: anyone who has it reaches the local site and its accounts. So `start` only when the user asks for it, `install` only with their agreement, give the address to the user alone, and remind them to ask for `stop` when done.
- The PC must stay awake: offer `request_keep_awake` (ccd_host tools) for the time of the test.
- The site served is the built frontend (`dist/`) of the folder the server runs from: `npm run build` there first if it is out of date.
- HTTPS comes from Cloudflare, so geolocation and the service worker work on the phone without `certificat.ps1`.
- The address can take a few seconds to answer after `start`.
