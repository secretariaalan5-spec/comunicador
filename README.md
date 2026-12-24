# Backstage Intercom — Push-to-Talk (PWA + WebRTC)

Sistema web de **intercomunicador em tempo real (Push-to-Talk / Rádio Comunicador)** para equipes técnicas em eventos ao vivo (igrejas, conferências, transmissões e teatro), projetado para uso no navegador do celular (Android e iOS) com fones de ouvido Bluetooth ou com fio.

## Características Principais

- **Áudio WebRTC P2P (malha full-duplex):** baixa latência entre participantes da mesma sala; vários operadores podem falar ao mesmo tempo quando acionam o PTT.
- **Otimizado para voz em ambientes barulhentos:** `echoCancellation: true`, `noiseSuppression: true`, `autoGainControl: true` e microfone sempre iniciado **mutado** (`track.enabled = false`).
- **Interface mobile-first em tema escuro de bastidores:** baixo brilho para não ofuscar operadores no escuro, botão PTT gigante com bloqueio de menu de contexto, animação ON-AIR com medidor real de voz (VU) e trava opcional **Mãos Livres**.
- **Feedback sonoro discreto:** bipes curtos gerados pela Web Audio API ao abrir e fechar o microfone (sem arquivos MP3 externos).
- **Screen Wake Lock:** mantém a tela acesa automaticamente enquanto o comunicador está aberto (com fallback seguro).
- **Reconexão automática:** recupera sinalização Socket.io e tenta ICE restart quando a conexão oscila no Wi-Fi ou 4G/5G.
- **PWA instalável:** `manifest.json`, ícones PNG e Service Worker (`sw.js`) prontos para instalar na tela inicial do Android e iOS.
- **PIN dinâmico por sala:** qualquer código de 3 a 24 caracteres cria ou entra na sala correspondente (suporte opcional a senha global via `GLOBAL_ACCESS_PIN`).

---

## Estrutura de Pastas

```text
COMUNICADOR/
├── client/                  # Frontend PWA (HTML + CSS + JS puro, sem build)
│   ├── index.html           # Interface (Tela de entrada + Sala PTT)
│   ├── config.js            # URL do servidor de sinalização e STUN padrão
│   ├── manifest.json        # Manifesto PWA
│   ├── sw.js                # Service Worker (cache do app shell)
│   ├── css/
│   │   └── styles.css       # Tema escuro mobile-first e estados ON-AIR
│   ├── js/
│   │   ├── app.js           # Controlador de UI, PTT, reconexão e Socket.io
│   │   ├── webrtc.js        # Motor WebRTC P2P mesh (full-duplex + ICE restart)
│   │   ├── qrcode.js        # Gerador de QR Code offline (MIT, qrcode-generator)
│   │   ├── audio-cues.js    # Bipes (Web Audio API) e nível de voz (VU)
│   │   └── wake-lock.js     # Screen Wake Lock API com re-aquisição
│   └── icons/
│       ├── icon.svg
│       ├── icon-192.png
│       └── icon-512.png
├── server/                  # Backend de Sinalização (Node.js + Express + Socket.io)
│   ├── index.js             # Servidor HTTP + salas em memória + relay WebRTC
│   ├── package.json
│   ├── .env.example         # Exemplo de variáveis de ambiente
│   └── .gitignore
└── README.md
```

---

## Passo 1 — Rodar Localmente (Computador)

Requisito: **Node.js 18+** instalado.

1. Abra o terminal na pasta `server` e instale as dependências:
   ```bash
   cd server
   npm install
   ```
2. Inicie o servidor:
   ```bash
   npm start
   ```
3. Abra **`http://localhost:3000`** em **duas abas** (ou dois navegadores):
   - Aba 1: Nome `Diretor`, PIN `CULTO24` → **Entrar na Sala**
   - Aba 2: Nome `Câmera 1`, PIN `CULTO24` → **Entrar na Sala**
4. Verifique a saúde do servidor em **`http://localhost:3000/health`**.

> Por padrão (`SERVE_CLIENT=true`), o próprio servidor Node entrega a pasta `client/`, facilitando testes locais.

---

## Passo 2 — Testar nos Celulares com HTTPS (Sem Hospedar Ainda)

Navegadores móveis (Chrome no Android e Safari no iOS) **bloqueiam o microfone em `http://192.168.x.x`**. Para testar direto no celular apontando para seu computador, abra um túnel HTTPS temporário em outro terminal:

### Opção A: Cloudflare Quick Tunnel (gratuito e sem cadastro)
```bash
cloudflared tunnel --url http://localhost:3000
```
Ele mostrará uma URL `https://xxxx.trycloudflare.com`. Abra esse link nos celulares e entre com o mesmo PIN.

### Opção B: ngrok
```bash
ngrok http 3000
```
Copie a URL `https://xxxx.ngrok-free.app` exibida e abra nos celulares.

