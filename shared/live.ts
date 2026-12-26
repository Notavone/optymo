/** Routes GET dont le serveur envoie aussi les nouvelles données par `/api/live` (server/live.ts). Aucune ne dépend du compte. */
export const LIVE_RE =
  /^\/api\/(bus|bikes|service|line-alerts|bus\/[^/?#]{1,100}\/next|bikes\/[^/?#]{1,100}\/forecast|stops\/[^/?#]{1,100}\/(passages|predictions))$/;

export const MAX_LIVE = 30; // chemins par flux : la page des arrêts favoris en suit un par arrêt

/** `data` absent : rien de neuf depuis le message précédent, ou erreur si `status` n'est pas 200. */
export type LiveMessage = { url: string; status: number; data?: unknown };
