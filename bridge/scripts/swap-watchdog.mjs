#!/usr/bin/env node
/* ============================================================
   swap-watchdog — держит наблюдатель живым.

   ЧТО РЕШАЕТ. swap-watch запускается при входе в систему. Если процесс упадёт
   ночью (сеть, обновление, закрытая крышка), уведомлений не будет, и никто
   об этом не узнает. Сторож раз в N секунд смотрит pid из файла блокировки:
   жив — спит дальше, мёртв — поднимает наблюдатель и присылает сообщение.

   ЧТО ДЕЛАЕТ
     1. читает pid из --lock (тот же файл, что пишет swap-watch --lock);
     2. если процесса нет — запускает --start и ждёт новый pid;
     3. пишет об этом в уведомления, чтобы ночь не прошла молча.

   ЧЕГО НЕ ДЕЛАЕТ. Не трогает ключи и деньги, только процессы.

   ЗАПУСК
     node bridge/scripts/swap-watchdog.mjs \
       --lock C:/Users/Mark/.agt-swap/watch.pid \
       --start "wscript.exe \"C:\\Users\\Mark\\.agt-swap\\watch.vbs\"" \
       --interval 300 --notify ntfy:мой-канал --log C:/Users/Mark/.agt-swap/watchdog.log
   ============================================================ */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const argv = process.argv.slice(2);
const args = new Map();
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  const k = a.slice(2);
  const n = argv[i + 1];
  if (n && !n.startsWith('--')) { args.set(k, n); i++; } else args.set(k, true);
}
const flag = (k, d = null) => (args.has(k) ? (args.get(k) === true ? true : args.get(k)) : d);
const num = (k, d) => { const v = flag(k); return v === null || v === true ? d : Number(v); };
const str = (k, d = '') => { const v = flag(k); return v === null || v === true ? d : String(v); };

const LOCK = str('lock');
const START = str('start');
const INTERVAL = Math.max(5, num('interval', 300));
const LOG = str('log');
const NTFY_SERVER = String(process.env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/+$/, '');
const NOTIFY = str('notify', process.env.SWAP_NOTIFY || 'off');
const topic = NOTIFY && NOTIFY !== 'off' && NOTIFY.startsWith('ntfy:') ? NOTIFY.slice(5).trim() : '';
const START_WAIT_MS = Math.max(3000, num('start-wait', 15) * 1000);

if (!LOCK || !START) {
  console.error('нужны --lock <файл pid> и --start "<команда запуска>"');
  process.exit(2);
}

function stamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}
function say(line) {
  const text = `${stamp()} ${line}`;
  console.log(text);
  if (LOG) { try { fs.appendFileSync(LOG, text + '\n'); } catch { /* лог не повод падать */ } }
}

async function notify(title, message, opts = {}) {
  if (!topic) return;
  try {
    const r = await fetch(NTFY_SERVER, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic, title, message, tags: opts.tags || [], priority: opts.priority || 4 }),
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) say(`уведомление не ушло: HTTP ${r.status}`);
  } catch (e) { say(`уведомление не ушло: ${e && e.message}`); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readPid() {
  try {
    const pid = Number(fs.readFileSync(LOCK, 'utf8').trim());
    return pid > 0 ? pid : 0;
  } catch { return 0; }
}
function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

function startWatcher() {
  // shell: true — команда может быть с кавычками и аргументами (wscript watch.vbs).
  const child = spawn(START, { shell: true, detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
}

say(`сторож запущен: проверка каждые ${INTERVAL} с, pid из ${LOCK}`);
say(`уведомления: ${topic ? `ntfy → ${NTFY_SERVER}/${topic}` : 'выключены'}`);

let running = true;
const stop = () => { running = false; say('сторож остановлен'); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

// Перезапуски за последний час: частые падения — это отдельная новость.
const restarts = [];
let firstRound = true;

for (;;) {
  const pid = readPid();
  if (isAlive(pid)) {
    if (firstRound) say(`наблюдатель работает, pid ${pid}`);
    firstRound = false;
  } else {
    firstRound = false;
    say(`наблюдатель не работает (pid ${pid || 'нет'}), запускаю: ${START}`);
    try {
      startWatcher();
    } catch (e) {
      say(`запуск не удался: ${e && e.message}`);
    }
    await sleep(START_WAIT_MS);
    const newPid = readPid();
    const nowMs = Date.now();
    while (restarts.length && nowMs - restarts[0] > 3600_000) restarts.shift();
    if (isAlive(newPid)) {
      restarts.push(nowMs);
      say(`поднят: pid ${newPid} (перезапусков за час: ${restarts.length})`);
      await notify(
        'Наблюдатель упал и поднят',
        `Процесс не работал (pid ${pid || 'нет'}). Новый pid ${newPid}. Перезапусков за час: ${restarts.length}.`,
        { tags: ['arrows_counterclockwise'], priority: restarts.length >= 3 ? 5 : 4 },
      );
    } else {
      say('наблюдатель не поднялся за отведённое время');
      await notify(
        'Наблюдатель не поднялся',
        `Процесс не работал (pid ${pid || 'нет'}), запуск не дал живого pid. Проверьте вручную: ${START}`,
        { tags: ['rotating_light'], priority: 5 },
      );
    }
  }
  if (!running) break;
  await sleep(INTERVAL * 1000);
}
