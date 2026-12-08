import { getConnection } from "./database";

export const chatTopics = [
    { group: "Marketing", topics: ["Product inquiry", "Pricing or quote", "Demo request", "Campaign follow-up"] },
    { group: "Customer support", topics: ["Setup help", "Technical issue", "Billing issue", "General support"] }
];

export function isChatTopic(topic: unknown): topic is string | null {
    return topic === null || chatTopics.some(group => group.topics.some(option => option === topic));
}

export function saveChatTopic(chatId: string, topic: string | null): boolean {
    return getConnection().prepare("UPDATE users SET topic = ? WHERE user_id = ?").run(topic, chatId).changes > 0;
}
