import type { UsageReporter } from "../storage/usage";
import type { ChatMessage } from "../storage/models";

export interface VisionInput {
    buffer: Buffer;
    mimeType: string;
    prompt: string;
}

export interface AIProvider {
    chat(messages: ChatMessage[], reportUsage?: UsageReporter): Promise<string>;
    describeImage(image: VisionInput, reportUsage?: UsageReporter): Promise<string>;
    healthCheck(): Promise<boolean>;
}