---

## Passo 3 — Hospedar Gratuitamente com HTTPS em Produção

A arquitetura separa o **frontend PWA (Vercel)** e o **servidor de sinalização (Render ou Railway)**.

### 3.1. Publicar o Servidor (`server/`) no Render
1. Suba esta pasta para um repositório no **GitHub**.
2. Acesse [render.com](https://render.com) → **New +** → **Web Service** e conecte seu repositório.
3. Configure:
   - **Root Directory:** `server`
   - **Runtime:** `Node`
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** `Free`
4. Em **Environment Variables**, adicione:
   - `SERVE_CLIENT` = `false`
   - `CORS_ORIGIN` = `https://seu-projeto.vercel.app` *(preencha após criar o projeto na Vercel; pode usar `*` no primeiro teste)*
   - `GLOBAL_ACCESS_PIN` = *(opcional; se preencher, todo operador precisa informar essa senha em "Opções de servidor e acesso")*
5. Finalize o deploy e copie a URL HTTPS gerada (ex.: `https://backstage-intercom.onrender.com`).

> **Dica para cultos/eventos no plano gratuito do Render:** serviços gratuitos entram em hibernação após ~15 min sem uso. Abra o link `/health` do servidor 5 minutos antes da passagem de som para "acordá-lo".
>
> **Alternativa:** no [Railway](https://railway.app), o processo é idêntico — defina Root Directory como `server` e start command `npm start`.

### 3.2. Publicar o Frontend (`client/`) na Vercel
1. Antes de enviar (ou editando direto no repositório), abra `client/config.js` e coloque a URL do seu servidor:
   ```js
   window.INTERCOM_CONFIG = {
     serverUrl: 'https://backstage-intercom.onrender.com',
     defaultIceServers: [
       { urls: 'stun:stun.l.google.com:19302' },
       { urls: 'stun:stun1.l.google.com:19302' },
       { urls: 'stun:stun2.l.google.com:19302' }
     ]
   };
   ```
   *(Também é possível passar dinamicamente pela URL: `https://seu-projeto.vercel.app/?server=https://backstage-intercom.onrender.com&pin=CULTO24`.)*
2. Faça commit/push para o GitHub.
3. Acesse [vercel.com](https://vercel.com) → **Add New → Project** e selecione o repositório.
4. Configure:
   - **Root Directory:** `client`
   - **Framework Preset:** `Other`
   - **Build Command:** *(vazio)*
   - **Output Directory:** *(vazio)*
5. Clique em **Deploy** e copie a URL HTTPS (ex.: `https://backstage-intercom.vercel.app`).
6. Volte ao Render e atualize `CORS_ORIGIN` com a URL exata da Vercel (sem barra no final).

---

## Passo 4 — Instalar como App (PWA) nos Celulares

### Android (Chrome)
1. Abra a URL HTTPS da Vercel no Chrome.
2. Toque no menu **`⋮`** → **Adicionar à tela inicial** (ou **Instalar app**).
3. O ícone **Intercom** abrirá em tela cheia como um app nativo.

### iOS (Safari)
1. Abra a URL HTTPS da Vercel **no Safari**.
2. Toque no botão **Compartilhar** → **Adicionar à Tela de Início** → **Adicionar**.
3. Use sempre com fones Bluetooth ou com fio para evitar microfonia nos bastidores.

---

## Dica Avançada — Servidor TURN para Redes Restritas (Wi-Fi + 4G/5G)

Em eventos onde todos estão no mesmo Wi-Fi, os servidores STUN gratuitos já bastam. Se alguns operadores estiverem no 4G/5G e outros no Wi-Fi corporativo/igreja com firewall rigoroso, configure um servidor TURN (ex.: Metered.ca ou Cloudflare TURN) na variável `ICE_SERVERS_JSON` do servidor:

```json
[
  { "urls": "stun:stun.l.google.com:19302" },
  {
    "urls": "turn:seu-servidor-turn.com:3478",
    "username": "SEU_USUARIO",
    "credential": "SUA_SENHA"
  }
]
```

Reinicie o servidor e os clientes receberão automaticamente a nova configuração ICE ao entrar na sala.

---

## Atalhos Úteis Durante o Evento

- **Botão PTT:** segure para falar, solte para mutar. Se o microfone estiver travado em **Mãos livres**, um toque no PTT destrava e muta.
- **Desktop:** a barra de espaço funciona como PTT quando você não estiver digitando em campos de texto.
- **Link rápido por sala:** compartilhe `https://seu-projeto.vercel.app/?pin=CULTO24` no grupo da equipe para já preencher o código da sala.
- **Convite dentro da sala (QR Code e WhatsApp):** toque em **Convidar** no topo da sala para exibir um QR Code gerado localmente (funciona até offline), enviar no WhatsApp com a mensagem pronta ou copiar o link com o PIN preenchido.
