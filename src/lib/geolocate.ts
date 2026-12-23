export const locate = () =>
  new Promise<GeolocationPosition>((ok, fail) =>
    navigator.geolocation.getCurrentPosition(ok, fail, { enableHighAccuracy: true, timeout: 15_000 }));

export const locateError = (e: unknown) =>
  (e as GeolocationPositionError).code === 1
    ? "Localisation refusée. Autorisez-la pour ce site dans les réglages du navigateur."
    : "Votre position est introuvable.";
