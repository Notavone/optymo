/// <reference lib="deno.worker" />
// Compare le modèle bus avant / après un changement, sur les mêmes données et les 3 fenêtres de test de validateMl.
// Avant = référence git (HEAD par défaut), après = fichiers de travail. Les deux lisent une copie figée de la base :
// le collecteur écrit en continu, et deux backtests à la suite n'auraient pas les mêmes cas.
// deno run --allow-read --allow-write --allow-run=git .claude/skills/backtest/compare.ts [réf git] [jours]
// Vélos : --velos, mêmes fenêtres (validateBikeMl), puis l'état actuel contre l'habituel à 3, 6 et 12 h.
// Bases simulées (server/simulate.ts) : --base=a.db,b.db, notées sur leur table `fenetres`, ou sur --fenetres=de/split/a,…
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname!, "../../..");
const WINDOWS = [[0.4, 0.55], [0.55, 0.7], [0.7, 1]]; // ML_WINDOWS de server/worker.ts, non importable : il ouvre la vraie base

type Score = { n: number; median: number; p90: number; bias: number; within2: number; early: number } | null;
type Row = { key: string; model: Score; ml: Score; nn?: Score }; // nn : absent avant le 2026-12-25
type Result = { overall: Row; byBucket: Row[] };
type Fenetre = { nom: string; de: string; split: string; a: string };
type Job = { dir: string; db: string; from: string; split: string; to: string; velos?: boolean };
type BikeScore = { n: number; mae: number; bias: number } | null;
type BikeRow = { key: string; persistence: BikeScore; model: BikeScore; ml: BikeScore };
type BikeResult = { rows: BikeRow[]; far: { hours: number; now: number; usual: number }[]; chance?: { n: number; now: number; table: number } };

const load = (dir: string, file: string) => import(pathToFileURL(join(dir, file)).href);

async function runJob({ dir, db, from, split, to }: Job): Promise<Result> {
  const [{ backtest }, { shapesFromDb }, { parseGtfs }] = await Promise.all(
    ["backtest.ts", "collector.ts", "timetable.ts"].map((f) => load(dir, f)),
  );
  const conn = new DatabaseSync(db, { readOnly: true });
  try {
    const shapes = shapesFromDb(conn);
    const stops = conn.prepare("SELECT code, lat, lng FROM stops").all();
    const fige = join(dirname(db), "gtfs.zip"); // horaires figés avec les bases simulées
    const gtfs = Deno.readFileSync(existsSync(fige) ? fige : join(root, "data/gtfs.zip"));
    // Destinations affichées, comme refreshTimetable : sans elles, `blockTrip` ne retrouve qu'un bus sur trois.
    const courses = conn.prepare("SELECT ligne, course, shape_id, COUNT(*) AS n FROM arrivals GROUP BY ligne, course, shape_id").all();
    const timetable = await parseGtfs(gtfs, shapes, stops, courses);
    const { overall, byBucket } = backtest(conn, shapes, from, split, to, timetable);
    return { overall, byBucket };
  } finally {
    conn.close();
  }
}

async function runBikeJob({ dir, db, from, split, to }: Job): Promise<BikeResult> {
  const [{ bikeBacktest, bikeSeries, valueAt }, { loadBikeObs, trainBikeModel, profileAt }, { loadExternal }] = await Promise.all(
    ["bikeMl.ts", "bikePredictor.ts", "external.ts"].map((f) => load(dir, f)),
  );
  const conn = new DatabaseSync(db, { readOnly: true });
  try {
    const [a, s, b] = [from, split, to].map(Date.parse), obs = loadBikeObs(conn, from) as { t: number }[];
    const { overall, byHorizon, chance } = bikeBacktest(obs, loadExternal(conn, a), a, s, b);
    // Les modèles ne sont validés que jusqu'à 1 h : au-delà, un trajet lit l'état actuel, puis l'habituel.
    const m = trainBikeModel(obs.filter((o) => o.t < s)), series = bikeSeries(obs) as Map<string, { t: number[]; v: number[] }>;
    const far = [3, 6, 12].map((hours) => {
      let n = 0, now = 0, usual = 0;
      for (const [code, x] of series) {
        for (let t = s; t + hours * 3600_000 < b; t += 10 * 60_000) {
          const v = valueAt(x, t), real = valueAt(x, t + hours * 3600_000), p = profileAt(m, code, t + hours * 3600_000);
          if (Number.isNaN(v) || Number.isNaN(real) || p === null) continue;
          n++, now += Math.abs(real - v), usual += Math.abs(real - p);
        }
      }
      return { hours, now: now / n, usual: usual / n };
    });
    return { rows: [overall, ...byHorizon], far, chance };
  } finally {
    conn.close();
  }
}

