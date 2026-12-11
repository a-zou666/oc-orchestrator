// No Node filesystem/path dependency: these checks also run in the CC GUI webview.
const invalidSegment = /[\x00-\x1f<>:"|?*]/;
const deviceSegment = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

function normalizeAbsolute(path) {
  if (typeof path !== "string" || !/^[a-z]:[\\/]/i.test(path)) {
    throw new Error("Workspace file paths must use a local absolute Windows drive path.");
  }
  const parts = [];
  for (const segment of path.slice(3).replaceAll("/", "\\").split("\\")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!parts.length) throw new Error("Path escapes its drive root.");
      parts.pop();
      continue;
    }
    if (invalidSegment.test(segment) || /[. ]$/.test(segment) || deviceSegment.test(segment)) {
      throw new Error("Unsafe Windows path segment: " + segment);
    }
    parts.push(segment);
  }
  return path[0].toUpperCase() + ":\\" + parts.join("\\");
}

export function normalizeWorkspace(workspacePath) {
  return normalizeAbsolute(workspacePath);
}

export function workspaceTarget(workspacePath, path = ".") {
  if (typeof path !== "string" || !path.trim()) throw new TypeError("A nonempty file path is required.");
  let absolute;
  if (/^[a-z]:[\\/]/i.test(path)) {
    absolute = normalizeAbsolute(path);
  } else {
    if (/^(?:[\\/]|[a-z]:)/i.test(path)) throw new Error("Root-relative, drive-relative, UNC and device paths are not allowed.");
    absolute = normalizeAbsolute(workspacePath + "\\" + path);
  }
  const root = workspacePath.toLowerCase();
  const prefix = root.endsWith("\\") ? root : root + "\\";
  if (absolute.toLowerCase() !== root && !absolute.toLowerCase().startsWith(prefix)) {
    throw new Error("Path escapes the active workspace.");
  }
  return absolute;
}
