import "dotenv/config.js";
import express from "express";
import http from "http";
import { WebSocketServer } from "ws";
import OpenAI from "openai";

const PORT = Number(process.env.PORT) || 3001;
const SOURCE_LANG = process.env.SOURCE_LANG || "pt-BR";
const TARGET_LANG = process.env.TARGET_LANG || "en-US";
const BIDI_ENABLED = String(process.env.BIDI_ENABLED || "false").toLowerCase() === "true";
const LANG_A = process.env.LANG_A || "en-US";
const LANG_B = process.env.LANG_B || "zh-CN";
const TRI_ENABLED = String(process.env.TRI_ENABLED || "false").toLowerCase() === "true";
const MAP_EN_TARGET = process.env.MAP_EN_TARGET || "zh-CN";
const MAP_PT_TARGET = process.env.MAP_PT_TARGET || "en-US";
const MAP_ZH_TARGET = process.env.MAP_ZH_TARGET || "pt-BR";
const TARGET_VOICE = process.env.TARGET_VOICE || "alloy";
const TARGET_AUDIO_FORMAT = process.env.TARGET_AUDIO_FORMAT || "wav";
const MODEL_TTS = process.env.OPENAI_MODEL_TTS || "gpt-4o-mini-tts";
const MODEL_TEXT = process.env.OPENAI_MODEL_TEXT || "gpt-4o-mini";

const app = express();
app.use(express.json({ limit: "15mb" }));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const client = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

if (!process.env.OPENAI_API_KEY) {
  console.warn(
    "[WARN] OPENAI_API_KEY não encontrado. Tradução não funcionará até definir."
  );
}

function extractTextFromResponse(response) {
  const candidates = response?.output ?? [];
  for (const candidate of candidates) {
    for (const content of candidate?.content ?? []) {
      if (content.type === "output_text") {
        return content.text;
      }
      if (content.type === "text") {
        return content.text;
      }
    }
  }
  return "";
}

function extractAudioFromResponse(response) {
  const candidates = response?.output ?? [];
  for (const candidate of candidates) {
    for (const content of candidate?.content ?? []) {
      if (content.type === "output_audio") {
        return content.audio.data;
      }
    }
  }
  return null;
}

async function translateAudioChunk({
  base64Pcm16,
  sourceLang,
  targetLang,
  voice,
}) {
  const response = await client.responses.create({
    model: MODEL_TTS,
    modalities: ["text", "audio"],
    audio: {
      voice: voice ?? TARGET_VOICE,
      format: TARGET_AUDIO_FORMAT,
    },
    instructions:
      TRI_ENABLED
        ? `Você é um intérprete simultâneo em uma call. Detecte se a fala está em en-US, pt-BR ou zh-CN. Se estiver em en-US, traduza para ${MAP_EN_TARGET}. Se estiver em pt-BR, traduza para ${MAP_PT_TARGET}. Se estiver em zh-CN, traduza para ${MAP_ZH_TARGET}. Retorne apenas a tradução no idioma alvo, com tom natural e profissional.`
        : BIDI_ENABLED
        ? `Você é um intérprete simultâneo em uma call. Detecte se o áudio está em ${LANG_A} ou ${LANG_B}. Se estiver em ${LANG_A}, traduza para ${LANG_B}. Se estiver em ${LANG_B}, traduza para ${LANG_A}. Preserve sentido, tom e fluidez natural.`
        : `Você é um intérprete simultâneo em uma call. Recebe áudio em ${sourceLang} e deve responder com a mesma mensagem traduzida para ${targetLang}, mantendo sentido natural e tom profissional. Resuma ruídos ou palavras truncadas quando necessário.`,
    input_audio: [
      {
        data: base64Pcm16,
        format: "pcm16",
      },
    ],
  });

  const translatedText = extractTextFromResponse(response);
  const audioData = extractAudioFromResponse(response);

  return {
    translatedText,
    audioData,
  };
}

