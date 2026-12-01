import type { WAMessage } from "@whiskeysockets/baileys";
import { downloadWhatsAppMedia } from "./media-download";

const imageMimeTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const maxImageBytes = 10 * 1024 * 1024;

function normalizeMimeType(mimeType = "") {
    const value = mimeType.split(";")[0].trim().toLowerCase();
    return value === "image/jpg" ? "image/jpeg" : value;
}

export function imageAttachment(msg: WAMessage) {
    if (msg.message?.imageMessage) {
        return { media: msg.message.imageMessage, type: "image" as const };
    }
    const document = msg.message?.documentMessage;
    if (document && imageMimeTypes.has(normalizeMimeType(document.mimetype ?? ""))) {
        return { media: document, type: "document" as const };
    }
}

export type ImageAttachment = NonNullable<ReturnType<typeof imageAttachment>>;

export async function downloadImage({ media, type }: ImageAttachment): Promise<{ buffer: Buffer; mimeType: string }> {
    const mimeType = normalizeMimeType(media.mimetype || "image/jpeg");
    if (!imageMimeTypes.has(mimeType)) throw new Error("Unsupported image format.");
    const buffer = await downloadWhatsAppMedia(media, type, maxImageBytes, "Image");
    return { buffer, mimeType };
}
