const { execFileSync } = require('node:child_process');

const uid = Number(execFileSync('id', ['-u', 'mobile-store'], { encoding: 'utf8' }).trim());
const gid = Number(execFileSync('id', ['-g', 'mobile-store'], { encoding: 'utf8' }).trim());

module.exports = {
  apps: [{
    name: 'celia',
    script: './index.js',
    cwd: '/opt/celia',
    interpreter: '/usr/bin/node',
    instances: 1,
    exec_mode: 'fork',
    autorestart: true,
    max_memory_restart: '600M',
    time: true,
    uid,
    gid,
    env: {
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: '3777',
      HOME: '/opt/celia'
    }
  }]
};
