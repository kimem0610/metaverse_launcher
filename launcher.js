// launcher.js
require('dotenv').config();

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const { spawn } = require('child_process');
const path = require('path');

// ===== 환경변수 =====
const GAME_PATH = process.env.GAME_PATH; // 예: C:\Meta\Game\Game.exe
const PORT = Number(process.env.PORT || 7777);
const BIND_ADDR = process.env.BIND_ADDR || '127.0.0.1';
const SHARED_SECRET = process.env.SHARED_SECRET || '';      // HMAC 서명(비우면 비활성)
const ALLOWED_IPS = (process.env.ALLOWED_IPS || '')
    .split(',').map(s => s.trim()).filter(Boolean);           // 빈 목록이면 비활성

if (!GAME_PATH) {
    console.error('ERROR: GAME_PATH is not set in .env');
    process.exit(1);
}
const GAME_CWD = path.dirname(GAME_PATH);

const app = express();

// ===== 미들웨어 =====
app.use(helmet());
app.use(cors({ origin: false })); // 필요 시 특정 Origin 허용
app.use(express.json({ limit: '512kb' })); // JSON 바디 파서

// 간단 레이트리밋(IP당 분당 60회)
app.use(rateLimit({ windowMs: 60_000, max: 60 }));

// ===== 런타임 상태 =====
let currentProc = null;       // spawn된 ChildProcess 핸들(분리 시 null일 수 있음)
let currentPid = null;       // 추적용 PID(실제 생존 여부는 kill(pid,0)로 확인)

// ===== 유틸: IP 허용 체크 =====
function ipAllowed(req) {
    if (ALLOWED_IPS.length === 0) return true; // 비활성
    const ip = (req.socket.remoteAddress || '').replace('::ffff:', '');
    return ALLOWED_IPS.includes(ip);
}

// ===== 유틸: HMAC 서명 검증 =====
function verifySignature(req) {
    if (!SHARED_SECRET) return true; // 비활성
    const signature = req.header('X-Signature') || '';
    const timestamp = req.header('X-Timestamp') || '';
    if (!signature || !timestamp) return false;

    // 타임스큐 허용(±300초)
    const now = Math.floor(Date.now() / 1000);
    const ts = parseInt(timestamp, 10);
    if (isNaN(ts) || Math.abs(now - ts) > 300) return false;

    const body = JSON.stringify(req.body || {});
    const base = `${timestamp}.${body}`;
    const expected = crypto.createHmac('sha256', SHARED_SECRET).update(base).digest('hex');

    try {
        return crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'));
    } catch {
        return false;
    }
}

// ===== 유틸: PID 기준 생존여부 =====
function isPidAlive(pid) {
    if (!pid) return false;
    try { process.kill(pid, 0); return true; } catch { return false; }
}

// 주기적 헬스체크(분리 실행 시 종료 감지)
setInterval(() => {
    if (currentPid && !isPidAlive(currentPid)) {
        currentPid = null;
        currentProc = null;
    }
}, 3000);

// ===== 엔드포인트 =====
app.get('/status', (req, res) => {
    const running = isPidAlive(currentPid);
    res.json({ running, pid: running ? currentPid : null });
});

app.post('/kill', (req, res) => {
    if (!ipAllowed(req)) return res.status(403).json({ error: 'IP not allowed' });

    let ok = false;
    if (currentPid && isPidAlive(currentPid)) {
        try {
            // 프로세스 그룹 종료 시도(분리 실행 고려)
            process.kill(currentPid);
            ok = true;
        } catch { /* 무시 */ }
    }
    currentPid = null;
    currentProc = null;
    res.json({ ok, message: ok ? 'Terminated' : 'No running game' });
});

const fs = require('fs');

const CONFIG_DIR = 'C:\\Meta\\config';
//if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });

app.post('/start', (req, res) => {
  try {
    // 1) 요청 바디에서 파라미터 추출
    const { userName: _u, userId: _id, mode: _m, options: _o } = req.body || {};
    const userName = _u ?? 'Guest';
    const userId   = _id ?? '';
    const mode     = _m ?? 'tour';
    const options  = _o ?? {};

    // 2) 세션 파일 경로 보장
    const CONFIG_DIR = 'C:\\Meta\\config';
    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
    const sessPath = path.join(CONFIG_DIR, 'session.json');

    // 3) UTF-8로 저장
    const session = { userName, userId, mode, options };
    fs.writeFileSync(sessPath, JSON.stringify(session, null, 2), 'utf8');

    // 4) 작업 스케줄러 실행 (MetaGameStart가 start-game.ps1을 실행)
    const sch = spawn('schtasks.exe', ['/run', '/tn', 'MetaGameStart'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    sch.on('exit', (code) => {
      if (code === 0) return res.json({ ok: true, via: 'TaskScheduler', session: sessPath });
      return res.status(500).json({ error: 'Failed to run scheduled task', code });
    });
  } catch (e) {
    console.error('start error:', e);
    return res.status(500).json({ error: String(e) });
  }
});

// 간단 헬스체크(로드 확인용)
app.get('/healthz', (_, res) => res.send('ok'));

app.listen(PORT, BIND_ADDR, () => {
    console.log(`Launcher listening on http://${BIND_ADDR}:${PORT}`);
    console.log(`GAME_PATH: ${GAME_PATH}`);
});