// Un worker par (version, fenêtre) : le backtest est synchrone, et les 6 sont indépendants.
const inWorker = <T = Result>(job: Job) =>
  new Promise<T>((ok, ko) => {
    const w = new Worker(import.meta.url, { type: "module" });
    w.onmessage = ({ data }) => (w.terminate(), ok(data));
    w.onerror = (e) => (e.preventDefault(), w.terminate(), ko(new Error(`${job.dir} : ${e.message}`)));
    w.postMessage(job);
  });

async function git(...args: string[]) {
  const { success, stdout, stderr } = await new Deno.Command("git", { args: ["-C", root, ...args] }).output();
  if (!success) throw new Error(new TextDecoder().decode(stderr));
  return new TextDecoder().decode(stdout);
}

/** Exécute les tâches, `n` à la fois : une base simulée par tâche, et le processeur n'a pas des dizaines de cœurs. */
async function pool(jobs: Job[], n: number) {
  const out: Result[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    for (let k; (k = next++) < jobs.length;) out[k] = await inWorker(jobs[k]);
  }));
  return out;
}

/** Vélos : écart moyen de chaque méthode par échéance, avant → après, puis l'état actuel contre l'habituel. */
async function mainBikes(dirs: string[], db: string, days: number) {
  const conn = new DatabaseSync(db, { readOnly: true });
  const { a, b } = conn.prepare("SELECT MIN(fetched_at) AS a, MAX(fetched_at) AS b FROM bike_status WHERE fetched_at > ?")
    .get(new Date(Date.now() - days * 86_400_000).toISOString()) as { a: string | null; b: string | null };
  conn.close();
  if (!a || !b) throw new Error(`Aucun relevé de vélos sur ${days} jours`);
  const at = (share: number) => new Date(Date.parse(a) + share * (Date.parse(b) - Date.parse(a))).toISOString();
  const jobs = WINDOWS.map(([s, e]) => ({ db, from: a, split: at(s), to: at(e), velos: true }));
  const [before, after] = await Promise.all(dirs.map((dir) => Promise.all(jobs.map((job) => inWorker<BikeResult>({ dir, ...job })))));
  console.log(`Données : ${a} → ${b}\nÉcart moyen en vélos, avant → après`);
  after.forEach((r, i) => {
    r.rows.forEach((y, k) => {
      const x = before[i].rows[k];
      const cells = (["persistence", "model", "ml"] as const).map((m) => `${m} ${x[m]?.mae.toFixed(3) ?? "-"} → ${y[m]?.mae.toFixed(3) ?? "-"}`.padEnd(30));
      console.log(`F${i + 1}`, (y.key === "all" ? "tous" : `${y.key} min`).padEnd(7), cells.join(" "), `n ${x.model?.n ?? 0} → ${y.model?.n ?? 0}`);
    });
    for (const { hours, now, usual } of r.far) console.log(`F${i + 1}`, `${hours} h`.padEnd(7), `état actuel ${now.toFixed(2)}, habituel ${usual.toFixed(2)}`);
    if (r.chance) console.log(`F${i + 1}`, "chance ", `« il en restera » ${r.chance.now.toFixed(4)}, table ${r.chance.table.toFixed(4)} (n ${r.chance.n})`);
  });
}

/** Bases simulées : p90 et médiane moyens par scénario (`nom`), un tirage par base. */
async function mainSim(dirs: string[], bases: string[], fenetres?: string) {
  const jobs = bases.flatMap((path) => {
    const db = resolve(path), conn = new DatabaseSync(db, { readOnly: true });
    const rows = fenetres
      ? fenetres.split(",").map((f) => f.split("/")).map(([de, split, a]) => ({ nom: `${de}/${split}/${a}`, de, split, a }))
      : conn.prepare("SELECT nom, de, split, a FROM fenetres").all() as Fenetre[];
    conn.close();
    return rows.map((f) => ({ nom: f.nom, db, from: f.de, split: f.split, to: f.a }));
  });
  const res = await pool(dirs.flatMap((dir) => jobs.map((job) => ({ dir, ...job }))), Math.max(1, navigator.hardwareConcurrency - 4));
  const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
  console.log("Moyenne des tirages, avant → après (écart). Erreurs en minutes.");
  for (const nom of new Set(jobs.map((j) => j.nom))) {
    const ks = jobs.flatMap((j, k) => j.nom === nom ? [k] : []);
    for (const m of ["model", "ml", "nn"] as const) {
      const cells = (["p90", "median", "bias"] as const).map((c) => {
        const [x, y] = dirs.map((_, d) => mean(ks.map((k) => res[d * jobs.length + k].overall[m]?.[c] ?? NaN)));
        return `${c} ${x.toFixed(3)} → ${y.toFixed(3)}${c === "bias" ? "" : ` (${(100 * (y / x - 1)).toFixed(1)} %)`}`.padEnd(34);
      });
      const n = dirs.map((_, d) => ks.reduce((s, k) => s + (res[d * jobs.length + k].overall[m]?.n ?? 0), 0));
      console.log(nom.padEnd(14), m.padEnd(6), `${ks.length} tir.`, cells.join(" "), n[0] === n[1] ? "" : `n ${n.join(" → ")}`);
    }
  }
}

