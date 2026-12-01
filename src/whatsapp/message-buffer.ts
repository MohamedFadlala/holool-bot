import type { WASocket, WAMessage } from "@whiskeysockets/baileys";
import type { ImageAttachment } from "../utils/image-utils";

const DEBOUNCE_DELAY_MS = 10000; // 10 seconds

interface BufferEntry {
    timer: NodeJS.Timeout;
    texts: string[];
    images: ImageAttachment[];
    lastMsg: WAMessage;
    sock: WASocket;
}

type OnCompleteCallback = (
    remoteJid: string,
    combinedText: string,
    lastMsg: WAMessage,
    sock: WASocket,
    images: ImageAttachment[]
) => Promise<void>;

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

    /**
     * Buffer text and attachments from the same WhatsApp turn.
     */
    push(
        remoteJid: string,
        text: string,
        msg: WAMessage,
        sock: WASocket,
        onComplete: OnCompleteCallback,
        image?: ImageAttachment
    ): void {
        const existing = this.buffers.get(remoteJid);

        if (existing) {
            // Clear existing timer — user sent another message before it fired
            clearTimeout(existing.timer);
            existing.texts.push(text);
            if (image) existing.images.push(image);
            existing.lastMsg = msg;
            existing.timer = setTimeout(
                () => this.flush(remoteJid, onComplete),
                DEBOUNCE_DELAY_MS
            );
        } else {
            // First message from this user — start a new buffer
            const timer = setTimeout(
                () => this.flush(remoteJid, onComplete),
                DEBOUNCE_DELAY_MS
            );
            this.buffers.set(remoteJid, {
                timer,
                texts: [text],
                images: image ? [image] : [],
                lastMsg: msg,
                sock,
            });
        }
    }

    /**
     * Flush the buffer for a user: call the completion callback with
     * the combined message, then clean up.
     */
    private async flush(
        remoteJid: string,
        onComplete: OnCompleteCallback
    ): Promise<void> {
        const entry = this.buffers.get(remoteJid);
        if (!entry) return;

        // Remove from map immediately so new messages start fresh
        this.buffers.delete(remoteJid);

        const combinedText = entry.texts.filter(Boolean).join("\n\n---\n\n");

        // A second buffer can flush while the first model call is still running.
        // Process each chat in order so it sees the previous handoff's send result.
        const previous = this.responses.get(remoteJid) ?? Promise.resolve();
        const response = previous.then(async () => {
            try {
                await onComplete(remoteJid, combinedText, entry.lastMsg, entry.sock, entry.images);
            } catch (err) {
                console.error(`[MessageBuffer] Error flushing buffer for ${remoteJid}:`, err);
            }
        });
        this.responses.set(remoteJid, response);
        await response;
        if (this.responses.get(remoteJid) === response) this.responses.delete(remoteJid);
    }

    /**
     * Check if a user currently has buffered messages waiting.
     */
    hasPending(remoteJid: string): boolean {
        return this.buffers.has(remoteJid);
    }

    /**
     * Get the number of buffered texts for a user (0 if none).
     */
    pendingCount(remoteJid: string): number {
        const entry = this.buffers.get(remoteJid);
        return entry ? entry.texts.length : 0;
    }
}

export const messageBuffer = new MessageBuffer();
