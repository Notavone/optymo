---
name: prod
description: Look at or act on the Optymo production server (the `optymo` Docker container, over SSH) - state, logs, read-only SQL, deploy a commit, roll back, restart. Use when asked whether the production or the live site works, what it runs, to read its logs or query its database, or to déployer, mettre en prod, revenir en arrière or redémarrer la prod. To copy its database to this PC use rapatrier; for the local server use server.
argument-hint: "[status | logs | sql | deploy [commit] | rollback [commit] | restart]"
---

Everything goes through the SSH alias `optymo` (setup: `/rapatrier`). Never read `~/.ssh`, and never write the address, the user name or the domain in the repository. Commands below are for the Bash tool, from the repository root.

- `status`, `logs` and `sql` change nothing: run them freely.
- `deploy`, `rollback` and `restart` interrupt the site and the collection: only when the user asks for that action in this conversation. A finished change or a green test is not a request.
- The server hosts many other services and its disk is nearly full. Touch only the `optymo` container, its images and `/opt/optymo`: never `docker system prune`, `docker image prune` or another container.
- Never print rows of `users` or `sessions`, nor the content of `data/serveur.key`.

## status

```bash
ssh -o ConnectTimeout=10 optymo 'docker ps -a --filter name=^optymo$ --format "{{.Status}}"
docker inspect optymo --format "{{index .Config.Labels \"com.docker.compose.project.working_dir\"}} restarts={{.RestartCount}}"
docker images optymo --format "{{.Tag}} {{.ID}} {{.CreatedSince}}"
docker stats --no-stream --format "{{.CPUPerc}} {{.MemUsage}}" optymo
df -h /opt/optymo | tail -1
curl -s -m 20 -o /dev/null -w "site: %{http_code} %{time_total}s\n" "https://$(docker inspect optymo --format "{{range .Config.Env}}{{println .}}{{end}}" | sed -n s/^OPTYMO_HOST=//p)/api/bus"
docker logs --tail 5 optymo 2>&1'
```

The folder name `src-<commit>` is the version running: compare it with `git log --oneline <commit>..main`. A `positions:` line should appear in the logs every 30 s; one with 0 bus is normal at night.

## logs

```bash
ssh optymo 'docker logs --since 1h optymo 2>&1 | grep -v " positions: " | tail -100'
```

Logs start again at each deployment, which recreates the container.

## sql

Read-only, whatever the query. The schema is in `server/db.ts`. Times are UTC. The heredoc avoids quoting problems:

```bash
ssh optymo 'docker exec -i -w /tmp optymo deno run --allow-read=/app/data -' <<'JS'
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("/app/data/optymo.db", { readOnly: true });
console.table(db.prepare(`
  SELECT COUNT(*) AS n, MAX(fetched_at) AS last FROM positions
`).all());
JS
```

For heavy or repeated queries, `/rapatrier` and work on the copy. The only write documented is the trusted reporter status (README, *Signaleurs de confiance*); any other needs the user's agreement on the exact statement.

## deploy [commit]

There is no Portainer stack in place, despite the README. Default commit: `main`. Uncommitted changes are not deployed: say so if there are any. Run the tests, `deno check server/main.ts` and `npm run build` on that commit first. Tell the user which commits go live, then do one step at a time and stop at the first failure: until step 5 the site still runs the old version.

`C` is the short hash; shell variables do not persist between calls, so set it again in each one.

1. Send the code (without `autocrlf=false` the files arrive in CRLF):

   ```bash
   C=$(git rev-parse --short main); set -o pipefail
   git -c core.autocrlf=false archive $C | ssh optymo "mkdir -p /opt/optymo/src-$C && tar -x -C /opt/optymo/src-$C"
   ```

2. Build, with a 10 min timeout. `deno cache` once failed, then passed unchanged: retry once.

   ```bash
   ssh optymo "cd /opt/optymo/src-$C && docker build -t optymo:$C . 2>&1 | tail -20; docker images -q optymo:$C"
   ```

   No image ID on the last line = failed build.

3. Back up the database (fails if the file exists: keep the older one, it predates the first attempt):

   ```bash
   ssh optymo 'docker exec -i -w /tmp optymo deno run -A -' <<JS
   import { DatabaseSync } from "node:sqlite";
   new DatabaseSync("/app/data/optymo.db", { readOnly: true }).exec("VACUUM INTO '/app/data/optymo-avant-$C.db'");
   console.log("ok");
   JS
   ```

4. Try the image on that copy, without network, so that Optymo is not polled twice:

   ```bash
   ssh optymo "set -e; E=/opt/optymo/essai-$C; mkdir \$E; cd /opt/optymo/data
   cp optymo-avant-$C.db \$E/optymo.db; cp gtfs.zip models.bin osm-roads.json osm-paths.json \$E/; cp altitudes.bil \$E/ || true
   docker run -d --name optymo-essai --network none -v \$E:/app/data optymo:$C; sleep 60
   docker logs --tail 40 optymo-essai 2>&1"
   ssh optymo 'docker exec -i -w /tmp optymo-essai deno run --allow-net -' <<'JS'
   for (const p of ["/", "/api/bus", "/api/lines", "/api/stops"]) {
     const r = await fetch("http://localhost:8000" + p);
     console.log(p, r.status, (await r.text()).length);
   }
   JS
   ```

   Expected: 200 everywhere, and only network errors in the logs. Then always clean up, even after a failure (the container writes as root, hence the removal from inside a container):

   ```bash
   ssh optymo "docker rm -f optymo-essai; docker run --rm --network none -v /opt/optymo/essai-$C:/essai --entrypoint find optymo:$C /essai -mindepth 1 -delete; rmdir /opt/optymo/essai-$C"
   ```

5. Switch (a few seconds of downtime), keeping the domain and port of the container in place (`inspect` also works when it is stopped):

   ```bash
   ssh optymo "set -e; cd /opt/optymo/src-$C
   export \$(docker inspect optymo --format '{{range .Config.Env}}{{println .}}{{end}}' | grep ^OPTYMO_)
   docker tag optymo:$C optymo:latest
   docker compose -p optymo up -d --no-build"
   ```

6. Wait a minute, then run `status` and `logs`: right folder, site 200, new `positions:` lines, no unexpected error. Otherwise propose a rollback.

Keep the previous image, folder and backup: they are the way back. Older ones take space, but delete them only if the user agrees.

## rollback [commit]

Default: the version before the current one, from the `status` tags. Check that both `optymo:<commit>` and `/opt/optymo/src-<commit>` exist, then run steps 5 and 6 with `C=<commit>`.

The database stays the current one. If the newer version changed the schema (`git diff <old> <new> -- server/db.ts`), check first that the old code can read it. Restoring `optymo-avant-<commit>.db` loses everything recorded since: ask the user.

## restart

`ssh optymo 'docker restart optymo'`, then step 6. Same version, about a minute before the models are retrained. Read the logs first: they may explain the problem.
