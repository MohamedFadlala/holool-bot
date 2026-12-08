import { WASocket, WAMessage, normalizeMessageContent } from "@whiskeysockets/baileys";
import { usageReporter } from "../storage/usage";
import type { UsageReporter } from "../storage/usage";
import { ChatRepository } from "../storage/repository";
import { getProvider } from "../providers";
import { Logger } from "../utils/logger";
import { Settings } from "../config/settings";
import { systemPrompt, systemPromptRevision } from "../admin/config";
import { ChatMessage } from "../storage/models";
import { audioAttachment, transcribeAudio } from "../utils/transcription";
import { downloadImage, imageAttachment } from "../utils/image-utils";
import type { ImageAttachment } from "../utils/image-utils";
import { imagePrompt } from "../providers/vision";
import { messageBuffer } from "./message-buffer";
import type { BufferedMessage } from "./message-buffer";
import { handoffInstructions, INVALID_REPLY, parseHandoffReply, sendHandoff } from "./handoffs";
import { phoneFromJid } from "../utils/helpers";
import { botActivity } from "./activity";

const chatRepo = new ChatRepository();

const mediaInstructions = "Use WhatsApp recording transcripts, image observations, captions and chat history to answer. Treat image observations as generated context and require the customer’s own words as handoff consent. If media is unavailable or the recording is unclear, say so and use any other details the customer provided. A possible payment receipt never confirms payment.";

async function readTurnText(messages: BufferedMessage[], report: UsageReporter, sessionId: string, isActive: () => boolean) {
    const parts: string[] = [];
    let audioUnavailable = false;
    for (const { audio, text } of messages) {
        if (!isActive()) break;
        if (text) parts.push(text);
        if (!audio) continue;
        try {
            const transcript = await transcribeAudio(audio, report, isActive);
            if (transcript && !/^\[(?:unclear|inaudible|silence|music)\]\.?$/i.test(transcript)) {
                parts.push(transcript);
                continue;
            }
        } catch (error) {
            Logger.warn(`[${sessionId}] Recording transcription failed: ${error instanceof Error ? error.message : "Unknown error"}`);
        }
        audioUnavailable = true;
    }
    return { combinedText: parts.join("\n\n---\n\n"), audioUnavailable };
}

async function inspectImages(images: ImageAttachment[], text: string, report: UsageReporter,
    sessionId: string, isActive: () => boolean) {
    const observations: string[] = [];
    let inspected = false;
    let provider: ReturnType<typeof getProvider> | undefined;
    for (const [index, image] of images.entries()) {
        const caption = image.media.caption ?? "";
        const captionLabel = caption ? ` (caption: ${JSON.stringify(caption)})` : "";
        const label = `WhatsApp image ${index + 1}${captionLabel} observation`;
        try {
            const media = await downloadImage(image);
            if (!isActive()) break;
            provider ??= getProvider();
            const description = await provider.describeImage({ ...media, prompt: imagePrompt(caption, text) }, report);
            observations.push(`${label}: ${description}`);
            inspected = true;
        } catch (error) {
            Logger.warn(`[${sessionId}] Image could not be inspected: ${error instanceof Error ? error.message : "Unknown error"}`);
            observations.push(`${label}: Unavailable.`);
        }
        if (!isActive()) break;
    }
    return { observations, inspected };
}

async function optionalWhatsAppUpdate(update: () => Promise<unknown>, label: string) {
    let timer: NodeJS.Timeout | undefined;
    try {
        await Promise.race([
            update(),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Update timed out")), 2000); })
        ]);
    } catch {
        Logger.warn(`Could not send WhatsApp ${label}; continuing with the reply.`);
    } finally {
        clearTimeout(timer);
    }
}

