import { useState } from "react";
import type { StationProblem, StationProblemKind } from "../../shared/bikes.ts";
import { HttpError, postJson } from "../lib/api.ts";
import { readAt } from "../lib/bikes.ts";
import { voterId } from "../lib/voter.ts";
import { Icon, OPTYMO_TEL, secondary, textLink } from "./ui.tsx";

const LABEL: Record<StationProblemKind, string> = { take: "Aucun vélo ne part", return: "Impossible de rendre un vélo" };
const KINDS: StationProblemKind[] = ["take", "return"];

/** Ce que d'autres ont signalé à cette station, en haut de sa fiche. */
export function ProblemNotice({ problems }: { problems: StationProblem[] }) {
  if (!problems.length) return null;
  return (
    <div className="flex gap-3 rounded-md bg-or/20 p-3">
      <Icon name="attention" className="mt-0.5 size-5 text-or-900" />
      <ul>
        {problems.map((p) => (
          <li key={p.kind}><b className="font-semibold">{LABEL[p.kind]}</b>, selon {p.n} usager{p.n > 1 ? "s" : ""}, dernier signalement à {readAt(p.last)}.</li>
        ))}
      </ul>
    </div>
  );
}

/** « Un problème à cette station ? » */
export default function StationProblems({ code, empty, reload }: { code: string; empty: boolean; reload: () => void }) {
  const [sent, setSent] = useState<StationProblemKind[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const send = async (kind: StationProblemKind) => {
    setBusy(true);
    setError("");
    try {
      await postJson(`/api/bikes/${encodeURIComponent(code)}/reports`, { kind, voter: voterId() });
      setSent((s) => [...s, kind]);
      reload();
    } catch (e) {
      setError(e instanceof HttpError && e.status === 429 ? "Trop de signalements. Réessayez dans 15 min." : "Signalement non envoyé. Vérifiez votre connexion, puis réessayez.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <details>
      <summary className="min-h-11 content-center font-semibold text-azur-700">Un problème à cette station ?</summary>
      <div className="flex flex-wrap gap-2">
        {KINDS.filter((k) => !sent.includes(k) && !(empty && k === "take")).map((k) => (
          <button key={k} type="button" className={secondary} disabled={busy} onClick={() => send(k)}>{LABEL[k]}</button>
        ))}
      </div>
      <p role="status" className="mt-2 text-sm text-ardoise">
        {sent.length > 0 && "Merci, les autres usagers le verront pendant 24 h au plus. "}
        Optymo ne reçoit pas ce signalement : appelez le <a className={textLink} href={OPTYMO_TEL.href}>{OPTYMO_TEL.text}</a>.
      </p>
      {error && <p role="alert" className="mt-1 text-sm text-vide">{error}</p>}
    </details>
  );
}
