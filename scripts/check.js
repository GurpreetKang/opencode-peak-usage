const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const tomlPath = path.join(root, "gui", "plugin.toml");
const toml = fs.readFileSync(tomlPath, "utf8");

function value(key) {
  const match = new RegExp(`^${key}\\s*=\\s*"([^"]+)"`, "m").exec(toml);
  return match ? match[1] : "";
}

const id = value("id");
const version = value("version");
const contract = value("contract");
const entry = value("entry");

if (id !== "peak-usage") throw new Error(`unexpected plugin id: ${id || "(missing)"}`);
if (version !== pkg.version) throw new Error(`version mismatch: package.json ${pkg.version} != plugin.toml ${version}`);
if (contract !== "1.22") throw new Error(`unexpected GUI contract: ${contract || "(missing)"}`);
if (!entry || !fs.existsSync(path.join(root, "gui", entry))) throw new Error(`missing entry module: ${entry || "(empty)"}`);

if (!(pkg.exports && pkg.exports["./gui-experimental"] === "./gui/plugin.toml")) {
  throw new Error("package.json exports['./gui-experimental'] must point to ./gui/plugin.toml");
}
if (!Array.isArray(pkg.files) || !pkg.files.includes("gui")) {
  throw new Error("package.json files must include gui");
}
if (!/capabilities\s*=\s*\[[^\]]*"network"[^\]]*\]/.test(toml)) {
  throw new Error("plugin.toml must declare the network capability");
}
for (const store of ["catalog", "openrouterEndpoints"]) {
  if (!new RegExp(`name\\s*=\\s*"${store}"`).test(toml)) {
    throw new Error(`plugin.toml must declare the ${store} store`);
  }
}

for (const name of fs.readdirSync(path.join(root, "gui"))) {
  if (!name.endsWith(".js")) continue;
  execFileSync(process.execPath, ["--check", path.join(root, "gui", name)], { stdio: "inherit" });
}

for (const iconName of ["clock.svg"]) {
  const icon = fs.readFileSync(path.join(root, "gui", "icons", iconName), "utf8");
  if (!icon.includes("<svg") || !icon.includes("currentColor")) {
    throw new Error(`gui/icons/${iconName} must be a currentColor SVG`);
  }
}

for (const required of ["README.md", "AGENTS.md", "LICENSE"]) {
  if (!fs.existsSync(path.join(root, required))) throw new Error(`missing ${required}`);
}

console.log(`ok: ${pkg.name}@${pkg.version} id=${id} contract=${contract} entry=${entry}`);
