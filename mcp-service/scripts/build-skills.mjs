import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import { memorySkillFiles, SkillsExtension } from "@modelcontextprotocol/server/ext/skills";

const plugin = fileURLToPath(new URL("../../plugins/operator-powers/", import.meta.url));
const skillsDir = join(plugin, "skills");
const files = Object.create(null);

// The installed plugin has its own catalogue and docs. Connector skills get
// the same files inside their skill roots, where MCP can serve and verify them.
const sharedReferences = {
  "start-here": {
    "powers.json": "catalog/powers.json",
    "routing-contracts.md": "docs/ROUTING-CONTRACTS.md",
  },
  "find-a-power": {
    "powers.json": "catalog/powers.json",
    "routing-contracts.md": "docs/ROUTING-CONTRACTS.md",
  },
  "request-a-power": { "powers.json": "catalog/powers.json" },
  "whats-new": { "release.json": "catalog/release.json" },
};

function addFile(relativePath, sourcePath) {
  if (!lstatSync(sourcePath).isFile()) throw new Error(`Expected a regular file: ${sourcePath}`);
  if (Object.hasOwn(files, relativePath)) throw new Error(`Duplicate skill file: ${relativePath}`);
  const bytes = readFileSync(sourcePath);
  const text = bytes.toString("utf8");
  files[relativePath] = Buffer.from(text).equals(bytes) ? text : { base64: bytes.toString("base64") };
}

function addRuntimeFiles(relativeDir) {
  const sourceDir = join(skillsDir, relativeDir);
  for (const name of readdirSync(sourceDir).filter((entry) => !entry.startsWith(".")).sort()) {
    const relativePath = `${relativeDir}/${name}`;
    const sourcePath = join(skillsDir, relativePath);
    if (lstatSync(sourcePath).isDirectory()) addRuntimeFiles(relativePath);
    else addFile(relativePath, sourcePath);
  }
}

const catalogue = JSON.parse(readFileSync(join(plugin, "catalog/powers.json"), "utf8"));
const skillNames = catalogue.powers.map(({ id }) => id).sort();
const directories = readdirSync(skillsDir).sort();
if (JSON.stringify(skillNames) !== JSON.stringify(directories.filter((name) => !name.startsWith(".")))) {
  throw new Error("Skill folders and catalogue IDs differ");
}

for (const name of skillNames) {
  if (!lstatSync(join(skillsDir, name)).isDirectory()) throw new Error(`Invalid skill directory: ${name}`);
  addFile(`${name}/SKILL.md`, join(skillsDir, name, "SKILL.md"));
  for (const entry of readdirSync(join(skillsDir, name)).sort()) {
    // agents/ contains installed-client metadata and evals/ contains test fixtures.
    if (entry === "SKILL.md" || entry === "agents" || entry === "evals" || entry.startsWith(".")) continue;
    const path = `${name}/${entry}`;
    if (lstatSync(join(skillsDir, path)).isDirectory()) addRuntimeFiles(path);
    else addFile(path, join(skillsDir, path));
  }
  for (const [filename, source] of Object.entries(sharedReferences[name] ?? {})) {
    addFile(`${name}/references/${filename}`, join(plugin, source));
  }
}

const decoded = Object.fromEntries(Object.entries(files).map(([path, content]) => [
  path, typeof content === "string" ? content : Buffer.from(content.base64, "base64"),
]));
const warnings = [];
const skills = await SkillsExtension.load(memorySkillFiles(decoded), {
  strict: true,
  onWarning: (warning) => warnings.push(warning),
});
if (warnings.length) throw new Error(`Skill bundle validation warnings: ${JSON.stringify(warnings)}`);
if (skills.entries.length !== skillNames.length) throw new Error("The MCP bundle lost skills during validation");
if (skills.entries.length > 100) throw new Error("Claude shows at most 100 skills per MCP server");

for (const skill of skills.entries) {
  const name = skill.frontmatter.name;
  const skillFiles = Object.entries(files).filter(([path]) => path.startsWith(`${name}/`));
  // Apply Claude's scanned-content limits to the complete text payload.
  const textSizes = skillFiles.flatMap(([path, file]) => {
    if (typeof file !== "string") return [];
    const size = Buffer.byteLength(file);
    if (size > 100_000) throw new Error(`Skill file exceeds 100 KB: ${path}`);
    return [size];
  });
  if (textSizes.reduce((total, bytes) => total + bytes, 0) > 400_000) {
    throw new Error(`Skill text exceeds 400 KB: ${name}`);
  }
}

writeFileSync(new URL("../src/skill-files.generated.json", import.meta.url), JSON.stringify(files) + "\n");
console.log(`Built and validated ${skills.entries.length} MCP skills with ${Object.keys(files).length} files`);
