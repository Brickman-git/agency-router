import {spawnSync} from 'node:child_process';

export function readLoginStatus(run = spawnSync) {
  const result = run(process.env.AGENCY_CODEX_BIN || 'codex', ['login', 'status'], {encoding: 'utf8'});
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error('Не удалось проверить вход Codex CLI');
  return String(result.stdout || '') + '\n' + String(result.stderr || '');
}

export function startCodex(dir, runCommand) {
  const env = {...process.env};
  delete env.OPENAI_API_KEY;
  delete env.CODEX_API_KEY;
  return runCommand(process.env.AGENCY_CODEX_BIN || 'codex', [
    'exec', '--json', '--ephemeral', '--sandbox', 'workspace-write', '--skip-git-repo-check', '-C', dir,
    '--model', 'gpt-6.1-sol',
    '-c', 'model_reasoning_effort="high"',
    '-c', 'service_tier="default"',
    '-c', 'agents.default_subagent_model="gpt-6.1-sol"',
    '-c', 'agents.default_subagent_reasoning_effort="high"', '-'
  ], {cwd: dir, stdio: ['pipe', 'pipe', 'pipe'], env, detached: process.platform !== 'win32'});
}

export function observeCodex(child, emit, onFinish) {
  let stdout = '';
  let stderr = '';
  let answer = '';
  let finished = false;
  const finish = (code, error) => {
    if (finished) return;
    finished = true;
    onFinish({code, error, answer, stderr});
  };
  child.stdout.on('data', chunk => {
    stdout += chunk.toString();
    let newline;
    while ((newline = stdout.indexOf('\n')) !== -1) {
      const line = stdout.slice(0, newline);
      stdout = stdout.slice(newline + 1);
      try {
        const event = JSON.parse(line);
        if (event.type === 'item.completed' && event.item?.type === 'agent_message') {
          answer = event.item.text || answer;
          emit('answer', answer);
        } else if (event.type === 'turn.started') {
          emit('status', 'Codex работает над поручением…');
        } else if (event.type === 'error') {
          emit('status', event.message || 'Ошибка Codex');
        }
      } catch {
        // CLI stdout can contain non-JSON lines; only complete events are forwarded.
      }
    }
    if (stdout.length > 1000000) stdout = '';
  });
  child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4000); });
  child.stdin.on('error', error => { stderr = (stderr + error.message).slice(-4000); });
  child.on('error', error => finish(null, `Не удалось запустить Codex CLI: ${error.message}`));
  child.on('close', code => finish(code));
}

export function killProcessGroup(child, signal) {
  if (child.pid && process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // The process group may already have exited; fall back to the child.
    }
  }
  child.kill(signal);
}
