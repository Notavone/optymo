import { assert, assertEquals } from "@std/assert";
import { fileURLToPath } from "node:url";
import { openDb } from "./db.ts";

// Le vrai serveur, dans un autre processus : importer main.ts lance la collecte et les entraînements. Il tourne dans un dossier
// jetable, avec sa propre base, et n'a le droit de joindre aucun autre serveur.
const root = fileURLToPath(new URL("..", import.meta.url));
Deno.mkdirSync("data", { recursive: true });

const freePort = () => {
  const l = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  l.close();
  return (l.addr as Deno.NetAddr).port;
};

async function withServer(
  seed: (db: ReturnType<typeof openDb>) => void,
  job: (url: string, dbFile: string) => Promise<void>,
) {
  const dir = Deno.makeTempDirSync({ dir: "data", prefix: "test-" });
  Deno.mkdirSync(`${dir}/data`);
  const db = openDb(`${dir}/data/optymo.db`);
  seed(db);
  db.close();
  const port = freePort();
  const server = new Deno.Command("deno", {
    args: [
      "run",
      "--no-prompt",
      `--config=${root}deno.json`,
      "--allow-read",
      "--allow-write=data",
      "--allow-env",
      `--allow-net=0.0.0.0:${port},[::]:${port},127.0.0.1:${port}`,
      `${root}server/main.ts`,
    ],
    cwd: dir,
    env: { OPTYMO_PORT: String(port), OPTYMO_HOST: "" },
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).spawn();
  let over = false;
  server.status.then(() => over = true);
  try {
    const url = `http://127.0.0.1:${port}`;
    for (let i = 0;; i++) {
      const up = await fetch(`${url}/api/auth/me`, {
        signal: AbortSignal.timeout(5000),
      }).then((r) => r.text(), () => null);
      if (up !== null) break;
      if (over || i > 200) throw new Error("le serveur ne démarre pas");
      await new Promise((r) => setTimeout(r, 200));
    }
    await job(url, `${dir}/data/optymo.db`);
  } finally {
    if (!over) server.kill();
    await server.status;
    Deno.removeSync(dir, { recursive: true });
  }
}

const LNG = 6.85;
/** Bus 10 en service ; 20 garé loin de sa ligne depuis 10 min ; 30 garé sur sa ligne depuis une heure ; 40 au dépôt. */
function seed(db: ReturnType<typeof openDb>) {
  const now = Date.now();
  const iso = (secondsAgo: number) =>
    new Date(now - secondsAgo * 1000).toISOString();
  const path = Array.from(
    { length: 21 },
    (_, i) => ({ lat: 47.63 + i / 1000, lng: LNG }),
  );
  db.prepare(
    "INSERT INTO lines (shape_id, ligne, color, path, updated_at) VALUES ('UN1', '1', '#000', ?, ?)",
  ).run(JSON.stringify(path), iso(0));
  for (const [code, lat] of [["a", 47.63], ["b", 47.64], ["c", 47.65]]) {
    db.prepare("INSERT INTO stops VALUES (?, ?, ?, ?)").run(
      code,
      `Arrêt ${code}`,
      lat,
      LNG,
    );
  }
  const at = db.prepare(
    "INSERT INTO positions VALUES (?, '1', 'Arrêt c', ?, ?, ?, '', ?)",
  );
  for (
    const [bus, secondsAgo, lat, lng] of [
      ["10", 90, 47.633, LNG],
      ["10", 60, 47.635, LNG],
      ["10", 30, 47.637, LNG],
      ["20", 900, 47.633, LNG],
      ["20", 600, 47.7, 6.95],
      ["20", 60, 47.7, 6.95],
      ["20", 30, 47.7, 6.95],
      ["30", 3000, 47.64, LNG],
      ["30", 30, 47.64, LNG],
      ["40", 90, 47.6222, 6.8566],
      ["40", 30, 47.6222, 6.8566],
    ] as const
  ) at.run(bus, iso(secondsAgo), lat, lng, iso(secondsAgo));
  // Le serveur sait donc situer le 30 : seul son service terminé le cache.
  db.prepare(
    "INSERT INTO arrivals VALUES ('30', '1', 'Arrêt c', 'UN1', 'b', ?)",
  ).run(iso(600));
}

Deno.test("routes : positions des chauffeurs, comptes et limites", async (t) => {
  await withServer(seed, async (url, dbFile) => {
    const call = async (
      method: string,
      path: string,
      body?: unknown,
      cookie = "",
    ) => {
      const r = await fetch(url + path, {
        method,
        headers: { "content-type": "application/json", cookie },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
      const text = await r.text();
      return {
        status: r.status,
        text,
        json: () => JSON.parse(text),
        cookie: r.headers.get("set-cookie")?.split(";")[0] ?? "",
      };
    };

    await t.step(
      "tracés : même réponse compressée à chaque appel",
      async () => {
        const first = await call("GET", "/api/lines");
        assertEquals(first.json()[0].shape_id, "UN1");
        assertEquals((await call("GET", "/api/lines")).text, first.text);
      },
    );

    await t.step(
      "version des applications : sans GitHub, inconnue",
      async () => {
        assertEquals((await call("GET", "/api/app")).json(), { latest: null });
      },
    );

    await t.step("un bus hors service n'est jamais envoyé", async () => {
      const bus = (await call("GET", "/api/bus")).json() as {
        pupitre: string;
        parked: boolean;
      }[];
      assertEquals(
        bus.map((b) => [b.pupitre, b.parked]).sort(),
        [["10", false], ["40", true]],
      );
      const unknown = await call("GET", "/api/bus/999/next");
      for (const hidden of ["20", "30"]) {
        const next = await call("GET", `/api/bus/${hidden}/next`);
        assertEquals([next.status, next.text], [unknown.status, unknown.text]);
      }
      const seen = await call("GET", "/api/bus/10/next");
      assert(seen.text !== unknown.text, "le bus 10, lui, est suivi");
      const stop = await call("GET", "/api/stops/c/predictions");
      assert(
        stop.json().predictions.some((p: { pupitre: string }) =>
          p.pupitre === "10"
        ),
      );
    });

    await t.step(
      "itinéraires : 8 recherches à la fois par adresse",
      async () => {
        const search = () =>
          call("POST", "/api/trips", {
            from: { lat: 47.63, lng: LNG },
            to: { lat: 47.65, lng: LNG },
            at: new Date().toISOString(),
            arriveBy: false,
            modes: ["bus"],
            maxTransfers: 1,
          });
        const all = await Promise.all(Array.from({ length: 40 }, search));
        const statuses = new Set(all.map((r) => r.status));
        assertEquals([...statuses].sort(), [429, 503]); // 503 : horaires pas chargés ici
        assertEquals((await search()).status, 503); // les places sont rendues
      },
    );

    const writes: [string, string, Record<string, unknown>][] = [
      ["POST", "/api/favorites", { stops: ["a"] }],
      ["DELETE", "/api/favorites/stops/a", {}],
      ["POST", "/api/places", {
        kind: "maison",
        nom: "a",
        lat: 47.63,
        lng: LNG,
      }],
      ["DELETE", "/api/places/maison", {}],
      ["POST", "/api/repeats", {}],
      ["DELETE", "/api/repeats", { id: 1 }],
      ["DELETE", "/api/auth/me", { password: "motdepasse1" }],
      ["POST", "/api/bets", {}],
      ["POST", "/api/bets/change", {}],
      ["POST", "/api/shop", { item: "bus:carre", price: 300 }],
      ["POST", "/api/shop/wear", { kind: "bus", item: null }],
      ["POST", "/api/duels", {}],
      ["POST", "/api/caught-lines", { lignes: ["1"] }],
      ["POST", "/api/rides", { trips: [] }],
      ["POST", "/api/visits", { places: [] }],
    ];
    const account = async (username: string) => {
      const r = await call("POST", "/api/auth/register", {
        username,
        password: "motdepasse1",
      });
      assertEquals(r.status, 200);
      return r.cookie;
    };
    const lea = await account("lea"), tom = await account("tom");

    await t.step(
      "flux : un signalement de confiance arrive aussitôt",
      async () => {
        assertEquals(
          (await call("GET", "/api/live?u=/api/auth/me")).status,
          400,
        );
        const db = openDb(dbFile);
        db.exec("UPDATE users SET trusted = 1 WHERE username = 'tom'");
        db.close();
        const r = await fetch(`${url}/api/live?u=/api/stops/c/predictions`);
        assert(
          r.headers.get("content-type")?.startsWith("text/event-stream"),
        );
        const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader();
        // Le 30 : premier attendu, le 10 est derrière lui.
        const report = { pupitre: "30", present: true };
        assertEquals(
          (await call("POST", "/api/stops/c/reports", report, tom)).status,
          200,
        );
        const late = setTimeout(() => reader.cancel(), 10_000);
        let text = "";
        while (!text.includes('"pupitre":"30"')) {
          const { value, done } = await reader.read();
          if (done) throw new Error("rien reçu");
          text += value;
        }
        clearTimeout(late);
        await reader.cancel();
      },
    );

    await t.step(
      "signalement : le bus suivi, autour de l'arrêt attendu",
      async () => {
        const { place } = (await call("GET", "/api/bus/10/next")).json();
        const [{ stops }] = (await call("GET", "/api/lines")).json();
        // Hatry, vrai arrêt d'Optymo sur ce tracé, est devant ; Dubail, 150 m derrière le GPS, est passé.
        assertEquals(stops[place.from].code, "hatry");
        const report = async (code: string, pupitre: string) =>
          (await call("POST", `/api/stops/${code}/reports`, {
            pupitre,
            present: true,
          })).status;
        assertEquals(await report("dubail", "10"), 409);
        assertEquals(await report("b", "10"), 200); // le 30 est pourtant devant lui
        assertEquals(await report("b", "30"), 409); // il y est garé, hors service
      },
    );

    await t.step("sans compte : 401 ; compte d'un autre : 409", async () => {
      for (const [method, path, body] of writes) {
        const page = { ...body, username: "lea" };
        assertEquals((await call(method, path, page)).status, 401, path);
        assertEquals((await call(method, path, page, tom)).status, 409, path);
      }
      assertEquals((await call("GET", "/api/auth/me")).text, "null");
    });

    await t.step("jeu : privé, et muet sur les bus hors service", async () => {
      const none = await call("GET", "/api/game");
      assertEquals([none.status, none.text], [200, "null"]);
      const zoe = await account("zoe");
      const game = await call("GET", "/api/game", undefined, zoe);
      assertEquals(game.json().points, 0);
      const duel = (pupitre: string) =>
        call("POST", "/api/duels", {
          username: "zoe",
          pupitre,
          stop: "c",
          minutes: 5,
        }, zoe);
      const unknown = await duel("999");
      assertEquals(unknown.status, 422);
      for (const hidden of ["20", "30"]) {
        const r = await duel(hidden);
        assertEquals([r.status, r.text], [422, unknown.text], hidden);
      }
      // Base vide : 503 tant que les classements ne sont pas calculés, 422 ensuite.
      const bet = await call("POST", "/api/bets", { username: "zoe" }, zoe);
      console.log("POST /api/bets :", bet.status);
      assert([422, 503].includes(bet.status), `${bet.status}`);
      const shop = (path: string, body: object) =>
        call("POST", `/api/shop${path}`, { username: "zoe", ...body }, zoe);
      const carre = { item: "bus:carre", price: 300 };
      assertEquals((await shop("", carre)).status, 422); // pas de points
      const file = openDb(dbFile);
      file.exec(`
        INSERT INTO duels (user_id, at, stake, pupitre, ligne, course, stop_code, guess_at, model_at, optymo_at, won)
        SELECT id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 0, '', '', '', '', '', '', '', 300 FROM users WHERE username = 'zoe'`);
      file.close();
      const bought = await shop("", carre);
      assertEquals([bought.status, bought.json().points], [200, 0]);
      const me = async () =>
        (await call("GET", "/api/auth/me", undefined, zoe)).json().bus;
      assertEquals(await me(), "bus:carre");
      assertEquals(
        (await shop("/wear", { kind: "bus", item: null })).status,
        200,
      );
      assertEquals(await me(), null);
      assertEquals((await call("GET", "/api/reports/999")).status, 404);
      assertEquals((await call("GET", "/api/duels/1")).status, 404);
      const sent = await call("POST", "/api/stops/b/reports", {
        pupitre: "10",
        present: true,
      });
      const { id } = sent.json();
      assertEquals(typeof id, "number");
      const result = await call("GET", `/api/reports/${id}`);
      assertEquals(Object.keys(result.json()).sort(), ["points", "verdict"]);
    });

    await t.step(
      "compte supprimé avec son mot de passe seulement",
      async () => {
        const remove = (password: string) =>
          call("DELETE", "/api/auth/me", { username: "lea", password }, lea);
        assertEquals((await remove("autremotdepasse")).status, 403);
        const me = () => call("GET", "/api/auth/me", undefined, lea);
        assertEquals((await me()).json().username, "lea");
        assertEquals((await remove("motdepasse1")).status, 200);
        assertEquals((await me()).text, "null");
        const tomsAccount = await call("GET", "/api/auth/me", undefined, tom);
        assertEquals(tomsAccount.json().username, "tom");
      },
    );

    await t.step("défauts de vélo limités à 20 par quart d'heure", async () => {
      const statuses = [];
      for (let i = 0; i < 21; i++) {
        const report = { label: `défaut ${i}` };
        statuses.push(
          (await call("POST", "/api/bike-defects/12", report)).status,
        );
      }
      assertEquals(statuses, [...Array(20).fill(200), 429]);
      const vote = { present: true };
      assertEquals(
        (await call("POST", "/api/bike-defects/vote/1", vote)).status,
        429,
      );
    });

    await t.step("erreur d'Optymo : aucune période libre", async () => {
      const r = await call(
        "GET",
        "/api/accuracy?from=2020-01-01T00:00:00.000Z",
      );
      assertEquals(r.status, 404);
    });
  });
});
