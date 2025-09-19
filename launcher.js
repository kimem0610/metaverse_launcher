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
const GAME_PATH = process.env.GAME_PATH; // 예: C:\Kiosk\Game\Game.exe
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

app.post('/start', (req, res) => {
    if (!ipAllowed(req)) return res.status(403).json({ error: 'IP not allowed' });
    if (!verifySignature(req)) return res.status(401).json({ error: 'Bad signature' });

    const force = String(req.query.force || '').toLowerCase() === 'true';

    // 현재 실행 중이면 강제 재시작 옵션 적용
    if (isPidAlive(currentPid)) {
        if (!force) return res.status(409).json({ error: 'Game already running' });
        try { process.kill(currentPid); } catch { /* 무시 */ }
        currentPid = null;
        currentProc = null;
    }

    const { userName, userId, mode, options } = req.body || {};
    if (!userName || !mode) return res.status(400).json({ error: 'Missing fields: userName/mode' });

    // 긴 옵션은 Base64로 인자 전달(필요 시 JSON 파일 방식으로 전환 가능)
    const optsB64 = Buffer.from(JSON.stringify(options || {}), 'utf8').toString('base64');

    // /start 내부 args를 일단 이렇게(파라미터 최소화)
    const args = [
        '-logFile', 'C:\\Kiosk\\logs\\unity-debug.log', // 로그 강제
        '--userName=' + userName,                       // 있어도 무시됨
        '--mode=' + mode
        // '--userId=' + (userId || ''), // 일단 보류해도 됨
        // '--options=' + optsB64,       // 인자 파싱 전이므로 잠깐 생략 가능
    ];

    // launcher.js 의 /start 내부 try 블록을 아래처럼 바꿔서 테스트

    const child = spawn(GAME_PATH, [
        // spawn-test와 같게: 일단 최소 인자만 (아니면 아예 인자 0개)
        '--userName=테스트',
        '--mode=tour',
    ], {
        cwd: GAME_CWD,       // ★ spawn-test와 동일 CWD
        detached: false,     // ★ 분리하지 않음
        stdio: 'inherit',    // ★ 콘솔 출력 그대로 보기
        windowsHide: false,  // ★ 창 숨기지 않음
        shell: false,        // ★ 먼저 false로; 필요시 true로도 테스트
    });

    currentProc = child;
    currentPid = child.pid;

    child.on('exit', (code, signal) => {
        console.log('game exit', { code, signal });
        currentProc = null;
        currentPid = null;
    });

    return res.json({ ok: true, pid: currentPid });

});

// 간단 헬스체크(로드 확인용)
app.get('/healthz', (_, res) => res.send('ok'));

app.listen(PORT, BIND_ADDR, () => {
    console.log(`Launcher listening on http://${BIND_ADDR}:${PORT}`);
    console.log(`GAME_PATH: ${GAME_PATH}`);
});
