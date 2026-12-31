import { type ReactNode, useEffect, useRef } from "react";
import { href } from "../lib/route.ts";
import { card, Icon, textLink } from "./ui.tsx";

/** Page ouverte depuis Compte, avec son retour. `back` : la page d'où elle s'ouvre, si ce n'est pas Compte. */
export default function SubPage({ title, wide = false, back = { to: href("compte"), text: "Compte" }, children }: { title: string; wide?: boolean; back?: { to: string; text: string }; children: ReactNode }) {
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => { top.current?.scrollIntoView(); }, []); // la page Compte a pu être défilée
  return (
    <div ref={top} className={`mx-auto p-4 lg:py-6 ${wide ? "max-w-4xl" : "max-w-md"}`}>
      <a href={back.to} className={`${textLink} mb-2 inline-flex min-h-11 items-center gap-1`}><Icon name="back" />{back.text}</a>
      <section className={card}>
        <h2 className="text-2xl">{title}</h2>
        {children}
      </section>
    </div>
  );
}