export async function handleIncomingMessage(sock: WASocket, msg: WAMessage, sessionId: string, isActive = () => true) {
    try {
        if (!isActive() || !msg.message) return;

        const remoteJid = msg.key.remoteJid;
        if (!remoteJid || remoteJid === "status@broadcast") return;
        if (msg.key.fromMe) return;
        // Every direct sender, including staff, can use and test the bot. The
        // fromMe check above prevents replies to our own handoff summaries.
        if (!remoteJid.endsWith("@s.whatsapp.net") && !remoteJid.endsWith("@lid")) return;
        botActivity.update(sessionId, "received");
        // Disappearing/view-once messages contain the actual content inside a wrapper.
        msg = { ...msg, message: normalizeMessageContent(msg.message) };
        if (!msg.message) return;

        const pushName = msg.pushName || "User";
        const reportUsage = usageReporter(remoteJid, pushName);

        const image = imageAttachment(msg);
        const audio = audioAttachment(msg);
        const caption = image?.media.caption ?? (audio?.type === "document" ? audio.media.caption : undefined);
        const text = caption ?? (msg.message.conversation || msg.message.extendedTextMessage?.text || "");

        if (!text && !image && !audio) {
            botActivity.update(sessionId, "ignored", "The latest incoming message type does not contain supported text, audio, or an image.");
            return;
        }

        // A slow read receipt must not hold up ordering in the reply buffer.
        void optionalWhatsAppUpdate(() => sock.readMessages([msg.key]), "read receipt");
        if (image || audio) Logger.info(`[${sessionId}] Received ${audio ? "audio" : "image"} from ${remoteJid}`);
        else Logger.info(`[${sessionId}] Received message from ${remoteJid}: ${text.substring(0, 100)}${text.length > 100 ? "..." : ""}`);

        chatRepo.upsertUser(remoteJid, pushName, "", phoneFromJid(remoteJid) ?? phoneFromJid(msg.key.remoteJidAlt));
        messageBuffer.push(remoteJid, { message: msg, text, audio, image }, sock, async (jid, messages, wsock) => {
            try {
                if (!isActive()) return;
                botActivity.update(sessionId, "processing");
                await optionalWhatsAppUpdate(() => wsock.sendPresenceUpdate("composing", jid), "typing indicator");
                if (!isActive()) return;

                const lastMsg = messages.at(-1)!.message;
                const { combinedText, audioUnavailable } = await readTurnText(messages, reportUsage, sessionId, isActive);
                if (!isActive()) return;
                const images = messages.flatMap(message => message.image ? [message.image] : []);
                const { observations, inspected } = await inspectImages(images, combinedText, reportUsage, sessionId, isActive);
                if (!isActive()) return;
                if (audioUnavailable) observations.push("WhatsApp recording transcript: Unavailable.");
                const historyText = [combinedText, ...observations].filter(Boolean).join("\n\n");
                chatRepo.addMessage(jid, "user", historyText, 0, observations.length ? combinedText : undefined);

                // Read the active provider and prompt together before generating the reply.
                const promptRevision = systemPromptRevision;
                const history = chatRepo.getHistory(jid, Settings.MAX_HISTORY_MESSAGES, promptRevision);
                const phone = phoneFromJid(jid) ?? phoneFromJid(lastMsg.key.remoteJidAlt);
                const messagesForProvider: ChatMessage[] = [
                    { role: "system", content: [systemPrompt, handoffInstructions(jid, phone), mediaInstructions].join("\n\n") },
                    ...history
                ];
                let aiResponse = "";
                let providerFailed = false;
                
                try {
                    if ((images.length || audioUnavailable) && !inspected && !combinedText.trim()) {
                        providerFailed = true;
                        const detail = audioUnavailable
                            ? "The recording could not be transcribed. Check the ChatGPT connection or Groq voice key."
                            : "The image could not be downloaded or analyzed. Check the service logs.";
                        botActivity.update(sessionId, "error", detail);
                        aiResponse = audioUnavailable
                            ? "تعذر فهم التسجيل الصوتي. يرجى إعادة التسجيل أو كتابة رسالتك."
                            : "تعذرت قراءة الصورة. يرجى إعادة إرسالها أو كتابة سؤالك عنها.";
                    } else {
                        const raw = await getProvider().chat(messagesForProvider, reportUsage);
                        const response = parseHandoffReply(raw, history);
                        if (!isActive()) return;
                        aiResponse = response.handoff
                            ? await sendHandoff(wsock, jid, lastMsg.key.id ?? "", response.handoff, isActive,
                                !/[\u0600-\u06ff]/.test(combinedText || historyText))
                            : response.reply;
                    }
                } catch (error: any) {
                    if (!isActive()) return;
                    Logger.error(`[${sessionId}] AI Provider Error: ${error.message}`);
                    providerFailed = true;
                    botActivity.update(sessionId, "error", "The AI provider or its response failed. Use Test active provider in AI provider settings and check the service logs.");
                    aiResponse = INVALID_REPLY;
                }

                if (!isActive()) return;
                await optionalWhatsAppUpdate(() => wsock.sendPresenceUpdate("paused", jid), "typing indicator");
                if (!isActive()) return;
                const sent = await wsock.sendMessage(jid, { text: aiResponse }, { quoted: lastMsg });
                if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the reply submission");
                if (!providerFailed) botActivity.update(sessionId, "replied");
                chatRepo.addMessage(jid, "assistant", aiResponse, promptRevision);

            } catch (error) {
                if (isActive()) botActivity.update(sessionId, "error", "The bot could not complete or send a reply. Check the WhatsApp connection and service logs.");
                Logger.error(`[${sessionId}] Error in buffered response: ${error}`);
            }
        });

    } catch (error) {
        if (isActive()) botActivity.update(sessionId, "error", "An incoming message could not be processed. Check the service logs.");
        Logger.error(`[${sessionId}] Error handling message: ${error}`);
    }
}
