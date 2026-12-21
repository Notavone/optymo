// Hook PostToolUse (Edit|Write) : met en forme puis vérifie le fichier .ts du backend qui vient d'être modifié.
// web/ et .claude/ sont écartés ici : deno ignore "exclude" (deno.json) pour un fichier nommé explicitement.
import { isAbsolute, relative, resolve } from "node:path";

const { tool_input } = await new Response(Deno.stdin.readable).json();
const root = resolve(import.meta.dirname!, "../..");
const file = relative(root, tool_input?.file_path ?? "");
if (!file.endsWith(".ts") || isAbsolute(file) || /^(\.\.|web|\.claude)[\\/]/.test(file)) Deno.exit(0);

for (const cmd of ["fmt", "lint"]) {
  const { success, stderr } = new Deno.Command("deno", {
    args: [cmd, "--quiet", file],
    cwd: root,
    env: { NO_COLOR: "1" },
  }).outputSync();
  if (!success) {
    console.error(`deno ${cmd} ${file}\n${new TextDecoder().decode(stderr)}`);
    Deno.exit(2); // 2 : le message est renvoyé à Claude
  }
}
