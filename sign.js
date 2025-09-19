const crypto = require('crypto');
const secret = '2016';
const body = JSON.stringify({ userName:'민', userId:'U001', mode:'tour', options:{lang:'ko'} });
const timestamp = Math.floor(Date.now()/1000).toString();
const base = `${timestamp}.${body}`;
const sig = crypto.createHmac('sha256', secret).update(base).digest('hex');
console.log({ timestamp, sig, body });