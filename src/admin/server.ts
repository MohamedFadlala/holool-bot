import { readFileSync } from "node:fs";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { toBuffer } from "qrcode";
import { hasLinkedDevice } from "../whatsapp/auth-store";
import { sessionManager } from "../whatsapp/session-manager";
import { chatDetail, listChats, usageReporter, usageSummary } from "../storage/usage";
import { chatTopics, isChatTopic, saveChatTopic } from "../storage/chat-topics";
import { Settings } from "../config/settings";
import { codexStatus, disconnectCodex, hasCodexProfile, startCodexLogin } from "../providers/codex-auth";
import { listCodexModels } from "../providers/codex";
import { getProvider } from "../providers";
import { geminiModels } from "../providers/gemini";
import { groqModels } from "../providers/groq";
import { freeRouter, isFreeOpenRouterModel, listFreeOpenRouterModels } from "../providers/openrouter";
import { isAxiosError } from "axios";
import { providers, ProviderName, savePrompt, saveProvider, systemPrompt } from "./config";
import { HttpError, readBody } from "./http";
import { botActivity } from "../whatsapp/activity";
const whatsappSessionId = "default";

function whatsappStatus() {
    const status = sessionManager.getStatus(whatsappSessionId);
    if (status.state === "pairing") return { state: status.state, qrId: status.qrId };
    if (status.state === "error") return { ...status, hasLinkedDevice: hasLinkedDevice(whatsappSessionId) };
    return { ...status, linkedPhone: sessionManager.getLinkedPhone(whatsappSessionId), activity: botActivity.get(whatsappSessionId) };
}

const assets: Record<string, string> = {
    "/": "index.html",
    "/chats": "chats.html",
    "/chats.css": "chats.css",
    "/chats.js": "chats.js",
    "/dashboard.css": "dashboard.css",
    "/dashboard.js": "dashboard.js",
    "/whatsapp-status.js": "whatsapp-status.js",
    "/assets/holool-mark.webp": "assets/holool-mark.webp",
    "/assets/holool-logo.webp": "assets/holool-logo.webp",
    "/assets/holool-city.webp": "assets/holool-city.webp"
};
const types: Record<string, string> = {
    html: "text/html; charset=utf-8",
    css: "text/css; charset=utf-8",
    js: "text/javascript; charset=utf-8",
    webp: "image/webp"
};

function json(res: ServerResponse, result: object, status = 200) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(result));
}

function errorResponse(res: ServerResponse, error: unknown) {
    if (error instanceof HttpError) return json(res, { message: error.message }, error.status);
    if (error instanceof SyntaxError) return json(res, { message: "Invalid JSON." }, 400);
    console.error("holool-bot request failed:", error instanceof Error ? error.name : "UnknownError");
    json(res, { message: "The request failed. Check the service and try again." }, 500);
}

function snapshot() {
    const chatGPTConnected = hasCodexProfile();
    const groqVoiceConfigured = Boolean(Settings.groqVoiceKey);
    return {
        prompt: systemPrompt,
        activeProvider: Settings.AI_PROVIDER,
        activeModel: Settings[providers[Settings.AI_PROVIDER as ProviderName].model],
        groqFreePlanConfirmed: Settings.GROQ_FREE_PLAN_CONFIRMED,
        geminiFreePlanConfirmed: Settings.GEMINI_FREE_PLAN_CONFIRMED,
        voiceConfigured: chatGPTConnected || groqVoiceConfigured,
        groqVoiceConfigured,
        providers: Object.fromEntries(Object.entries(providers).map(([name, fields]) => [
            name, { model: Settings[fields.model], hasKey: fields.key ? Boolean(Settings[fields.key]) : chatGPTConnected }
        ]))
    };
}

async function modelChoices() {
    try {
        return { openrouter: await listFreeOpenRouterModels(), groq: groqModels, gemini: geminiModels };
    } catch {
        return { openrouter: [freeRouter], groq: groqModels, gemini: geminiModels, catalogUnavailable: true };
    }
}

async function chatGPTModels(force = false) {
    if (!hasCodexProfile()) return [];
    try {
        return await listCodexModels(force);
    } catch {
        throw new HttpError(502, "Could not load the ChatGPT model list. Try refreshing it.");
    }
}

