import type { ReactNode } from "react";
import { href } from "../lib/route.ts";
import { Icon } from "./ui.tsx";

/** Panneau de la sélection : à gauche sur grand écran, feuille en bas sur téléphone. `close` : où mène la croix. */
export default function Panel({ title, badge, action, footer, close = href("carte"), children }: {
  title: string; badge?: ReactNode; action?: ReactNode; footer?: ReactNode; close?: string; children: ReactNode;
}) {
  return (
    <section aria-label={title}
      className="absolute inset-x-0 bottom-0 z-20 flex max-h-[55%] flex-col rounded-t-xl bg-surface shadow-flottant md:inset-x-auto md:top-20 md:bottom-auto md:left-4 md:max-h-[calc(100%-6rem)] md:w-96 md:rounded-lg">
      <header className="flex items-center gap-2 border-b border-trait py-2 pr-2 pl-4">
        {badge}
        <h2 className="min-w-0 flex-1 text-2xl leading-tight">{title}</h2>
        {action}
        <a href={close} aria-label="Fermer" title="Fermer" className="grid size-11 place-items-center rounded-md hover:bg-azur-50"><Icon name="close" /></a>
      </header>
      <div className="relative min-h-0 flex-1 overflow-y-auto p-4">{/* relative : retient les sr-only, sinon ils débordent sous la carte */}{children}</div>
      {footer && <footer className="border-t border-trait p-3">{footer}</footer>}
    </section>
  );
}
