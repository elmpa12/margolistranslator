import "dotenv/config.js";
import express from "express";
import path from "path";
import fs from "fs/promises";
import { spawn } from "child_process";

const UI_PORT = Number(process.env.UI_PORT) || 7654;
const __cwd = process.cwd();
const ENV_PATH = path.resolve(__cwd, ".env");
const SERVER_ENTRY = path.resolve(__cwd, "realtime-server.js");
const BOT_ENTRY = path.resolve(__cwd, "meet-bot.js");

const MANAGED_KEYS = [
  "MEET_URL",
  "SOURCE_LANG",
  "TARGET_LANG",
  "ENABLE_AUDIO_OUTPUT",
  "REALTIME_WS",
  "PUPPETEER_HEADLESS",
  "BIDI_ENABLED",
  "LANG_A",
  "LANG_B",
  "TRI_ENABLED",
  "MAP_EN_TARGET",
  "MAP_PT_TARGET",
  "MAP_ZH_TARGET",
];

const DEFAULTS = {
  MEET_URL: process.env.MEET_URL || "https://meet.google.com/xxxxxxxxxx",
  SOURCE_LANG: process.env.SOURCE_LANG || "pt-BR",
  TARGET_LANG: process.env.TARGET_LANG || "en-US",
  BIDI_ENABLED:
    typeof process.env.BIDI_ENABLED === "string"
      ? process.env.BIDI_ENABLED
      : "false",
  LANG_A: process.env.LANG_A || "en-US",
  LANG_B: process.env.LANG_B || "zh-CN",
  TRI_ENABLED:
    typeof process.env.TRI_ENABLED === "string"
      ? process.env.TRI_ENABLED
      : "false",
  MAP_EN_TARGET: process.env.MAP_EN_TARGET || "zh-CN",
  MAP_PT_TARGET: process.env.MAP_PT_TARGET || "en-US",
  MAP_ZH_TARGET: process.env.MAP_ZH_TARGET || "pt-BR",
  ENABLE_AUDIO_OUTPUT:
    typeof process.env.ENABLE_AUDIO_OUTPUT === "string"
      ? process.env.ENABLE_AUDIO_OUTPUT
      : "true",
  REALTIME_WS: process.env.REALTIME_WS || "ws://localhost:3001",
  PUPPETEER_HEADLESS:
    process.env.PUPPETEER_HEADLESS ?? (process.env.DISPLAY ? "false" : "new"),
};

async function readEnvFile() {
  try {
    const raw = await fs.readFile(ENV_PATH, "utf8");
    const map = {};
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim();
      if (key) map[key] = value.replace(/^"|"$/g, "");
    }
    return map;
  } catch {
    return {};
  }
}

async function writeEnvFile(updates) {
  const existingRaw = await fs
    .readFile(ENV_PATH, "utf8")
    .catch(() => "");
  const lines = existingRaw ? existingRaw.split(/\r?\n/) : [];

  const updatedKeys = new Set();
  const out = lines.map((line) => {
    const eq = line.indexOf("=");
    if (eq === -1) return line; // keep comments/empty/invalid
    const key = line.slice(0, eq).trim();
    if (Object.prototype.hasOwnProperty.call(updates, key)) {
      updatedKeys.add(key);
      const value = String(updates[key] ?? "");
      return `${key}=${value}`;
    }
    return line;
  });

  for (const key of Object.keys(updates)) {
    if (!updatedKeys.has(key)) {
      out.push(`${key}=${String(updates[key] ?? "")}`);
    }
  }

  const finalContent = out.join("\n").trimEnd() + "\n";
  await fs.writeFile(ENV_PATH, finalContent, "utf8");
}

