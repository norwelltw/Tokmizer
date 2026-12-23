import { isOlderVersion } from "../../version";
import type { SettingsView } from "../apply";
import { projectDirName, underProject, type ScanResult, type Source } from "../scan";

export type ActionContext = { scan: ScanResult; settings: SettingsView; days: number; observed: number };

export function projectSources(scan: ScanResult, roots: string[]): Source[] {
  const names = new Set(roots.map(projectDirName));
  return scan.sources.filter((s) => (s.cwd ? roots.some((root) => underProject(s.cwd, root)) : names.has(s.dir)));
}

export function tooOld(scan: ScanResult, version: string): string | null {
  return !scan.version || isOlderVersion(scan.version, version) ? `needs Claude Code ${version} or newer (seen: ${scan.version || "none"})` : null;
}

export function native1M(model: string): boolean {
  const m = /(fable|mythos|opus|sonnet|haiku)-(\d{1,2})(?!\d)(?:-(\d{1,2})(?!\d))?/.exec(model);
  if (!m) return false;
  const version = Number(m[2]) + Number(m[3] ?? 0) / 100;
  if (m[1] === "opus") return version >= 4.07;
  if (m[1] === "sonnet") return version >= 5;
  if (m[1] === "haiku") return version >= 5.05;
  return true;
}

export function largestMain(scan: ScanResult): number {
  return Math.max(0, ...[...scan.models.values()].map((m) => m.mainMaxContext));
}

export function millionOff(settings: SettingsView): boolean {
  return Boolean(settings.env("CLAUDE_CODE_DISABLE_1M_CONTEXT"));
}

export function smallModels(scan: ScanResult, settings: SettingsView): string[] {
  const off = millionOff(settings);
  return [...scan.models].filter(([name, m]) => off || (!native1M(name) && m.maxContext <= 200_000)).map(([name]) => name);
}
