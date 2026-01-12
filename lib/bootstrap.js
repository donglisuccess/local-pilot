import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const APP_NAME = "localpilot";
const HOST = "127.0.0.1";
const PORT = 8000;

function getDataDir(appName) {
  const home = os.homedir();
  if (process.platform === "win32") {
    const appdata = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    return path.join(appdata, appName);
  }
  return path.join(home, `.${appName}`);
}

function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

function copyDirRecursive(src, dst) {
  ensureDir(dst);
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const e of entries) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

function rmDirRecursive(p) {
  fs.rmSync(p, { recursive: true, force: true });
}

function moveDirBestEffort(src, dst) {
  if (exists(dst)) rmDirRecursive(dst);

  try {
    fs.renameSync(src, dst);
    return { mode: "rename" };
  } catch {
    copyDirRecursive(src, dst);
    try {
      rmDirRecursive(src);
      return { mode: "copy+delete" };
    } catch {
      return { mode: "copy-only" };
    }
  }
}

function getUvicornPath(venvDir) {
  // windows: .venv/Scripts/uvicorn.exe
  // unix:    .venv/bin/uvicorn
  return process.platform === "win32"
    ? path.join(venvDir, "Scripts", "uvicorn.exe")
    : path.join(venvDir, "bin", "uvicorn");
}

function runCmd(cmd, args, { cwd, env, silent } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, {
      cwd,
      env: env || process.env,
      stdio: silent ? ["ignore", "ignore", "ignore"] : ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let out = "";
    let err = "";
    if (!silent) {
      p.stdout?.on("data", (b) => (out += b.toString()));
      p.stderr?.on("data", (b) => (err += b.toString()));
    }

    p.on("error", reject);
    p.on("close", (code) => {
      if (code === 0) resolve({ out, err });
      else reject(new Error(`${cmd} ${args.join(" ")} failed: code=${code}\n${err || out}`));
    });
  });
}

async function assertUvAvailable(cwd) {
  await runCmd("uv", ["--version"], { cwd, silent: true });
}

async function ensureVenv(dstDir) {
  const venvDir = path.join(dstDir, ".venv");
  if (exists(venvDir)) return venvDir;

  console.log(`[${APP_NAME}] creating venv with uv...`);
  await runCmd("uv", ["venv", ".venv"], { cwd: dstDir });
  return venvDir;
}

async function installDeps(dstDir) {
  // 优先 uv sync（需要 pyproject.toml）
  const hasPyProject = exists(path.join(dstDir, "pyproject.toml"));
  const hasReq = exists(path.join(dstDir, "requirements.txt"));

  console.log(`[${APP_NAME}] installing deps...`);

  if (hasPyProject) {
    // uv sync 会把依赖装到该目录下的 .venv（若存在）
    await runCmd("uv", ["sync"], { cwd: dstDir });
    return;
  }

  if (hasReq) {
    await runCmd("uv", ["pip", "install", "-r", "requirements.txt"], { cwd: dstDir });
    return;
  }

  console.log(`[${APP_NAME}] WARNING: no pyproject.toml or requirements.txt found, skip deps install.`);
}

async function isServerUp(url) {
  try {
    const res = await fetch(url, { method: "GET" });
    return res.ok;
  } catch {
    return false;
  }
}

async function startServer(dstDir, venvDir) {
  const healthUrl = `http://${HOST}:${PORT}/healthz`;
  if (await isServerUp(healthUrl)) {
    console.log(`[${APP_NAME}] server already running: ${healthUrl}`);
    return;
  }

  const uvicorn = getUvicornPath(venvDir);
  if (!exists(uvicorn)) {
    throw new Error(`uvicorn not found in venv: ${uvicorn}`);
  }

  const pidPath = path.join(dstDir, "server.pid");
  console.log(`[${APP_NAME}] starting uvicorn...`);

  // 用 detached 启动，避免 postinstall 卡住
  const p = spawn(
    uvicorn,
    ["app:app", "--host", HOST, "--port", String(PORT)],
    {
      cwd: dstDir,
      env: {
        ...process.env,
        // 可选：限制工具读写目录
        SAFE_BASE_DIR: process.env.SAFE_BASE_DIR || dstDir,
      },
      stdio: "ignore",
      detached: true,
      windowsHide: true,
    }
  );

  // 让子进程脱离当前进程
  p.unref();
  fs.writeFileSync(pidPath, String(p.pid), "utf-8");

  // 等待健康检查就绪（最多 8 秒）
  const start = Date.now();
  while (Date.now() - start < 8000) {
    if (await isServerUp(healthUrl)) {
      console.log(`[${APP_NAME}] server is up: ${healthUrl}`);
      return;
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  console.log(`[${APP_NAME}] WARNING: server may not be ready yet. Try open: ${healthUrl}`);
}

async function main() {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const pkgRoot = path.resolve(__dirname, "..");

  const srcAgentDir = path.join(pkgRoot, "assets", "agent");

  // 你要求“拷贝到 AppData\localpilot 目录下”，这里 dstAgentDir 就是那个位置
  const dataDir = getDataDir(APP_NAME);
  const dstAgentDir = path.join(dataDir, "agent");

  console.log(`[${APP_NAME}] postinstall bootstrap start`);
  console.log(`[${APP_NAME}] pkgRoot: ${pkgRoot}`);
  console.log(`[${APP_NAME}] srcAgentDir: ${srcAgentDir}`);
  console.log(`[${APP_NAME}] dstAgentDir: ${dstAgentDir}`);

  if (!exists(srcAgentDir)) {
    console.log(`[${APP_NAME}] assets/agent not found, skip.`);
    return;
  }

  ensureDir(dataDir);

  const result = moveDirBestEffort(srcAgentDir, dstAgentDir);
  console.log(`[${APP_NAME}] agent synced -> ${dstAgentDir} (mode=${result.mode})`);

  // === 下面按你的要求：在 dstAgentDir 下执行 uv venv / uv sync / 启动服务 ===

  await assertUvAvailable(dstAgentDir);

  const venvDir = await ensureVenv(dstAgentDir);

  // 不需要 activate，直接装依赖即可
  await installDeps(dstAgentDir);

  // 启动服务（按你要求）
  await startServer(dstAgentDir, venvDir);

  console.log(`[${APP_NAME}] postinstall bootstrap done`);
}

main().catch((e) => {
  // 不要让安装失败
  console.log(`[${APP_NAME}] bootstrap failed, will retry on run.`);
  console.log(String(e?.message || e));
  process.exit(0);
});
