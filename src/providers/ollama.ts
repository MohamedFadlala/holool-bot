import axios from "axios";
import type { AIProvider, VisionInput } from "./base";
import { imageDescription } from "./vision";
import type { UsageReporter } from "../storage/usage";
import { Settings } from "../config/settings";
import { ChatMessage, toDict } from "../storage/models";

export class OllamaProvider implements AIProvider {
    private host: string;
    private model: string;
    private headers: Record<string, string>;

    constructor() {
        this.host = Settings.OLLAMA_HOST;
        this.model = Settings.OLLAMA_MODEL;
        this.headers = {
            "Authorization": `Bearer ${Settings.OLLAMA_API_KEY}`,
            "Content-Type": "application/json"
        };
        console.log(`OllamaProvider initialized (host=${this.host}, model=${this.model})`);
    }

    async chat(messages: ChatMessage[], reportUsage?: UsageReporter): Promise<string> {
        const payload = {
            model: this.model,
            messages: messages.map(toDict),
            stream: false
        };

        const response = await axios.post(`${this.host}/api/chat`, payload, {
            headers: this.headers, timeout: 60000
        });

        reportUsage?.({
            provider: "ollama", model: response.data.model || this.model,
            inputTokens: response.data.prompt_eval_count, outputTokens: response.data.eval_count
        });
        return response.data.message.content;
    }

    async describeImage(image: VisionInput, reportUsage?: UsageReporter): Promise<string> {
        const response = await axios.post(`${this.host}/api/chat`, {
            model: this.model,
            messages: [{ role: "user", content: image.prompt, images: [image.buffer.toString("base64")] }],
            stream: false
        }, { headers: this.headers, timeout: 60000 });

        reportUsage?.({
            provider: "ollama", model: response.data.model || this.model, kind: "image",
            inputTokens: response.data.prompt_eval_count, outputTokens: response.data.eval_count
        });
        return imageDescription(response.data.message.content);
    }

    async healthCheck(): Promise<boolean> {
        try {
            await axios.get(`${this.host}/api/tags`, { headers: this.headers, timeout: 10000 });
            return true;
        } catch {
            return false;
        }
    }
}