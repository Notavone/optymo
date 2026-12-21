# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Information for current Claude model

Always delegate manual tasks to a Haiku5.5 subagent, parent model will not summarize more than 3-4 lines

## What this is

A bus and bike-share tracker for Optymo (Belfort's bus network and its e-VLS bike stations). A Deno + Express backend continuously records Optymo's public data into SQLite, to build up the history needed for our own arrival predictions. It also serves a React frontend with a live map, upcoming arrivals at a stop, and a data/accuracy dashboard. Code comments and identifiers are in French.

## Commands

- Backend (recorder + API on port 8000): `deno task dev` (watch mode) or `deno task start`
- Tests: `deno test` (single test: `deno test --filter "<name>"`)
- Lint / format / type-check: `deno lint`, `deno fmt`, `deno check main.ts`
- Frontend dev server (port 5173, proxies `/api` to 8000): `npm --prefix web run dev`
- Frontend build: `npm --prefix web run build`. Writes `web/dist`, which the backend serves at `/`.
- `.claude/launch.json` defines the `optymo` (backend) and `web` (frontend) servers.

`deno.json` enables `temporal` as unstable and limits write access to `data/`. `web/` is excluded from Deno and uses npm.

## Architecture

- `main.ts`: opens the database, starts the collector, retrains the bus and bike models every 10 min (last 28 days), reloads the GTFS timetable daily (`timetable.ts`), and defines the `/api/*` routes: `bus`, `bus/:pupitre/next` (next stop, Optymo vs ours), `lines`, `stops`, `stops/:code/passages` (Optymo), `stops/:code/predictions` (ours: a bus that has not moved since its previous position is waiting for its timetable, so its departure is delayed to its Optymo announcement at its next stop, see `stillDelay`), `bikes` (stations + latest status), `bikes/:code/forecast` (current, +15/+30/+60 min, 24 h profile), `stats`, `accuracy` (Optymo vs GPS; optional `from`/`to` restrict it to the backtest's test window), `model/backtest` (optional `testHours`: test on the last N hours, train on the `days` before them; DataView's by-hour section uses 24), `bike-defects/:bike` (GET list, POST report) and `bike-defects/vote/:id`.
- `worker.ts`: a Web Worker with its own SQLite connection that runs the heavy jobs (training, GTFS load, `/api/accuracy`, `/api/model/backtest`), called from main.ts with `inWorker(kind, ...args)`. `node:sqlite` is synchronous, so these blocked the whole API and the collector when they ran in the main thread. The models and the timetable come back by structured clone (Maps only, no functions).
- `collector.ts`: polling loops started by `startCollector(db)`:
  - Bus positions every 30 s (`positions`, deduplicated on `(pupitre, horodate)`), from two feeds: `get_markers_urb.php` (urban) and `get_markers_sub.php` (suburban). In the suburban feed `course` is a trip number and has no `icone`, so its `trajet` ("Aéroparc/République") is stored as `course`.
  - The `passage.php` pages for all stops, one round every 2 min spread over the 2 minutes (`passages`). Backs off 60 s on error.
  - Line shapes at startup, then daily (`lines`).
  - Bike stations at startup, then daily (`bike_stations`), and the status of every station once per 2 min, spread over the 2 minutes (`bike_status`). Backs off 60 s on error.
  - `detectArrivals()`: projects consecutive positions of a bus onto its line's shapes and interpolates the time it passed each stop in between (`arrivals`). Skips pairs more than 3 min apart, so downtime never invents arrivals.
- `optymo.ts`: the Optymo client: `getItrBus`, `getLine&param=N`, and the HTML stop page `siv.optymo.fr/passage.php?ar=<code>&type=2`, parsed by `parsePassages`. For bikes: `getBikeStations` reads the JS variable `placesVLS` (a JSON string, so parsed twice) from `www.optymo.fr/carte-en-temps-reel/`, and `parseBikeStation` reads `siv.optymo.fr/getinfo.php?id=st_…` ("Vélos disponibles : 12/20 … Mise à jour : 11:46:41").
- `db.ts`: the schema, using the built-in `node:sqlite`. The file is `data/optymo.db` (gitignored). Restarting just resumes collection.
- `predictor.ts`: our arrival model.
  - `trainModel` learns, from consecutive arrivals of the same bus and course, the median travel time of each segment (stop to the next stop on a shape). It keeps two medians: all-time, and per slot (`sem`/`sam`/`dim` plus the Paris hour, used from 3 observations).
  - An all-time median based on few observations is pulled towards distance divided by the shape's average speed.
  - `predict` = rest of the current segment + medians of the segments ahead. Given the bus's scheduled trip (`findTrip`), it also holds the bus at its terminus until the scheduled departure. Holding early buses at later stops too helped some hours but hurt others in a 3-window backtest, so it was dropped.
  - A live bus's direction comes from the shape of its latest detected arrival on its current course, or else from the shape it is moving forward on.
- `bikePredictor.ts`: bike model. `trainBikeModel` takes the median of available bikes per station and slot (`slotOf` from `predictor.ts`), from 3 observations. Below that it falls back to the station's median for that hour across all days, then to the station's overall median. `forecastBikes` = profile(t+Δ) + (current − profile(now)) × exp(−Δ/45 min), bounded to [0, capacity].
- `bikeDefects.ts`: user-reported bike defects (`bike_defects` + `bike_defect_votes`). A report counts as one "present" vote; a defect is fixed when "fixed" votes outnumber "present" ones. Reporting an open defect with the same label just adds a vote.
- `backtest.ts`: trains on the first 70% of a period, then replays the remaining positions and scores predictions against real arrivals, bucketed by the actual time left before the arrival (as `/api/accuracy` buckets Optymo), so every model is scored on the same cases. Results come overall and by delay, Paris hour (`parisHour`) and line, like `/api/accuracy`. Suburban shapes are skipped (Optymo announces nothing there). It applies the timetable, `stillDelay` and `blendWithOptymo` to the model as live does, and also scores a raw distance/18 km/h baseline.
- `timetable.ts`: Optymo's official GTFS (transport.data.gouv.fr), downloaded to `data/gtfs.zip` and read with a small built-in unzip. GTFS shape ids match ours up to the period prefix (`UP60132` → `UN60132`). GTFS stops are tied to our stop codes by nearest within 50 m (~87 % of our shape stops get times). `findTrip` picks the trip of the day whose schedule at the bus's position is closest (±15 min). Only first stops have a dwell in this GTFS: no regulation stops are marked.
- `accuracy.ts`: telling which announcement belongs to which bus (Optymo gives no vehicle or trip id). `alignInOrder` is a global in-order alignment of two sorted time lists (buses of one line and destination don't overtake each other), with a tolerance per element. `announcementsOf` aligns a page's announcements with our raw estimates for *all* buses of that line and destination heading to the stop (tolerance 5 min + 30 % of the horizon): a bus Optymo has already dropped from its list gets none, instead of the next bus's. Used live (`estimate` in main.ts, `bus/:pupitre/next`), by the backtest and by StopView's `pair` (imported from `../../accuracy.ts`). `announcementForStill` picks, for a stationary bus, the first announcement no earlier than 3 min before our estimate, among those `announcementsOf` does not give to the other buses: our model knows no timetable, so a waiting bus's own announcement is often later than our estimate, out of `announcementsOf`'s reach. `stillDelay` uses it at the bus's next stop and keeps our segment times after it: buses waiting at a terminus or regulation stop were the main error beyond 10 min (bias +7 min). `blendWithOptymo` then mixes 30 % of this bus's announcement at the target stop into estimates beyond 5 min: our errors and Optymo's partly cancel out. `matchSnapshot` (`/api/accuracy`) aligns announcements with detected arrivals, with a flat 30 min tolerance on purpose: a tighter one hid Optymo's large errors.
- `geoUtils.ts`: `haversineDistance` (meters), `closestPoint`, `projectOnPath` (distance along a shape), and `analyzeTrajectory` (unused).
- `arrets.ts`: the static stop list. A stop's `code` is the `ar=` value from its `src` URL.
- `web/`: Vite + React + TS app with Leaflet (`react-leaflet`) and `recharts`. `App.tsx` switches between the tabs `MapView`, `StopView`, `BikeView` (defect reports, with a guided zone → part → symptom flow) and `DataView` (Optymouais, our model, against Optymo on the same test window and metrics). `MapView` also shows the bike stations (a "Vélos" checkbox toggles them). Bus and station popups load their extra data (`NextStop`, `BikeForecastView`) only while open. `api.ts` holds the shared types and the `usePoll` hook.

## Gotchas

- All stored timestamps are UTC ISO strings with milliseconds (`iso()` in `optymo.ts`), so SQLite compares them as text. Keep that format. Optymo's own times are Paris local time: see `horodateToIso` and `rawToEta`.
- Optymo sends coordinates as strings. Bus `horodate` is precise to the minute only.
- Accuracy matching (`/api/accuracy`) pairs a stop-page row with an arrival on `ligne`, the stop, and `lower(course) = lower(destination)`. Destinations that are spelled differently in the two feeds won't match. Optymo's stop pages sometimes leave out a bus that is in service, and drop a bus from the list a minute or two before it actually passes. That is why matching is a global alignment with skips, not the k-th row or the closest row. Measured on 2026-12-21: picking the closest row (15 min) gave the wrong bus in 7 % of cases under 2 min, against about 1 % with `announcementsOf`. The GPS feed's `icone = "T"` does not tell which buses Optymo leaves out.
- Suburban lines (shape ids `SN…`) have no announcements: Optymo's stop pages list urban lines only, and `arrets.ts` (the map's `placesBUS`) holds urban stops only. So suburban buses are only predicted at the urban stops on their shapes. Line 84 has no shape.
- Our live predictions only cover buses already heading to the stop. Departures not yet made from the terminus appear only in Optymo's list.
- `shape.stops` is sorted by distance along the shape, and both the model and the backtest rely on that order.
- The `passages` table grows by roughly 0.5 M rows a day.
- A bike station's `code` is the `id=` value (`st_…`) of its `src` URL. `placesVLS`'s own numeric `id` is not used.
- The "Mise à jour" time on a station page is the time of the response, not of the last change. So `bike_status` gets one row per poll, about 23 k rows a day, and the `(station_code, updated_at)` dedup only drops exact repeats. That regular sampling is what makes the medians fair.
