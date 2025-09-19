// spawn-debug.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const GAME = 'C:\\Users\\user\\Desktop\\런처 개발\\Metaverse_Client\\Meta_SIM.exe'; // 실제 경로로
const CWD = path.dirname(GAME);

console.log('exists exe?', fs.existsSync(GAME), 'cwd:', CWD);

const args = ['--userName=Test', '--mode=tour'];

const p = spawn(GAME, args, {
    cwd: CWD,            // ★ Unity/플러그인이 상대경로 기대할 때 중요
    stdio: 'inherit',    // ★ 콘솔로 stdout/stderr 보기
    shell: false,        // ★ 우선 false (문제 있으면 true로도 테스트)
    windowsHide: false,  // ★ 디버그 때는 창 숨기지 않기
    detached: false,     // ★ 디버그 때는 분리하지 않기
});

p.on('error', (err) => {
    console.error('spawn error:', err);
});

p.on('exit', (code, signal) => {
    console.log('exit', { code, signal });
});