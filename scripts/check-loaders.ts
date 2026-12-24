// Load the plugin in real, temporary host instances:
//   - OpenCode Desktop GUI host via `--plugin-dir <root> --plugin-index`
//   - OpenCode TUI CLI via a temporary config directory (interactive UI driven headlessly)
//
// These catch host-loader incompatibilities that mocked unit tests cannot.

import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempBase = process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, "Temp", "opencode")
  : os.tmpdir();

function makeTempDir(prefix: string): string {
  fs.mkdirSync(tempBase, { recursive: true });
  return fs.mkdtempSync(path.join(tempBase, `${prefix}-`));
}

function findExecutable(candidates: (string | undefined | null)[]): string | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
}

function findOnPath(names: string[]): string | null {
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .filter(Boolean)
      : [""];
  for (const dir of dirs) {
    for (const name of names) {
      for (const ext of exts) {
        const candidate = path.join(dir, name + ext);
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
        } catch {}
      }
    }
  }
  return null;
}

function findDesktopExecutable() {
  const explicit = process.env.OPENCODE_DESKTOP_EXE;
  if (explicit && fs.existsSync(explicit)) return explicit;
  const local = process.env.LOCALAPPDATA || "";
  const candidates = [
    local && path.join(local, "Programs", "OpenCode", "opencode-desktop.exe"),
    local && path.join(local, "Programs", "opencode-desktop", "opencode-desktop.exe"),
    "/Applications/OpenCode.app/Contents/MacOS/opencode-desktop",
    "/Applications/OpenCode.app/Contents/MacOS/OpenCode",
    "/usr/bin/opencode-desktop",
    "/usr/local/bin/opencode-desktop",
    "/opt/OpenCode/opencode-desktop",
  ];
  return findExecutable(candidates) || findOnPath(["opencode-desktop"]);
}

function findCliExecutable() {
  const explicit = process.env.OPENCODE_CLI_EXE;
  if (explicit && fs.existsSync(explicit)) return explicit;
  const appData = process.env.APPDATA || "";
  const candidates = [appData && path.join(appData, "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe")];
  if (appData) {
    const stable = path.join(appData, "rune-opencode.stable", "cli");
    try {
      for (const entry of fs.readdirSync(stable)) {
        candidates.push(path.join(stable, entry, "opencode-cli.exe"));
      }
    } catch {}
  }
  return findExecutable(candidates) || findOnPath(["opencode", "opencode2"]);
}

function checkDesktop() {
  const exe = findDesktopExecutable();
  if (!exe) {
    console.log("skip: Desktop host executable not found (set OPENCODE_DESKTOP_EXE)");
    return { skipped: true };
  }
  const runeRoot = makeTempDir("peak-usage-gui");
  try {
    const run = spawnSync(exe, ["--plugin-dir", root, "--plugin-index"], {
      env: { ...process.env, RUNE_DIRS_ROOT: runeRoot },
      encoding: "utf8",
      timeout: 12000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    const output = `${run.stdout || ""}\n${run.stderr || ""}`;
    const pluginLine = output.split(/\r?\n/).find((line) => line.includes("plugin: peak-usage "));
    const errors = output
      .split(/\r?\n/)
      .filter(
        (line) =>
          /plugin peak-usage:/.test(line) ||
          /plugin index: error: peak-usage/.test(line) ||
          (/plugin: peak-usage /.test(line) && /Failed\)/.test(line)),
      );
    if (!pluginLine || !/\bOn\)/.test(pluginLine) || errors.length > 0) {
      throw new Error(
        `Desktop plugin did not load cleanly\n${pluginLine || "(no peak-usage plugin line)"}\n${errors.join("\n")}`,
      );
    }
    if (!/command: peak-usage\.status /.test(output)) {
      throw new Error("Desktop plugin loaded but did not register peak-usage.status command");
    }
    console.log(`ok: Desktop temp instance loaded plugin (${pluginLine.trim()})`);
    return { skipped: false };
  } finally {
    try {
      fs.rmSync(runeRoot, { recursive: true, force: true });
    } catch {}
  }
}