async function testProvider(sample = "") {
    const name = Settings.AI_PROVIDER as ProviderName;
    const label = { groq: "Groq", gemini: "Gemini", openrouter: "OpenRouter", openai: "OpenAI" }[name];
    const key = providers[name].key;
    if (key && !Settings[key]) throw new HttpError(400, `Save an API key for ${label} first.`);
    if (name === "openai" && !hasCodexProfile()) throw new HttpError(400, "Connect ChatGPT first.");
    try {
        const activeModel = Settings[providers[name].model];
        const report = usageReporter(null);
        let responseModel = activeModel;
        const reply = await getProvider().chat([
            { role: "system", content: systemPrompt },
            { role: "user", content: sample || "Reply with one word: ready." }
        ], usage => {
            responseModel = usage.model || activeModel;
            report(usage);
        });
        return { message: `${label} generated a test reply with ${responseModel}.`,
            ...(sample ? { reply } : {}) };

    } catch (error) {
        const status = isAxiosError(error) ? error.response?.status : (error as { status?: number })?.status;
        if (name === "openai") {
            if (status === 401 || status === 403) {
                throw new HttpError(502, "ChatGPT rejected the connection or model access. Check your plan or reconnect ChatGPT.");
            }
            if (status === 402 || status === 429) {
                throw new HttpError(429, "ChatGPT is limiting this request. Check your Codex allowance and try again later.");
            }
            if (status === 400 || status === 404) {
                throw new HttpError(502, "ChatGPT could not serve this model. Select a model your account can access.");
            }
            throw new HttpError(502, "ChatGPT could not generate a test reply. Try again.");
        }
        if (status === 401 || status === 403) throw new HttpError(502, `${label} rejected the key or model access. Check your key and account.`);
        if (status === 402) throw new HttpError(502, `${label} declined this request because of its billing or credit rules.`);
        if (status === 429) throw new HttpError(429, `${label} is rate-limiting this model. Try again later or select another free model.`);
        if (status === 404) throw new HttpError(502, `${label} could not serve this model. Select another free model.`);
        throw new HttpError(502, `${label} could not generate a test reply. Try another free model.`);
    }
}

