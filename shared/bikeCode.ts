/** Numéro du vélo dans son QR code (`https://www.thisebike.com/?bike_id=116022`), null pour tout autre QR code. */
export function bikeFromQr(text: string): string | null {
  if (!URL.canParse(text)) return null;
  const { hostname, searchParams } = new URL(text);
  if (!/^(www\.)?thisebike\.com$/.test(hostname)) return null;
  const bike = searchParams.get("bike_id") ?? "";
  return /^\d{1,12}$/.test(bike) ? bike : null;
}