function sanitizePayload(body) {
  const cfg = {};
  if (typeof body.MEET_URL === "string") cfg.MEET_URL = body.MEET_URL.trim();
  if (typeof body.SOURCE_LANG === "string") cfg.SOURCE_LANG = body.SOURCE_LANG.trim();
  if (typeof body.TARGET_LANG === "string") cfg.TARGET_LANG = body.TARGET_LANG.trim();
  if (typeof body.LANG_A === "string") cfg.LANG_A = body.LANG_A.trim();
  if (typeof body.LANG_B === "string") cfg.LANG_B = body.LANG_B.trim();
  if (typeof body.REALTIME_WS === "string") cfg.REALTIME_WS = body.REALTIME_WS.trim();
  if (typeof body.PUPPETEER_HEADLESS === "string")
    cfg.PUPPETEER_HEADLESS = body.PUPPETEER_HEADLESS.trim();
  if (typeof body.ENABLE_AUDIO_OUTPUT === "boolean")
    cfg.ENABLE_AUDIO_OUTPUT = body.ENABLE_AUDIO_OUTPUT ? "true" : "false";
  else if (typeof body.ENABLE_AUDIO_OUTPUT === "string")
    cfg.ENABLE_AUDIO_OUTPUT = body.ENABLE_AUDIO_OUTPUT === "false" ? "false" : "true";
  if (typeof body.BIDI_ENABLED === "boolean")
    cfg.BIDI_ENABLED = body.BIDI_ENABLED ? "true" : "false";
  else if (typeof body.BIDI_ENABLED === "string")
    cfg.BIDI_ENABLED = body.BIDI_ENABLED === "true" ? "true" : "false";
  if (typeof body.TRI_ENABLED === "boolean")
    cfg.TRI_ENABLED = body.TRI_ENABLED ? "true" : "false";
  else if (typeof body.TRI_ENABLED === "string")
    cfg.TRI_ENABLED = body.TRI_ENABLED === "true" ? "true" : "false";
  if (typeof body.MAP_EN_TARGET === "string") cfg.MAP_EN_TARGET = body.MAP_EN_TARGET.trim();
  if (typeof body.MAP_PT_TARGET === "string") cfg.MAP_PT_TARGET = body.MAP_PT_TARGET.trim();
  if (typeof body.MAP_ZH_TARGET === "string") cfg.MAP_ZH_TARGET = body.MAP_ZH_TARGET.trim();
  return cfg;
}

const app = express();
app.use(express.json({ limit: "1mb" }));

let serverProc = null;
let botProc = null;
function serverRunning() {
  return !!(serverProc && serverProc.exitCode === null && !serverProc.killed);
}
function botRunning() {
  return !!(botProc && botProc.exitCode === null && !botProc.killed);
}

app.get("/api/server/status", (_req, res) => {
  res.json({ running: serverRunning(), pid: serverProc?.pid || null });
});

app.get("/api/bot/status", (_req, res) => {
  res.json({ running: botRunning(), pid: botProc?.pid || null });
});

app.post("/api/server/start", async (_req, res) => {
  try {
    if (serverRunning()) return res.json({ started: true, pid: serverProc.pid });
    serverProc = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: __cwd,
      env: { ...process.env },
      stdio: "ignore",
      detached: false,
    });
    serverProc.on("exit", (code, signal) => {
      serverProc = null;
      console.log(`[UI] servidor finalizado: code=${code} signal=${signal}`);
    });
    return res.json({ started: true, pid: serverProc.pid });
  } catch (e) {
    console.error("/api/server/start error:", e);
    return res.status(500).json({ error: "Falha ao iniciar servidor" });
  }
});

app.post("/api/server/stop", async (_req, res) => {
  try {
    if (!serverRunning()) return res.json({ stopped: true });
    serverProc.kill("SIGTERM");
    return res.json({ stopped: true });
  } catch (e) {
    console.error("/api/server/stop error:", e);
    return res.status(500).json({ error: "Falha ao parar servidor" });
  }
});

app.post("/api/server/restart", async (_req, res) => {
  try {
    if (serverRunning()) serverProc.kill("SIGTERM");
    serverProc = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: __cwd,
      env: { ...process.env },
      stdio: "ignore",
      detached: false,
    });
    serverProc.on("exit", (code, signal) => {
      serverProc = null;
      console.log(`[UI] servidor finalizado: code=${code} signal=${signal}`);
    });
    return res.json({ restarted: true, pid: serverProc.pid });
  } catch (e) {
    console.error("/api/server/restart error:", e);
    return res.status(500).json({ error: "Falha ao reiniciar servidor" });
  }
});

app.post("/api/bot/start", async (_req, res) => {
  try {
    if (botRunning()) return res.json({ started: true, pid: botProc.pid });
    botProc = spawn(process.execPath, [BOT_ENTRY], {
      cwd: __cwd,
      env: { ...process.env, PUPPETEER_HEADLESS: process.env.PUPPETEER_HEADLESS || "new" },
      stdio: "ignore",
      detached: false,
    });
    botProc.on("exit", (code, signal) => {
      botProc = null;
      console.log(`[UI] bot finalizado: code=${code} signal=${signal}`);
    });
    return res.json({ started: true, pid: botProc.pid });
  } catch (e) {
    console.error("/api/bot/start error:", e);
    return res.status(500).json({ error: "Falha ao iniciar bot" });
  }
});

