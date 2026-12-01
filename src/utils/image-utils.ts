import { once } from "node:events";
import { addAbortSignal } from "node:stream";
import { downloadContentFromMessage } from "@whiskeysockets/baileys";
import type { WAMessage } from "@whiskeysockets/baileys";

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
    if (Number(media.fileLength) > maxImageBytes) throw new Error("Image exceeds the 10 MiB limit.");

    const signal = AbortSignal.timeout(20000);
    const download = downloadContentFromMessage(media, type, { options: { signal } });
    // Some Baileys versions do not forward the signal while opening the stream.
    const stream = await Promise.race([
        download.then(stream => signal.aborted ? stream.destroy() : addAbortSignal(signal, stream)),
        once(signal, "abort").then(() => { throw new Error("Image download timed out."); })
    ]);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
        size += chunk.length;
        if (size > maxImageBytes) throw new Error("Image exceeds the 10 MiB limit.");
        chunks.push(chunk);
    }
    if (!size) throw new Error("WhatsApp returned an empty image.");
    return { buffer: Buffer.concat(chunks, size), mimeType };
}
