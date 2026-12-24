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
if (!(pkg.exports && pkg.exports["."] === "./server.mjs") || !fs.existsSync(path.join(root, "server.mjs"))) {
  throw new Error("package.json exports['.'] must point to ./server.mjs");
}
if (!(pkg.exports && pkg.exports["./tui"] === "./tui/index.tsx") || !fs.existsSync(path.join(root, "tui", "index.tsx"))) {
  throw new Error("package.json exports['./tui'] must point to ./tui/index.tsx");
}
const tuiSource = fs.readFileSync(path.join(root, "tui", "index.tsx"), "utf8");
if (!/from\s*["']\.\.\/gui\/shared\/engine\.js["']/.test(tuiSource) || !/from\s*["']\.\.\/gui\/shared\/present\.js["']/.test(tuiSource)) {
  throw new Error("tui/index.tsx must import shared ESM modules ../gui/shared/engine.js and ../gui/shared/present.js");
}
const sharedPkg = JSON.parse(fs.readFileSync(path.join(root, "gui", "shared", "package.json"), "utf8"));
if (sharedPkg.type !== "module") {
  throw new Error("gui/shared/package.json must declare type=module so shared .js modules are ESM");
}
for (const shared of ["engine.js", "present.js", "catalog.js", "schedule.js"]) {
  const source = fs.readFileSync(path.join(root, "gui", "shared", shared), "utf8");
  if (/module\.exports|require\(/.test(source)) {
    throw new Error(`gui/shared/${shared} must be ESM (no module.exports/require)`);
  }
}
if (!Array.isArray(pkg.files) || !pkg.files.includes("gui") || !pkg.files.includes("tui") || !pkg.files.includes("server.mjs")) {
  throw new Error("package.json files must include gui, tui, and server.mjs");
}
if (!/capabilities\s*=\s*\[[^\]]*"network"[^\]]*\]/.test(toml)) {
  throw new Error("plugin.toml must declare the network capability");
}
for (const store of ["catalog", "openrouterEndpoints"]) {
  if (!new RegExp(`name\\s*=\\s*"${store}"`).test(toml)) {
    throw new Error(`plugin.toml must declare the ${store} store`);
  }
}

function walkJs(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJs(full);
    else if (entry.name.endsWith(".js") || entry.name.endsWith(".mjs")) {
      execFileSync(process.execPath, ["--check", full], { stdio: "inherit" });
    }
  }
}
walkJs(path.join(root, "gui"));
execFileSync(process.execPath, ["--check", path.join(root, "server.mjs")], { stdio: "inherit" });

for (const iconName of ["clock.svg"]) {
  const icon = fs.readFileSync(path.join(root, "gui", "icons", iconName), "utf8");
  if (!icon.includes("<svg") || !icon.includes("currentColor")) {
    throw new Error(`gui/icons/${iconName} must be a currentColor SVG`);
  }
}

for (const required of ["README.md", "AGENTS.md", "LICENSE"]) {
  if (!fs.existsSync(path.join(root, required))) throw new Error(`missing ${required}`);
}

console.log(
  `ok: ${pkg.name}@${pkg.version} id=${id} contract=${contract} gui=${entry} tui=${pkg.exports["./tui"]}`,
);
