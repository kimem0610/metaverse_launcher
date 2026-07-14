// updater.js — KAIST MetaLauncher 자동 업데이트 전용 서비스 (ESM, Node 20+)
// 기존 launcher.js 와 별개로 동작하며, 게임 폴더 업데이트만 담당합니다.

import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { spawn } from "child_process";
import unzipper from "unzipper";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);

// ── 환경변수 ──────────────────────────────────
const PORT       = Number(process.env.UPDATER_PORT || 444);
const BIND_ADDR  = process.env.BIND_ADDR || "0.0.0.0";
const GAME_DIR   = path.resolve(__dirname, process.env.FOLDER_DIR);
const GAME_EXE   = path.basename(process.env.GAME_PATH || "Arcade_SIM.exe");
const VER_FILE   = path.join(GAME_DIR, "version.txt");
const GITHUB_URL = process.env.GITHUB_VERSION_URL;
// 업데이트 상태 팝업 창 자동 표시 여부 — 기본 false (.env 에서 SHOW_UPDATE_POPUP=true 로 활성화)
const SHOW_UPDATE_POPUP = /^(true|1|yes)$/i.test(process.env.SHOW_UPDATE_POPUP || "");

// ── 상태 ──────────────────────────────────────
let updating = false;

const status = {
  stage: "idle",        // idle | checking | downloading | extracting | done | failed
  fromVersion: "",
  toVersion: "",
  progress: 0,
  message: "",
  lastChecked: null,
};

// ── SSE ───────────────────────────────────────
const sseClients = new Set();

function broadcast() {
  const data = JSON.stringify(status);
  for (const c of sseClients) c.write(`data: ${data}\n\n`);
}

function setState(patch) {
  Object.assign(status, patch);
  broadcast();
  console.log(`[UPDATER] ${status.stage}:`, status.message || "");
  if (patch.stage === "checking" || patch.stage === "downloading") openStatusWindow();
  if (patch.stage === "idle" || patch.stage === "done" || patch.stage === "failed") resetWindowFlag();
}

// ── WPF 상태 창 ───────────────────────────────
// 서비스 프로세스에서는 UI 창을 직접 띄울 수 없으므로
// Task Scheduler의 MetaUpdaterMonitor 작업을 트리거해서
// 로그인된 사용자 세션에서 창을 띄움
// SHOW_UPDATE_POPUP=true 일 때만 자동 표시 (기본: 표시 안 함)
// 수동 확인: schtasks /Run /TN MetaUpdaterMonitor
let windowOpened = false;
function openStatusWindow() {
  if (windowOpened) return;
  windowOpened = true;
  if (!SHOW_UPDATE_POPUP) {
    console.log("[UPDATER] 상태 창 표시 건너뜀 (SHOW_UPDATE_POPUP=false)");
    return;
  }
  const child = spawn("schtasks.exe",
    ["/Run", "/TN", "MetaUpdaterMonitor"],
    { windowsHide: true, stdio: "ignore", shell: false });
  child.on("exit", (code) => {
    console.log("[UPDATER] MetaUpdaterMonitor 태스크 트리거:", code === 0 ? "성공" : "실패(코드 " + code + ")");
  });
}

// stage가 idle/done/failed 되면 다음 업데이트 때 다시 창 열 수 있도록 초기화
function resetWindowFlag() {
  windowOpened = false;
}

// ── 버전 관리 ─────────────────────────────────
function getLocalVersion() {
  if (!fs.existsSync(VER_FILE)) return "0.0.0";
  return fs.readFileSync(VER_FILE, "utf8").trim();
}

async function fetchRemoteVersion() {
  const res = await fetch(GITHUB_URL);
  if (!res.ok) throw new Error(`version.json fetch 실패: ${res.status}`);
  return await res.json(); // { version, url, releaseNote, updatedAt }
}

// ── 게임 프로세스 종료 ────────────────────────
async function killGameProcess() {
  return new Promise((resolve) => {
    const p = spawn("taskkill", ["/IM", GAME_EXE, "/F"],
      { windowsHide: true, stdio: "ignore", shell: false });
    p.on("exit", (code) => {
      console.log(code === 0 ? `[UPDATER] 게임 종료: ${GAME_EXE}` : "[UPDATER] 게임 프로세스 없음");
      resolve();
    });
  });
}

// ── 폴더 재귀 복사 (renameSync/EBUSY 방지) ───
function copyDirSync(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src,  entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(s, d);
    } else {
      try { fs.copyFileSync(s, d); }
      catch (e) { console.warn("[UPDATER] 파일 복사 스킵:", s, e.message); }
    }
  }
}