app.post("/api/bot/stop", async (_req, res) => {
  try {
    if (!botRunning()) return res.json({ stopped: true });
    botProc.kill("SIGTERM");
    return res.json({ stopped: true });
  } catch (e) {
    console.error("/api/bot/stop error:", e);
    return res.status(500).json({ error: "Falha ao parar bot" });
  }
});

app.post("/api/bot/restart", async (_req, res) => {
  try {
    if (botRunning()) botProc.kill("SIGTERM");
    botProc = spawn(process.execPath, [BOT_ENTRY], {
      cwd: __cwd,
      env: { ...process.env, PUPPETEER_HEADLESS: process.env.PUPPETEER_HEADLESS || "new" },
      stdio: "ignore",
      detached: false,
    });
    botProc.on("exit", (code, signal) => {
      botProc = null;
      console.log(`[UI] bot finalizado: code=${code} signal=${signal}`);
    });
    return res.json({ restarted: true, pid: botProc.pid });
  } catch (e) {
    console.error("/api/bot/restart error:", e);
    return res.status(500).json({ error: "Falha ao reiniciar bot" });
  }
});

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/api/config", async (_req, res) => {
  const fileEnv = await readEnvFile();
  const result = { ...DEFAULTS, ...fileEnv };
  const filtered = {};
  for (const k of MANAGED_KEYS) filtered[k] = result[k] ?? "";
  res.json(filtered);
});

app.post("/api/config", async (req, res) => {
  try {
    const cfg = sanitizePayload(req.body || {});
    const updates = {};
    for (const key of MANAGED_KEYS) {
      if (Object.prototype.hasOwnProperty.call(cfg, key)) updates[key] = cfg[key];
    }
    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: "Nenhum campo válido para atualizar." });
    }
    await writeEnvFile(updates);
    res.json({ success: true, updated: updates });
  } catch (err) {
    console.error("/api/config error:", err);
    res.status(500).json({ error: "Falha ao salvar configuração." });
  }
});

