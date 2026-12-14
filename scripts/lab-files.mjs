import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

const MAX_UPLOAD_SIZE = 8 * 1024 * 1024;
const MAX_UPLOADS = 5;
const MAX_TOTAL_UPLOAD_SIZE = 20 * 1024 * 1024;
export const MAX_OUTPUT_SIZE = 25 * 1024 * 1024;

export function validateFiles(files) {
  if (!Array.isArray(files) || files.length > MAX_UPLOADS) {
    throw Error(`Можно прикрепить не более ${MAX_UPLOADS} файлов`);
  }
  const seen = new Set();
  let total = 0;
  return files.map(file => {
    if (!file || typeof file.name !== 'string' || !file.name || file.name.length > 160 ||
        /[\\/\x00-\x1f\x7f]/.test(file.name) || file.name === '.' || file.name === '..') {
      throw Error('Некорректное имя файла');
    }
    if (seen.has(file.name)) throw Error('Имена вложений должны различаться');
    seen.add(file.name);
    if (typeof file.base64 !== 'string' || file.base64.length > Math.ceil(MAX_UPLOAD_SIZE / 3) * 4 + 4 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.base64)) {
      throw Error(`Некорректное содержимое файла ${file.name}`);
    }
    const bytes = Buffer.from(file.base64, 'base64');
    total += bytes.length;
    if (bytes.length > MAX_UPLOAD_SIZE || total > MAX_TOTAL_UPLOAD_SIZE) {
      throw Error('Превышен лимит вложений: 8 МиБ на файл, 20 МиБ суммарно');
    }
    return {name: file.name, bytes};
  });
}

export function collectOutputs(dir, files, servedRoot) {
  const output = path.join(dir, 'output');
  const found = [];
  if (!fs.existsSync(output) || !fs.lstatSync(output).isDirectory() || fs.lstatSync(output).isSymbolicLink()) {
    return found;
  }
  const realOutput = fs.realpathSync(output);
  const walk = (folder, relative = '', depth = 0) => {
    if (depth > 8 || found.length >= 100) return;
    for (const entry of fs.readdirSync(folder, {withFileTypes: true})) {
      if (found.length >= 100) break;
      const rel = path.join(relative, entry.name);
      const full = path.join(folder, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        walk(full, rel, depth + 1);
        continue;
      }
      if (!stat.isFile() || stat.size > MAX_OUTPUT_SIZE) continue;
      let handle;
      try {
        if (!fs.realpathSync(full).startsWith(realOutput + path.sep)) continue;
        handle = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        const opened = fs.fstatSync(handle);
        if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size > MAX_OUTPUT_SIZE) {
          continue;
        }
        const id = randomUUID();
        const name = rel.split(path.sep).join('/');
        const saved = path.join(servedRoot, id);
        fs.writeFileSync(saved, fs.readFileSync(handle), {flag: 'wx', mode: 0o600});
        files.set(id, {path: saved, name, size: opened.size});
        found.push({id, name, size: opened.size, url: `/api/files/${id}`});
      } catch {
        // An unreadable output must not prevent other files from being collected.
      } finally {
        if (handle !== undefined) fs.closeSync(handle);
      }
    }
  };
  walk(output);
  return found;
}

export function removeRunDir(dir) {
  try {
    fs.rmSync(dir, {recursive: true, force: true});
    return true;
  } catch {
    // Retry after restoring access to directories created by the agent.
  }
  try {
    const unlock = folder => {
      const stat = fs.lstatSync(folder);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return;
      fs.chmodSync(folder, 0o700);
      for (const entry of fs.readdirSync(folder)) unlock(path.join(folder, entry));
    };
    unlock(dir);
    fs.rmSync(dir, {recursive: true, force: true});
    return true;
  } catch (error) {
    console.warn(`Не удалось удалить временную папку: ${error.message}`);
    return false;
  }
}
