/** `majeure` : gros changement (X.0.0), `ajout` : nouveauté (x.Y.0), `correction` : bug ou amélioration de l'existant (x.y.Z). */
export type Change = {
  type: "majeure" | "ajout" | "correction";
  date: string;
  text: string;
};

/** Numérote des changements rangés du plus ancien au plus récent. */
export function numbered(changes: Change[]) {
  let [x, y, z] = [0, 0, 0];
  return changes.map((c) => {
    if (c.type === "majeure") [x, y, z] = [x + 1, 0, 0];
    else if (c.type === "ajout") [y, z] = [y + 1, 0];
    else z++;
    return { ...c, version: `${x}.${y}.${z}` };
  });
}

// Une ligne par changement visible des usagers, à ajouter À LA FIN. Les numéros se calculent : ne jamais les écrire.
// deno-fmt-ignore
const CHANGES: Change[] = [
  { type: "majeure", date: "2026-12-21", text: "Première version : bus et vélos sur la carte, arrivées à un arrêt, prévisions et page Données" },
  { type: "correction", date: "2026-12-21", text: "Défauts de vélo : confirmation avant l'envoi, et meilleure accessibilité" },
  { type: "ajout", date: "2026-12-21", text: "Réseau suburbain sur la carte" },
  { type: "correction", date: "2026-12-21", text: "Bus à l'arrêt : leur heure de départ suit l'annonce d'Optymo" },
  { type: "ajout", date: "2026-12-21", text: "Page Données : Optymouais comparé à Optymo sur les mêmes mesures" },
  { type: "ajout", date: "2026-12-21", text: "Horaires officiels d'Optymo pris en compte dans les prévisions" },
  { type: "correction", date: "2026-12-21", text: "Prévisions : un bus en avance n'est plus retenu qu'au terminus" },
  { type: "correction", date: "2026-12-21", text: "Prévisions à plus de 5 min : l'annonce d'Optymo compte pour une part" },
  { type: "correction", date: "2026-12-21", text: "Carte : seuls les bus urbains sont affichés par défaut" },
  { type: "correction", date: "2026-12-21", text: "Une annonce d'Optymo n'est plus attribuée au bus suivant" },
  { type: "correction", date: "2026-12-21", text: "Page Données : résultats par heure sur les dernières 24 h" },
  { type: "ajout", date: "2026-12-21", text: "Défauts de vélo : « ne se déverrouille pas » et « ne se verrouille pas »" },
  { type: "correction", date: "2026-12-21", text: "Le site ne se fige plus pendant les calculs lourds" },
  { type: "ajout", date: "2026-12-21", text: "Prévisions des bus corrigées par apprentissage automatique, quand il fait mieux" },
  { type: "ajout", date: "2026-12-21", text: "Prévisions des vélos corrigées par apprentissage automatique, quand il fait mieux" },
  { type: "correction", date: "2026-12-21", text: "Vélos : prévisions deux fois plus justes" },
  { type: "correction", date: "2026-12-21", text: "Apprentissage des bus : il ne s'appuie plus sur les temps qu'il doit prévoir" },
  { type: "ajout", date: "2026-12-21", text: "Page Données : indicateur au choix, dont les bus ratés" },
  { type: "correction", date: "2026-12-21", text: "Bus : temps de parcours et sens de circulation plus justes" },
  { type: "correction", date: "2026-12-21", text: "Bus : positions mieux datées, et passages en double supprimés" },
  { type: "correction", date: "2026-12-22", text: "Bus : prévisions du soir ajustées" },
  { type: "majeure", date: "2026-12-22", text: "Nouveau site : pages refaites pour ordinateur et téléphone, favoris, carte et arrêts reliés" },
  { type: "ajout", date: "2026-12-22", text: "Carte : lignes tracées sur les rues, arrêts et stations vélo réunis" },
  { type: "ajout", date: "2026-12-22", text: "Carte : lignes côte à côte dans les rues qu'elles partagent" },
  { type: "correction", date: "2026-12-22", text: "Bus à l'arrêt : jusqu'à 10 min de trop en moins, et collecte plus sûre" },
  { type: "ajout", date: "2026-12-22", text: "Tous les arrêts d'une ligne, avec la place du bus" },
  { type: "ajout", date: "2026-12-22", text: "Comptes, avec les favoris enregistrés" },
  { type: "ajout", date: "2026-12-22", text: "Vélos : relevés des dernières 24 h dans le graphique d'une station" },
  { type: "ajout", date: "2026-12-22", text: "Appli à installer sur l'écran d'accueil" },
  { type: "correction", date: "2026-12-22", text: "Données rechargées au retour sur l'appli, avec leur âge" },
  { type: "ajout", date: "2026-12-22", text: "Carte : bus animés en continu" },
  { type: "ajout", date: "2026-12-22", text: "Arrêts : trajet retour prévu avant l'arrivée du bus au terminus" },
  { type: "correction", date: "2026-12-22", text: "Carte : les bus ne sautent plus vers l'avant" },
  { type: "ajout", date: "2026-12-22", text: "Heure du bus à chaque arrêt de sa ligne, passée ou prévue" },
  { type: "correction", date: "2026-12-22", text: "Prévisions justes dès le redémarrage du serveur" },
  { type: "correction", date: "2026-12-22", text: "Les listes d'arrêts suivent le bus affiché sur la carte" },
  { type: "ajout", date: "2026-12-23", text: "Logo : un bus à tête de lion" },
  { type: "ajout", date: "2026-12-23", text: "« Je suis dans un bus », suivi du bus et bouton de recentrage" },
  { type: "ajout", date: "2026-12-23", text: "Signalements « il est là » et « il n'est pas là » à un arrêt" },
  { type: "correction", date: "2026-12-23", text: "Carte : le message d'erreur ne passe plus sous les boutons" },
  { type: "majeure", date: "2026-12-23", text: "Recherche de trajets à pied, en bus et à vélo" },
  { type: "correction", date: "2026-12-23", text: "Trajets : bus au terminus, premiers bus du matin et trajets commencés" },
  { type: "correction", date: "2026-12-23", text: "Horaires retrouvés les jours où Optymo change ses tracés, comme les 24 et 31 décembre" },
  { type: "correction", date: "2026-12-23", text: "Trajets : le vélo n'est plus rendu loin de l'arrivée" },
  { type: "ajout", date: "2026-12-24", text: "Notifications" },
  { type: "ajout", date: "2026-12-24", text: "Accès en fauteuil aux arrêts et dans les trajets" },
  { type: "ajout", date: "2026-12-24", text: "Thème sombre" },
  { type: "correction", date: "2026-12-24", text: "Notifications : téléphone partagé et déconnexion" },
  { type: "correction", date: "2026-12-24", text: "Fauteuil : les marches à pied non vérifiées sont signalées" },
  { type: "ajout", date: "2026-12-24", text: "Maison et Travail" },
  { type: "correction", date: "2026-12-24", text: "Maison et Travail : rien ne passe d'un compte à un autre" },
  { type: "ajout", date: "2026-12-24", text: "Lignes favorites, et alertes de leurs perturbations" },
  { type: "ajout", date: "2026-12-24", text: "Horaires des arrêts favoris hors connexion" },
  { type: "correction", date: "2026-12-24", text: "Lignes favorites : « aucune perturbation » n'est plus affiché avant la recherche" },
  { type: "correction", date: "2026-12-24", text: "Un arrêt rouvert ne montre plus d'anciens bus" },
  { type: "ajout", date: "2026-12-24", text: "Alerte « Descendez au prochain arrêt »" },
  { type: "correction", date: "2026-12-24", text: "Alertes de perturbation plus fiables" },
  { type: "ajout", date: "2026-12-24", text: "Partage d'un trajet par un lien" },
  { type: "ajout", date: "2026-12-24", text: "Alerte de départ : « Préparez-vous », puis « Partez maintenant »" },
  { type: "correction", date: "2026-12-24", text: "Partage : le lien ne rouvre que le trajet partagé" },
  { type: "correction", date: "2026-12-24", text: "Alerte de départ : heure en direct dès la demande, et toujours annulable" },
  { type: "correction", date: "2026-12-24", text: "Alerte de descente : une seule par bus, et rien après une annulation" },
  { type: "ajout", date: "2026-12-24", text: "Trajets réguliers : alertes de départ les jours choisis" },
  { type: "correction", date: "2026-12-24", text: "Carte : plus de page blanche quand l'horloge de l'appareil recule" },
  { type: "correction", date: "2026-12-24", text: "Trajets réguliers : rien ne repart après une annulation" },
  { type: "correction", date: "2026-12-24", text: "Alertes de descente : une erreur d'écriture ne bloque plus les suivantes" },
  { type: "correction", date: "2026-12-24", text: "Maison et Travail : leur position ne va plus dans l'adresse de la page" },
  { type: "correction", date: "2026-12-24", text: "Téléphone : le défilement n'entraîne plus toute l'appli" },
  { type: "ajout", date: "2026-12-24", text: "Recherche des commerces, écoles et services par leur nom" },
  { type: "ajout", date: "2026-12-24", text: "Numéro de version dans le menu, et liste des versions dans la page Données" },
  { type: "ajout", date: "2026-12-24", text: "Page Données : ponctualité des bus, stations de vélos vides ou pleines" },
  { type: "correction", date: "2026-12-24", text: "Prévisions à plus de 10 min plus justes : allure des derniers bus passés, et départ à l'heure des bus en avance" },
  { type: "correction", date: "2026-12-24", text: "Arrêt sans aucune annonce d'Optymo : dit une seule fois, au-dessus de la liste" },
  { type: "ajout", date: "2026-12-24", text: "Lignes suburbaines : tous leurs arrêts sur la carte et dans la recherche, avec nos prévisions" },
  { type: "correction", date: "2026-12-24", text: "Carte : seuls les bus en service sont affichés ; ceux garés au dépôt peuvent l'être aussi (réglage dans Compte)" },
  { type: "ajout", date: "2026-12-24", text: "Mises à jour : l'appli s'ouvre toujours, sans écran noir, et propose de redémarrer quand la nouvelle version est prête" },
  { type: "ajout", date: "2026-12-25", text: "Arrêt sans aucun bus en direct : les horaires prévus d'Optymo s'affichent à la place" },
  { type: "ajout", date: "2026-12-25", text: "Page Données : un réseau de neurones comparé à nos deux autres modèles, sans changer les heures affichées" },
  { type: "correction", date: "2026-12-25", text: "Panne des positions d'Optymo : la carte le dit, sans la confondre avec la fin du service ni signaler les lignes « aucun bus en circulation »" },
  { type: "ajout", date: "2026-12-25", text: "Compte : vous pouvez le supprimer, avec tout ce qu'il contient" },
  { type: "correction", date: "2026-12-25", text: "Arrêt : un bus déjà passé hors de son tracé n'est plus annoncé une seconde fois" },
  { type: "correction", date: "2026-12-25", text: "Page Données : comparaison avec Optymo plus rapide, calculée au plus une fois par heure" },
  { type: "correction", date: "2026-12-25", text: "Vélos : la station RTTB, interdite au public, n'apparaît plus sur la carte ni dans les trajets" },
  { type: "correction", date: "2026-12-25", text: "Site plus rapide à ouvrir : pages et tracés des lignes compressés" },
  { type: "correction", date: "2026-12-26", text: "Itinéraires : le meilleur trajet d'abord, avec moins de marche, et des temps à pied et à vélo plus justes, montées comprises" },
  { type: "correction", date: "2026-12-26", text: "Bus, arrêts et vélos : nouvelles données affichées dès leur réception, avec moins de requêtes" },
  { type: "ajout", date: "2026-12-26", text: "Signaler un problème de vélo : son QR code peut être scanné au lieu de saisir le numéro" },
  { type: "correction", date: "2026-12-27", text: "Scan du QR code d'un vélo : la lampe du téléphone peut être allumée, si le navigateur le permet" },
  { type: "correction", date: "2026-12-27", text: "Page Données : le biais selon l'attente est classé par attente annoncée ; par attente réelle, les bus en avance le faussaient" },
  { type: "correction", date: "2026-12-29", text: "Compte : vos rappels de départ et de descente sont réunis en haut de la page, pour les annuler sans retrouver le trajet" },
  { type: "ajout", date: "2026-12-29", text: "Suivre un trajet : un bandeau rappelle la prochaine étape sur toutes les pages et ramène au trajet" },
  { type: "ajout", date: "2026-12-29", text: "Carte : un point bleu montre où vous êtes ; le bouton « Ma position » l'affiche et y amène la carte" },
  { type: "correction", date: "2026-12-30", text: "Perturbations : un bus garé au dépôt, GPS allumé, n'est plus pris pour une déviation de sa ligne" },
  { type: "ajout", date: "2026-12-30", text: "Heures prévues par nous : des ondes les distinguent des horaires théoriques, avec leur score de confiance (part des prévisions justes à 2 min près)" },
  { type: "correction", date: "2026-12-31", text: "Annonces d'Optymo relevées toutes les minutes à chaque arrêt, au lieu de toutes les 2 min environ" },
  { type: "correction", date: "2026-12-31", text: "Vélos prévus : une station qui a plus de vélos que de places annoncées ne semble plus se vider toute seule" },
  { type: "correction", date: "2026-12-31", text: "Vélos : le site montre le nombre actuel tant qu'aucune prévision ne fait mieux, et les trajets n'écartent plus une station encore garnie" },
  { type: "ajout", date: "2026-12-31", text: "Station de vélos : les chances qu'il en reste un dans une heure, quand il n'y en a que quelques-uns" },
  { type: "correction", date: "2026-12-31", text: "Station de vélos : « Peu de vélos » au lieu de « Bientôt vide », et « plus de place annoncée » au lieu de « pleine », car certaines acceptent plus de vélos que prévu" },
  { type: "ajout", date: "2026-12-31", text: "Station de vélos : depuis quand elle est vide, résumé des dernières 24 heures, et places annoncées de vos stations favorites" },
  { type: "ajout", date: "2026-12-31", text: "Trouver un vélo : stations autour de moi, d'un lieu, de Maison ou de Travail, et une autre station proche quand celle-ci est vide ou pleine" },
  { type: "ajout", date: "2026-12-31", text: "Carte : le vélo le plus proche en un clic, les places pour rendre un vélo, et « Partir d'ici » depuis une station" },
  { type: "ajout", date: "2026-12-31", text: "Défauts des vélos : consigne et téléphone d'Optymo, alerte sur les freins et le verrouillage, précisions, réponse modifiable et défaut revenu" },
  { type: "correction", date: "2026-12-31", text: "Vélos : nombres lus dans le flux officiel d'Optymo, toutes les stations d'un coup" },
];

/** Toutes les versions, la plus récente d'abord. */
export const VERSIONS = numbered(CHANGES).reverse();