async function editSettings(req: IncomingMessage, res: ServerResponse, path: string) {
    if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
        throw new HttpError(415, "Expected application/json.");
    }
    const data = JSON.parse((await readBody(req)).toString("utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new HttpError(400, "Invalid settings.");
    const field = (key: string) => typeof data[key] === "string" ? data[key].trim() as string : "";

    switch (path) {
        case "/api/chat/topic": {
            const chatId = field("id");
            if (!chatId || !isChatTopic(data.topic)) throw new HttpError(400, "Choose a supported chat topic.");
            if (!saveChatTopic(chatId, data.topic)) throw new HttpError(404, "Chat not found.");
            return json(res, { topic: data.topic });
        }
        case "/api/prompt": {
            const prompt = field("prompt");
            if (!prompt || prompt.length > 32000) throw new HttpError(400, "Enter a system prompt of up to 32,000 characters.");
            savePrompt(prompt);
            break;
        }
        case "/api/provider": {
            const name = field("provider");
            if (!Object.hasOwn(providers, name)) throw new HttpError(400, "Choose an AI provider.");
            const provider = name as ProviderName;
            const voiceOnly = provider === "groq" && data.voiceOnly === true;
            const model = voiceOnly ? Settings.GROQ_CHAT_MODEL : field("model");
            if (!model || model.length > 256) throw new HttpError(400, "Enter a valid model ID.");
            const key = providers[provider].key;
            const apiKey = key ? field("apiKey") || Settings[key] : "";
            if (key && !apiKey) throw new HttpError(400, "Enter an API key for this provider.");
            const freePlanConfirmed = data.freePlanConfirmed === true;
            if (provider === "openai") {
                if (!hasCodexProfile()) throw new HttpError(400, "Connect ChatGPT before activating an OpenAI model.");
                if (model !== Settings.CODEX_CHAT_MODEL && !(await chatGPTModels()).some(option => option.id === model)) {
                    throw new HttpError(400, "Choose a model from your ChatGPT account’s model list.");
                }
            } else if (provider === "groq") {
                if (!groqModels.some(option => option.id === model)) throw new HttpError(400, "Choose a Groq Free-plan model.");
                if (!freePlanConfirmed) throw new HttpError(400, "Confirm that this Groq key belongs to a Free-plan organization.");
            } else if (provider === "gemini") {
                if (!geminiModels.some(option => option.id === model)) throw new HttpError(400, "Choose a Gemini Free-tier model.");
                if (!freePlanConfirmed) throw new HttpError(400, "Confirm that this Gemini key belongs to a Free-tier project.");
            } else if (!isFreeOpenRouterModel(model)) {
                throw new HttpError(400, "Choose a free OpenRouter model.");
            }
            saveProvider({ provider, model, apiKey, freePlanConfirmed }, !voiceOnly);
            break;
        }
        case "/api/openai/connect":
            return json(res, await startCodexLogin());
        case "/api/openai/disconnect":
            disconnectCodex();
            return json(res, codexStatus());
        case "/api/whatsapp/disconnect":
            await sessionManager.disconnectSession(whatsappSessionId);
            return json(res, whatsappStatus());
        case "/api/whatsapp/connect":
            void sessionManager.startSession(whatsappSessionId);
            return json(res, whatsappStatus(), 202);
        case "/api/prompt/preview": {
            const sample = field("sample");
            if (!sample || sample.length > 2000) throw new HttpError(400, "Enter a sample message of up to 2,000 characters.");
            return json(res, await testProvider(sample));
        }
        case "/api/provider/test":
            return json(res, await testProvider());
        default:
            throw new HttpError(404, "Page not found.");
    }
    json(res, snapshot());
}

function usageSince(query: URLSearchParams) {
    const range = query.get("range") ?? "30";
    if (range === "all") return "";
    if (!["7", "30", "90"].includes(range)) throw new HttpError(400, "Choose a supported date range.");
    const start = new Date();
    start.setUTCHours(0, 0, 0, 0);
    start.setUTCDate(start.getUTCDate() - Number(range) + 1);
    return start.toISOString().slice(0, 10);
}

function usageDashboard(res: ServerResponse, path: string, query: URLSearchParams) {
    const since = usageSince(query);
    if (path === "/api/usage") return json(res, usageSummary(since));
    if (path === "/api/chats") {
        const offset = Number(query.get("offset") ?? "0");
        if (!Number.isSafeInteger(offset) || offset < 0) throw new HttpError(400, "Invalid page.");
        return json(res, {
            ...listChats(since, (query.get("q") ?? "").slice(0, 120), offset, query.get("sort") ?? "recent", whatsappSessionId),
            chatTopics
        });
    }
    const id = query.get("id");
    const before = Number(query.get("before") ?? Number.MAX_SAFE_INTEGER);
    if (!id || !Number.isSafeInteger(before) || before < 1) throw new HttpError(400, "Invalid chat request.");
    const result = chatDetail(id, since, before, whatsappSessionId);
    if (!result) throw new HttpError(404, "Chat not found.");
    return json(res, result);
}

export function startDashboard() {
    const port = Number(process.env.HOLOOL_PORT || 3000);
    const allowedOrigins = new Map([
        [`127.0.0.1:${port}`, `http://127.0.0.1:${port}`],
        [`localhost:${port}`, `http://localhost:${port}`]
    ]);
    if (process.env.HOLOOL_PUBLIC_ORIGIN) {
        const publicOrigin = new URL(process.env.HOLOOL_PUBLIC_ORIGIN);
        if (publicOrigin.protocol !== "https:" || publicOrigin.origin !== process.env.HOLOOL_PUBLIC_ORIGIN) {
            throw new Error("HOLOOL_PUBLIC_ORIGIN must be an HTTPS origin with no path.");
        }
        allowedOrigins.set(publicOrigin.host, publicOrigin.origin);
    }
    const root = resolve(__dirname, "../../public");

    const dashboard = createServer(async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
        try {
            const host = req.headers.host || "";
            const origin = req.headers.origin;
            if (!allowedOrigins.has(host) || (origin && origin !== allowedOrigins.get(host)) ||
                req.headers["sec-fetch-site"] === "cross-site") throw new HttpError(403, "Open the dashboard at its configured address.");
            const url = new URL(req.url || "/", "http://localhost");
            const path = url.pathname;
            if (req.method === "GET" && ["/api/usage", "/api/chats", "/api/chat"].includes(path)) {
                return usageDashboard(res, path, url.searchParams);
            }
            if (req.method === "GET" && path === "/api/settings") return json(res, snapshot());
            if (req.method === "GET" && path === "/api/provider/models") return json(res, await modelChoices());
            if (req.method === "GET" && path === "/api/openai") return json(res, codexStatus());
            if (req.method === "GET" && path === "/api/openai/models") {
                return json(res, { models: await chatGPTModels(url.searchParams.get("refresh") === "1") });
            }
            if (req.method === "GET" && path === "/api/whatsapp") return json(res, whatsappStatus());
            if (req.method === "GET" && path === "/api/whatsapp/qr.png") {
                const status = sessionManager.getStatus(whatsappSessionId);
                if (status.state !== "pairing" || status.qrId !== url.searchParams.get("id")) {
                    throw new HttpError(404, "This QR code has expired.");
                }
                const png = await toBuffer(status.qr, { width: 270, margin: 4 });
                res.setHeader("Content-Type", "image/png");
                return res.end(png);
            }
            if (req.method === "POST" && path.startsWith("/api/")) return await editSettings(req, res, path);
            if (req.method === "GET" && Object.hasOwn(assets, path)) {
                const file = assets[path];
                res.setHeader("Content-Type", types[file.split(".").at(-1)!]);
                return res.end(readFileSync(resolve(root, file)));
            }
            throw new HttpError(404, "Page not found.");
        } catch (error) {
            errorResponse(res, error);
        }
    });
    dashboard.listen(port, process.env.HOLOOL_BIND_HOST || "127.0.0.1", () => console.log(`holool-bot dashboard: http://127.0.0.1:${port}`));
}