// ── ZIP 다운로드 ──────────────────────────────

// Google Drive 바이러스 경고 페이지 우회 → 실제 다운로드 URL 반환
async function resolveGoogleDriveUrl(url) {
  if (!url.includes("drive.google.com") && !url.includes("drive.usercontent.google.com")) return url;

  console.log("[UPDATER] Google Drive URL 확인 중...");
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, redirect: "follow" });
  const ct  = res.headers.get("content-type") || "";

  // HTML 아니면 바로 사용
  if (!ct.includes("text/html")) return url;

  // HTML = 바이러스 경고 페이지 → uuid 토큰 추출
  const html     = await res.text();
  const idMatch  = url.match(/[?&]id=([^&]+)/);
  const uuidMatch = html.match(/uuid=([^"&\s]+)/);

  if (idMatch) {
    const id = idMatch[1];
    const base = `https://drive.usercontent.google.com/download?id=${id}&export=download&authuser=0&confirm=t`;
    const resolved = uuidMatch ? base + `&uuid=${uuidMatch[1]}` : base;
    console.log("[UPDATER] resolved URL:", resolved);
    return resolved;
  }
  return url;
}

async function downloadZip(url, destPath) {
  console.log("[UPDATER] 다운로드:", url);
  const resolvedUrl = await resolveGoogleDriveUrl(url);
  const res = await fetch(resolvedUrl, { headers: { "User-Agent": "Mozilla/5.0" }, redirect: "follow" });
  if (!res.ok) throw new Error(`zip 다운로드 실패: ${res.status}`);

  // HTML이 오면 경고 페이지 — 다운로드 실패
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("text/html")) {
    throw new Error("Google Drive HTML 페이지 반환 — 파일 공유 설정 확인 필요 (링크 있는 모든 사용자)");
  }

  const total  = Number(res.headers.get("content-length") || 0);
  let received = 0;
  const stream = fs.createWriteStream(destPath);
  const reader = res.body.getReader();

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    stream.write(Buffer.from(value));
    received += value.length;
    const pct = total ? Math.floor(received / total * 100) : 0;
    setState({ stage: "downloading", progress: pct, message: `다운로드 중... ${pct}%` });
  }
  await new Promise((resolve, reject) => {
    stream.end(); stream.on("finish", resolve); stream.on("error", reject);
  });
  console.log("[UPDATER] 다운로드 완료");
}

// ── ZIP 압축 해제 ─────────────────────────────
async function extractZip(zipPath, destDir) {
  // 임시 폴더에 먼저 해제
  const tmpDir = destDir + "_extract_tmp";
  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  await fs.createReadStream(zipPath)
    .pipe(unzipper.Extract({ path: tmpDir }))
    .promise();

  // zip 안에 폴더가 1개만 있고 그게 루트면 한 단계 올림
  const entries = fs.readdirSync(tmpDir);
  let srcDir = tmpDir;
  if (entries.length === 1) {
    const single = path.join(tmpDir, entries[0]);
    if (fs.statSync(single).isDirectory()) {
      srcDir = single;
      console.log("[UPDATER] zip 내부 폴더 감지, 한 단계 올림:", entries[0]);
    }
  }

  // srcDir 내용을 destDir 로 복사 (renameSync → EPERM 방지)
  fs.mkdirSync(destDir, { recursive: true });
  copyDirSync(srcDir, destDir);

  // 임시 폴더 삭제
  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log("[UPDATER] 압축 해제 완료:", destDir);
}

