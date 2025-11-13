# Instruções para agentes de IA neste repositório

Este projeto é um bot de tradução em tempo real para Google Meet, usando OpenAI e um servidor WebSocket/HTTP próprio. O fluxo principal é:

1. `realtime-server.js`: servidor HTTP + WebSocket que recebe texto/áudio, chama a API da OpenAI e devolve texto/áudio traduzido.
2. `meet-bot.js`: bot que roda via Puppeteer, entra no Google Meet, captura áudio do microfone, envia para o servidor realtime e sobrepõe o texto traduzido na página, opcionalmente tocando áudio.
3. `config-ui.js`: mini UI em Express que edita `.env`, controla start/stop do servidor e do bot, e faz um teste rápido de tradução via HTTP.

## Como rodar e testar

- Instalação de dependências: `npm install`
- Rodar apenas o servidor realtime: `npm run start:server` (porta padrão HTTP/WS: `3001`).
- Rodar apenas o bot do Meet: `npm run start:bot` (usa `MEET_URL`, `REALTIME_WS`, idiomas do `.env`).
- Rodar o bot em modo headless controlado por env: `npm run start:bot:headless` (define `PUPPETEER_HEADLESS=new`).
- Rodar apenas a UI de configuração: `npm run start:ui` (porta padrão `UI_PORT` ou `7654`).
- Subir tudo junto (UI + servidor + bot): `npm run start:all` ou `npm run start:all:headless`.
- Teste rápido sem Meet: use a UI em `config-ui.js` (rota `/`) e o botão "Teste rápido de tradução", que chama `POST /translate` no servidor realtime.

Não há testes automatizados neste repositório; para validar mudanças use chamadas HTTP/WS reais e a UI de configuração.

## Estrutura e responsabilidades principais

- `realtime-server.js`
  - Usa `express` + `ws` para expor:
    - `POST /translate`: recebe `{ text, sourceLang, targetLang, audio }` e retorna `{ success, translatedText, audioData?, audioFormat? }`.
    - Servidor WebSocket: aceita mensagens `"audio-chunk"` (áudio PCM16 base64) e `"text"` (texto bruto) e responde com `"audio-result"` ou `"text-result"`.
  - Centraliza a chamada à OpenAI via `OpenAI.responses.create`, usando dois modelos:
    - `MODEL_TTS` (padrão `gpt-4o-mini-tts`) quando precisa de texto + áudio.
    - `MODEL_TEXT` (padrão `gpt-4o-mini`) quando precisa apenas de texto.
  - Implementa três modos de roteamento de idioma, controlados por variáveis de ambiente:
    - **Básico** (padrão): `SOURCE_LANG` → `TARGET_LANG`.
    - **Bidirecional** (`BIDI_ENABLED=true`): detecta entre `LANG_A` e `LANG_B` e traduz A↔B.
    - **Tri-direcional** (`TRI_ENABLED=true`): detecta entre `en-US`, `pt-BR`, `zh-CN` e encaminha conforme `MAP_EN_TARGET`, `MAP_PT_TARGET`, `MAP_ZH_TARGET`.
  - Funções utilitárias `extractTextFromResponse` e `extractAudioFromResponse` percorrem `response.output[*].content[*]` para extrair texto e áudio do formato de Responses da OpenAI. Preserve este padrão ao trocar de modelo.

- `meet-bot.js`
  - Lê `MEET_URL`, `REALTIME_WS`, `SOURCE_LANG`, `TARGET_LANG`, `ENABLE_AUDIO_OUTPUT`, `PUPPETEER_HEADLESS` do ambiente.
  - Abre o Meet com Puppeteer, injeta um overlay (`#translation-overlay`) e um elemento `<audio id="translation-audio">` para exibir texto e tocar áudio.
  - Captura áudio do dispositivo local via `getUserMedia` + `ScriptProcessor`, converte para PCM16, bufferiza por amostras (`AUDIO_SAMPLES_THRESHOLD`) e tempo (`AUDIO_FLUSH_INTERVAL_MS`) e envia como mensagens `type: "audio-chunk"` via WS.
  - Mantém um fallback de linha de comando: se o WS não estiver disponível, usa HTTP `POST /translate` com `{ text, sourceLang, targetLang, audio }` e processa a resposta.
  - Ao receber `audio-result`/`text-result`, chama `handleTranslationResult`, que atualiza o overlay e opcionalmente toca áudio. Qualquer nova lógica de pós-processamento de tradução deve ser adicionada aqui.

- `config-ui.js`
  - UI em Express que edita `.env` diretamente via `/api/config` (GET/POST) e gerencia apenas as chaves listadas em `MANAGED_KEYS`.
  - Usa `readEnvFile`/`writeEnvFile` para preservar comentários e variáveis não gerenciadas.
  - Fornece endpoints para orquestrar processos locais:
    - `/api/server/start|stop|restart` para `realtime-server.js`.
    - `/api/bot/start|stop|restart` para `meet-bot.js`.
  - Expõe `/api/server/status` e `/api/bot/status` para mostrar se os processos estão rodando (PID e flag `running`).
  - Serve uma página HTML única com JS embutido que lê/escreve config, controla servidor/bot e faz teste rápido chamando `/translate` no servidor realtime.
  - Ao gerar novas configs, atualize `MANAGED_KEYS` e o formulário HTML/JS em sincronia.

## Convenções e padrões importantes

- O projeto usa módulos ES (`"type": "module"` em `package.json`). Sempre usar `import`/`export` e evitar `require`/`module.exports`.
- Comunicação entre bot e servidor:
  - WS: mensagens JSON com `type` obrigatório e campos adicionais (`data`, `text`, `sourceLang`, `targetLang`, `audio`, `voice`).
  - HTTP: requisições/JSON explícitos; não adicione campos sem atualizar os esquemas de ambos os lados.
- Modos de idioma: **não** misturar lógica de roteamento de idioma no bot; toda decisão de qual idioma traduzir para qual deve ficar em `realtime-server.js` para manter um único lugar de verdade.
- Manipulação de `.env` deve sempre passar por `readEnvFile`/`writeEnvFile` em `config-ui.js` para evitar sobrescrever comentários ou chaves desconhecidas.
- Logs seguem um padrão textual simples com prefixos (`[WS]`, `[REALTIME]`, `[AUDIO]`, `[BOT]`, `[UI]`, `[FALLBACK]`); mantenha esse estilo ao adicionar novos logs.

## Pontos de atenção para modificações

- Ao alterar o contrato de mensagens WS ou o payload de `/translate`, atualize:
  - Em `realtime-server.js`: parsing/validação e respostas WS/HTTP.
  - Em `meet-bot.js`: criação/envio das mensagens e interpretação das respostas.
  - Em `config-ui.js`: o teste rápido, que depende do formato de resposta de `/translate`.
- Qualquer mudança em modelos, nomes de variáveis de ambiente ou modos (bidi/tri) deve refletir na UI (`config-ui.js`) e na documentação embutida nas instruções enviadas ao modelo (strings de `instructions`).
- Tenha cuidado ao alterar o código de captura e bufferização de áudio em `meet-bot.js`: isso impacta latência e tamanho do pacote enviado ao servidor.
