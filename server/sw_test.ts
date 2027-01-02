import { assertEquals } from "@std/assert";

Deno.test("service worker : la page gardée n'est remplacée que par une version complète", async () => {
  const kept = new Map<string, string>();
  const site = new Map<string, string>(); // ce que le serveur répond ; absent = 502
  const listeners: Record<string, (e: unknown) => void> = {};
  const sent: unknown[] = [];
  const get = (url: string) =>
    Promise.resolve(
      new Response(site.get(url) ?? "", { status: site.has(url) ? 200 : 502 }),
    );
  const cache = {
    match: (url: string) =>
      Promise.resolve(
        kept.has(url) ? new Response(kept.get(url)) : undefined,
      ),
    put: async (url: string, r: Response) => {
      kept.set(url, await r.text());
    },
    add: async ({ url }: { url: string }) => {
      const r = await get(url);
      if (!r.ok) throw new TypeError("502");
      kept.set(url, await r.text());
    },
  };
  const self = {
    addEventListener: (type: string, f: (e: unknown) => void) =>
      listeners[type] = f,
    skipWaiting() {},
    clients: {
      matchAll: () =>
        Promise.resolve([{ postMessage: (m: unknown) => sent.push(m) }]),
    },
  };
  new Function(
    "self",
    "caches",
    "fetch",
    "Request",
    Deno.readTextFileSync("public/sw.js"),
  )(
    self,
    { ...cache, open: () => Promise.resolve(cache) },
    get,
    class {
      constructor(public url: string) {}
    },
  );
  const check = async () => {
    let job: Promise<unknown> | undefined;
    listeners.message({
      data: "mise-a-jour",
      waitUntil: (p: Promise<unknown>) => job = p,
    });
    await job;
  };

  const v1 = '<script src="/assets/1.js">', v2 = '<script src="/assets/2.js">';
  site.set("/", v1).set("/assets/1.js", "un");
  await check();
  assertEquals(kept.get("/"), v1);

  site.set("/", v2); // serveur coupé avant l'envoi de 2.js
  await check();
  assertEquals(kept.get("/"), v1);

  site.set("/", "<h1>Connexion au Wi-Fi</h1>");
  await check();
  assertEquals(kept.get("/"), v1);

  site.set("/", v2).set("/assets/2.js", "deux");
  await check();
  assertEquals([kept.get("/"), kept.get("/assets/2.js")], [v2, "deux"]);
  // Le lecteur de QR codes n'est nommé que dans le script : sans lui, la version n'est pas complète.
  const v3 = '<script src="/assets/3.js">';
  site.set("/", v3).set("/assets/3.js", "import(`./jsQR-a_b-C.js`)");
  await check();
  assertEquals(kept.get("/"), v2);
  site.set("/assets/jsQR-a_b-C.js", "qr");
  await check();
  assertEquals([kept.get("/"), kept.get("/assets/jsQR-a_b-C.js")], [v3, "qr"]);
  assertEquals(sent, [{ assets: ["/assets/1.js"] }, {
    assets: ["/assets/2.js"],
  }, { assets: ["/assets/3.js"] }]);
});
