import { getConnection } from "./database";
import { ChatMessage } from "./models";

export class ChatRepository {
    upsertUser(userId: string, firstName: string = "", username: string = "", phone?: string): void {
        const db = getConnection();
        const stmt = db.prepare(`
            INSERT INTO users (user_id, first_name, username, message_count, phone_number)
            VALUES (?, ?, ?, 1, ?)
            ON CONFLICT(user_id) DO UPDATE SET
                first_name = excluded.first_name,
                username = excluded.username,
                phone_number = COALESCE(excluded.phone_number, users.phone_number),
                last_seen = CURRENT_TIMESTAMP,
                message_count = message_count + 1
        `);
        stmt.run(userId, firstName, username, phone ?? null);
    }

    getUserCount(): number {
        const db = getConnection();
        const row = db.prepare("SELECT COUNT(*) as cnt FROM users").get() as { cnt: number } | undefined;
        return row ? row.cnt : 0;
    }

    getTotalMessages(): number {
        const db = getConnection();
        const row = db.prepare("SELECT COALESCE(SUM(message_count), 0) as cnt FROM users").get() as { cnt: number } | undefined;
        return row ? row.cnt : 0;
    }

    getHistory(userId: string, maxMessages: number = 20, promptRevision: number | null = null): ChatMessage[] {
        const db = getConnection();
        const rows = db.prepare(`
            SELECT role, content, customer_text, created_at
            FROM chat_history
            WHERE user_id = ?
              AND (? IS NULL OR role = 'user' OR (role = 'assistant' AND prompt_revision = ?))
            ORDER BY created_at DESC, id DESC
            LIMIT ?
        `).all(userId, promptRevision, promptRevision, maxMessages) as { role: ChatMessage["role"]; content: string; customer_text: string | null; created_at: string }[];
        
        // Reverse to get chronological order
        rows.reverse();
        return rows.map(row => ({
            role: row.role,
            content: row.content,
            customerText: row.customer_text ?? undefined,
            created_at: row.created_at
        }));
    }

    addMessage(userId: string, role: ChatMessage["role"], content: string, promptRevision = 0, customerText?: string): void {
        const db = getConnection();
        db.prepare("INSERT INTO chat_history (user_id, role, content, prompt_revision, customer_text) VALUES (?, ?, ?, ?, ?)")
            .run(userId, role, content, promptRevision, customerText ?? null);
    }

    clearHistory(userId: string): void {
        const db = getConnection();
        const stmt = db.prepare("DELETE FROM chat_history WHERE user_id = ?");
        stmt.run(userId);
        console.log(`Cleared chat history for user ${userId}`);
    }
}
