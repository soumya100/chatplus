const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// lucide-react 1.83.0 drops the lab icons bowl-chopsticks, burger,
// card-credit, football and pac-man-ghost. The app imports 75 named icons from
// lucide-react, so the upgrade must ship the new icon set and no component may
// keep importing a removed icon.
const root = path.resolve(__dirname, "..");

function walk(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const target = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(target) : [target];
  });
}

function importedLucideIcons() {
  const icons = new Set();
  for (const file of walk(path.join(root, "src")).filter(file => /\.(tsx|ts)$/.test(file))) {
    const source = fs.readFileSync(file, "utf8");
    const importPattern = /import\s*\{([^}]*)\}\s*from\s*["']lucide-react["']/g;
    let match;
    while ((match = importPattern.exec(source))) {
      for (const specifier of match[1].split(",")) {
        const imported = specifier.trim().split(/\s+as\s+/)[0];
        if (imported) icons.add(imported);
      }
    }
  }
  return icons;
}

test("lucide-react resolves to 1.83.0 and no removed lab icons are imported", () => {
  const packageJson = require(path.join(root, "package.json"));
  const lockfile = fs.readFileSync(path.join(root, "yarn.lock"), "utf8");

  assert.equal(packageJson.dependencies["lucide-react"], "^1.83.0");

  assert.match(
    lockfile,
    /^lucide-react@\^1\.83\.0:\n  version "1\.83\.0"/m
  );
  assert.match(lockfile, /lucide-react-1\.83\.0\.tgz/);
  assert.equal(lockfile.includes("lucide-react-0.316.0.tgz"), false);

  const removedIcons = [
    "BowlChopsticks",
    "Burger",
    "CardCredit",
    "Football",
    "PacManGhost",
  ];
  const icons = importedLucideIcons();
  assert.ok(icons.size > 0, "the app must still import named lucide icons");
  assert.deepEqual(
    removedIcons.filter(icon => icons.has(icon)),
    [],
    "components must not import lab icons removed in lucide-react 1.83.0"
  );
});