// Remplace data/optymo.db par une copie de la base du serveur, prise sans arrêter la collecte.
// L'adresse et l'utilisateur sont dans ~/.ssh/config, sous l'alias `optymo` : rien de personnel dans le dépôt.
// deno run --no-prompt --allow-read --allow-write=data --allow-run=ssh .claude/skills/rapatrier/rapatrier.ts
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const DB = "data/optymo.db", NEW = "data/optymo.telecharge.db", OLD = "data/optymo.avant.db";

/** Verse le journal WAL dans la base et le supprime ; échoue si un serveur local l'a encore ouverte. */
function closeLocal() {
  if (!existsSync(DB)) return;
  const db = new DatabaseSync(DB);
  try {
    db.exec("PRAGMA journal_mode = DELETE");
  } catch (e) {
    throw new Error(`${DB} est utilisée, éteindre d'abord le serveur local (${(e as Error).message})`);
  } finally {
    db.close();
  }
}

// Exécuté dans le conteneur, reçu par l'entrée standard. VACUUM INTO : copie cohérente d'une base en cours d'écriture, WAL
// compris. Dans /tmp, donc sans droits à demander sur les fichiers de l'hôte.
const REMOTE = `
import { DatabaseSync } from "node:sqlite";
const copy = "/tmp/export.db";
const clean = () => { try { Deno.removeSync(copy); } catch { /* absente */ } };
clean();
try {
  new DatabaseSync("/app/data/optymo.db", { readOnly: true }).exec("VACUUM INTO '" + copy + "'");
  await (await Deno.open(copy)).readable.pipeTo(Deno.stdout.writable);
} finally {
  clean();
}`;

function summary(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const check = Object.values(db.prepare("PRAGMA quick_check(1)").get()!)[0];
    if (check !== "ok") throw new Error(`copie abîmée : ${check}`);
    return db.prepare("SELECT COUNT(*) AS n, MAX(fetched_at) AS last FROM positions").get() as {
      n: number;
      last: string;
    };
  } finally {
    db.close();
  }
}

try {
  Deno.mkdirSync("data", { recursive: true });
  closeLocal(); // avant de télécharger, pour échouer tout de suite
  const ssh = new Deno.Command("ssh", {
    args: ["-C", "-o", "ConnectTimeout=10", "optymo", "docker exec -i -w /tmp optymo deno run -A -"],
    stdin: "piped",
    stdout: "piped",
  }).spawn();
  // Sans attendre : si ssh échoue, c'est son code de sortie qui compte, pas l'écriture interrompue.
  new Blob([REMOTE]).stream().pipeTo(ssh.stdin).catch(() => {});
  await ssh.stdout.pipeTo((await Deno.open(NEW, { write: true, create: true, truncate: true })).writable);
  const { code } = await ssh.status;
  if (code) throw new Error(`ssh a échoué (code ${code})`);
  const { n, last } = summary(NEW);
  closeLocal();
  if (existsSync(DB)) Deno.renameSync(DB, OLD);
  Deno.renameSync(NEW, DB);
  console.log(`Base rapatriée : ${n} positions, la dernière du ${last}. Ancienne base : ${OLD}`);
} catch (e) {
  if (existsSync(NEW)) Deno.removeSync(NEW);
  console.error(`ERREUR, base locale inchangée : ${(e as Error).message}`);
  Deno.exit(1);
}
