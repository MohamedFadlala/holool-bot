import { once } from "node:events";
import { addAbortSignal } from "node:stream";
import { downloadContentFromMessage } from "@whiskeysockets/baileys";

type DownloadableMedia = Parameters<typeof downloadContentFromMessage>[0] & {
    fileLength?: number | { toNumber(): number } | null;
};

export async function downloadWhatsAppMedia(media: DownloadableMedia, type: "image" | "audio" | "document",
    maxBytes: number, label: string): Promise<Buffer> {
    if (Number(media.fileLength) > maxBytes) throw new Error(`${label} exceeds the download size limit.`);

    const signal = AbortSignal.timeout(20000);
    const download = downloadContentFromMessage(media, type, { options: { signal } });
    // Some Baileys versions do not forward the signal while opening the stream.
    const stream = await Promise.race([
        download.then(stream => signal.aborted ? stream.destroy() : addAbortSignal(signal, stream)),
        once(signal, "abort").then(() => { throw new Error(`${label} download timed out.`); })
    ]);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
        size += chunk.length;
        if (size > maxBytes) throw new Error(`${label} exceeds the download size limit.`);
        chunks.push(chunk);
    }
    if (!size) throw new Error(`WhatsApp returned empty ${label.toLowerCase()} data.`);
    return Buffer.concat(chunks, size);
}
