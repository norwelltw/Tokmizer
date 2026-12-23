import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export type Scope = { local: string; roots: string[] };

export function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function read(path: string): string | null {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
}

function checkout(dir: string): string | null {
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return at;
    if (dirname(at) === at) return null;
  }
}

function mainCheckout(tree: string): string {
  const gitdir = /^gitdir: (.+)$/m.exec(read(join(tree, ".git")) ?? "")?.[1];
  if (!gitdir) return tree;
  const own = resolve(tree, gitdir);
  const common = read(join(own, "commondir"));
  if (common === null) return tree;
  const shared = resolve(own, common);
  return basename(shared) === ".git" ? real(dirname(shared)) : tree;
}

function worktrees(main: string): string[] {
  const dir = join(main, ".git", "worktrees");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const link = read(join(dir, name, "gitdir"));
    return link ? [dirname(resolve(dir, name, link))] : [];
  });
}

function owned(path: string): boolean {
  return !existsSync(path) || statSync(path).uid === process.getuid!();
}

export function projectScope(cwd: string, home: string): Scope {
  const here = real(cwd);
  const alone = { local: here, roots: [...new Set([here, cwd])] };
  const tree = process.platform === "win32" ? null : checkout(here);
  if (!tree) return alone;
  const main = mainCheckout(tree);
  if (main === real(home) || ![main, join(main, ".git"), join(main, ".claude")].every(owned)) return alone;
  return { local: main, roots: [...new Set([main, tree, cwd, ...worktrees(main)])] };
}
