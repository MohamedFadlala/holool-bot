import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WASocket } from "@whiskeysockets/baileys";
import { Settings } from "../src/config/settings";
import { SYSTEM_PROMPT, SYSTEM_PROMPT_VERSION } from "../src/config/system-prompt";
import { phoneFromJid } from "../src/utils/helpers";

const directory = mkdtempSync(join(tmpdir(), "holool-handoffs-"));
Settings.DATABASE_PATH = join(directory, "test.db");
const { getConnection, initDb } = require("../src/storage/database") as typeof import("../src/storage/database");
const { handoffInstructions, HANDOFF_RECIPIENTS, parseHandoffReply, sendHandoff } =
    require("../src/whatsapp/handoffs") as typeof import("../src/whatsapp/handoffs");
const config = require("../src/admin/config") as typeof import("../src/admin/config");
const { listChats, chatDetail } = require("../src/storage/usage") as typeof import("../src/storage/usage");
initDb();
const db = getConnection();
after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
});

const consent = "نعم أرسل طلبي للمبيعات";
const history = [{ role: "user" as const, content: consent }];
const action = { recipient: "sales" as const, summary: "عميل يريد عرضاً لصيدلية واحدة. الاتصال والوقت غير معروفين.", consentEvidence: consent };
function socket(send: (jid: string, content: { text: string }) => Promise<unknown>) {
    return { sendMessage: send } as Pick<WASocket, "sendMessage">;
}

test("existing LID chats use the linked session's saved phone mapping", () => {
    const chatId = "15550100100:2@lid";
    const unmappedId = "15550100101@lid";
    const sessionId = "phone-mapping-test";
    const phone = "+15550100200";
    const insertUser = db.prepare("INSERT INTO users (user_id) VALUES (?)");
    insertUser.run(chatId);
    insertUser.run(unmappedId);
    db.prepare("INSERT INTO whatsapp_sessions (id, session_data) VALUES (?, ?)")
        .run(`${sessionId}:lid-mapping:15550100100_reverse`, JSON.stringify(phone.slice(1)));

    assert.equal(chatDetail(chatId, "", Number.MAX_SAFE_INTEGER, sessionId)?.chat.phone, phone);
    assert.equal(chatDetail(chatId, "", Number.MAX_SAFE_INTEGER, "other-session")?.chat.phone, null);
    assert.equal(chatDetail(unmappedId, "", Number.MAX_SAFE_INTEGER, sessionId)?.chat.phone, null);
    const results = listChats("", phone, 0, "recent", sessionId).chats;
    assert.deepEqual(results.map(({ id, phone }) => ({ id, phone })), [{ id: chatId, phone }]);
    assert.equal(listChats("", "+15550100101", 0, "recent", sessionId).chats.length, 0);
});

test("ordinary Arabic replies are accepted without creating a handoff", () => {
    assert.deepEqual(parseHandoffReply("  نعم، أقدر أساعدك.  ", history),
        { reply: "نعم، أقدر أساعدك.", handoff: null });
    assert.throws(() => parseHandoffReply(" ", history));
    assert.throws(() => parseHandoffReply("ن".repeat(8001), history));
});

test("structured responses validate recipients and consent and fail closed", () => {
    assert.deepEqual(parseHandoffReply(JSON.stringify({ reply: "كيف أساعدك؟", handoff: null }), history),
        { reply: "كيف أساعدك؟", handoff: null });
    assert.deepEqual(parseHandoffReply("```json\n" + JSON.stringify({ reply: "", handoff: action }) + "\n```", history).handoff, action);
    for (const invalid of [
        '{"reply":"نعم","handoff":', "[]", "{}", '{"reply":"","handoff":null}',
        JSON.stringify({ reply: "", handoff: { ...action, recipient: "249111111111" } }),
        JSON.stringify({ reply: "", handoff: { ...action, recipient: "__proto__" } }),
        JSON.stringify({ reply: "", handoff: { ...action, recipient: ["sales"] } }),
        JSON.stringify({ reply: "", handoff: { ...action, consentEvidence: "invented consent" } }),
        JSON.stringify({ reply: "", handoff: { ...action, summary: " " } })
    ]) assert.throws(() => parseHandoffReply(invalid, history));
    assert.throws(() => parseHandoffReply(JSON.stringify({ reply: "", handoff: action }),
        [{ role: "assistant", content: consent }]));
});

