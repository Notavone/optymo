// Pas les types d'Express : dans les tests, ils remplacent ceux de node:sqlite par d'anciens, sans `backup` (simulate.ts).
import type { ServerResponse } from "node:http";
import { createGzip, type Gzip } from "node:zlib";
import { LIVE_RE, MAX_LIVE } from "../shared/live.ts";

// Données en direct (`GET /api/live?u=<route>&u=<route>…`, Server-Sent Events) : le serveur renvoie les réponses des routes suivies
// dès qu'elles ont pu changer, au lieu que chaque site les redemande. Un seul flux par page : en HTTP/1.1, un navigateur n'ouvre
// que 6 connexions par site.

const MAX_STREAMS = 2000;
const MAX_STREAMS_IP = 20; // refusé, le site redemande lui-même ; des téléphones du même opérateur partagent une adresse
const MAX_BACKLOG = 1_000_000; // octets en attente : l'appareil ne lit plus

type Client = {
  out: Gzip;
  res: ServerResponse;
  ip: string | undefined;
  sent: Map<string, string | null>;
}; // dernière réponse envoyée, par chemin

/** `get` : réponse de la route GET, calculée une fois pour tous les visiteurs. */
export function createLive(
  get: (path: string) => Promise<{ status: number; text: string }>,
) {
  const clients = new Set<Client>();

  const refuse = (res: ServerResponse, status: number, error: string) =>
    void res.writeHead(status, { "Content-Type": "application/json" })
      .end(JSON.stringify({ error }));

  /** `asked` : le ou les `u` de l'adresse. */
  function open(
    asked: unknown,
    res: ServerResponse,
    ip: string | undefined,
  ) {
    const paths = [asked ?? []].flat();
    if (
      !paths.length || paths.length > MAX_LIVE ||
      !paths.every((p) => typeof p === "string" && LIVE_RE.test(p))
    ) return refuse(res, 400, "chemins invalides");
    if (
      clients.size >= MAX_STREAMS ||
      [...clients].filter((c) => c.ip === ip).length >= MAX_STREAMS_IP
    ) {
      return refuse(res, 503, "trop de flux ouverts");
    }
    // Compressé ici : un proxy qui le ferait pourrait retenir les petits messages.
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Content-Encoding": "gzip",
      "Cache-Control": "no-store",
    });
    const out = createGzip();
    const client: Client = {
      out,
      res,
      ip,
      sent: new Map(paths.map((p) => [p as string, null])),
    };
    out.on("error", () => res.destroy());
    res.on("close", () => {
      clients.delete(client);
      out.destroy();
    });
    out.pipe(res);
    clients.add(client);
    write(client, ": ouvert\n\n");
  }

  function write({ out, res }: Client, text: string) {
    if (out.writableLength + res.writableLength > MAX_BACKLOG) {
      return void res.destroy();
    }
    out.write(text);
    out.flush();
  }

  async function send(path: string) {
    const { status, text } = await get(path);
    const url = JSON.stringify(path);
    const full = `data: {"url":${url},"status":200,"data":${text}}\n\n`;
    for (const c of clients) {
      if (!c.sent.has(path)) continue;
      const same = c.sent.get(path) === text;
      c.sent.set(path, status === 200 ? text : null);
      write(
        c,
        status === 200 && !same
          ? full
          : `data: {"url":${url},"status":${status}}\n\n`,
      );
    }
  }

  /** Envoie les chemins choisis, l'un après l'autre. Appelée pendant un envoi, elle en fait suivre un autre. */
  function sender(mine: (path: string) => boolean) {
    let running = false, again = false;
    return async () => {
      again = true;
      if (running) return;
      running = true;
      while (again) {
        again = false;
        const paths = new Set([...clients].flatMap((c) => [...c.sent.keys()]));
        for (const path of paths) {
          if (!mine(path)) continue;
          // Sans message, le site redemande lui-même cette route.
          await send(path).catch((e) =>
            console.error(`flux ${path} :`, (e as Error).message)
          );
        }
      }
      running = false;
    };
  }

  const isPage = (path: string) => path.endsWith("/passages");
  return {
    open,
    push: sender((p) => !isPage(p)),
    /** Pages d'Optymo, à part : les lire peut prendre des secondes, et une à la fois le ménage. */
    pushPages: sender(isPage),
  };
}
