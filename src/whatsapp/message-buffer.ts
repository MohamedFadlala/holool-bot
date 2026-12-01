import type { WASocket, WAMessage } from "@whiskeysockets/baileys";
import type { ImageAttachment } from "../utils/image-utils";
import type { AudioAttachment } from "../utils/transcription";

const DEBOUNCE_DELAY_MS = 10000;

export interface BufferedMessage {
    message: WAMessage;
    text: string;
    audio?: AudioAttachment;
    image?: ImageAttachment;
}

interface BufferEntry {
    timer: NodeJS.Timeout;
    messages: BufferedMessage[];
    sock: WASocket;
}

type OnCompleteCallback = (remoteJid: string, messages: BufferedMessage[], sock: WASocket) => Promise<void>;

class MessageBuffer {
    private buffers: Map<string, BufferEntry> = new Map();
    private responses: Map<string, Promise<void>> = new Map();

    cancel(socket: WASocket) {
        for (const [jid, entry] of this.buffers) {
            if (entry.sock !== socket) continue;
            clearTimeout(entry.timer);
            this.buffers.delete(jid);
        }
    }

    push(remoteJid: string, message: BufferedMessage, sock: WASocket, onComplete: OnCompleteCallback): void {
        const existing = this.buffers.get(remoteJid);
        const messages = existing?.sock === sock ? existing.messages : [];
        if (existing) clearTimeout(existing.timer);
        messages.push(message);
        const timer = setTimeout(() => this.flush(remoteJid, onComplete), DEBOUNCE_DELAY_MS);
        this.buffers.set(remoteJid, { timer, messages, sock });
    }

    private async flush(remoteJid: string, onComplete: OnCompleteCallback): Promise<void> {
        const entry = this.buffers.get(remoteJid);
        if (!entry) return;

        this.buffers.delete(remoteJid);

        // Process consecutive turns for a chat in order, including transcriptions and handoffs.
        const previous = this.responses.get(remoteJid) ?? Promise.resolve();
        const response = previous.then(async () => {
            try {
                await onComplete(remoteJid, entry.messages, entry.sock);
            } catch (err) {
                console.error(`[MessageBuffer] Error flushing buffer for ${remoteJid}:`, err);
            }
        });
        this.responses.set(remoteJid, response);
        await response;
        if (this.responses.get(remoteJid) === response) this.responses.delete(remoteJid);
    }

    hasPending(remoteJid: string): boolean {
        return this.buffers.has(remoteJid);
    }

    pendingCount(remoteJid: string): number {
        return this.buffers.get(remoteJid)?.messages.length ?? 0;
    }
}

export const messageBuffer = new MessageBuffer();
