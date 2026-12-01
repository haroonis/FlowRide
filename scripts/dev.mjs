// Local development: API (Node, auto-restart) on :3001 + Vite with live reload on :3000.
import { spawn } from 'node:child_process';
const run = (cmd, args, env = {}) => spawn(cmd, args, { stdio: 'inherit', env: { ...process.env, ...env } });
const api = run('npx', ['tsx', 'watch', 'server/node.ts'], { PORT: '3001', HOST: '127.0.0.1', ADMIN_TOKEN: process.env.ADMIN_TOKEN ?? 'dev-organiser-password' });
const web = run('npx', ['vite']);
const stop = () => { api.kill(); web.kill(); process.exit(0); };
process.on('SIGINT', stop); process.on('SIGTERM', stop);
