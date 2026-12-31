import { type FormEvent, useState } from "react";
import { HttpError, type Line } from "../lib/api.ts";
import { deleteAccount, signIn, signOut, useFavorites, useUsername } from "../lib/favorites.ts";
import { href } from "../lib/route.ts";
import Championships from "../components/Championships.tsx";
import FavoriteLines from "../components/FavoriteLines.tsx";
import GameCard from "../components/GameCard.tsx";
import Lignodex, { LignodexBikes } from "../components/Lignodex.tsx";
import PlaceSettings from "../components/PlaceSettings.tsx";
import Reminders from "../components/Reminders.tsx";
import Shop from "../components/Shop.tsx";
import RepeatSettings from "../components/RepeatSettings.tsx";
import MapSettings from "../components/MapSettings.tsx";
import ThemeSettings from "../components/ThemeSettings.tsx";
import NotificationSettings from "../components/NotificationSettings.tsx";
import { card, type Colors, primary, secondary, textLink } from "../components/ui.tsx";

const ERRORS: Record<number, string> = {
  400: "Pseudo ou mot de passe non accepté : vérifiez leur longueur et les caractères du pseudo.",
  401: "Pseudo ou mot de passe incorrect.",
  403: "Mot de passe incorrect.",
  409: "Ce pseudo est déjà pris. Choisissez-en un autre.",
  429: "Trop d'essais. Réessayez dans 15 minutes.",
};
const message = (e: unknown) =>
  (e instanceof HttpError && ERRORS[e.status]) || "Le serveur ne répond pas. Vérifiez votre connexion, puis réessayez.";

export default function AccountView({ page, sub, lines, colors }: { page?: string; sub?: string; lines: Line[]; colors: Colors }) {
  const signup = page === "inscription";
  const username = useUsername();
  if (page === "championnats") return <Championships colors={colors} />;
  if (page === "boutique") return <Shop />;
  if (page === "lignodex") return sub === "velos" ? <LignodexBikes /> : <Lignodex lines={lines} colors={colors} />;
  return (
    <div className="mx-auto max-w-md p-4 lg:py-6">
      {username === undefined
        ? <p className="text-ardoise" role="status">Chargement du compte…</p>
        : username === null
        ? <AuthForm key={String(signup)} signup={signup} />
        : <Profile username={username} />}
      <GameCard colors={colors} />
      <Reminders />
      <PlaceSettings />
      <RepeatSettings focus={page === "trajets"} />
      <FavoriteLines lines={lines} colors={colors} focus={page === "lignes"} />
      <ThemeSettings />
      <MapSettings />
      <NotificationSettings />
    </div>
  );
}

const input = "h-12 w-full rounded-md border border-trait px-3";

function useSend() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = (job: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    job().catch((e) => setError(message(e))).finally(() => setBusy(false));
  };
  return { busy, error, send };
}

function AuthForm({ signup }: { signup: boolean }) {
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [shown, setShown] = useState(false);
  const { busy, error, send } = useSend();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    send(() => signIn(signup ? "register" : "login", name.trim(), password));
  };
  return (
    <form className={card} onSubmit={submit}>
      <h2 className="text-2xl">{signup ? "Créer un compte" : "Se connecter"}</h2>
      <p className="mt-1 text-ardoise">Retrouvez vos arrêts, stations et lignes favoris sur tous vos appareils. Ceux de ce navigateur seront ajoutés au compte.</p>

      <label htmlFor="username" className="mt-5 mb-1.5 block font-semibold">Pseudo</label>
      <input id="username" value={name} onChange={(e) => setName(e.target.value)} required minLength={3} maxLength={30}
        autoComplete="username" autoCapitalize="none" spellCheck={false}
        aria-describedby={signup ? "username-hint" : undefined} className={input} />
      {signup && <p id="username-hint" className="mt-1 text-sm text-ardoise">3 à 30 caractères : lettres sans accent, chiffres, point, tiret ou _.</p>}

      <label htmlFor="password" className="mt-4 mb-1.5 block font-semibold">Mot de passe</label>
      <input id="password" type={shown ? "text" : "password"} value={password} onChange={(e) => setPassword(e.target.value)}
        required minLength={8} maxLength={200} autoComplete={signup ? "new-password" : "current-password"}
        aria-describedby={signup ? "password-hint" : undefined} className={input} />
      {signup && (
        <p id="password-hint" className="mt-1 text-sm text-ardoise">
          8 caractères au moins. Notez-le bien : un mot de passe oublié ne peut pas être récupéré.
        </p>
      )}
      <label className="mt-1 flex min-h-11 w-fit items-center gap-2">
        <input type="checkbox" checked={shown} onChange={(e) => setShown(e.target.checked)} className="size-4 accent-azur-600" />
        Afficher le mot de passe
      </label>

      {error && <p className="mt-2 text-vide" role="alert">{error}</p>}
      <button className={`${primary} mt-3 w-full`} disabled={busy}>{signup ? "Créer le compte" : "Se connecter"}</button>
      <p className="mt-3">
        {signup ? "Déjà un compte ? " : "Pas encore de compte ? "}
        <a className={`${textLink} inline-flex min-h-11 items-center`} href={signup ? href("compte") : href("compte", "inscription")}>
          {signup ? "Se connecter" : "Créer un compte"}
        </a>
      </p>
    </form>
  );
}

function Profile({ username }: { username: string }) {
  const { stops, bikes } = useFavorites();
  const { busy, error, send } = useSend();
  const [password, setPassword] = useState("");
  const remove = (e: FormEvent) => {
    e.preventDefault();
    send(() => deleteAccount(username, password));
  };
  return (
    <section className={card}>
      <h2 className="text-2xl break-words">{username}</h2>
      <p className="mt-1 text-ardoise">Vos favoris sont enregistrés dans votre compte.</p>
      <ul className="mt-4 space-y-1">
        <li><a className={`${textLink} inline-flex min-h-11 items-center`} href={href("arrets")}>Arrêts favoris : {stops.length}</a></li>
        <li><a className={`${textLink} inline-flex min-h-11 items-center`} href={href("velos")}>Stations favorites : {bikes.length}</a></li>
      </ul>
      <button type="button" className={`${secondary} mt-4`} disabled={busy} onClick={() => send(signOut)}>Se déconnecter</button>
      <details className="mt-3">
        <summary className="min-h-11 content-center font-semibold text-vide">Supprimer mon compte</summary>
        <form onSubmit={remove}>
          <p className="text-ardoise">
            Vos favoris, Maison, Travail, vos trajets réguliers, vos points, vos achats et votre Lignodex seront effacés. C'est définitif. Seuls vos autres appareils
            déjà connectés garderont une copie de vos favoris.
          </p>
          <label htmlFor="delete-password" className="mt-3 mb-1.5 block font-semibold">Mot de passe</label>
          <input id="delete-password" type="password" value={password} onChange={(e) => setPassword(e.target.value)}
            required minLength={8} maxLength={200} autoComplete="current-password" className={input} />
          <button className={`${secondary} mt-3`} disabled={busy}>Supprimer définitivement</button>
        </form>
      </details>
      {error && <p className="mt-2 text-vide" role="alert">{error}</p>}
    </section>
  );
}