app.get("/", async (_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(`<!doctype html>
<html lang="pt-br">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Configuração do Bot (Meet)</title>
  <style>
    body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; margin: 24px; color: #111; background: #f5f5f7; }
    h1 { margin-bottom: 8px; }
    .card { max-width: 860px; border: 1px solid #ddd; border-radius: 12px; padding: 20px; background:#fff; box-shadow:0 8px 20px rgba(15,23,42,0.06); }
    label { display: block; font-weight: 600; margin-top: 14px; }
    input[type=text], select { width: 100%; padding: 10px; border: 1px solid #ccc; border-radius: 8px; }
    .row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    .actions { margin-top: 18px; display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
    button { background: #0b5fff; color: #fff; border: 0; padding: 10px 16px; border-radius: 8px; cursor: pointer; }
    button:disabled { opacity: .6; cursor: not-allowed; }
    .muted { color: #666; font-size: 14px; }
    .ok { color: #0a7b21; font-weight: 600; }
    .err { color: #b00020; font-weight: 600; }
    .section-title { margin-top:20px; margin-bottom:6px; font-size:18px; font-weight:600; }
    .section-sub { margin:0 0 8px; font-size:13px; color:#555; }
    .pill { display:inline-block; padding:2px 8px; border-radius:999px; font-size:11px; background:#eef; color:#334; margin-left:6px; }
    .test-area { margin-top:18px; padding-top:12px; border-top:1px dashed #ddd; }
    .test-output { margin-top:8px; padding:8px 10px; background:#f3f4f6; border-radius:8px; font-family:monospace; white-space:pre-wrap; font-size:13px; }
  </style>
</head>
<body>
  <h1>Configuração do Bot (Google Meet)</h1>
  <p class="muted">Edite e salve. O próximo start do bot usará essas configurações.</p>

  <div class="card">
    <div>
      <div class="section-title">Configuração básica</div>
      <p class="section-sub">Defina a sala do Google Meet e o par de idiomas principal para tradução direta.</p>
    </div>

    <label for="MEET_URL">Link da reunião (MEET_URL)</label>
    <input type="text" id="MEET_URL" placeholder="https://meet.google.com/abc-defg-hij" />

    <div class="row">
      <div>
        <label for="SOURCE_LANG">Idioma origem (SOURCE_LANG)</label>
        <select id="SOURCE_LANG">
          <option value="pt-BR">Português (pt-BR)</option>
          <option value="en-US">Inglês (en-US)</option>
          <option value="zh-CN">Chinês (zh-CN)</option>
        </select>
      </div>
      <div>
        <label for="TARGET_LANG">Idioma destino (TARGET_LANG)</label>
        <select id="TARGET_LANG">
          <option value="en-US">Inglês (en-US)</option>
          <option value="pt-BR">Português (pt-BR)</option>
          <option value="zh-CN">Chinês (zh-CN)</option>
        </select>
      </div>
    </div>

    <div style="margin-top:18px">
      <div class="section-title">Modos avançados</div>
      <p class="section-sub">Use apenas um modo por vez. Escolha <strong>modo básico</strong> (acima), <strong>bidirecional</strong> ou <strong>tri-direcional</strong>.</p>
    </div>

    <label style="margin-top:8px;display:block">
      <input type="checkbox" id="BIDI_ENABLED" /> Modo bidirecional (detecta e traduz A↔B)
      <span class="pill">A &harr; B</span>
    </label>

    <div class="row">
      <div>
        <label for="LANG_A">Idioma A (para detecção)</label>
        <select id="LANG_A">
          <option value="en-US">Inglês (en-US)</option>
          <option value="pt-BR">Português (pt-BR)</option>
          <option value="zh-CN">Chinês (zh-CN)</option>
        </select>
      </div>
      <div>
        <label for="LANG_B">Idioma B (para detecção)</label>
        <select id="LANG_B">
          <option value="zh-CN">Chinês (zh-CN)</option>
          <option value="en-US">Inglês (en-US)</option>
          <option value="pt-BR">Português (pt-BR)</option>
        </select>
      </div>
    </div>

    <label style="margin-top:8px;display:block">
      <input type="checkbox" id="TRI_ENABLED" /> Modo tri-direcional (pt-BR, en-US, zh-CN)
      <span class="pill">en-US / pt-BR / zh-CN</span>
    </label>
    <div class="row">
      <div>
        <label for="MAP_EN_TARGET">Se entrada for Inglês (en-US), traduzir para</label>
        <select id="MAP_EN_TARGET">
          <option value="pt-BR">Português (pt-BR)</option>
          <option value="zh-CN">Chinês (zh-CN)</option>
        </select>
      </div>
      <div>
        <label for="MAP_PT_TARGET">Se entrada for Português (pt-BR), traduzir para</label>
        <select id="MAP_PT_TARGET">
          <option value="en-US">Inglês (en-US)</option>
          <option value="zh-CN">Chinês (zh-CN)</option>
        </select>
      </div>
    </div>
    <div class="row">
      <div>
        <label for="MAP_ZH_TARGET">Se entrada for Chinês (zh-CN), traduzir para</label>
        <select id="MAP_ZH_TARGET">
          <option value="en-US">Inglês (en-US)</option>
          <option value="pt-BR">Português (pt-BR)</option>
        </select>
      </div>
      <div></div>
    </div>

    <div class="row">
      <div>
        <label for="REALTIME_WS">Servidor realtime (REALTIME_WS)</label>
        <input type="text" id="REALTIME_WS" placeholder="ws://localhost:3001" />
      </div>
      <div>
        <label for="PUPPETEER_HEADLESS">Puppeteer headless (PUPPETEER_HEADLESS)</label>
        <select id="PUPPETEER_HEADLESS">
          <option value="new">new (auto/headless moderno)</option>
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      </div>
    </div>

    <label>
      <input type="checkbox" id="ENABLE_AUDIO_OUTPUT" /> Reproduzir áudio na call (ENABLE_AUDIO_OUTPUT)
    </label>

    <div class="actions">
      <button id="saveBtn">Salvar</button>
      <button id="startBtn" type="button">Start servidor</button>
      <button id="stopBtn" type="button">Stop</button>
      <button id="restartBtn" type="button">Reiniciar</button>
      <span id="status" class="muted"></span>
    </div>

    <h2 style="margin-top:24px">Controles do Bot</h2>
    <div class="actions">
      <button id="startBotBtn" type="button">Start Bot</button>
      <button id="stopBotBtn" type="button">Stop Bot</button>
      <button id="restartBotBtn" type="button">Reiniciar Bot</button>
      <span id="botStatus" class="muted"></span>
    </div>

    <div class="test-area">
      <div class="section-title">Teste rápido de tradução (sem Meet)</div>
      <p class="section-sub">Envie um texto diretamente para o servidor de tradução para validar sua chave da OpenAI e os idiomas configurados.</p>
      <label for="TEST_TEXT">Texto de teste</label>
      <input type="text" id="TEST_TEXT" placeholder="Olá, este é um teste de tradução." />
      <div class="actions">
        <button id="testBtn" type="button">Traduzir agora</button>
        <span id="testStatus" class="muted"></span>
      </div>
      <div id="testOutput" class="test-output" style="display:none"></div>
    </div>
  </div>

  <script>
    async function loadConfig() {
      const res = await fetch('/api/config');
      const cfg = await res.json();
      for (const [k, v] of Object.entries(cfg)) {
        const el = document.getElementById(k);
        if (!el) continue;
        if (el.type === 'checkbox') {
          el.checked = String(v).toLowerCase() !== 'false';
        } else {
          el.value = v ?? '';
        }
      }
    }

    async function loadServerStatus() {
      const statusEl = document.getElementById('status');
      try {
        const res = await fetch('/api/server/status');
        const s = await res.json();
        statusEl.textContent = s.running ? ('Servidor rodando (pid=' + s.pid + ')') : 'Servidor parado';
        statusEl.className = s.running ? 'ok' : 'muted';
      } catch (e) {
        statusEl.textContent = 'Status indisponível';
        statusEl.className = 'err';
      }
    }

    async function loadBotStatus() {
      const statusEl = document.getElementById('botStatus');
      try {
        const res = await fetch('/api/bot/status');
        const s = await res.json();
        statusEl.textContent = s.running ? ('Bot rodando (pid=' + s.pid + ')') : 'Bot parado';
        statusEl.className = s.running ? 'ok' : 'muted';
      } catch (e) {
        statusEl.textContent = 'Status indisponível';
        statusEl.className = 'err';
      }
    }

    async function saveConfig() {
      const btn = document.getElementById('saveBtn');
      const status = document.getElementById('status');
      btn.disabled = true; status.textContent = 'Salvando...'; status.className='muted';
      try {
        const body = {
          MEET_URL: document.getElementById('MEET_URL').value.trim(),
          SOURCE_LANG: document.getElementById('SOURCE_LANG').value.trim(),
          TARGET_LANG: document.getElementById('TARGET_LANG').value.trim(),
          LANG_A: document.getElementById('LANG_A').value.trim(),
          LANG_B: document.getElementById('LANG_B').value.trim(),
          REALTIME_WS: document.getElementById('REALTIME_WS').value.trim(),
          PUPPETEER_HEADLESS: document.getElementById('PUPPETEER_HEADLESS').value,
          ENABLE_AUDIO_OUTPUT: document.getElementById('ENABLE_AUDIO_OUTPUT').checked,
          BIDI_ENABLED: document.getElementById('BIDI_ENABLED').checked,
          TRI_ENABLED: document.getElementById('TRI_ENABLED').checked,
          MAP_EN_TARGET: document.getElementById('MAP_EN_TARGET').value,
          MAP_PT_TARGET: document.getElementById('MAP_PT_TARGET').value,
          MAP_ZH_TARGET: document.getElementById('MAP_ZH_TARGET').value,
        };

        const res = await fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        if (!res.ok) throw new Error('Falha ao salvar');
        status.textContent = 'Configurações salvas.'; status.className='ok';
      } catch (e) {
        status.textContent = 'Erro ao salvar: ' + (e?.message || e);
        status.className='err';
      } finally {
        btn.disabled = false;
      }
    }

    function syncAdvancedModes() {
      const bidi = document.getElementById('BIDI_ENABLED');
      const tri = document.getElementById('TRI_ENABLED');
      bidi.addEventListener('change', () => {
        if (bidi.checked) tri.checked = false;
      });
      tri.addEventListener('change', () => {
        if (tri.checked) bidi.checked = false;
      });
    }

    async function startServer() {
      const res = await fetch('/api/server/start', { method: 'POST' });
      if (!res.ok) throw new Error('Falha ao iniciar');
      await loadServerStatus();
    }
    async function stopServer() {
      const res = await fetch('/api/server/stop', { method: 'POST' });
      if (!res.ok) throw new Error('Falha ao parar');
      await loadServerStatus();
    }
    async function restartServer() {
      const res = await fetch('/api/server/restart', { method: 'POST' });
      if (!res.ok) throw new Error('Falha ao reiniciar');
      await loadServerStatus();
    }

    async function startBot() {
      const res = await fetch('/api/bot/start', { method: 'POST' });
      if (!res.ok) throw new Error('Falha ao iniciar');
      await loadBotStatus();
    }
    async function stopBot() {
      const res = await fetch('/api/bot/stop', { method: 'POST' });
      if (!res.ok) throw new Error('Falha ao parar');
      await loadBotStatus();
    }
    async function restartBot() {
      const res = await fetch('/api/bot/restart', { method: 'POST' });
      if (!res.ok) throw new Error('Falha ao reiniciar');
      await loadBotStatus();
    }

    async function testTranslate() {
      const statusEl = document.getElementById('testStatus');
      const outEl = document.getElementById('testOutput');
      const text = document.getElementById('TEST_TEXT').value.trim() || 'Olá, este é um teste de tradução.';
      statusEl.textContent = 'Enviando para o servidor...';
      statusEl.className = 'muted';
      outEl.style.display = 'none';
      outEl.textContent = '';
      try {
        const cfgRes = await fetch('/api/config');
        const cfg = await cfgRes.json();
        const wsUrl = cfg.REALTIME_WS || 'ws://localhost:3001';
        const httpEndpoint = wsUrl.startsWith('wss') ? wsUrl.replace('wss://', 'https://') : wsUrl.replace('ws://', 'http://');
        const res = await fetch(httpEndpoint + '/translate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text,
            sourceLang: cfg.SOURCE_LANG,
            targetLang: cfg.TARGET_LANG,
            audio: false,
          }),
        });
        if (!res.ok) {
          throw new Error('HTTP ' + res.status);
        }
        const data = await res.json();
        if (!data.success) {
          throw new Error(data.error || 'Falha na tradução');
        }
        statusEl.textContent = 'Tradução recebida.';
        statusEl.className = 'ok';
        outEl.style.display = 'block';
        outEl.textContent = data.translatedText || '(sem texto de saída)';
      } catch (e) {
        statusEl.textContent = 'Erro no teste: ' + (e?.message || e);
        statusEl.className = 'err';
      }
    }

    document.getElementById('saveBtn').addEventListener('click', saveConfig);
    document.getElementById('startBtn').addEventListener('click', startServer);
    document.getElementById('stopBtn').addEventListener('click', stopServer);
    document.getElementById('restartBtn').addEventListener('click', restartServer);
    document.getElementById('startBotBtn').addEventListener('click', startBot);
    document.getElementById('stopBotBtn').addEventListener('click', stopBot);
    document.getElementById('restartBotBtn').addEventListener('click', restartBot);
    document.getElementById('testBtn').addEventListener('click', testTranslate);
    loadConfig();
    syncAdvancedModes();
    loadServerStatus();
    loadBotStatus();
    setInterval(loadServerStatus, 4000);
    setInterval(loadBotStatus, 4000);
  </script>
</body>
</html>`);
});

function listenWithFallback(port, maxAttempts = 5) {
  let attempts = 0;
  function tryListen(p) {
    const server = app
      .listen(p, '0.0.0.0')
      .once('listening', () => {
        console.log(`UI de configuração disponível em http://localhost:${p}`);
        console.log(`Edita e salva o .env em: ${ENV_PATH}`);
        app.set('ui_port', p);
      })
      .once('error', (err) => {
        if (err && err.code === 'EADDRINUSE' && attempts < maxAttempts) {
          attempts += 1;
          const next = p + 1;
          console.warn(`[UI] Porta ${p} em uso, tentando ${next}...`);
          tryListen(next);
        } else {
          console.error('[UI] Falha ao subir UI:', err.message || err);
          process.exit(1);
        }
      });
    return server;
  }
  return tryListen(port);
}

app.get('/_port', (req, res) => {
  res.json({ port: app.get('ui_port') || UI_PORT });
});

listenWithFallback(UI_PORT);
