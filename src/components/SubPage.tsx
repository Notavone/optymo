import { type ReactNode, useEffect, useRef } from "react";
import { href } from "../lib/route.ts";
import { card, Icon, textLink } from "./ui.tsx";

/** Page ouverte depuis Compte, avec son retour. */
export default function SubPage({ title, wide = false, children }: { title: string; wide?: boolean; children: ReactNode }) {
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => { top.current?.scrollIntoView(); }, []); // la page Compte a pu être défilée
  return (
    <div ref={top} className={`mx-auto p-4 lg:py-6 ${wide ? "max-w-4xl" : "max-w-md"}`}>
      <a href={href("compte")} className={`${textLink} mb-2 inline-flex min-h-11 items-center gap-1`}><Icon name="back" />Compte</a>
      <section className={card}>
        <h2 className="text-2xl">{title}</h2>
        {children}
      </section>
    </div>
  );
}