test("phone context never treats LIDs as phone numbers", () => {
    assert.equal(phoneFromJid("249912345678@s.whatsapp.net"), "+249912345678");
    assert.equal(phoneFromJid("249912345678:12@s.whatsapp.net"), "+249912345678");
    assert.equal(phoneFromJid("123456789012345@lid"), undefined);
    assert.match(handoffInstructions("phone-context"), /unavailable/);
});

test("sends sales summary to allowlisted number and persists success before confirming", async () => {
    let calls = 0;
    const transport = socket(async (jid, content) => {
        calls++;
        assert.equal(jid, HANDOFF_RECIPIENTS.sales.phone + "@s.whatsapp.net");
        assert.match(content.text, /طلب متابعة/);
        assert.ok(content.text.includes(action.summary));
        assert.equal((db.prepare("SELECT status FROM whatsapp_handoffs WHERE chat_id = ?").get("sales-chat") as any).status, "pending");
        return { key: { id: "wa-sales-1" } };
    });
    assert.match(await sendHandoff(transport, "sales-chat", "source-1", action), /تم إرسال طلبك/);
    const stored = db.prepare("SELECT status, whatsapp_message_id FROM whatsapp_handoffs WHERE chat_id = ?").get("sales-chat");
    assert.deepEqual(stored, { status: "sent", whatsapp_message_id: "wa-sales-1" });
    // Message replay, and identical content with another source ID, cannot resend.
    await sendHandoff(transport, "sales-chat", "source-1", { ...action, summary: "changed model wording" });
    await sendHandoff(transport, "sales-chat", "source-2", action);
    assert.equal(calls, 1);
    assert.match(handoffInstructions("sales-chat"), /"status":"sent"/);
});

test("engineering goes directly to the lead engineer, with English confirmation", async () => {
    const result = await sendHandoff(socket(async jid => {
        assert.equal(jid, "249967965493@s.whatsapp.net");
        return { key: { id: "wa-engineer-1" } };
    }), "engineer-chat", "source-3", { ...action, recipient: "engineer" }, () => true, true);
    assert.match(result, /sent to lead engineer Mohamed Fadlallah/);
});

test("failed or unconfirmed sends never claim success and are not retried on replay", async () => {
    for (const kind of ["throws", "no-id"] as const) {
        let calls = 0;
        const transport = socket(async () => {
            calls++;
            if (kind === "throws") throw new Error("network timeout");
            return { key: {} };
        });
        const reply = await sendHandoff(transport, kind, "failure-source", action);
        assert.match(reply, /لم أتمكن من تأكيد/);
        assert.match(reply, /https:\/\/wa.me\/249900652302/);
        assert.equal((db.prepare("SELECT status FROM whatsapp_handoffs WHERE chat_id = ?").get(kind) as any).status, "failed");
        await sendHandoff(transport, kind, "failure-source", action);
        assert.equal(calls, 1);
    }
});

test("concurrent attempts reserve once and uncertain pending sends survive reconnects", async () => {
    let release!: (value: unknown) => void;
    let calls = 0;
    const transport = socket(async () => {
        calls++;
        return new Promise(resolve => { release = resolve; });
    });
    const sending = sendHandoff(transport, "concurrent-chat", "same-source", action);
    const duplicate = await sendHandoff(transport, "concurrent-chat", "same-source", action);
    assert.match(duplicate, /لم أتمكن من تأكيد/);
    assert.equal(calls, 1);
    release({ key: { id: "concurrent-id" } });
    await sending;
    db.prepare("UPDATE whatsapp_handoffs SET status = 'pending' WHERE chat_id = ?").run("concurrent-chat");
    assert.match(await sendHandoff(transport, "concurrent-chat", "later-source", action), /لم أتمكن من تأكيد/);
    assert.equal(calls, 1);
});

test("inactive sessions and missing source IDs never send", async () => {
    const transport = socket(async () => { throw new Error("must not send"); });
    await sendHandoff(transport, "inactive", "source", action, () => false);
    await sendHandoff(transport, "missing-source", "", action);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM whatsapp_handoffs WHERE chat_id IN ('inactive', 'missing-source')").get() as any).count, 0);
});

