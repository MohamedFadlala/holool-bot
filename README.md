# holool-bot

A WhatsApp bot with a local Holool dashboard for editing the system prompt, selecting an AI provider, and pairing a WhatsApp account through Baileys.

## Run locally

Use Node.js 22 or newer.

```sh
npm ci
npm run build
npm start
```

Open [Bot setup](http://127.0.0.1:3000).

1. Review the existing instructions under **System prompt**, or save your own.
2. Choose a provider under **AI provider**, follow its connection steps below, and select a cloud model. Run **Test active provider** to generate a test reply.
3. Under **WhatsApp**, select **Connect WhatsApp**. On your phone, open WhatsApp and go to **Linked devices → Link a device**, then scan the QR code shown in the dashboard.
4. Once the status reads **Connected**, send a message from another WhatsApp account to try the bot.

Use **Disconnect WhatsApp** to forget the saved device session. Reconnecting requires a new QR scan.

The connection banner distinguishes a linked WhatsApp connection from verified automatic replies. It shows the linked phone number, the last incoming message and successful reply in the current connection, and processing failures. A closed socket cannot report Connected. Send a text from a different WhatsApp account to verify replies, including either staff handoff number. Messages sent by the bot account itself are excluded. If messages never appear as received, check that the linked number matches the number being contacted. One tick on the sending phone indicates that WhatsApp has not delivered the message; two ticks with no reply requires checking message processing and the AI provider.

The **Active chat model** shows what the running bot will use for new replies. Use **Preview saved prompt** to try the saved instructions with that model without sending a WhatsApp message. When the system prompt changes, new replies use the customer's prior messages and assistant replies generated under the new prompt. The Chats dashboard keeps the full stored transcript.

## Internal WhatsApp handoffs

With WhatsApp connected, the bot can send an internal summary when a customer requests or agrees to follow-up:

- Ready-made purchases, quotes, demos and visits go to **عوض الكريم (Sales)** at **+249900652302**.
- Custom development, substantial modifications and integrations go to **محمد فضل الله (Lead engineer)** at **+249967965493**.

Destinations are restricted in code. The model selects the team and writes a summary; the application sends it through the linked WhatsApp account. It confirms submission only after WhatsApp returns a message ID. This confirms submission, not delivery, reading, or an appointment. Failures offer the team's direct number/link. Requests and send results are stored in SQLite; duplicate message IDs and identical pending/sent summaries are suppressed across restarts. Uncertain sends are not retried automatically. Staff can message and test the bot normally. The bot's own outgoing messages and group chats are excluded from automated replies. Dashboard prompt previews never send handoffs.

This release installs the supplied sales prompt (with CEO **حامد**) once, replacing any previously saved prompt and advancing its revision. Later dashboard edits remain in effect. The new handoff table is created automatically at startup.

The dashboard starts before you enter any API keys. Saved settings and WhatsApp sessions live in SQLite. holool-bot reconnects a saved WhatsApp session when it starts. The dashboard shows whether a provider key is saved. Leave its field blank to keep the saved key, or enter a replacement to rotate it.

- **OpenRouter Free** loads the current selection of free chat models. Its **Automatic** option picks an available free model. Enter an [OpenRouter API key](https://openrouter.ai/settings/keys).
- **Groq Free plan** offers Qwen 3.8 27B, GPT-OSS 20B, and GPT-OSS 120B. Confirm your organization's plan in [Groq Billing](https://console.groq.com/settings/billing). If `GROQ_API_KEY` is already configured, the dashboard can reuse it. You can use a separate `GROQ_CHAT_API_KEY` for chat.

- **Gemini Free tier** offers Gemini 3.5 Flash-Lite and 3.1 Flash-Lite. Use an API key from a [Google AI Studio](https://aistudio.google.com/api-keys) project on the Free tier.

- **OpenAI · ChatGPT plan** uses the Codex device-code flow and ChatGPT Responses transport described in [OpenClaw’s OpenAI authentication guide](https://docs.openclaw.ai/providers/openai/authentication). Select **Connect ChatGPT**, enter the one-time code on the OpenAI sign-in page, then choose a model from your account’s catalog and select **Save and activate**. Use **Refresh models** to update the catalog. The linked account’s ChatGPT/Codex allowance covers these requests. Sign-in stays on OpenAI’s page, and the bot keeps its OAuth session on the server. The usage dashboard records tokens and identifies these calls as ChatGPT plan usage. If OpenAI asks you to enable device-code authorization, turn it on in your ChatGPT security settings before retrying.

WhatsApp photos and JPEG, PNG, WebP, and GIF files sent as documents can be analyzed up to 10 MiB per image. The bot uses the caption, nearby messages, and conversation history to answer. Chat history stores the text observations. OpenRouter uses its free router for images, Groq uses Qwen 3.8 27B, and Gemini and ChatGPT use the selected model. The selected ChatGPT model must support image input.

WhatsApp voice notes and supported audio files sent as documents (Ogg, MP3, M4A, WAV, WebM, and FLAC) are transcribed up to 24 MB per recording. The bot uses the transcript, captions, and conversation history to answer. Chat history stores the transcript.

A linked ChatGPT account is tried first through the Codex client's dictation service for Ogg, MP3, M4A, WAV, and WebM. Availability depends on the linked account. Groq Whisper handles FLAC and is used when ChatGPT is disconnected or explicitly declines a recording. Use **Save Groq key for voice** to configure a Free-plan fallback while keeping the current chat provider. A dedicated `GROQ_API_KEY` in the environment takes precedence over the saved Groq key.

To link a WhatsApp account from the terminal, run `npm run start:linked` with the dashboard stopped.

## Docker

Copy `.env.example` to `.env` and run `docker compose up --build -d`. Compose publishes the dashboard to host loopback on port 3000.

## Chats and API usage

Open **Chats & usage** to view stored WhatsApp conversations and filter recorded API usage by date. The dashboard reads input, output, and total tokens from provider responses. Expand a conversation to see its model usage and transcript. Transcription usage records the provider and audio duration when available.

The chat list and an open conversation refresh automatically every five seconds while the page is visible. New messages are added without duplicating the transcript or discarding older messages you loaded.

OpenRouter's reported costs take precedence. Confirmed Free plans are recorded at $0.00. When a separate Groq voice key is used, Whisper estimates use Groq's published hourly rate and ten-second minimum. Unknown costs stay unpriced, and the dashboard does not reconstruct token usage for requests made before tracking was added. Provider tests are counted outside chats.

## Production

GitHub Actions builds pull requests and deploys verified commits from `main` to [bot.holoolsoftware.com](https://bot.holoolsoftware.com). Nginx terminates TLS and authenticates the dashboard. The Node process listens on server loopback and accepts the public HTTPS origin through `HOLOOL_PUBLIC_ORIGIN`. The deploy script switches releases after a build and restores the previous version if the service fails its health check.