function renderScreen(raw: string, rows = 40, cols = 120): string {
  const grid = Array.from({ length: rows }, () => Array(cols).fill(" "));
  let r = 0;
  let c = 0;
  let i = 0;
  const clampRow = () => Math.max(0, Math.min(rows - 1, r));
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "\x1b") {
      const next = raw[i + 1];
      if (next === "[") {
        let j = i + 2;
        while (j < raw.length && !/[A-Za-z@`~]/.test(raw[j])) j++;
        const params = raw.slice(i + 2, j);
        const cmd = raw[j];
        i = j + 1;
        const nums = params.split(";").map((n: string) => (n === "" ? 0 : Number(n)));
        if (cmd === "H" || cmd === "f") {
          r = Math.max(0, (nums[0] || 1) - 1);
          c = Math.max(0, (nums[1] || 1) - 1);
        } else if (cmd === "A") r = Math.max(0, r - (nums[0] || 1));
        else if (cmd === "B") r = Math.min(rows - 1, r + (nums[0] || 1));
        else if (cmd === "C") c = Math.min(cols - 1, c + (nums[0] || 1));
        else if (cmd === "D") c = Math.max(0, c - (nums[0] || 1));
        else if (cmd === "G") c = Math.max(0, (nums[0] || 1) - 1);
        else if (cmd === "J") {
          const mode = nums[0] || 0;
          if (mode === 2 || mode === 3) for (const row of grid) row.fill(" ");
        } else if (cmd === "K") {
          const mode = nums[0] || 0;
          if (mode === 0) for (let x = c; x < cols; x++) grid[clampRow()][x] = " ";
          else if (mode === 2) grid[clampRow()].fill(" ");
        }
        continue;
      }
      if (next === "]") {
        const bel = raw.indexOf("\x07", i);
        const st = raw.indexOf("\x1b\\", i);
        const end = bel >= 0 && (st < 0 || bel < st) ? bel + 1 : st >= 0 ? st + 2 : raw.length;
        i = end;
        continue;
      }
      if (next === "(" || next === ")") {
        i += 3;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === "\r") {
      c = 0;
      i++;
      continue;
    }
    if (ch === "\n") {
      r = Math.min(rows - 1, r + 1);
      i++;
      continue;
    }
    if (ch === "\b") {
      c = Math.max(0, c - 1);
      i++;
      continue;
    }
    if (ch === "\t") {
      c = Math.min(cols - 1, Math.floor((c + 8) / 8) * 8);
      i++;
      continue;
    }
    if (r >= 0 && r < rows && c >= 0 && c < cols) grid[r][c] = ch;
    c++;
    if (c >= cols) {
      c = 0;
      r = Math.min(rows - 1, r + 1);
    }
    i++;
  }
  return grid.map((row) => row.join("").replace(/\s+$/, "")).join("\n");
}

function checkTui() {
  const exe = findCliExecutable();
  if (!exe) {
    console.log("skip: OpenCode CLI executable not found (set OPENCODE_CLI_EXE)");
    return Promise.resolve({ skipped: true });
  }
  const cfgDir = makeTempDir("peak-usage-tui-config");
  const cwd = makeTempDir("peak-usage-tui-cwd");
  const dataDir = makeTempDir("peak-usage-tui-data");
  const cacheDir = makeTempDir("peak-usage-tui-cache");
  const stateDir = makeTempDir("peak-usage-tui-state");
  const markerPath = path.join(cwd, "peak-usage-tui-loaded");
  const configPath = path.join(cfgDir, "opencode.jsonc");
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        plugins: [root],
      },
      null,
      2,
    ),
  );

  return new Promise<{ skipped: boolean; screen?: string }>((resolve, reject) => {
    let output = "";
    let settled = false;
    let sawMarker = false;
    let child: ChildProcess | undefined;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimeout);
      clearInterval(poller);
      if (child && !child.killed) {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
      let screen = "";
      try {
        screen = renderScreen(output);
      } catch {}
      cleanup();
      if (error) reject(error);
      else resolve({ skipped: false, screen });
    };
    const cleanup = () => {
      for (const dir of [cfgDir, cwd, dataDir, cacheDir, stateDir]) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {}
      }
    };
    try {
      child = spawn(exe, ["--standalone"], {
        cwd,
        env: {
          ...process.env,
          OPENCODE_CONFIG_DIR: cfgDir,
          XDG_DATA_HOME: dataDir,
          XDG_CACHE_HOME: cacheDir,
          XDG_STATE_HOME: stateDir,
          PEAK_USAGE_TUI_LOAD_MARKER: markerPath,
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      cleanup();
      reject(err);
      return;
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.on("error", (err: Error) => finish(err));
    const checkNow = () => {
      const screen = renderScreen(output);
      if (screen.includes("Plugin failed")) {
        const lines = screen
          .split("\n")
          .filter((line) => /Plugin failed|peak-usage/i.test(line))
          .join(" | ");
        finish(new Error(`TUI temp instance reported a plugin failure: ${lines}`));
        return;
      }
      try {
        if (fs.readFileSync(markerPath, "utf8").includes("peak-usage.tui")) {
          sawMarker = true;
          setTimeout(() => finish(), 350);
        }
      } catch {}
    };
    const poller = setInterval(checkNow, 200);
    const hardTimeout = setTimeout(() => {
      if (sawMarker) return finish();
      const screen = renderScreen(output);
      const tail = screen.split("\n").filter((line) => line.trim()).slice(-8).join(" | ");
      finish(new Error(`TUI temp instance did not execute plugin setup within 10s: ${tail}`));
    }, 10000);
  }).then((result) => {
    if (result && !result.skipped) {
      if (result.screen && result.screen.includes("Plugin failed")) {
        throw new Error("TUI temp instance reported a plugin failure");
      }
      console.log("ok: TUI temp instance loaded plugin");
      return { skipped: false };
    }
    return result;
  });
}

async function main() {
  let failed = false;
  try {
    checkDesktop();
  } catch (err) {
    failed = true;
    console.error(`FAIL: Desktop loader check: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    await checkTui();
  } catch (err) {
    failed = true;
    console.error(`FAIL: TUI loader check: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (failed) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
