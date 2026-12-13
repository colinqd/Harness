/**
 * Minimal glob matcher shared by `.harness/rules` frontmatter and skill `when`
 * triggers: `*` stays inside one path segment, `**` crosses segments.
 */
export function matchesGlob(pattern: string, path: string): boolean {
  const normalizedPattern = pattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  const normalizedPath = path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  let source = "";
  for (let index = 0; index < normalizedPattern.length; index += 1) {
    const char = normalizedPattern[index]!;
    const next = normalizedPattern[index + 1];
    if (char === "*" && next === "*") {
      source += ".*";
      index += 1;
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`).test(normalizedPath);
}
