import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {root} from './recipes.mjs';
import {MAX_OUTPUT_SIZE, collectOutputs, removeRunDir} from './lab-files.mjs';
import {validateRunRequest, buildRunInstruction} from './lab-request.mjs';
import {readLoginStatus, startCodex, observeCodex, killProcessGroup} from './lab-codex.mjs';

export {readLoginStatus};

const PAGES = {'/': 'lab.html', '/index.html': 'index.html', '/start.html': 'start.html', '/models.html': 'models.html'};
const MAX_REQUEST_SIZE = 30 * 1024 * 1024;
const BUSY_ERROR = 'Уже идёт один запуск. Дождитесь его завершения.';
const NO_CACHE_HEADERS = {'cache-control': 'no-store', 'x-content-type-options': 'nosniff'};

function replyJson(res, status, data) {
  res.writeHead(status, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'});
  res.end(JSON.stringify(data));
}

async function readRequest(req) {
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > MAX_REQUEST_SIZE) throw Error('Слишком большой запрос');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function serveOutput(res, file) {
  if (!file) {
    res.writeHead(404).end('Not found');
    return;
  }
  try {
    const stat = fs.lstatSync(file.path);
    if (!stat.isFile() || stat.size > MAX_OUTPUT_SIZE) throw Error('Недоступный файл');
    const bytes = fs.readFileSync(file.path);
    res.writeHead(200, {
      ...NO_CACHE_HEADERS,
      'content-type': 'application/octet-stream',
      'content-length': bytes.length,
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file.name))}`
    }).end(bytes);
  } catch {
    res.writeHead(404).end('Not found');
  }
}

export function createLabServer({runCommand = spawn, getLoginStatus = readLoginStatus} = {}) {
  let busy = false;
  let activeChild = null;
  const runDirs = new Set();
  const outputs = new Map();
  const servedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agency-router-downloads-'));
  const server = http.createServer(async (req, res) => {
    const host = `127.0.0.1:${server.address().port}`;
    if (req.headers.host !== host) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    if (req.method === 'GET' && PAGES[req.url]) {
      res.writeHead(200, {...NO_CACHE_HEADERS, 'content-type': 'text/html; charset=utf-8'});
      fs.createReadStream(fileURLToPath(new URL(`../${PAGES[req.url]}`, import.meta.url))).pipe(res);
      return;
    }
    const fileId = req.url?.match(/^\/api\/files\/([0-9a-f-]{36})$/)?.[1];
    if (req.method === 'GET' && fileId) {
      serveOutput(res, outputs.get(fileId));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/api/run') {
      res.writeHead(404).end('Not found');
      return;
    }
    if (req.headers.origin !== `http://${host}` || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    if (busy) {
      replyJson(res, 409, {error: BUSY_ERROR});
      return;
    }
    let dir;
    try {
      const data = await readRequest(req);
      const {recipe, uploads} = validateRunRequest(data);
      if (busy) {
        replyJson(res, 409, {error: BUSY_ERROR});
        return;
      }
      if (!getLoginStatus().includes('Logged in using ChatGPT')) {
        throw Error('Для работы по подписке войдите в Codex CLI через ChatGPT: codex login');
      }
      busy = true;
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agency-router-lab-'));
      runDirs.add(dir);
      fs.mkdirSync(path.join(dir, 'input'));
      fs.mkdirSync(path.join(dir, 'output'));
      for (const skill of ['model-task-prompts', 'agency-artifacts']) {
        fs.cpSync(path.join(root, 'skills', skill), path.join(dir, 'skills', skill), {recursive: true});
      }
      for (const file of uploads) {
        fs.writeFileSync(path.join(dir, 'input', file.name), file.bytes, {flag: 'wx', mode: 0o600});
      }
      res.writeHead(200, {...NO_CACHE_HEADERS, 'content-type': 'application/x-ndjson; charset=utf-8'});
      const emit = (type, value) => {
        if (!res.destroyed) res.write(JSON.stringify({type, value}) + '\n');
      };
      emit('status', 'Запускаю Codex…');
      const instruction = buildRunInstruction(data, recipe, uploads);
      const child = startCodex(dir, runCommand);
      activeChild = child;
      observeCodex(child, emit, ({code, error, answer, stderr}) => {
        busy = false;
        activeChild = null;
        let files = [];
        try {
          files = collectOutputs(dir, outputs, servedRoot);
        } catch (collectionError) {
          stderr = (stderr + ' Не удалось собрать файлы: ' + collectionError.message).slice(-4000);
        } finally {
          if (removeRunDir(dir)) runDirs.delete(dir);
        }
        if (files.length) emit('files', files);
        if (error) emit('error', error);
        else if (code === 0 && (answer || files.length)) emit('done', answer || 'Файлы готовы.');
        else emit('error', stderr.trim() || `Codex завершился с кодом ${code}; ответа нет`);
        res.end();
      });
      res.on('close', () => {
        if (activeChild === child) server.stopActiveRun();
      });
      child.stdin.end(instruction);
    } catch (error) {
      if (dir) {
        if (removeRunDir(dir)) runDirs.delete(dir);
        busy = false;
      }
      if (!res.headersSent) replyJson(res, 400, {error: error.message});
      else res.end(JSON.stringify({type: 'error', value: error.message}) + '\n');
    }
  });
  server.stopActiveRun = () => {
    const child = activeChild;
    if (!child) return;
    killProcessGroup(child, 'SIGTERM');
    setTimeout(() => {
      if (activeChild === child) killProcessGroup(child, 'SIGKILL');
    }, 5000).unref();
  };
  server.on('close', () => {
    for (const dir of runDirs) removeRunDir(dir);
    removeRunDir(servedRoot);
    outputs.clear();
  });
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fileURLToPath(new URL(`file://${process.argv[1]}`))) {
  const port = Number(process.env.AGENCY_LAB_PORT || 4317);
  const server = createLabServer();
  server.listen(port, '127.0.0.1', () => console.log(`Панель тестирования: http://127.0.0.1:${port}/`));
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => { server.stopActiveRun(); server.close(); });
  }
}
