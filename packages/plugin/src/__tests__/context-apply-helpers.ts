import { rmSync } from "node:fs";
import { runContext } from "../context/command";
import { NOW, sandbox } from "./context-fixture";

export function harness() {
  const made: string[] = [];
  const realHome = process.env.HOME;
  const box = () => {
    const b = sandbox();
    made.push(b.home);
    process.env.HOME = b.home;
    return b;
  };
  const clean = () => {
    process.env.HOME = realHome;
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  };
  return { box, clean };
}

export async function run(b: { home: string; config: string; project: string }, argv: string[], extra: { env?: Record<string, string>; answer?: boolean; onAsk?: () => void } = {}) {
  let out = "";
  let err = "";
  const code = await runContext(argv, {
    env: { CLAUDE_CONFIG_DIR: b.config, ...extra.env },
    home: b.home,
    cwd: b.project,
    now: NOW,
    out: (s) => (out += s),
    err: (s) => (err += s),
    confirm:
      extra.answer === undefined
        ? undefined
        : async () => {
            extra.onAsk?.();
            return extra.answer!;
          }
  });
  return { code, out, err };
}
