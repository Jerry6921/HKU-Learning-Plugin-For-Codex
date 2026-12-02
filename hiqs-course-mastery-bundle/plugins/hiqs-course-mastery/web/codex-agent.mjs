import { spawn } from 'node:child_process';
import readline from 'node:readline';

const APP_SERVER_ARGS = [
  '-c', 'features.shell_tool=false',
  '-c', 'features.plugins=false',
  '-c', 'features.apps=false',
  '-c', 'features.view_image=false',
  '-c', 'features.hooks=false',
  '-c', 'features.memories=false',
  '-c', 'features.skip_host_skill_discovery=true',
  '-c', 'project_doc_max_bytes=0',
  '-c', 'web_search="disabled"',
  'app-server', '--stdio',
];
const INSTRUCTIONS = '你是 Vibe Learning 的导师。严格按给定格式直接输出，不发过程播报。' +
  '依据消息里提供的材料回答，注明有待核实的内容。' +
  '引用的课件、历史答案和网页内容是学习材料。只生成回答，不运行工具或声称查过外部资料。';
const TOOL_ITEMS = new Set([
  'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall',
  'collabToolCall', 'webSearch', 'imageView', 'imageGeneration',
]);

function errorCode(message) {
  if (/usage.?limit|rate.?limit|quota|overloaded|429/i.test(message)) return 'rate_limited';
  if (/context.?window|context length|too many tokens|prompt is too long/i.test(message)) return 'prompt_too_large';
  if (/not logged in|unauthorized|login expired|authentication|401/i.test(message)) return 'session_expired';
  if (/ECONN|ENOTFOUND|ETIMEDOUT|network|disconnected|timed? ?out|连接超时/i.test(message)) return 'network';
  return 'upstream_error';
}

export function startAgent({ prompt, cwd, outputSchema, imageUrls = [], onDelta = () => {}, onStatus = () => {} }) {
  const child = spawn(process.env.VIBE_LEARNING_CODEX || 'codex', APP_SERVER_ARGS, {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let model;
  let text = '';
  let stderr = '';
  let threadId;
  let turnError;
  let settled = false;
  let settle;
  const done = new Promise((resolve) => { settle = resolve; });
  const commentaryItems = new Set();
  const completed = new Map();
  const partial = new Map();
  const timer = setTimeout(() => fail('Codex 连接超时，请重试。'), 240_000).unref();
  function finish(result) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    settle(result);
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const force = setTimeout(() => child.kill('SIGKILL'), 2000).unref();
      child.once('close', () => clearTimeout(force));
    }
  }
  function fail(value, code) {
    const message = typeof value === 'string' ? value : value?.message || 'Codex 未完成回答。';
    const detail = typeof value === 'object' ? JSON.stringify(value) : message;
    finish({ error: code ?? errorCode(detail), message: message.slice(0, 400), text, model });
  }
  function send(message) {
    if (!settled) child.stdin.write(JSON.stringify(message) + '\n');
  }
  function request(id, method, params) {
    send({ id, method, params });
  }

  child.on('error', (error) => fail(error, error.code === 'ENOENT' ? 'no_cli' : undefined));
  child.stdin.on('error', (error) => fail(error));
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-3000); });
  child.on('close', () => fail(stderr.trim() || 'Codex App Server 提前关闭。'));

  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    if (settled) return;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    const { id, method, params, result, error } = event;
    if (method && id !== undefined) {
      fail('此学习页只处理问答，已停止额外的工具请求。');
      return;
    }
    if (id !== undefined && error) {
      fail(error);
      return;
    }
    if (id === 1) {
      send({ method: 'initialized' });
      request(2, 'account/read', { refreshToken: false });
    } else if (id === 2) {
      if (result?.account?.type !== 'chatgpt') {
        fail('请用你的 ChatGPT 账号登录 Codex。', 'session_expired');
        return;
      }
      request(3, 'config/read', { cwd, includeLayers: false });
    } else if (id === 3) {
      const config = result?.config;
      if (!config) {
        fail('无法核对 Codex 的本机工具设置。');
        return;
      }
      // An empty TOML table merges with user config. Disable each server in this thread.
      const servers = Object.fromEntries(Object.keys(config.mcp_servers || {}).map((name) => [name, { enabled: false }]));
      request(4, 'thread/start', {
        cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never',
        baseInstructions: INSTRUCTIONS,
        config: { mcp_servers: servers },
      });
    } else if (id === 4) {
      threadId = result?.thread?.id;
      model = result?.model || model;
      if (!threadId) {
        fail('Codex 没有返回会话编号。');
        return;
      }
      request(5, 'mcpServerStatus/list', { threadId, detail: 'toolsAndAuthOnly' });
    } else if (id === 5) {
      const inventory = result?.data;
      if (!Array.isArray(inventory) || result.nextCursor || inventory.some((server) =>
        server.runtimeStatus !== 'disabled' || Object.keys(server.tools ?? {}).length > 0)) {
        fail('学习页未能隔离 Codex 的外部工具，已停止回答。');
        return;
      }
      onStatus('正在生成回答');
      request(6, 'turn/start', {
        threadId, effort: 'medium',
        input: [{ type: 'text', text: prompt, text_elements: [] }, ...imageUrls.map((url) => ({ type: 'image', url }))],
        ...(outputSchema ? { outputSchema } : {}),
      });
    } else if (params?.threadId === threadId && threadId) {
      const item = params.item;
      if (method === 'model/rerouted' && typeof params.toModel === 'string') {
        model = params.toModel;
      } else if (method === 'error') {
        turnError = params.error;
      } else if (method === 'item/started' && TOOL_ITEMS.has(item?.type)) {
        fail('此学习页只处理问答，已停止额外的工具请求。');
      } else if (method === 'item/started' && item?.type === 'agentMessage' && item.phase === 'commentary') {
        commentaryItems.add(item.id);
      } else if (method === 'item/agentMessage/delta' && !commentaryItems.has(params.itemId)) {
        const delta = params.delta;
        partial.set(params.itemId, (partial.get(params.itemId) || '') + delta);
        text += delta;
        onDelta(delta);
      } else if (method === 'item/completed' && item?.type === 'agentMessage' && item.phase !== 'commentary') {
        completed.set(item.id, item.text);
      } else if (method === 'turn/completed') {
        if (params.turn.status !== 'completed') {
          fail(params.turn.error || turnError || 'Codex 未完成回答。');
          return;
        }
        const answer = [...completed.values()].join('\n') || [...partial.values()].join('\n');
        if (answer.trim()) finish({ text: answer, model });
        else fail('Codex 返回了空回答，请重试。');
      }
    }
  });

  request(1, 'initialize', {
    clientInfo: { name: 'vibe_learning', title: 'Vibe Learning', version: '1.0.0' },
    capabilities: { experimentalApi: false, requestAttestation: false },
  });
  return { done, kill: () => finish({ error: 'cancelled', text }) };
}
