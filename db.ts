import { DatabaseSync } from "node:sqlite";

export function openDb(path = "data/optymo.db") {
  if (path !== ":memory:") Deno.mkdirSync("data", { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS stops (
      code TEXT PRIMARY KEY, nom TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS lines (
      shape_id TEXT PRIMARY KEY, ligne TEXT NOT NULL, color TEXT, path TEXT NOT NULL, updated_at TEXT NOT NULL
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
    CREATE TABLE IF NOT EXISTS bike_defects (
      id INTEGER PRIMARY KEY, bike TEXT NOT NULL, label TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bike_defects_bike ON bike_defects (bike);
    CREATE TABLE IF NOT EXISTS bike_defect_votes (
      defect_id INTEGER NOT NULL, present INTEGER NOT NULL, at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bike_defect_votes_defect ON bike_defect_votes (defect_id);
  `);
  return db;
}

export type Db = DatabaseSync;
