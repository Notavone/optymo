---
name: rapatrier
description: Copy the production database (Optymo's Docker server) to this PC, to develop and test on fresh data. Use when asked to rapatrier, récupérer or télécharger la base, or to refresh the local data from the server. Never sends anything to the server.
---

Run from the repository root (a few minutes at most, longer as the database grows):

```bash
deno run --no-prompt --allow-read --allow-write=data --allow-run=ssh .claude/skills/rapatrier/rapatrier.ts
```

It takes a consistent copy inside the `optymo` container without stopping the collection, downloads it over SSH, checks it, then replaces `data/optymo.db`. The previous local database becomes `data/optymo.avant.db`, overwriting the one of the run before. On error the local database is left as it was.

- "est utilisée": a local server has the database open. Ask the user before stopping it (`/server stop`).
- `ssh a échoué`: the SSH alias `optymo` is missing, needs a password, or its user may not run `docker`. Ask the user to do the setup below. Never read `~/.ssh`, and never ask for the address, the user name or the password.
- A local server started afterwards records on its own: its database drifts from production. Never copy it back to the server.

## Setup, once, by the user

The personal settings stay out of the repository, in `~/.ssh/config`:

```
Host optymo
  HostName <server address>
  User <user name>
```

An SSH key replaces the password, which is stored nowhere: `ssh-keygen -t ed25519` if there is none, then add the content of `~/.ssh/id_ed25519.pub` to `~/.ssh/authorized_keys` on the server. Check with `ssh optymo docker ps`, which must list the `optymo` container without asking for anything. If Docker refuses, run `sudo usermod -aG docker $USER` on the server, then reconnect (this group amounts to root rights).
