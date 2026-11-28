/**
 * Fails if package.json has a dependency that is not on the allowlist.
 * Adding a package means: add it here with a one-line reason and get it approved in the PR.
 */
const ALLOWED: Record<string, { kind: "runtime" | "dev"; why: string }> = {
  zod: { kind: "runtime", why: "handoff packet and import schemas" },
  "@anthropic-ai/claude-agent-sdk": {
    kind: "runtime",
    why: "drives the person's own claude executable with canUseTool approvals",
  },
  typescript: { kind: "dev", why: "tsc --noEmit type checking" },
  "@biomejs/biome": { kind: "dev", why: "lint and format" },
  "@types/bun": { kind: "dev", why: "types for Bun built-ins" },
};

const pkg = await Bun.file(new URL("../package.json", import.meta.url)).json();
const problems: string[] = [];

for (const [section, kind] of [
  ["dependencies", "runtime"],
  ["devDependencies", "dev"],
] as const) {
  for (const [name, version] of Object.entries<string>(pkg[section] ?? {})) {
    const entry = ALLOWED[name];
    if (!entry) problems.push(`${name} is not on the allowlist (scripts/check-deps.ts)`);
    else if (entry.kind !== kind)
      problems.push(
        `${name} should be in ${entry.kind === "runtime" ? "dependencies" : "devDependencies"}`,
      );
    if (/^[\^~]|^(latest|\*)$/.test(version))
      problems.push(`${name}@${version} must be pinned to an exact version`);
  }
}
for (const section of ["optionalDependencies", "peerDependencies"]) {
  if (pkg[section] && Object.keys(pkg[section]).length) problems.push(`${section} is not allowed`);
}

if (problems.length) {
  console.error(`Dependency check failed:\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log("Dependency check passed.");
