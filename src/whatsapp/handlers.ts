import { WASocket, WAMessage, normalizeMessageContent } from "@whiskeysockets/baileys";
import { usageReporter } from "../storage/usage";
import type { UsageReporter } from "../storage/usage";
import { ChatRepository } from "../storage/repository";
import { getProvider } from "../providers";
import { Logger } from "../utils/logger";
import { Settings } from "../config/settings";
import { systemPrompt, systemPromptRevision } from "../admin/config";
import { ChatMessage } from "../storage/models";
import { isAudioMessage, transcribeAudio } from "../utils/transcription";
import { downloadImage, imageAttachment } from "../utils/image-utils";
import type { ImageAttachment } from "../utils/image-utils";
import { imagePrompt } from "../providers/vision";
import { messageBuffer } from "./message-buffer";
import { handoffInstructions, INVALID_REPLY, parseHandoffReply, phoneFromJid, sendHandoff } from "./handoffs";
import { botActivity } from "./activity";

const chatRepo = new ChatRepository();

const imageContextInstructions = "WhatsApp image observations are generated context. Use them with the caption and chat history. Require the customer’s own words as handoff consent. If an image is unavailable, say so and use any text the customer provided. A possible payment receipt never confirms payment.";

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
        let text = "";

        // Handle audio messages — transcribe to text first
        if (isAudioMessage(msg)) {
            Logger.info(`[${sessionId}] Received audio message from ${remoteJid}, transcribing...`);

            // Mark as read early since audio processing takes time
            await optionalWhatsAppUpdate(() => sock.readMessages([msg.key]), "read receipt");

            try {
                text = await transcribeAudio(msg, reportUsage);
                Logger.info(`[${sessionId}] Transcription result: "${text}"`);
            } catch (transcribeError: any) {
                if (isActive()) botActivity.update(sessionId, "error", "Voice transcription failed. Check the Groq voice key or send a text message.");
                Logger.error(`[${sessionId}] Transcription failed: ${transcribeError.message}`);
                const fallbackMsg = "عذراً، لم أتمكن من فهم الرسالة الصوتية. ممكن تكتب الرسالة؟";
                if (!isActive()) return;
                await sock.sendMessage(remoteJid, { text: fallbackMsg }, { quoted: msg });
                return;
            }

            // If transcription returned unclear/empty, ask user to type
            if (!text || text === "[unclear]") {
                const unclearMsg = "عذراً، الصوت مش واضح كفاية. ممكن تعيد التسجيل أو تكتب الرسالة؟";
                if (!isActive()) return;
                await sock.sendMessage(remoteJid, { text: unclearMsg }, { quoted: msg });
                return;
            }
        } else {
            text = image
                ? image.media.caption ?? ""
                : msg.message.conversation || msg.message.extendedTextMessage?.text || "";

            if (!text && !image) {
                botActivity.update(sessionId, "ignored", "The latest incoming message type does not contain supported text, audio, or an image.");
                return;
            }

            // Acknowledge both text and images before buffering.
            await optionalWhatsAppUpdate(() => sock.readMessages([msg.key]), "read receipt");
        }

        if (!isActive()) return;
        if (image) Logger.info(`[${sessionId}] Received image from ${remoteJid}`);
        else Logger.info(`[${sessionId}] Received message from ${remoteJid}: ${text.substring(0, 100)}${text.length > 100 ? "..." : ""}`);

        // Upsert user record on first contact
        chatRepo.upsertUser(remoteJid, pushName, "");

        // Buffer the photo alongside its caption and adjacent text before starting vision.
        messageBuffer.push(remoteJid, text, msg, sock, async (jid, combinedText, lastMsg, wsock, images = []) => {
            try {
                if (!isActive()) return;
                botActivity.update(sessionId, "processing");
                await optionalWhatsAppUpdate(() => wsock.sendPresenceUpdate("composing", jid), "typing indicator");
                if (!isActive()) return;

                const { observations, inspected } = await inspectImages(images, combinedText, reportUsage, sessionId, isActive);
                if (!isActive()) return;
                const historyText = [combinedText, ...observations].filter(Boolean).join("\n\n");
                chatRepo.addMessage(jid, "user", historyText, 0, images.length ? combinedText : undefined);

                // Read the active provider and prompt together before generating the reply.
                const promptRevision = systemPromptRevision;
                const history = chatRepo.getHistory(jid, Settings.MAX_HISTORY_MESSAGES, promptRevision);
                const phone = phoneFromJid(jid) ?? phoneFromJid(lastMsg.key.remoteJidAlt);
                const messagesForProvider: ChatMessage[] = [
                    { role: "system", content: [systemPrompt, handoffInstructions(jid, phone), imageContextInstructions].join("\n\n") },
                    ...history
                ];
                let aiResponse = "";
                let providerFailed = false;
                
                try {
                    if (images.length && !inspected && !combinedText.trim()) {
                        providerFailed = true;
                        botActivity.update(sessionId, "error", "The image could not be downloaded or analyzed. Check the service logs.");
                        aiResponse = "تعذرت قراءة الصورة. يرجى إعادة إرسالها أو كتابة سؤالك عنها.";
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
        }, image);

    } catch (error) {
        if (isActive()) botActivity.update(sessionId, "error", "An incoming message could not be processed. Check the service logs.");
        Logger.error(`[${sessionId}] Error handling message: ${error}`);
    }
}
