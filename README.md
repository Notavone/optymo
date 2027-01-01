# Optymouais

Les bus et les vélos en libre-service de Belfort en direct : carte, prochains passages à chaque arrêt, vélos disponibles aux stations, itinéraires à pied, en bus et à vélo.

Le serveur enregistre en continu les données publiques d'Optymo dans une base SQLite. Cet historique sert à calculer nos propres prévisions de passage, comparées à celles d'Optymo dans la page de données du site.

Les itinéraires sont calculés par le serveur, sans service payant. L'adresse tapée est envoyée au géocodeur de l'IGN, et les lieux (commerces, écoles…) sont cherchés dans le navigateur ; la position de l'appareil, montrée sur la carte sans quitter le navigateur, ne va qu'à notre serveur, seulement si « Ma position » est choisie, et n'est enregistrée que pour un trajet régulier ou un lieu du compte.

Sans compte : mode sombre, horaires des arrêts favoris hors ligne, partage d'un trajet, alertes « Partez maintenant » et « Descendez au prochain arrêt ». Avec un compte (pseudo et mot de passe) : lieux Maison et Travail, trajets réguliers et alertes des lignes favorites, sur tous ses appareils. Le compte se supprime depuis sa page, avec tout ce qu'il contient.

## Prérequis

- [Deno](https://deno.com) 2 pour le serveur
- [Node.js](https://nodejs.org) 22 et npm pour le site

## Démarrer

```sh
npm install
npm run build       # construit le site dans dist/
deno task start     # http://localhost:8000
```

Au premier lancement, la base est vide. Les prévisions reposent d'abord sur la distance et la vitesse moyenne, puis s'améliorent à mesure que l'historique se remplit.

## Développer

Dans deux terminaux :

```sh
deno task dev       # serveur sur le port 8000, relancé à chaque modification
npm run dev         # site sur http://localhost:5173, /api redirigé vers le serveur
```

La variable d'environnement `OPTYMO_PORT` change le port du serveur ; lui donner la même valeur dans les deux terminaux.

| Commande | Rôle |
| --- | --- |
| `deno task test` | tests du serveur et du code partagé |
| `deno lint` | analyse du code Deno |
| `deno check server/main.ts` | vérification des types du serveur |
| `npm run build` | vérification des types du site, puis construction |

GitHub les lance toutes à chaque envoi (`.github/workflows/controles.yml`), sans rien déployer.

## Structure

```
index.html          page d'entrée de Vite
public/             fichiers servis tels quels (icônes, manifeste, service worker)
src/                site React
  main.tsx, App.tsx
  pages/            une vue par onglet (carte, arrêts, vélos, données) et le compte
  components/       éléments d'interface réutilisés par les pages
  lib/              appels à l'API, routes, favoris, icônes de carte
shared/             code commun au site et au serveur, ou testé avec Deno
server/             API Express, collecte, prévisions, tests (*_test.ts)
scripts/            certificat HTTPS pour l'iPhone
mobile/             applications Android et iPhone (Capacitor), avec leur propre package.json
data/               base, modèles, horaires et certificats (créé au lancement, hors de git)
```

`package.json` décrit le site, `deno.json` le serveur. Le fonctionnement détaillé (collecte, modèles, mesures) est dans [CLAUDE.md](CLAUDE.md).

## Installer sur un serveur (Docker, Portainer)

`docker-compose.yml` construit l'image (site et serveur) et relance le conteneur après un plantage ou un redémarrage de la machine. Les données restent hors de l'image, dans `/opt/optymo/data`. Le site passe par un Traefik déjà en place : réseau Docker `traefik-public`, entrée `websecure`, certificats `letsencrypt`.

| Variable de la stack | Rôle |
| --- | --- |
| `OPTYMO_HOST` | nom de domaine du site, sans `https://` (obligatoire) |
| `OPTYMO_PORT` | port du serveur dans le conteneur (8000 par défaut) |
| `OPTYMO_DATA` | chemin absolu des données (`/opt/optymo/data` par défaut) |

1. Sur le serveur, créer le dossier :

   ```sh
   sudo mkdir -p /opt/optymo && sudo chown $USER /opt/optymo
   ```

2. Sur l'ancien PC, **arrêter Optymo** (sinon la copie de la base peut être incohérente), puis copier `data/` en entier, `optymo.db-wal` compris : il contient les dernières écritures.

   ```sh
   scp -r data <utilisateur>@<ip du serveur>:/opt/optymo/
   ```

3. Dans Portainer : *Stacks > Add stack > Repository*, avec l'URL du dépôt, la référence `refs/heads/main` et le fichier `docker-compose.yml`. Le dépôt est privé : activer *Authentication* avec un jeton GitHub limité à ce dépôt, en lecture (*Contents: read*). Ajouter `OPTYMO_HOST` dans *Environment variables*.

Le site est sur `https://<OPTYMO_HOST>` ; aucun port n'est ouvert sur le serveur lui-même. Pour mettre à jour : *Pull and redeploy* dans la stack. Sans Portainer : `OPTYMO_HOST=<domaine> docker compose up -d --build` depuis un clone du dépôt.

Sauvegarder `vapid.json` avec la base : c'est la clé des notifications, créée au premier lancement. Si elle est perdue, chaque appareil doit rouvrir le site pour être de nouveau prévenu.

Ne pas rallumer l'ancien serveur ensuite : les deux bases divergeraient et Optymo serait interrogé en double.

## Signaleurs de confiance

Sur un arrêt ou sur son trajet, chacun peut signaler que le bus attendu est là ou non ; sur un bus suivi, à quel arrêt il est. Le signalement d'un compte de confiance est tenu pour sûr ; les autres sont pondérés, puis vérifiés au relevé GPS suivant. Pour donner ce statut à un compte (0 le retire), remplacer `PSEUDO` :

```sh
docker exec optymo deno eval 'import { DatabaseSync } from "node:sqlite"; console.log(new DatabaseSync("/app/data/optymo.db").prepare("UPDATE users SET trusted = 1 WHERE username = ?").run("PSEUDO"))'
```

`changes: 1` confirme que le compte existe. Sans Docker, lancer seulement la partie `deno eval '…'`, depuis le dossier du projet et avec `data/optymo.db`.

## Installer sur un iPhone

iOS exige HTTPS pour une application installée. Sous Windows, avec Git installé, créer un certificat pour l'adresse IP du PC :

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\certificat.ps1 192.168.1.10
```

Redémarrer le serveur, ouvrir `http://<ip>:8000/certificat.crt` sur l'iPhone pour installer le certificat et l'approuver, puis ouvrir `https://<ip>:8443` et l'ajouter à l'écran d'accueil. Les notifications ne marchent sur iPhone que depuis l'application ainsi installée.

## Applications Android et iPhone

En plus du site, qui continue de fonctionner seul, `mobile/` contient une application pour chaque téléphone. Elle ouvre le site en ligne : un déploiement y arrive sans la réinstaller. Pendant un trajet suivi, elle lit la position même écran éteint, prévient du départ, du retard du bus et de la descente, et montre l'étape suivante avec l'heure du bus en direct dans la bulle de l'iPhone ou une notification permanente d'Android. Les autres alertes (trajets réguliers, vélos, lignes) restent sur le site. Aucune des deux n'est sur un store.

Les fichiers sont dans les [releases](https://github.com/Notavone/optymo/releases/latest). Une nouvelle version n'est utile que si `mobile/` change ; l'application prévient quand il y en a une (le serveur la demande à GitHub chaque heure).

### Publier une version

Envoyer une étiquette jamais utilisée, au numéro plus grand que la précédente : GitHub (`.github/workflows/applications.yml`) construit les deux fichiers et crée la release.

```sh
git tag app-2
git push origin app-2
```

Il lui faut trois secrets : `OPTYMO_HOST` (l'adresse du site, sans `https://`, lisible par qui ouvre les fichiers), `ANDROID_CLE` (la clé de signature PKCS12, alias `optymouais`, en base64) et `ANDROID_MOT_DE_PASSE`. Garder une copie de la clé et de son mot de passe : GitHub ne les rend pas, et un APK signé avec une autre oblige à désinstaller l'application.

### Android

Ouvrir `Optymouais.apk` sur le téléphone et accepter l'installation. Pour le construire sur un PC, il faut Node 24, un JDK 21 (`JAVA_HOME`) et le SDK Android (`ANDROID_HOME`) :

```powershell
cd mobile
npm ci
$env:OPTYMO_HOST = "<adresse du site>"
npm run sync:android
cd android
.\gradlew assembleDebug
```

Le fichier, `app/build/outputs/apk/debug/app-debug.apk`, est signé avec la clé d'essai du PC : il ne remplace pas celui des releases, à désinstaller d'abord.

### iPhone

Pour l'installer depuis Windows avec [Sideloadly](https://sideloadly.io) et un compte Apple gratuit :

1. Installer iTunes et iCloud depuis le site d'Apple (pas ceux du Microsoft Store), puis Sideloadly.
2. Brancher l'iPhone, glisser `Optymouais.ipa` dans Sideloadly et se connecter au compte Apple. Sideloadly est un logiciel tiers, qui reçoit ce mot de passe : un compte Apple créé exprès est plus prudent.
3. Sur l'iPhone, activer le mode développeur (Réglages, Confidentialité et sécurité), puis approuver le compte (Réglages, Général, VPN et gestion de l'appareil).

Avec un compte gratuit, l'application s'arrête au bout de 7 jours. Sideloadly peut la renouveler seul si l'iPhone et le PC sont sur le même Wi-Fi. Apple limite aussi à 3 applications de ce type par iPhone. Il faut iOS 16.2 ou plus récent.

### Essayer sans bus

`node mobile/essai.js` sert le site construit et un faux trajet de 9 min, sur `http://localhost:8010`. Construire l'application avec `OPTYMO_URL=http://localhost:8010` au lieu de `OPTYMO_HOST`, et sur Android lancer `adb reverse tcp:8010 tcp:8010`.

## Sources des données

Les licences, et celles des logiciels utilisés, sont sur la page Données du site.

- [Optymo](https://www.optymo.fr) : positions des bus, passages, stations de vélos, infos trafic
- [transport.data.gouv.fr](https://transport.data.gouv.fr) : horaires officiels (GTFS)
- [OpenStreetMap](https://www.openstreetmap.org/copyright) : rues, chemins, lieux (commerces, écoles, services…) et fond de carte
- [Géoplateforme de l'IGN](https://geoservices.ign.fr) : recherche d'adresses, et altitudes (RGE ALTI) pour les montées des trajets
- [Open-Meteo](https://open-meteo.com) : météo
- [calendrier.api.gouv.fr](https://calendrier.api.gouv.fr) et [data.education.gouv.fr](https://data.education.gouv.fr) : jours fériés et vacances scolaires