async function main(...args: string[]) {
  const option = (k: string) => args.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
  const [ref = "HEAD", days = "7"] = args.filter((a) => !a.startsWith("--"));
  const tmp = Deno.makeTempDirSync({ prefix: "optymo-backtest-" });
  try {
    const files = (await git("ls-tree", "-r", "--name-only", ref)).split("\n").filter((f) => /^((server|shared)\/)?[^/]+\.ts$/.test(f));
    for (const d of ["server", "shared"]) Deno.mkdirSync(join(tmp, d));
    await Promise.all(files.map(async (f) => Deno.writeTextFileSync(join(tmp, f), await git("show", `${ref}:${f}`))));
    const beforeDir = files.includes("server/backtest.ts") ? join(tmp, "server") : tmp; // à la racine jusqu'au 2026-12-22
    const afterDir = join(root, "server");
    const bases = option("base")?.split(",");
    if (bases) return await mainSim([beforeDir, afterDir], bases, option("fenetres"));
    const db = join(tmp, "copie.db");
    const live = new DatabaseSync(join(root, "data/optymo.db"), { readOnly: true });
    await backup(live, db);
    live.close();
    const copy: DatabaseSync = (await load(afterDir, "db.ts")).openDb(db); // applique le schéma de la version « après »
    const { a, b } = copy.prepare("SELECT MIN(arrived_at) AS a, MAX(arrived_at) AS b FROM arrivals WHERE arrived_at > ?")
      .get(new Date(Date.now() - Number(days) * 86_400_000).toISOString()) as { a: string | null; b: string | null };
    copy.close();
    if (args.includes("--velos")) return await mainBikes([beforeDir, afterDir], db, Number(days));
    if (!a || !b) throw new Error(`Aucun passage sur ${days} jours`);

    const at = (share: number) => new Date(Date.parse(a) + share * (Date.parse(b) - Date.parse(a))).toISOString();
    const jobs = WINDOWS.map(([s, e]) => ({ db, from: a, split: at(s), to: at(e) }));
    const [before, after] = await Promise.all(
      [beforeDir, afterDir].map((dir) => Promise.all(jobs.map((job) => inWorker({ dir, ...job })))),
    );

    console.log(`Avant : ${(await git("log", "-1", "--format=%h %s", ref)).trim()}\nAprès : fichiers de travail\nDonnées : ${a} → ${b}`);
    console.log("Erreurs en minutes (médiane, p90, biais) ; parts en % (à 2 min près, passés plus d'1 min en avance)");
    const cols = [["n", 0], ["median", 2], ["p90", 2], ["bias", 2], ["within2", 1], ["early", 1]] as const;
    const line = (cells: string[]) => console.log(cells.map((c, i) => c.padEnd([4, 6, 8][i] ?? 15)).join(" ").trimEnd());
    line(["fen.", "modèle", "délai", ...cols.map(([k]) => k)]);
    WINDOWS.forEach((_, i) => {
      const row = (name: "model" | "ml" | "nn", key: string, x?: Row, y?: Row) =>
        line([`F${i + 1}`, name, key, ...cols.map(([k, d]) => [x, y].map((r) => r?.[name]?.[k]?.toFixed(d) ?? "-").join(" → "))]);
      row("model", "tous", before[i].overall, after[i].overall);
      for (const y of after[i].byBucket) row("model", y.key, before[i].byBucket.find((x) => x.key === y.key), y);
      row("ml", "tous", before[i].overall, after[i].overall);
      row("nn", "tous", before[i].overall, after[i].overall);
    });
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
}

if ("DedicatedWorkerGlobalScope" in globalThis) {
  self.onmessage = async ({ data }: MessageEvent<Job>) => self.postMessage(await (data.velos ? runBikeJob : runJob)(data));
} else await main(...Deno.args);
