import type { WAMessage } from "@whiskeysockets/baileys";
import Groq from "groq-sdk";
import { Settings } from "../config/settings";
import { transcribeWithCodex } from "../providers/codex";
import { hasCodexProfile } from "../providers/codex-auth";
import type { UsageReporter } from "../storage/usage";
import { Logger } from "./logger";
import { downloadWhatsAppMedia } from "./media-download";

const formats = {
    ogg: "audio/ogg", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav",
    webm: "audio/webm", flac: "audio/flac"
};
const extensions = new Map(Object.entries(formats).map(([extension, mime]) => [mime, extension]));
for (const [mime, extension] of [
    ["audio/opus", "ogg"], ["application/ogg", "ogg"], ["audio/mp3", "mp3"],
    ["audio/x-m4a", "m4a"], ["audio/aac", "m4a"], ["audio/wave", "wav"],
    ["audio/x-wav", "wav"], ["audio/x-flac", "flac"]
]) extensions.set(mime, extension);
const codexFormats = new Set(["ogg", "mp3", "m4a", "wav", "webm"]);
const dictationRejections = new Set([400, 401, 402, 403, 404, 413, 415, 422, 429, 503]);
const maxAudioBytes = 24_000_000;

function audioFormat(mimeType?: string | null, fileName?: string | null) {
    const mime = mimeType?.split(";", 1)[0].trim().toLowerCase();
    const extension = mime && mime !== "application/octet-stream"
        ? extensions.get(mime)
        : fileName?.split(".").at(-1)?.toLowerCase();
    return extension && Object.hasOwn(formats, extension) ? extension as keyof typeof formats : undefined;
}

export function audioAttachment(msg: WAMessage) {
    const audio = msg.message?.audioMessage;
    if (audio) return { media: audio, type: "audio" as const, extension: audioFormat(audio.mimetype) ?? "ogg" };
    const document = msg.message?.documentMessage;
    const extension = audioFormat(document?.mimetype, document?.fileName);
    if (document && extension) return { media: document, type: "document" as const, extension };
}

export type AudioAttachment = NonNullable<ReturnType<typeof audioAttachment>>;

export async function transcribeAudio(attachment: AudioAttachment, reportUsage?: UsageReporter,
    isActive = () => true): Promise<string> {
    const { media, type, extension } = attachment;
    const useCodex = codexFormats.has(extension) && hasCodexProfile();
    const apiKey = Settings.groqVoiceKey;
    if (!useCodex && !apiKey) throw new Error("Connect ChatGPT or configure a Groq voice key for this recording.");

    const buffer = await downloadWhatsAppMedia(media, type, maxAudioBytes, "Audio");
    if (!isActive()) return "";
    const file = new File([new Uint8Array(buffer)], `recording.${extension}`, { type: formats[extension] });
    const audioSeconds = attachment.type === "audio" ? attachment.media.seconds ?? undefined : undefined;
    if (useCodex) {
        try {
            const text = await transcribeWithCodex(file);
            reportUsage?.({ provider: "openai", model: "ChatGPT dictation", kind: "audio",
                audioSeconds, costBasis: "subscription" });
            return text;
        } catch (error) {
            const status = (error as { status?: number })?.status;
            if (!apiKey || !status || !dictationRejections.has(status)) throw error;
            if (!isActive()) return "";
            Logger.warn(`ChatGPT dictation declined the recording (HTTP ${status}); using the configured Groq voice key.`);
        }
    }

    const model = Settings.GROQ_MODEL;
    const freePlan = Settings.GROQ_FREE_PLAN_CONFIRMED && apiKey === Settings.GROQ_CHAT_API_KEY;
    const groq = new Groq({ apiKey, timeout: 45000, maxRetries: 1 });
    const transcript = await groq.audio.transcriptions.create({
        file, model, temperature: 0, response_format: "verbose_json"
    });
    const duration = (transcript as { duration?: number }).duration ?? audioSeconds;
    const hourlyRate = model === "whisper-large-v3-turbo" ? 0.04 : model === "whisper-large-v3" ? 0.111 : undefined;
    const costUsd = freePlan ? 0
        : hourlyRate != null && duration != null ? Math.max(10, duration) * hourlyRate / 3600 : undefined;
    reportUsage?.({
        provider: "groq", model, kind: "audio", audioSeconds: duration, costUsd,
        costBasis: freePlan ? "free" : "estimate"
    });
    return transcript.text.trim();
}