// ── 메인 업데이트 로직 ────────────────────────
async function runUpdate() {
  if (updating) {
    console.warn("[UPDATER] 이미 업데이트 진행 중");
    return false;
  }

  setState({ stage: "checking", progress: 0, message: "버전 확인 중..." });

  try {
    const remote = await fetchRemoteVersion();
    const local  = getLocalVersion();
    status.lastChecked = new Date().toISOString();
    console.log(`[UPDATER] 로컬: ${local} / 원격: ${remote.version}`);

    if (local === remote.version) {
      setState({ stage: "idle", message: "최신 버전입니다.", progress: 0 });
      return false;
    }

    // ── 업데이트 시작 ──
    updating = true;
    setState({
      stage: "downloading",
      fromVersion: local,
      toVersion: remote.version,
      progress: 0,
      message: `업데이트 중: ${local} → ${remote.version}`,
    });

    const zipPath = path.join(__dirname, "updater_temp.zip");
    let backupDir = null;

    try {
      // 1. 다운로드
      await downloadZip(remote.url, zipPath);

      // 2. 런처 서비스에 업데이트 시작 알림 (있으면)
      try {
        await fetch("http://127.0.0.1:443/updater-lock", { method: "POST" }).catch(() => {});
      } catch {}

      // 3. 게임 프로세스 종료 후 대기
      setState({ stage: "extracting", progress: 0, message: "게임 종료 중..." });
      await killGameProcess();
      await new Promise((r) => setTimeout(r, 2000));

      // 4. 기존 폴더 복사 백업 → 원본 삭제
      if (fs.existsSync(GAME_DIR)) {
        const bak = GAME_DIR + "_backup";
        setState({ stage: "extracting", progress: 10, message: "백업 중..." });
        if (fs.existsSync(bak)) fs.rmSync(bak, { recursive: true, force: true });
        copyDirSync(GAME_DIR, bak);
        backupDir = bak;
        fs.rmSync(GAME_DIR, { recursive: true, force: true });
        console.log("[UPDATER] 백업 완료:", bak);
      }

      // 5. 압축 해제
      setState({ stage: "extracting", progress: 50, message: "압축 해제 중..." });
      await extractZip(zipPath, GAME_DIR);

      // 6. 버전 기록 + 임시 파일 삭제
      fs.writeFileSync(VER_FILE, remote.version, "utf8");
      try { fs.unlinkSync(zipPath); } catch {}

      setState({ stage: "done", progress: 100, message: `업데이트 완료: v${remote.version}` });
      console.log("[UPDATER] 업데이트 완료!");
      updating = false;
      return true;

    } catch (err) {
      console.error("[UPDATER] 실패, 롤백:", err.message);
      setState({ stage: "failed", message: `실패: ${err.message}` });

      // 롤백
      if (backupDir && fs.existsSync(backupDir)) {
        try {
          if (fs.existsSync(GAME_DIR)) fs.rmSync(GAME_DIR, { recursive: true, force: true });
          copyDirSync(backupDir, GAME_DIR);
          console.log("[UPDATER] 롤백 완료");
        } catch (re) { console.error("[UPDATER] 롤백 실패:", re.message); }
      }
      try { if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath); } catch {}
      updating = false;
      return false;
    }

  } catch (err) {
    console.error("[UPDATER] 버전 확인 실패:", err.message);
    setState({ stage: "idle", progress: 0, message: "" });
    updating = false;
    return false;
  }
}

// ── 부팅 시 재시도 (네트워크 불안정 대비) ─────
async function runUpdateWithRetry() {
  const MAX = 10, DELAY = 30_000;
  for (let i = 1; i <= MAX; i++) {
    console.log(`[UPDATER] 시도 ${i}/${MAX}`);
    try {
      const result = await runUpdate();
      return result;
    } catch (err) {
      console.warn(`[UPDATER] 시도 ${i} 실패:`, err.message);
    }
    if (i < MAX) {
      console.log(`[UPDATER] ${DELAY / 1000}초 후 재시도...`);
      await new Promise((r) => setTimeout(r, DELAY));
    }
  }
  console.error("[UPDATER] 최대 재시도 초과");
  return false;
}

// ── Express ──────────────────────────────────
const app = express();
app.use(express.json());
app.use(cors());

// 상태 확인
app.get("/updater/healthz", (req, res) => {
  res.json({
    ok: true,
    updating,
    version: getLocalVersion(),
    lastChecked: status.lastChecked,
    status,
  });
});

// SSE 스트림
app.get("/updater/status", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();
  res.write(`data: ${JSON.stringify(status)}\n\n`);
  sseClients.add(res);
  req.on("close", () => sseClients.delete(res));
});

// 수동 업데이트 트리거
app.post("/updater/update", (req, res) => {
  if (updating) return res.status(409).json({ ok: false, error: "Already updating." });
  runUpdateWithRetry();
  res.json({ ok: true, message: "Update started." });
});

// ── 서버 시작 ─────────────────────────────────
app.listen(PORT, BIND_ADDR, () => {
  console.log(`[UPDATER] 서비스 시작: http://${BIND_ADDR}:${PORT}`);
  console.log(`[UPDATER] 게임 폴더: ${GAME_DIR}`);
  console.log(`[UPDATER] GitHub URL: ${GITHUB_URL}`);

  // 부팅 시 업데이트 체크 (백그라운드)
  runUpdateWithRetry();
});
