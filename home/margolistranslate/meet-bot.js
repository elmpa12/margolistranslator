import "dotenv/config.js";
import puppeteer from "puppeteer";
import WebSocket from "ws";
import readline from "readline";

const MEET_URL =
  process.env.MEET_URL || "https://meet.google.com/xxxxxxxxxx"; // coloque sua sala real
const REALTIME_WS = process.env.REALTIME_WS || "ws://localhost:3001";
const SOURCE_LANG = process.env.SOURCE_LANG || "pt-BR";
const TARGET_LANG = process.env.TARGET_LANG || "en-US";
const WANT_AUDIO = process.env.ENABLE_AUDIO_OUTPUT !== "false";
const HEADLESS_ENV =
  process.env.PUPPETEER_HEADLESS ??
  (process.env.DISPLAY ? "false" : "new");

let ws;
let pageRef;
let wsReady = false;
let flushTimer;
let pendingSamples = 0;
let pendingBuffers = [];

const AUDIO_SAMPLES_THRESHOLD =
  Number(process.env.AUDIO_SAMPLES_THRESHOLD) || 48000; // ~1s @48kHz
const AUDIO_FLUSH_INTERVAL_MS =
  Number(process.env.AUDIO_FLUSH_INTERVAL_MS) || 1500;

function resetPendingAudio() {
  pendingSamples = 0;
  pendingBuffers = [];
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
}

function scheduleFlush() {
  if (flushTimer) {
    clearTimeout(flushTimer);
  }
  flushTimer = setTimeout(() => {
    void flushAudioBuffer();
  }, AUDIO_FLUSH_INTERVAL_MS);
}

async function flushAudioBuffer(force = false) {
  if (!pendingSamples) {
    return;
  }

  if (!wsReady && !force) {
    return;
  }

  const combined = Buffer.concat(pendingBuffers);
  const base64 = combined.toString("base64");
  const payload = JSON.stringify({
    type: "audio-chunk",
    data: base64,
    sourceLang: SOURCE_LANG,
    targetLang: TARGET_LANG,
  });

  try {
    if (wsReady) {
      ws.send(payload);
    }
  } catch (error) {
    console.error("[AUDIO] Falha ao enviar pacote:", error.message);
  } finally {
    resetPendingAudio();
  }
}

