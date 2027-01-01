import { useEffect, useRef, useState } from "react";
import { bikeFromQr } from "../../shared/bikeCode.ts";
import { native } from "../lib/native.ts";
import { toggleClass } from "./TripSearch.tsx";
import { Icon, secondary } from "./ui.tsx";

// jsQR échoue à certaines tailles, différentes selon le cadrage (mesuré sur une photo du vélo 116022) : on les essaie tour à tour.
const SIZES = [300, 400, 500, 600, 720];

/** Lit le QR code d'un vélo avec la caméra. Les images restent sur l'appareil. */
export default function BikeScanner({ onFound, onClose }: { onFound: (bike: string) => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const found = useRef(onFound);
  found.current = onFound;
  const [error, setError] = useState<string | null>(null);
  const [foreign, setForeign] = useState(false);
  /** Lampe allumée ou éteinte, null si le navigateur ne sait pas la commander. */
  const [torch, setTorch] = useState<boolean | null>(null);
  const track = () => (video.current?.srcObject as MediaStream | null)?.getVideoTracks()[0];
  // `torch` manque aux types du DOM. Lu une fois l'image affichée : Chrome ne l'annonce pas toujours avant.
  const findTorch = () => {
    const capabilities = track()?.getCapabilities?.() as { torch?: boolean } | undefined;
    if (capabilities?.torch) setTorch((on) => on ?? false);
  };
  const switchTorch = () =>
    track()?.applyConstraints({ advanced: [{ torch: !torch } as MediaTrackConstraintSet] })
      .then(() => setTorch(!torch), () => setTorch(null));

  useEffect(() => {
    dialog.current?.showModal();
    let closed = false;
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      closed = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
    const fail = (message: string) => {
      if (closed) return;
      stop();
      setError(message);
    };

    const start = async () => {
      try {
        const camera = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } },
        });
        stream = camera;
        if (closed) return stop(); // refermé avant l'autorisation
      } catch (e) {
        return fail((e as Error).name === "NotAllowedError"
          ? `L'accès à la caméra est refusé. Autorisez-la dans les réglages du ${native ? "téléphone, à Optymouais" : "navigateur"}, ou saisissez le numéro.`
          : "La caméra n'est pas disponible. Saisissez le numéro.");
      }
      video.current!.srcObject = stream;

      const module = await import("jsqr").catch(() => null);
      if (!module) return fail("Le lecteur n'a pas pu se charger. Vérifiez votre connexion, ou saisissez le numéro.");
      if (closed) return;

      const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
      let turn = 0;
      const read = () => {
        const v = video.current!;
        const side = Math.min(v.videoWidth, v.videoHeight);
        if (side) {
          // Le carré du milieu, celui que montre l'écran.
          const size = context.canvas.width = context.canvas.height = Math.min(side, SIZES[turn++ % SIZES.length]);
          context.imageSmoothingQuality = "high";
          context.drawImage(v, (v.videoWidth - side) / 2, (v.videoHeight - side) / 2, side, side, 0, 0, size, size);
          const text = module.default(context.getImageData(0, 0, size, size).data, size, size, { inversionAttempts: "dontInvert" })?.data;
          const bike = text ? bikeFromQr(text) : null;
          if (bike) {
            stop();
            return found.current(bike);
          }
          if (text) setForeign(true);
        }
        timer = setTimeout(read, 100);
      };
      read();
    };
    start();
    return stop;
  }, []);

  return (
    <dialog ref={dialog} aria-labelledby="scanner" onClose={onClose}
      className="m-auto w-[min(24rem,calc(100%-2rem))] rounded-lg bg-surface p-4 text-encre shadow-flottant backdrop:bg-ombre">
      <h3 id="scanner" className="text-xl">Scanner le QR code</h3>
      {error ? <p className="my-3 text-vide" role="alert">{error}</p> : (
        <>
          <p className="my-3" role="status">
            {foreign ? "Ce QR code n'est pas celui d'un vélo Optymo. Visez celui du guidon." : "Placez le QR code du guidon dans le cadre."}
          </p>
          <video ref={video} onPlaying={findTorch} autoPlay muted playsInline aria-label="Image de la caméra"
            className="aspect-square w-full rounded-md bg-brume object-cover" />
          {torch !== null && (
            <button type="button" aria-pressed={torch} className={`${toggleClass} mt-4 w-full`} onClick={switchTorch}>
              <Icon name="lampe" />Lampe
            </button>
          )}
        </>
      )}
      <button type="button" className={`${secondary} mt-2 w-full`} onClick={() => dialog.current?.close()}>
        {error ? "Fermer" : "Annuler"}
      </button>
    </dialog>
  );
}