async function translateText({
  text,
  sourceLang,
  targetLang,
  voice,
  includeAudio = false,
}) {
  const response = await client.responses.create({
    model: includeAudio ? MODEL_TTS : MODEL_TEXT,
    modalities: includeAudio ? ["text", "audio"] : ["text"],
    audio: includeAudio
      ? {
          voice: voice ?? TARGET_VOICE,
          format: TARGET_AUDIO_FORMAT,
        }
      : undefined,
    instructions:
      TRI_ENABLED
        ? `Detecte se o texto está em en-US, pt-BR ou zh-CN. Se estiver em en-US, traduza para ${MAP_EN_TARGET}. Se estiver em pt-BR, traduza para ${MAP_PT_TARGET}. Se estiver em zh-CN, traduza para ${MAP_ZH_TARGET}. Retorne somente a tradução no idioma alvo, mantendo sentido, tom e contexto.`
        : BIDI_ENABLED
        ? `Detecte se o texto está em ${LANG_A} ou ${LANG_B}. Se estiver em ${LANG_A}, traduza para ${LANG_B}. Se estiver em ${LANG_B}, traduza para ${LANG_A}. Preserve sentido, tom e contexto.`
        : `Traduza o texto do idioma ${sourceLang} para ${targetLang} preservando sentido, tom e contexto.`,
    input: [
      {
        role: "user",
        content: [
          {
            type: "input_text",
            text,
          },
        ],
      },
    ],
  });

  const translatedText = extractTextFromResponse(response);
  const audioData = includeAudio ? extractAudioFromResponse(response) : null;

  return {
    translatedText,
    audioData,
  };
}

app.post("/translate", async (req, res) => {
  try {
    const {
      text,
      sourceLang = SOURCE_LANG,
      targetLang = TARGET_LANG,
      voice = TARGET_VOICE,
      audio = false,
    } = req.body || {};

    if (!text) {
      return res.status(400).json({ error: "Campo 'text' é obrigatório." });
    }

    const result = await translateText({
      text,
      sourceLang,
      targetLang,
      voice,
      includeAudio: Boolean(audio),
    });

    return res.json({
      success: true,
      ...result,
      audioFormat: audio ? TARGET_AUDIO_FORMAT : null,
    });
  } catch (error) {
    console.error("Erro em /translate:", error);
    return res
      .status(500)
      .json({ error: "Falha ao traduzir texto", details: error.message });
  }
});

wss.on("connection", (socket) => {
  console.log("[WS] Bot do Meet conectado ao servidor realtime.");

  socket.on("message", async (rawMessage, isBinary) => {
    try {
      let payload;

      if (isBinary) {
        payload = {
          type: "audio-chunk",
          data: rawMessage.toString("base64"),
        };
      } else {
        payload = JSON.parse(rawMessage.toString());
      }

        if (payload.type === "audio-chunk") {
        if (!payload.data) {
          throw new Error("Mensagem do tipo audio-chunk sem campo data.");
        }

        console.log("[WS] Recebido audio-chunk (bytes base64):", payload.data.length);

        const result = await translateAudioChunk({
          base64Pcm16: payload.data,
            sourceLang: (BIDI_ENABLED || TRI_ENABLED) ? undefined : payload.sourceLang || SOURCE_LANG,
            targetLang: (BIDI_ENABLED || TRI_ENABLED) ? undefined : payload.targetLang || TARGET_LANG,
          voice: payload.voice || TARGET_VOICE,
        });

        console.log("[WS] Enviando audio-result para o bot.");

        socket.send(
          JSON.stringify({
            type: "audio-result",
            ...result,
            audioFormat: TARGET_AUDIO_FORMAT,
          })
        );
        return;
      }

        if (payload.type === "text") {
        if (!payload.text) {
          throw new Error("Mensagem do tipo text sem campo text.");
        }

        console.log("[WS] Recebido text:", payload.text);

        const result = await translateText({
          text: payload.text,
            sourceLang: (BIDI_ENABLED || TRI_ENABLED) ? undefined : payload.sourceLang || SOURCE_LANG,
            targetLang: (BIDI_ENABLED || TRI_ENABLED) ? undefined : payload.targetLang || TARGET_LANG,
          voice: payload.voice || TARGET_VOICE,
          includeAudio: Boolean(payload.audio),
        });

        console.log("[WS] Enviando text-result para o bot.");

        socket.send(
          JSON.stringify({
            type: "text-result",
            ...result,
            audioFormat: payload.audio ? TARGET_AUDIO_FORMAT : null,
          })
        );
        return;
      }

      throw new Error(`Tipo de mensagem desconhecido: ${payload.type}`);
    } catch (error) {
      console.error("Erro ao processar mensagem WS:", error);
      socket.send(
        JSON.stringify({
          type: "error",
          message: error.message,
        })
      );
    }
  });

  socket.on("close", () => {
    console.log("[WS] Bot desconectado.");
  });
});

server.listen(PORT, () => {
  console.log(`Servidor de tradução ON → http://localhost:${PORT}`);
  console.log(
    `Fallback de texto disponível em POST http://localhost:${PORT}/translate`
  );
});
