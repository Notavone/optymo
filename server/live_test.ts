import { assertEquals } from "@std/assert";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { LiveMessage } from "../shared/live.ts";
import { createLive } from "./live.ts";

/** Lit un flux ; `next` rend le message suivant. */
async function listen(url: string) {
  const r = await fetch(url);
  const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  const next = async (): Promise<LiveMessage> => {
    for (;;) {
      const end = text.indexOf("\n\n");
      if (end < 0) {
        const { value, done } = await reader.read();
        if (done) throw new Error("flux fermé");
        text += value;
        continue;
      }
      const block = text.slice(0, end);
      text = text.slice(end + 2);
      if (block.startsWith("data: ")) return JSON.parse(block.slice(6));
    }
  };
  return { next, close: () => reader.cancel() };
}

Deno.test("flux : nouveautés, erreurs et départs", async () => {
  const answers: Record<string, { status: number; text: string }> = {
    "/api/bus": { status: 200, text: "[1]" },
    "/api/stops/a/passages": { status: 200, text: "{}" },
  };
  const asked: string[] = [];
  let hold: Promise<void> | null = null;
  const live = createLive(async (path) => {
    asked.push(path);
    const answer = answers[path];
    await hold;
    return answer;
  });
  let ip = "1";
  const server = createServer((req, res) => {
    const u = new URL(req.url!, "http://x").searchParams.getAll("u");
    live.open(u, res, ip);
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bus = `${base}/api/live?u=/api/bus`;
  try {
    for (
      const bad of ["", "?u=/api/auth/me", "?u=/api/bus&u=/api/stops/a/b/c"]
    ) {
      const r = await fetch(`${base}/api/live${bad}`);
      await r.body?.cancel();
      assertEquals(r.status, 400, bad);
    }

    const a = await listen(bus);
    const b = await listen(`${bus}&u=/api/stops/a/passages`);
    await live.push();
    const first = { url: "/api/bus", status: 200, data: [1] };
    assertEquals([await a.next(), await b.next()], [first, first]);
    assertEquals(asked, ["/api/bus"]); // une fois pour deux, et sans la page d'Optymo

    await live.pushPages();
    assertEquals((await b.next()).url, "/api/stops/a/passages");

    await live.push();
    assertEquals(await a.next(), { url: "/api/bus", status: 200 }); // rien de neuf
    await b.next();

    answers["/api/bus"] = { status: 502, text: '{"error":"secret"}' };
    await live.push();
    assertEquals(await a.next(), { url: "/api/bus", status: 502 });
    await b.next();
    answers["/api/bus"] = { status: 200, text: "[1]" };
    await live.push();
    assertEquals(await a.next(), first); // renvoyé en entier après l'erreur
    await b.next();

    // Un signalement pendant un envoi : les données calculées avant lui sont suivies des nouvelles.
    let release = () => {};
    hold = new Promise((r) => release = r);
    answers["/api/bus"] = { status: 200, text: "[2]" };
    const sending = live.push();
    answers["/api/bus"] = { status: 200, text: "[3]" };
    live.push();
    release();
    await sending;
    assertEquals([(await a.next()).data, (await a.next()).data], [[2], [3]]);

    await a.close();
    await b.close();
    // 20 flux par adresse ; les autres visiteurs passent.
    ip = "2";
    const many = [];
    for (let i = 0; i < 20; i++) many.push(await listen(bus));
    const refused = await fetch(bus);
    await refused.body?.cancel();
    assertEquals(refused.status, 503);
    ip = "3";
    const other = await fetch(bus);
    assertEquals(other.status, 200);
    await other.body?.cancel();
    for (const m of many) await m.close();
    // Le serveur voit les départs un peu après : plus personne, plus rien à calculer.
    const limit = Date.now() + 10_000;
    do {
      await new Promise((r) => setTimeout(r, 50));
      asked.length = 0;
      await live.push();
    } while (asked.length && Date.now() < limit);
    assertEquals(asked, []);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