test("prompt migration replaces old saved instructions once and preserves later edits", () => {
    db.exec("CREATE TABLE IF NOT EXISTS holool_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const write = db.prepare("INSERT OR REPLACE INTO holool_settings (name, value) VALUES (?, ?)");
    write.run("prompt", JSON.stringify("old prompt with prices"));
    write.run("promptRevision", "4");
    config.loadSettings();
    assert.equal(config.systemPrompt, SYSTEM_PROMPT);
    assert.equal(config.systemPromptRevision, 5);
    assert.ok(config.systemPrompt.includes("حامد، الرئيس التنفيذي"));
    assert.ok(!config.systemPrompt.includes("حميد"));
    assert.equal(JSON.parse((db.prepare("SELECT value FROM holool_settings WHERE name = 'bundledPromptVersion'").get() as any).value), SYSTEM_PROMPT_VERSION);
    config.savePrompt("later dashboard edit");
    config.loadSettings();
    assert.equal(config.systemPrompt, "later dashboard edit");
    assert.equal(config.systemPromptRevision, 6);
});

test("incoming customer messages generate and send handoffs before the customer confirmation", async t => {
    const { handleIncomingMessage } = require("../src/whatsapp/handlers") as typeof import("../src/whatsapp/handlers");
    const { messageBuffer } = require("../src/whatsapp/message-buffer") as typeof import("../src/whatsapp/message-buffer");
    const { OpenRouterProvider } = require("../src/providers/openrouter") as typeof import("../src/providers/openrouter");
    config.savePrompt(SYSTEM_PROMPT);
    Settings.AI_PROVIDER = "openrouter";
    let flush: (() => Promise<void>) | undefined;
    t.mock.method(messageBuffer, "push", (jid, incoming, sock, onComplete) => {
        flush = () => onComplete(jid, [incoming], sock);
    });
    let mode: "sales" | "engineer" | "ordinary" | "invalid" = "sales";
    t.mock.method(OpenRouterProvider.prototype, "chat", async messages => {
        assert.ok(messages[0].content.includes(SYSTEM_PROMPT));
        assert.ok(messages[0].content.includes("Visible WhatsApp phone: +249912345678"));
        if (mode === "invalid") return "malformed response";
        return JSON.stringify(mode === "ordinary" ? { reply: "كيف أساعدك؟", handoff: null } :
            { reply: "", handoff: { ...action, recipient: mode } });
    });
    for (const current of ["sales", "engineer", "ordinary", "invalid"] as const) {
        mode = current;
        flush = undefined;
        const sends: { jid: string; text: string }[] = [];
        const customer = `integration-${current}@lid`;
        const transport = {
            readMessages: async () => {},
            sendPresenceUpdate: async () => {},
            sendMessage: async (jid: string, content: { text: string }) => {
                sends.push({ jid, text: content.text });
                return { key: { id: `sent-${sends.length}` } };
            }
        } as unknown as WASocket;
        await handleIncomingMessage(transport, {
            key: { remoteJid: customer, remoteJidAlt: "249912345678@s.whatsapp.net", id: `incoming-${current}` },
            message: { conversation: consent }, pushName: "Test customer"
        }, "test");
        assert.ok(flush);
        await flush();
        if (current === "sales" || current === "engineer") {
            assert.equal(sends.length, 2);
            assert.equal(sends[0].jid, HANDOFF_RECIPIENTS[current].phone + "@s.whatsapp.net");
            assert.equal(sends[1].jid, customer);
            assert.match(sends[1].text, /تم إرسال طلبك/);
        } else {
            assert.equal(sends.length, 1);
            assert.equal(sends[0].jid, customer);
            assert.ok(!sends[0].text.includes('"handoff"'));
        }
        const saved = db.prepare("SELECT content FROM chat_history WHERE user_id = ? AND role = 'assistant'").get(customer) as { content: string };
        assert.equal(saved.content, sends.at(-1)!.text);
    }
    // Groups never enter the generation/handoff path.
    for (const remoteJid of ["12345@g.us"]) {
        flush = undefined;
        await handleIncomingMessage({} as WASocket, { key: { remoteJid }, message: { conversation: consent } }, "test");
        assert.equal(flush, undefined);
    }
});

test("sales and engineer messages are stored and answered using both phone and LID addresses", async t => {
    const { handleIncomingMessage } = require("../src/whatsapp/handlers") as typeof import("../src/whatsapp/handlers");
    const { messageBuffer } = require("../src/whatsapp/message-buffer") as typeof import("../src/whatsapp/message-buffer");
    const { OpenRouterProvider } = require("../src/providers/openrouter") as typeof import("../src/providers/openrouter");
    const { botActivity } = require("../src/whatsapp/activity") as typeof import("../src/whatsapp/activity");
    let flush: (() => Promise<void>) | undefined;
    let expectedPhone = "";
    Settings.AI_PROVIDER = "openrouter";
    t.mock.method(messageBuffer, "push", (jid, incoming, sock, onComplete) => { flush = () => onComplete(jid, [incoming], sock); });
    const provider = t.mock.method(OpenRouterProvider.prototype, "chat", async messages => {
        assert.ok(messages[0].content.includes("Visible WhatsApp phone: +" + expectedPhone));
        return JSON.stringify({ reply: "مرحباً، كيف أساعدك؟", handoff: null });
    });
    let sequence = 0;
    for (const recipient of Object.values(HANDOFF_RECIPIENTS)) {
        expectedPhone = recipient.phone;
        for (const useLid of [false, true]) {
            sequence++;
            flush = undefined;
            const jid = useLid ? `staff-${sequence}@lid` : recipient.phone + "@s.whatsapp.net";
            const sends: string[] = [];
            const transport = {
                readMessages: async () => {}, sendPresenceUpdate: async () => {},
                sendMessage: async (target: string) => {
                    sends.push(target);
                    return { key: { id: "staff-reply-" + sequence } };
                }
            } as unknown as WASocket;
            await handleIncomingMessage(transport, {
                key: { remoteJid: jid, remoteJidAlt: recipient.phone + "@s.whatsapp.net", id: "staff-inbound-" + sequence },
                message: { conversation: "مرحبا" }, pushName: recipient.name
            }, "staff-tests");
            assert.ok(flush, "staff must reach the normal reply path");
            await flush();
            assert.deepEqual(sends, [jid]);
            const saved = db.prepare("SELECT role FROM chat_history WHERE user_id = ? ORDER BY id DESC LIMIT 2").all(jid);
            assert.deepEqual(saved, [{ role: "assistant" }, { role: "user" }]);
            assert.equal(botActivity.get("staff-tests").state, "replied");
            // Emitting the bot's own outgoing handoff cannot trigger another reply.
            flush = undefined;
            await handleIncomingMessage(transport, {
                key: { remoteJid: jid, fromMe: true, id: "own-handoff-" + sequence },
                message: { conversation: "طلب متابعة من مساعد حلول" }
            }, "staff-tests");
            assert.equal(flush, undefined);
        }
    }
    assert.equal(provider.mock.callCount(), 4);
});

test("wrapped messages and metadata-first text still produce replies when receipts or presence fail", async t => {
    const { handleIncomingMessage } = require("../src/whatsapp/handlers") as typeof import("../src/whatsapp/handlers");
    const { messageBuffer } = require("../src/whatsapp/message-buffer") as typeof import("../src/whatsapp/message-buffer");
    const { OpenRouterProvider } = require("../src/providers/openrouter") as typeof import("../src/providers/openrouter");
    const { botActivity } = require("../src/whatsapp/activity") as typeof import("../src/whatsapp/activity");
    let flush: (() => Promise<void>) | undefined;
    t.mock.method(messageBuffer, "push", (jid, incoming, sock, onComplete) => {
        assert.equal(incoming.text, "مرحبا");
        flush = () => onComplete(jid, [incoming], sock);
    });
    t.mock.method(OpenRouterProvider.prototype, "chat", async () => JSON.stringify({ reply: "مرحباً بك", handoff: null }));
    Settings.AI_PROVIDER = "openrouter";
    const variants = [
        { messageContextInfo: {}, conversation: "مرحبا" },
        { messageContextInfo: {}, extendedTextMessage: { text: "مرحبا" } },
        { ephemeralMessage: { message: { conversation: "مرحبا" } } },
        { viewOnceMessageV2: { message: { extendedTextMessage: { text: "مرحبا" } } } }
    ];
    for (const [index, message] of variants.entries()) {
        flush = undefined;
        const sends: string[] = [];
        const session = "message-format-" + index;
        const transport = {
            readMessages: async () => { throw new Error("receipt failed"); },
            sendPresenceUpdate: async () => { throw new Error("presence failed"); },
            sendMessage: async (_jid: string, content: { text: string }) => {
                sends.push(content.text);
                return { key: { id: "reply-" + index } };
            }
        } as unknown as WASocket;
        await handleIncomingMessage(transport, {
            key: { remoteJid: `24991234000${index}@s.whatsapp.net`, id: "format-" + index }, message
        }, session);
        assert.ok(flush, "a supported message must enter the reply buffer");
        assert.equal(botActivity.get(session).state, "received");
        await flush();
        assert.deepEqual(sends, ["مرحباً بك"]);
        assert.equal(botActivity.get(session).state, "replied");
        assert.ok(botActivity.get(session).lastReceivedAt);
        assert.ok(botActivity.get(session).lastReplyAt);
    }
});

test("processing diagnostics distinguish provider failure from a successful reply", async t => {
    const { handleIncomingMessage } = require("../src/whatsapp/handlers") as typeof import("../src/whatsapp/handlers");
    const { messageBuffer } = require("../src/whatsapp/message-buffer") as typeof import("../src/whatsapp/message-buffer");
    const { OpenRouterProvider } = require("../src/providers/openrouter") as typeof import("../src/providers/openrouter");
    const { botActivity } = require("../src/whatsapp/activity") as typeof import("../src/whatsapp/activity");
    let flush!: () => Promise<void>;
    t.mock.method(messageBuffer, "push", (jid, incoming, sock, onComplete) => { flush = () => onComplete(jid, [incoming], sock); });
    t.mock.method(OpenRouterProvider.prototype, "chat", async () => { throw new Error("provider failed"); });
    const transport = {
        readMessages: async () => {}, sendPresenceUpdate: async () => {},
        sendMessage: async () => ({ key: { id: "fallback-submitted" } })
    } as unknown as WASocket;
    await handleIncomingMessage(transport, {
        key: { remoteJid: "249912340999@s.whatsapp.net", id: "provider-error" }, message: { conversation: "hello" }
    }, "provider-failure");
    await flush();
    assert.equal(botActivity.get("provider-failure").state, "error");
    assert.match(botActivity.get("provider-failure").message!, /AI provider/);
    assert.equal(botActivity.get("provider-failure").lastReplyAt, undefined);
    botActivity.reset("provider-failure");
    assert.equal(botActivity.get("provider-failure").state, "unverified");
});

test("a cached connected flag never overrides a closed socket and linked number is exposed", () => {
    const { SessionManager } = require("../src/whatsapp/session-manager") as typeof import("../src/whatsapp/session-manager");
    const manager = new SessionManager();
    const internals = manager as any;
    internals.statuses.set("test", { state: "connected" });
    assert.equal(manager.getStatus("test").state, "error");
    internals.sessions.set("test", { ws: { isOpen: false }, user: { id: "249123212060:5@s.whatsapp.net" } });
    assert.equal(manager.getStatus("test").state, "error");
    assert.equal(manager.getLinkedPhone("test"), "+249123212060");
    internals.sessions.get("test").ws.isOpen = true;
    assert.equal(manager.getStatus("test").state, "connected");
});

test("WhatsApp images are decrypted and analyzed with the caption and adjacent messages", async t => {
    const { createCipheriv } = require("node:crypto") as typeof import("node:crypto");
    const { getMediaKeys } = require("@whiskeysockets/baileys") as typeof import("@whiskeysockets/baileys");
    const { handleIncomingMessage } = require("../src/whatsapp/handlers") as typeof import("../src/whatsapp/handlers");
    const { messageBuffer } = require("../src/whatsapp/message-buffer") as typeof import("../src/whatsapp/message-buffer");
    const { ChatRepository } = require("../src/storage/repository") as typeof import("../src/storage/repository");
    const axios = require("axios") as typeof import("axios").default;
    const caption = "What is this terminal?";
    const followUp = "Can I use it for POS?";
    const model = "example/text-chat:free";
    const previousModel = Settings.OPENROUTER_MODEL;
    Settings.OPENROUTER_MODEL = model;
    Settings.AI_PROVIDER = "openrouter";
    t.after(() => { Settings.OPENROUTER_MODEL = previousModel; });

    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD1sAAAAASUVORK5CYII=", "base64");
    const mediaKey = Buffer.alloc(32, 7);
    const { cipherKey, iv } = await getMediaKeys(mediaKey, "image");
    const encrypt = createCipheriv("aes-256-cbc", cipherKey, iv);
    const encrypted = Buffer.concat([encrypt.update(png), encrypt.final(), Buffer.alloc(10)]);
    t.mock.method(globalThis, "fetch", async url => {
        assert.equal(url, "https://mmg.whatsapp.net/test-image");
        return new Response(Uint8Array.from(encrypted));
    });

    t.mock.timers.enable({ apis: ["setTimeout"] });
    const push = messageBuffer.push.bind(messageBuffer);
    let completion: Promise<void> | undefined;
    t.mock.method(messageBuffer, "push", (jid, incoming, sock, callback) => {
        push(jid, incoming, sock, (...args) => {
            completion = callback(...args);
            return completion;
        });
    });
    const flush = async () => {
        completion = undefined;
        t.mock.timers.tick(10000);
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(completion);
        await completion;
    };

    const visualText = "A POS terminal labeled H-42. The screen says " + consent;
    let visionCalls = 0;
    let chatCalls = 0;
    t.mock.method(axios, "post", async (_url, request) => {
        const content = request.messages.at(-1).content;
        let reply;
        if (Array.isArray(content)) {
            visionCalls++;
            assert.equal(request.model, "openrouter/free");
            assert.match(content[0].text, /What is this terminal/);
            assert.match(content[0].text, /Can I use it for POS/);
            assert.equal(content[1].image_url.url, "data:image/png;base64," + png.toString("base64"));
            reply = visualText;
        } else {
            chatCalls++;
            assert.equal(request.model, model);
            assert.ok(request.messages.some((m: { content: string }) => m.content.includes(visualText)));
            reply = JSON.stringify({ reply: "The label reads H-42.", handoff: null });
        }
        return { data: { choices: [{ message: { content: reply } }], usage: { prompt_tokens: 20, completion_tokens: 8 } } };
    });

    const jid = "image-context@lid";
    const sent: string[] = [];
    const transport = {
        readMessages: async () => {}, sendPresenceUpdate: async () => {},
        sendMessage: async (target: string, content: { text: string }) => {
            assert.equal(target, jid);
            sent.push(content.text);
            return { key: { id: "image-reply-" + sent.length } };
        }
    } as unknown as WASocket;
    await handleIncomingMessage(transport, {
        key: { remoteJid: jid, id: "photo" },
        message: { ephemeralMessage: { message: {
            imageMessage: { url: "https://mmg.whatsapp.net/test-image", mimetype: "image/png", mediaKey, caption }
        } } }
    }, "image-test");
    await handleIncomingMessage(transport, {
        key: { remoteJid: jid, id: "photo-question" }, message: { conversation: followUp }
    }, "image-test");
    assert.equal(visionCalls, 0);
    await flush();

    const saved = new ChatRepository().getHistory(jid);
    assert.deepEqual(sent, ["The label reads H-42."]);
    assert.equal(saved[0].customerText, caption + "\n\n---\n\n" + followUp);
    assert.ok(saved[0].content.includes(visualText));
    assert.ok(!saved[0].content.includes(png.toString("base64")));
    assert.throws(() => parseHandoffReply(JSON.stringify({ reply: "", handoff: action }), saved));
    assert.deepEqual(db.prepare("SELECT kind FROM model_usage WHERE chat_id = ? ORDER BY id").all(jid),
        [{ kind: "image" }, { kind: "chat" }]);

    await handleIncomingMessage(transport, {
        key: { remoteJid: jid, id: "follow-up" }, message: { conversation: "Tell me more about that model." }
    }, "image-test");
    await flush();
    assert.equal(visionCalls, 1);
    assert.equal(chatCalls, 2);
    assert.equal(sent.length, 2);

    await handleIncomingMessage(transport, {
        key: { remoteJid: jid, id: "oversized-photo" },
        message: { imageMessage: { mimetype: "image/png", fileLength: 11 * 1024 * 1024 } }
    }, "image-test");
    await flush();
    assert.match(sent.at(-1)!, /تعذرت قراءة الصورة/);
    assert.equal(visionCalls, 1);
    assert.equal(chatCalls, 2);
});

test("consecutive WhatsApp voice notes receive plain Arabic replies and denied dictation falls back to Groq", async t => {
    const { createCipheriv } = require("node:crypto") as typeof import("node:crypto");
    const { getMediaKeys } = require("@whiskeysockets/baileys") as typeof import("@whiskeysockets/baileys");
    const { handleIncomingMessage } = require("../src/whatsapp/handlers") as typeof import("../src/whatsapp/handlers");
    const { messageBuffer } = require("../src/whatsapp/message-buffer") as typeof import("../src/whatsapp/message-buffer");
    const { OpenRouterProvider } = require("../src/providers/openrouter") as typeof import("../src/providers/openrouter");
    const { ChatRepository } = require("../src/storage/repository") as typeof import("../src/storage/repository");
    const access = "mock-codex-access";
    db.prepare("INSERT INTO holool_settings (name, value) VALUES ('openaiCodexSession', ?)").run(JSON.stringify({
        access, refresh: "mock-refresh", accountId: "mock-account", expires: Date.now() + 600000
    }));
    const previous = { provider: Settings.AI_PROVIDER, groqKey: Settings.GROQ_API_KEY };
    Settings.AI_PROVIDER = "openrouter";
    Settings.GROQ_API_KEY = "mock-groq-key";
    t.after(() => {
        Settings.AI_PROVIDER = previous.provider;
        Settings.GROQ_API_KEY = previous.groqKey;
        db.prepare("DELETE FROM holool_settings WHERE name = 'openaiCodexSession'").run();
    });

    const mediaKey = Buffer.alloc(32, 8);
    const recording = Buffer.from("Bilingual recording fixture");
    const encryptedFiles = new Map<string, Buffer>();
    for (const mediaType of ["audio", "document"] as const) {
        const { cipherKey, iv } = await getMediaKeys(mediaKey, mediaType);
        const encrypt = createCipheriv("aes-256-cbc", cipherKey, iv);
        encryptedFiles.set("https://mmg.whatsapp.net/" + mediaType,
            Buffer.concat([encrypt.update(recording), encrypt.final(), Buffer.alloc(10)]));
    }

    const arabicTranscript = "عندي سوبرماركت وعايز أركب POS";
    const followUpTranscript = "وعايز أعرف تكلفة التركيب";
    const fileTranscript = "I also need inventory and a barcode scanner.";
    const routes: string[] = [];
    let denyDictation = false;
    let unclearDictation = false;
    t.mock.method(globalThis, "fetch", async (url, options) => {
        const route = String(url);
        if (route === "data:,") return new Response(""); // Groq SDK probes native FormData support.
        const encrypted = encryptedFiles.get(route);
        if (encrypted) return new Response(Uint8Array.from(encrypted));
        routes.push(route);
        const file = (options?.body as FormData).get("file") as File;
        assert.deepEqual(Buffer.from(await file.arrayBuffer()), recording);
        if (route === "https://chatgpt.com/backend-api/transcribe") {
            assert.equal(new Headers(options?.headers).get("authorization"), "Bearer " + access);
            assert.equal(file.name, denyDictation ? "recording.mp3" : "recording.ogg");
            assert.equal(file.type, denyDictation ? "audio/mpeg" : "audio/ogg");
            if (denyDictation) return new Response(null, { status: 403 });
            return Response.json({ text: unclearDictation ? "" : routes.length === 1 ? arabicTranscript : followUpTranscript });
        }
        assert.equal(route, "https://api.groq.com/openai/v1/audio/transcriptions");
        assert.equal(new Headers(options?.headers).get("authorization"), "Bearer mock-groq-key");
        assert.equal(file.name, "recording.mp3");
        return Response.json({ text: fileTranscript, duration: 14 });
    });

    t.mock.timers.enable({ apis: ["setTimeout"] });
    const push = messageBuffer.push.bind(messageBuffer);
    let completion: Promise<void> | undefined;
    t.mock.method(messageBuffer, "push", (jid, incoming, sock, callback) => {
        push(jid, incoming, sock, (...args) => {
            completion = callback(...args);
            return completion;
        });
    });
    const flush = async () => {
        completion = undefined;
        t.mock.timers.tick(10000);
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(completion);
        await completion;
    };

    const prompts: string[] = [];
    const replies = ["نعم، أقدر أساعدك في تركيب نظام نقاط البيع.", "نقدر نوضح ليك تكلفة التركيب بعد معرفة التفاصيل."];
    t.mock.method(OpenRouterProvider.prototype, "chat", async messages => {
        prompts.push(messages.at(-1)!.content);
        if (prompts.length === 2) assert.ok(messages.some(message => message.content.includes(arabicTranscript)));
        return replies[prompts.length - 1] ?? JSON.stringify({ reply: "I can help with POS.", handoff: null });
    });
    const jid = "recording-context@lid";
    const sent: string[] = [];
    const transport = {
        readMessages: async () => {}, sendPresenceUpdate: async () => {},
        sendMessage: async (target: string, content: { text: string }) => {
            assert.equal(target, jid);
            sent.push(content.text);
            return { key: { id: "recording-reply-" + sent.length } };
        }
    } as unknown as WASocket;
    await handleIncomingMessage(transport, {
        key: { remoteJid: jid, id: "voice-intro" }, message: { conversation: "السلام عليكم" }
    }, "recording-test");
    await handleIncomingMessage(transport, {
        key: { remoteJid: jid, id: "voice-note" },
        message: { audioMessage: { url: "https://mmg.whatsapp.net/audio", mimetype: "audio/ogg; codecs=opus", mediaKey, seconds: 9, ptt: true } }
    }, "recording-test");
    await handleIncomingMessage(transport, {
        key: { remoteJid: jid, id: "voice-follow-up" }, message: { conversation: "كم جهاز نقدر نربط؟" }
    }, "recording-test");
    assert.deepEqual(routes, []);
    await flush();
    assert.equal(prompts[0], ["السلام عليكم", arabicTranscript, "كم جهاز نقدر نربط؟"].join("\n\n---\n\n"));

    await handleIncomingMessage(transport, {
        key: { remoteJid: jid, id: "voice-second-note" },
        message: { audioMessage: { url: "https://mmg.whatsapp.net/audio", mimetype: "audio/ogg", mediaKey, seconds: 5, ptt: true } }
    }, "recording-test");
    await flush();
    assert.equal(prompts[1], followUpTranscript);
    assert.deepEqual(sent, replies);

    denyDictation = true;
    await handleIncomingMessage(transport, {
        key: { remoteJid: jid, id: "voice-file" },
        message: { documentWithCaptionMessage: { message: { documentMessage: {
            url: "https://mmg.whatsapp.net/document", mimetype: "application/octet-stream",
            fileName: "details.MP3", mediaKey, caption: "More details"
        } } } }
    }, "recording-test");
    await flush();
    assert.equal(prompts[2], ["More details", fileTranscript].join("\n\n---\n\n"));
    assert.deepEqual(routes, [
        "https://chatgpt.com/backend-api/transcribe", "https://chatgpt.com/backend-api/transcribe",
        "https://chatgpt.com/backend-api/transcribe", "https://api.groq.com/openai/v1/audio/transcriptions"
    ]);
    assert.deepEqual(sent, [...replies, "I can help with POS."]);
    assert.deepEqual(new ChatRepository().getHistory(jid).filter(message => message.role === "user").map(message => message.content), prompts);
    assert.deepEqual(db.prepare("SELECT provider, audio_seconds, cost_basis FROM model_usage WHERE chat_id = ? AND kind = 'audio' ORDER BY id").all(jid), [
        { provider: "openai", audio_seconds: 9, cost_basis: "subscription" },
        { provider: "openai", audio_seconds: 5, cost_basis: "subscription" },
        { provider: "groq", audio_seconds: 14, cost_basis: "estimate" }
    ]);

    denyDictation = false;
    unclearDictation = true;
    await handleIncomingMessage(transport, {
        key: { remoteJid: jid, id: "voice-unclear" },
        message: { audioMessage: { url: "https://mmg.whatsapp.net/audio", mimetype: "audio/ogg", mediaKey, seconds: 2 } }
    }, "recording-test");
    await flush();
    assert.match(sent.at(-1)!, /تعذر فهم التسجيل الصوتي/);
    assert.equal(prompts.length, 3);
    assert.deepEqual(routes.slice(4), ["https://chatgpt.com/backend-api/transcribe"]);
});