function ensureCliFallback() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  console.log(
    "\n[FALLBACK] Digite texto aqui para traduzir manualmente (Enter para enviar).\n"
  );

  rl.on("line", async (line) => {
    const text = line.trim();
    if (!text) {
      return;
    }

    const textPayload = {
      text,
      sourceLang: SOURCE_LANG,
      targetLang: TARGET_LANG,
      audio: WANT_AUDIO,
    };

    if (wsReady) {
      ws.send(
        JSON.stringify({
          type: "text",
          ...textPayload,
        })
      );
    } else {
      try {
        const httpEndpoint = REALTIME_WS.startsWith("wss")
          ? REALTIME_WS.replace("wss://", "https://")
          : REALTIME_WS.replace("ws://", "http://");
        const response = await fetch(`${httpEndpoint}/translate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(textPayload),
        });
        const data = await response.json();
        if (!data.success) {
          throw new Error(data.error || "Falha na tradução fallback");
        }
        await handleTranslationResult(data);
      } catch (error) {
        console.error("[FALLBACK] Erro ao traduzir texto:", error.message);
      }
    }
  });
}

async function ensureOverlay(page) {
  await page.evaluate(() => {
    if (document.getElementById("translation-overlay")) return;

    const container = document.createElement("div");
    container.id = "translation-overlay";
    container.style.position = "fixed";
    container.style.bottom = "16px";
    container.style.right = "16px";
    container.style.padding = "12px 16px";
    container.style.background = "rgba(0, 0, 0, 0.7)";
    container.style.color = "#fff";
    container.style.borderRadius = "12px";
    container.style.fontSize = "16px";
    container.style.fontFamily =
      "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
    container.style.zIndex = "999999";
    container.style.maxWidth = "320px";
    container.style.lineHeight = "1.4";
    container.style.pointerEvents = "none";
    container.textContent = "Tradutor aguardando áudio...";
    document.body.appendChild(container);
  });
}

async function updateOverlay(text) {
  if (!pageRef) return;
  await pageRef.evaluate((content) => {
    const element = document.getElementById("translation-overlay");
    if (!element) return;
    element.textContent = content;
  }, text);
}

async function playAudioOnPage({ base64Audio, format }) {
  if (!pageRef || !base64Audio) return;
  await pageRef.evaluate(
    ({ base64Audio: audio, format: fmt }) => {
      let element = document.getElementById("translation-audio");
      if (!element) {
        element = document.createElement("audio");
        element.id = "translation-audio";
        element.style.display = "none";
        document.body.appendChild(element);
      }
      element.src = `data:audio/${fmt};base64,${audio}`;
      element.play().catch((err) => {
        console.warn("Falha ao tocar áudio no Meet:", err);
      });
    },
    { base64Audio, format }
  );
}

async function handleTranslationResult(result) {
  if (!result) return;
  const { translatedText, audioData, audioFormat } = result;
  if (translatedText) {
    console.log(`[TRADUÇÃO] ${translatedText}`);
    await updateOverlay(translatedText);
  }

  if (WANT_AUDIO && audioData) {
    await playAudioOnPage({
      base64Audio: audioData,
      format: audioFormat || "wav",
    });
  }
}

async function setupWebSocket() {
  return new Promise((resolve) => {
    ws = new WebSocket(REALTIME_WS);

    ws.on("open", () => {
      wsReady = true;
      console.log("Conectado ao Realtime Server");
      resolve();
    });

    ws.on("message", async (raw) => {
      try {
        const payload = JSON.parse(raw.toString());
        if (payload.type === "error") {
          console.error("[REALTIME] Erro recebido:", payload.message);
          return;
        }

        if (
          payload.type === "audio-result" ||
          payload.type === "text-result"
        ) {
          await handleTranslationResult(payload);
        } else {
          console.log("[REALTIME] Mensagem desconhecida:", payload);
        }
      } catch (error) {
        console.error("[REALTIME] Falha ao processar mensagem:", error);
      }
    });

    ws.on("close", () => {
      wsReady = false;
      resetPendingAudio();
      console.warn("[REALTIME] Conexão encerrada. Fallback manual ativo.");
    });

    ws.on("error", (error) => {
      wsReady = false;
      console.error("[REALTIME] Erro de conexão:", error.message);
    });
  });
}

async function startBot() {
  await setupWebSocket();
  ensureCliFallback();

  let headless;
  if (HEADLESS_ENV === "false") {
    headless = false;
  } else if (HEADLESS_ENV === "true") {
    headless = true;
  } else {
    headless = HEADLESS_ENV;
  }

  console.log(`[BOT] Inicializando Puppeteer (headless="${headless}")`);

    const browser = await puppeteer.launch({
      headless,
      args: [
        "--use-fake-ui-for-media-stream",
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--use-fake-device-for-media-stream",
        "--autoplay-policy=no-user-gesture-required",
      ],
    });

    const page = await browser.newPage();
    pageRef = page;

    await page.goto(MEET_URL, { waitUntil: "networkidle2" });
    await new Promise((resolve) => setTimeout(resolve, 5000));
  await ensureOverlay(page);
  console.log("Entrando no Google Meet...");

  await page.exposeFunction("onMeetAudio", (audioChunk) => {
    try {
      const typed = Int16Array.from(audioChunk);
      pendingSamples += typed.length;
      pendingBuffers.push(Buffer.from(typed.buffer));

      if (pendingSamples >= AUDIO_SAMPLES_THRESHOLD) {
        void flushAudioBuffer();
      } else {
        scheduleFlush();
      }
    } catch (error) {
      console.error("[AUDIO] Falha ao enviar chunk:", error.message);
    }
  });

  await page.evaluate(() => {
    const ctx = new AudioContext();
    const processor = ctx.createScriptProcessor(4096, 1, 1);

    navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then((stream) => {
        const src = ctx.createMediaStreamSource(stream);
        processor.onaudioprocess = (event) => {
          const samples = event.inputBuffer.getChannelData(0);
          const pcm = new Int16Array(samples.length);
          for (let i = 0; i < samples.length; i += 1) {
            pcm[i] = Math.max(-1, Math.min(1, samples[i])) * 0x7fff;
          }
          window.onMeetAudio(Array.from(pcm));
        };

        src.connect(processor);
        processor.connect(ctx.destination);
      })
      .catch((error) => {
        console.error("Falha ao capturar áudio do Meet:", error);
      });
  });

  console.log("BOT FUNCIONANDO. Escutando e exibindo traduções.");
}

startBot().catch((error) => {
  console.error("Falha ao iniciar bot:", error);
  process.exit(1);
});
