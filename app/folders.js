// Safe folder opening for Rocky/bar (fork). Only folders under the
// user's Desktop/Downloads/Documents/Pictures/Videos/home may open.
// No absolute paths, no "..", no drive letters. Sensitive-looking names
// are flagged so Rocky can ask Harshith first.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT_NAMES = [
  "desktop",
  "downloads",
  "documents",
  "pictures",
  "videos",
  "home",
];
const SENSITIVE =
  /(^|\/)(\.ssh|\.aws|\.gnupg|appdata|credentials?|secrets?|passwords?)(\/|$)/i;

function defaultRoots() {
  const home = os.homedir();
  const roots = { home };
  for (const name of ROOT_NAMES.slice(0, 5))
    roots[name] = path.join(home, name[0].toUpperCase() + name.slice(1));
  return roots;
}

// "open the harshith iphone folder on the desktop" -> "desktop/harshith iphone"
// "open downloads" -> "downloads"; "open my pictures folder" -> "pictures"
// Returns null when it is not a folder command (apps stay with `open`).
function parseOpenFolder(input) {
  const text = String(input || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.!?]+$/, "");
  const m = /^open (?:up )?(?:the |my )?(.+)$/.exec(text);
  if (!m) return null;
  let rest = m[1];
  let onDesktop = false;
  if (/ on (?:the )?desktop$/.test(rest)) {
    onDesktop = true;
    rest = rest.replace(/ on (?:the )?desktop$/, "");
  }
  const hadFolder = / folder$/.test(rest);
  rest = rest.replace(/ folder$/, "").trim();
  if (!rest) return null;
  if (ROOT_NAMES.includes(rest)) return rest;
  if (onDesktop) return "desktop/" + rest;
  if (hadFolder || rest.includes("/")) return rest;
  return null;
}

function cleanParts(text) {
  const value = String(text || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  if (!value || value.length > 300) throw Error("Bad folder");
  if (/^[a-z]:/i.test(value) || value.startsWith("/") || value.startsWith("~"))
    throw Error(
      "Folder must be inside Desktop/Downloads/Documents/Pictures/home",
    );
  const parts = value
    .split("/")
    .map((p) => p.trim())
    .filter(Boolean);
  if (
    !parts.length ||
    parts.some((p) => p === "." || p === ".." || p.includes("\0"))
  )
    throw Error("Bad folder");
  return parts;
}

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveFolder(text, roots = defaultRoots()) {
  const parts = cleanParts(text);
  const first = parts[0].toLowerCase();
  const candidates = [];
  if (ROOT_NAMES.includes(first) && roots[first])
    candidates.push(path.join(roots[first], ...parts.slice(1)));
  else
    for (const name of [
      "desktop",
      "downloads",
      "documents",
      "pictures",
      "home",
    ])
      if (roots[name]) candidates.push(path.join(roots[name], ...parts));
  for (const candidate of candidates) {
    const root = Object.values(roots).find((r) => inside(r, candidate));
    if (!root) continue;
    let real;
    try {
      real = fs.realpathSync(candidate);
      if (!fs.statSync(real).isDirectory()) continue;
    } catch {
      continue;
    }
    // Symlink/junction must not escape the allowed roots.
    const realRoots = Object.values(roots).map((r) => {
      try {
        return fs.realpathSync(r);
      } catch {
        return r;
      }
    });
    if (!realRoots.some((r) => inside(r, real))) continue;
    return { path: real, sensitive: SENSITIVE.test(parts.join("/")) };
  }
  throw Error("Folder not found in Desktop/Downloads/Documents/Pictures/home");
}

module.exports = { ROOT_NAMES, parseOpenFolder, resolveFolder, defaultRoots };
