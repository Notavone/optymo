import { DatabaseSync } from "node:sqlite";
import { PRIVATE_STATION } from "./optymo.ts";

export function openDb(path = "data/optymo.db") {
  if (path !== ":memory:") Deno.mkdirSync("data", { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000; -- le serveur et le worker écrivent tous les deux
    CREATE TABLE IF NOT EXISTS stops (
      code TEXT PRIMARY KEY, nom TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS lines (
      shape_id TEXT PRIMARY KEY, ligne TEXT NOT NULL, color TEXT, path TEXT NOT NULL, updated_at TEXT NOT NULL,
      -- Recalage sur les rues (roadMatch.ts), pour la carte seulement : tracé recalé, version calculée, raison du repli, date.
      display_path TEXT, match_key TEXT, match_error TEXT, match_at TEXT,
      stops TEXT -- suburbain : ses arrêts d'après l'horaire (suburb.ts), en JSON ; null : ceux d'Optymo proches du tracé
    );
    CREATE TABLE IF NOT EXISTS positions (
      pupitre TEXT NOT NULL, ligne TEXT, course TEXT, horodate TEXT NOT NULL,
      lat REAL NOT NULL, lng REAL NOT NULL, icone TEXT, fetched_at TEXT NOT NULL,
      UNIQUE (pupitre, horodate)
    );
    CREATE INDEX IF NOT EXISTS positions_fetched ON positions (fetched_at);
    CREATE TABLE IF NOT EXISTS passages (
      fetched_at TEXT NOT NULL, stop_code TEXT NOT NULL, rank INTEGER NOT NULL,
      ligne TEXT, destination TEXT, raw TEXT, eta_at TEXT
    );
    CREATE INDEX IF NOT EXISTS passages_stop ON passages (stop_code, fetched_at);
    CREATE TABLE IF NOT EXISTS arrivals (
      pupitre TEXT NOT NULL, ligne TEXT, course TEXT, shape_id TEXT,
      stop_code TEXT NOT NULL, arrived_at TEXT NOT NULL,
      UNIQUE (pupitre, stop_code, arrived_at)
    );
    CREATE INDEX IF NOT EXISTS arrivals_stop ON arrivals (stop_code, ligne, arrived_at);
    CREATE INDEX IF NOT EXISTS arrivals_at ON arrivals (arrived_at); -- passages récents (loadArrivals), sans relire tout l'historique
    -- Pas de doublons, même si une collecte lente finit après la suivante ou si deux serveurs tournent : une position
    -- plus ancienne que la dernière du bus est ignorée, comme un passage déjà vu dans les 10 min (même course, même tracé).
    CREATE TRIGGER IF NOT EXISTS positions_in_order BEFORE INSERT ON positions
    WHEN EXISTS (SELECT 1 FROM positions WHERE pupitre = NEW.pupitre AND horodate >= NEW.horodate)
    BEGIN SELECT RAISE(IGNORE); END;
    CREATE TRIGGER IF NOT EXISTS arrivals_once BEFORE INSERT ON arrivals
    WHEN EXISTS (
      SELECT 1 FROM arrivals WHERE pupitre = NEW.pupitre AND stop_code = NEW.stop_code
        AND course IS NEW.course AND shape_id IS NEW.shape_id
        AND arrived_at > strftime('%Y-%m-%dT%H:%M:%fZ', NEW.arrived_at, '-10 minutes')
        AND arrived_at < strftime('%Y-%m-%dT%H:%M:%fZ', NEW.arrived_at, '+10 minutes'))
    BEGIN SELECT RAISE(IGNORE); END;
    CREATE TABLE IF NOT EXISTS bike_stations (
      code TEXT PRIMARY KEY, nom TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL, capacity INTEGER
    );
    CREATE TABLE IF NOT EXISTS bike_status (
      station_code TEXT NOT NULL, fetched_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      available INTEGER NOT NULL, capacity INTEGER NOT NULL,
      UNIQUE (station_code, updated_at)
    );
    CREATE INDEX IF NOT EXISTS bike_status_station ON bike_status (station_code, fetched_at);
    CREATE INDEX IF NOT EXISTS bike_status_fetched ON bike_status (fetched_at);
    -- Stations fermées, au retrait ou au retour, selon le flux d'Optymo : une ligne par changement. Aucune ligne : ouverte.
    CREATE TABLE IF NOT EXISTS bike_station_changes (
      station_code TEXT NOT NULL, at TEXT NOT NULL,
      installed INTEGER NOT NULL, renting INTEGER NOT NULL, returns INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bike_defects (
      id INTEGER PRIMARY KEY, bike TEXT NOT NULL, label TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bike_defects_bike ON bike_defects (bike);
    CREATE TABLE IF NOT EXISTS bike_defect_votes (
      defect_id INTEGER NOT NULL, present INTEGER NOT NULL, at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bike_defect_votes_defect ON bike_defect_votes (defect_id);
    -- Problèmes signalés à une station de vélos (stationReports.ts), un par appareil et par sorte.
    CREATE TABLE IF NOT EXISTS station_reports (
      station_code TEXT NOT NULL, kind TEXT NOT NULL, voter TEXT NOT NULL, at TEXT NOT NULL,
      UNIQUE (station_code, kind, voter)
    );
    CREATE TABLE IF NOT EXISTS weather (
      hour TEXT PRIMARY KEY, precip REAL, snow REAL, temp REAL
    );
    CREATE TABLE IF NOT EXISTS holidays (day TEXT PRIMARY KEY, label TEXT);
    CREATE TABLE IF NOT EXISTS vacations (start TEXT NOT NULL, end TEXT NOT NULL, label TEXT, UNIQUE (start, end));
    CREATE TABLE IF NOT EXISTS disruptions (
      id INTEGER PRIMARY KEY, source TEXT NOT NULL, ref TEXT NOT NULL, kind TEXT NOT NULL, label TEXT,
      lignes TEXT NOT NULL, shape_id TEXT, stop_code TEXT, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS disruptions_ref ON disruptions (source, ref, last_seen);
    -- Perturbations déjà annoncées aux lignes favorites (lineAlerts.ts), vues pour la dernière fois à seen_at ; clé vide :
    -- premier démarrage.
    CREATE TABLE IF NOT EXISTS line_alerts (key TEXT PRIMARY KEY, seen_at TEXT NOT NULL);
    -- Comptes (accounts.ts) : password = sel:empreinte scrypt ; token_hash = SHA-256 du jeton du cookie.
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password TEXT NOT NULL, created_at TEXT NOT NULL,
      trusted INTEGER NOT NULL DEFAULT 0 -- signaleur de confiance (reports.ts), à poser à la main
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS favorites (
      user_id INTEGER NOT NULL, kind TEXT NOT NULL, code TEXT NOT NULL, UNIQUE (user_id, kind, code)
    );
    -- Maison et Travail (places.ts), données privées : name = adresse ou arrêt choisi.
    CREATE TABLE IF NOT EXISTS places (
      user_id INTEGER NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL,
      PRIMARY KEY (user_id, kind)
    );
    -- Signalements d'usagers à un arrêt (reports.ts) : present = 1 « il est là », 0 « il n'est pas là » ; weight = confiance à
    -- l'envoi (0 à 1) ; verdict du GPS = 1 confirmé, 0 démenti, null inconnu ; user_id null sans compte.
    CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY, at TEXT NOT NULL, stop_code TEXT NOT NULL, pupitre TEXT NOT NULL, ligne TEXT NOT NULL,
      course TEXT NOT NULL, shape_id TEXT NOT NULL, present INTEGER NOT NULL, user_id INTEGER, weight REAL NOT NULL,
      verdict INTEGER
    );
    CREATE INDEX IF NOT EXISTS reports_at ON reports (at);
    CREATE INDEX IF NOT EXISTS reports_user ON reports (user_id);
    -- Le jeu (game.ts). Ponctualité de chaque jour fini, par ligne.
    CREATE TABLE IF NOT EXISTS line_days (
      day TEXT NOT NULL, ligne TEXT NOT NULL, early INTEGER NOT NULL, ok INTEGER NOT NULL, late INTEGER NOT NULL,
      PRIMARY KEY (day, ligne)
    );
    -- Paris sur la première ligne d'un jour, d'une semaine ou d'un mois (kind) commençant à start ; won = points reçus, null avant
    -- le résultat ; user_id null : compte supprimé.
    CREATE TABLE IF NOT EXISTS bets (
      user_id INTEGER, kind TEXT NOT NULL, start TEXT NOT NULL, ligne TEXT NOT NULL, stake INTEGER NOT NULL, won INTEGER,
      at TEXT, won_at TEXT, fee INTEGER NOT NULL DEFAULT 0, -- inscription et règlement (null : avant les saisons), commission
      UNIQUE (user_id, kind, start)
    );
    CREATE INDEX IF NOT EXISTS bets_period ON bets (kind, start);
    -- Points dépensés pour de bon : articles (shared/game.ts) et changements de ligne (« ligne »).
    CREATE TABLE IF NOT EXISTS spent (user_id INTEGER NOT NULL, at TEXT NOT NULL, item TEXT NOT NULL, price INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS spent_user ON spent (user_id);
    CREATE TABLE IF NOT EXISTS worn (user_id INTEGER NOT NULL, kind TEXT NOT NULL, item TEXT NOT NULL, PRIMARY KEY (user_id, kind));
    -- Indice des prix de chaque jour de Paris.
    CREATE TABLE IF NOT EXISTS price_index (day TEXT PRIMARY KEY, value REAL NOT NULL);
    -- Duels sur l'heure de passage d'un bus. AUTOINCREMENT : le site redemande un duel par son id.
    CREATE TABLE IF NOT EXISTS duels (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, at TEXT NOT NULL, stake INTEGER NOT NULL,
      pupitre TEXT NOT NULL, ligne TEXT NOT NULL, course TEXT NOT NULL, stop_code TEXT NOT NULL,
      guess_at TEXT NOT NULL, model_at TEXT NOT NULL, optymo_at TEXT NOT NULL, passed_at TEXT, won INTEGER
    );
    CREATE INDEX IF NOT EXISTS duels_user ON duels (user_id);
    -- Lignes prises pendant un trajet suivi : le numéro seul, ni date ni trajet.
    CREATE TABLE IF NOT EXISTS caught_lines (user_id INTEGER NOT NULL, ligne TEXT NOT NULL, UNIQUE (user_id, ligne));
    -- Voyages confirmés par la position de l'appareil (shared/rides.ts) : des totaux par ligne et par station de vélos, ni date ni
    -- trajet ; n = 0 : trouvée sur place, sans voyage. ride_ids : trajets déjà comptés, un identifiant au hasard qui ne dit rien d'eux.
    CREATE TABLE IF NOT EXISTS rides (
      user_id INTEGER NOT NULL, kind TEXT NOT NULL, code TEXT NOT NULL,
      n INTEGER NOT NULL, seconds INTEGER NOT NULL, meters INTEGER NOT NULL, PRIMARY KEY (user_id, kind, code)
    );
    CREATE TABLE IF NOT EXISTS ride_ids (user_id INTEGER NOT NULL, id TEXT NOT NULL, PRIMARY KEY (user_id, id));
    -- Notifications (notifications.ts). AUTOINCREMENT : l'id d'un appareil supprimé ne doit jamais désigner le suivant.
    -- vapid_key : clé publique du serveur auquel l'appareil est abonné ; user_id null sans compte.
    CREATE TABLE IF NOT EXISTS push_devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT, endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
      vapid_key TEXT NOT NULL, user_id INTEGER, created_at TEXT NOT NULL, last_success TEXT
    );
    CREATE INDEX IF NOT EXISTS push_devices_user ON push_devices (user_id);
    -- File d'envoi. user_id : compte visé, null pour un appareil seul ; next_try_at null : terminée, envoyée si sent_at est
    -- rempli, abandonnée sinon.
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT, device_id INTEGER NOT NULL, user_id INTEGER, key TEXT NOT NULL,
      title TEXT NOT NULL, body TEXT NOT NULL, url TEXT NOT NULL, tag TEXT NOT NULL, urgency TEXT NOT NULL,
      created_at TEXT NOT NULL, expires_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      next_try_at TEXT, sent_at TEXT
    );
    -- Une fois par clé, appareil et compte visé : sur un téléphone partagé, chaque compte reçoit la sienne.
    CREATE UNIQUE INDEX IF NOT EXISTS notifications_once ON notifications (device_id, COALESCE(user_id, 0), key);
    CREATE INDEX IF NOT EXISTS notifications_due ON notifications (next_try_at) WHERE next_try_at IS NOT NULL;
    -- Alertes de départ (departAlerts.ts), effacées dès le trajet fini, l'alerte annulée ou l'appareil oublié : ni lieu, ni adresse.
    CREATE TABLE IF NOT EXISTS depart_alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, device_id INTEGER NOT NULL, start TEXT NOT NULL, -- départ prévu
      plan TEXT NOT NULL, state TEXT NOT NULL, -- en JSON : courses, arrêts et durées ; alertes déjà envoyées
      repeat_id INTEGER -- trajet régulier dont elle vient, null : demandée à la main
    );
    CREATE INDEX IF NOT EXISTS depart_alerts_start ON depart_alerts (start);
    CREATE TRIGGER IF NOT EXISTS depart_alerts_device AFTER DELETE ON push_devices
    BEGIN DELETE FROM depart_alerts WHERE device_id = OLD.id; END;
    -- Ses notifications aussi : elles nomment les arrêts. Sans l'alerte, leur clé ne peut plus resservir.
    CREATE TRIGGER IF NOT EXISTS depart_alerts_forget AFTER DELETE ON depart_alerts
    BEGIN DELETE FROM notifications WHERE device_id = OLD.device_id AND key LIKE 'depart|' || OLD.id || '|%'; END;
    -- Alertes d'une station de vélos (bikeAlerts.ts), effacées avec leurs notifications comme les alertes de départ.
    CREATE TABLE IF NOT EXISTS bike_alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, device_id INTEGER NOT NULL, station_code TEXT NOT NULL,
      kind TEXT NOT NULL, until TEXT NOT NULL, sent_at TEXT
    );
    CREATE TRIGGER IF NOT EXISTS bike_alerts_device AFTER DELETE ON push_devices
    BEGIN DELETE FROM bike_alerts WHERE device_id = OLD.id; END;
    CREATE TRIGGER IF NOT EXISTS bike_alerts_forget AFTER DELETE ON bike_alerts
    BEGIN DELETE FROM notifications WHERE device_id = OLD.device_id AND key = 'velo|' || OLD.id; END;
    -- Trajets réguliers (repeats.ts), données privées : plan = lieux, jours, heure et options, en JSON ; next_at = prochain
    -- examen, null en pause ; state = où en est le prochain départ, en JSON.
    CREATE TABLE IF NOT EXISTS repeats (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, plan TEXT NOT NULL, next_at TEXT, state TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS repeats_user ON repeats (user_id);
    CREATE INDEX IF NOT EXISTS repeats_next ON repeats (next_at) WHERE next_at IS NOT NULL;
    -- Alertes de descente (getOffAlerts.ts). run : course du GTFS et son jour, vide si elle est inconnue ; board_code : arrêt de
    -- montée d'un trajet, null depuis le panneau d'un bus ; pupitre et course : bus suivi et sa destination, null avant la montée ;
    -- due_at : quand sonner, null tant que le bus n'est pas vu ; done = 1 : alerte partie, gardée jusqu'à l'arrêt pour pouvoir
    -- l'arrêter si l'envoi est encore en attente.
    CREATE TABLE IF NOT EXISTS getoff_alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, device_id INTEGER NOT NULL, run TEXT NOT NULL, board_code TEXT,
      stop_code TEXT NOT NULL, prev_code TEXT, body TEXT NOT NULL, pupitre TEXT, course TEXT, due_at TEXT,
      stop_at TEXT NOT NULL, seen_at TEXT NOT NULL, expires_at TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS getoff_alerts_device ON getoff_alerts (device_id);
  `);
  const columns = (table: string) =>
    new Set(
      (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[])
        .map((c) => c.name),
    );
  // Bases créées avant les signalements.
  if (!columns("users").has("trusted")) {
    db.exec("ALTER TABLE users ADD COLUMN trusted INTEGER NOT NULL DEFAULT 0");
  }
  // Bases créées avant les saisons du jeu.
  if (!columns("bets").has("fee")) {
    db.exec(`
      ALTER TABLE bets ADD COLUMN at TEXT;
      ALTER TABLE bets ADD COLUMN won_at TEXT;
      ALTER TABLE bets ADD COLUMN fee INTEGER NOT NULL DEFAULT 0;`);
  }
  // Bases créées avant les trajets réguliers.
  if (!columns("depart_alerts").has("repeat_id")) {
    db.exec("ALTER TABLE depart_alerts ADD COLUMN repeat_id INTEGER");
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS depart_alerts_repeat ON depart_alerts (repeat_id) WHERE repeat_id IS NOT NULL;
    -- Un appareil qui quitte un compte, de quelque façon que ce soit, perd les alertes de ses trajets réguliers.
    CREATE TRIGGER IF NOT EXISTS depart_alerts_account AFTER UPDATE OF user_id ON push_devices
    WHEN OLD.user_id IS NOT NEW.user_id
    BEGIN DELETE FROM depart_alerts WHERE device_id = OLD.id AND repeat_id IS NOT NULL; END;
    -- Et il n'est plus de ceux qui les ont reçues : revenu, il les reçoit de nouveau. Une alerte annulée, elle, ne revient pas.
    CREATE TRIGGER IF NOT EXISTS repeats_account AFTER UPDATE OF user_id ON push_devices
    WHEN OLD.user_id IS NOT NEW.user_id
    BEGIN
      UPDATE repeats SET state = json_set(state, '$.devices', json((
        SELECT json_group_array(value) FROM json_each(state, '$.devices') WHERE value <> OLD.id)))
      WHERE user_id = OLD.user_id;
    END;
  `);
  // Bases créées avant le vote unique par appareil. Les anciens votes n'ont pas d'appareil : null ne gêne pas l'index unique.
  const votes = columns("bike_defect_votes");
  for (const c of ["voter", "note"]) {
    if (!votes.has(c)) {
      db.exec(`ALTER TABLE bike_defect_votes ADD COLUMN ${c} TEXT`);
    }
  }
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS bike_defect_votes_voter ON bike_defect_votes (defect_id, voter)",
  );
  // Bases créées avant le recalage des tracés, ou avant les arrêts suburbains.
  const cols = columns("lines");
  for (
    const c of ["display_path", "match_key", "match_error", "match_at", "stops"]
  ) {
    if (!cols.has(c)) db.exec(`ALTER TABLE lines ADD COLUMN ${c} TEXT`);
  }
  // Enregistrée avant le 25/12/2026 : retirée avant que les trajets lisent les stations.
  db.prepare("DELETE FROM bike_stations WHERE code = ?").run(PRIVATE_STATION);
  return db;
}

export type Db = DatabaseSync;

/** Tout ou rien : un arrêt du serveur ou une erreur au milieu n'en laisse aucune partie en base. */
export function transaction(db: Db, job: () => void) {
  db.exec("BEGIN IMMEDIATE");
  try {
    job();
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
