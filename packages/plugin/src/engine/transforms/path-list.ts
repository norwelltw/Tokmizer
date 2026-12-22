import { registerTransform } from "./registry";
import { sharedExtension } from "./smart-find";

const UNSAFE_PATH = /^"|\s|\/$/;
const LOOKS_FOLDED = /\/(?: \(\*\.\S+\))?: /;

export function pathList(lines: string[]): string[] {
  if (lines.some((line) => LOOKS_FOLDED.test(line))) return lines;
  const out: string[] = [];
  let dir = "";
  let names: string[] = [];
  const flush = () => {
    const full = names.map((n) => dir + n);
    const ext = sharedExtension(names);
    const folded = `${dir || "./"}${ext ? ` (*${ext})` : ""}: ${names.map((n) => n.slice(0, n.length - ext.length)).join(" ")}`;
    out.push(...(names.length > 1 && folded.length < full.join("\n").length ? [folded] : full));
    names = [];
  };
  for (const line of lines) {
    if (UNSAFE_PATH.test(line) || !line) {
      flush();
      out.push(line);
      continue;
    }
    const at = line.lastIndexOf("/") + 1;
    if (line.slice(0, at) !== dir) flush();
    dir = line.slice(0, at);
    names.push(line.slice(at));
  }
  flush();
  return out;
}

registerTransform("path-list", pathList);
