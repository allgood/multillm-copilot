/**
 * Conversation usage tracking.
 *
 * Tracks usage across the extension session for display on demand.
 */

import * as vscode from "vscode";
import { logger } from "./logger";
import { getGoUsageCached, type GoUsageResult } from "./goUsage";
import { getProviderApiKey } from "./providers";
import { OPENCODE_GO_PROVIDER_ID } from "./utils";
import { l10n } from "./localize";

/**
 * Usage record for a single model in the conversation.
 */
export interface ModelUsageRecord {
    modelId: string;
    displayName: string;
    inputTokens: number;
    outputTokens: number;
    cacheHitTokens: number;
    cacheMissTokens: number;
    totalTokens: number;
    cost: number;
    requestCount: number;
}

/**
 * Conversation usage summary.
 */
export interface ConversationUsage {
    models: Map<string, ModelUsageRecord>;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalCacheHitTokens: number;
    totalCacheMissTokens: number;
    totalTokens: number;
    totalCost: number;
    totalRequests: number;
    goPlanUsage?: GoUsageResult;
}

// Module-level conversation state (persists across requests in the same session)
let conversationUsage: ConversationUsage = {
    models: new Map(),
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheHitTokens: 0,
    totalCacheMissTokens: 0,
    totalTokens: 0,
    totalCost: 0,
    totalRequests: 0,
};

/**
 * Model cost lookup (simplified - in production would come from catalog).
 * Returns cost per 1M tokens [input, output].
 */
function getModelCost(modelId: string): { input: number; output: number } {
    // Simplified cost table - in production this would come from the catalog
    // or model config. For now, use reasonable defaults.
    const costTable: Record<string, { input: number; output: number }> = {
        // OpenCode Go models (approximate costs per 1M tokens)
        "deepseek-v4-pro": { input: 0.5, output: 2.0 },
        "deepseek-v4-flash": { input: 0.1, output: 0.5 },
        "kimi-k2.5": { input: 1.0, output: 4.0 },
        "kimi-k2.6": { input: 1.0, output: 4.0 },
        "glm-5": { input: 0.5, output: 2.0 },
        "glm-5.1": { input: 0.5, output: 2.0 },
        "mimo-v2-pro": { input: 0.8, output: 3.0 },
        "mimo-v2-omni": { input: 1.0, output: 4.0 },
        "minimax-m2.5": { input: 0.3, output: 1.2 },
        "minimax-m2.7": { input: 0.5, output: 2.0 },
        "minimax-m3": { input: 1.0, output: 4.0 },
        "qwen3.5-plus": { input: 0.4, output: 1.6 },
        "qwen3.6-plus": { input: 0.4, output: 1.6 },
        "qwen3.7-max": { input: 0.8, output: 3.2 },
        "qwen3.7-plus": { input: 0.4, output: 1.6 },
    };

    // Extract model name from composite ID (providerId:modelId)
    const colonIdx = modelId.indexOf(":");
    const bareModelId = colonIdx > 0 ? modelId.slice(colonIdx + 1) : modelId;

    return costTable[bareModelId] ?? { input: 0.5, output: 2.0 }; // Default fallback
}

/**
 * Record usage from a completed request.
 */
export function recordConversationUsage(
    modelId: string,
    displayName: string,
    inputTokens: number,
    outputTokens: number,
    cacheHitTokens: number = 0,
    cacheMissTokens: number = 0
): void {
    const totalTokens = inputTokens + outputTokens;
    const cost = calculateCost(modelId, inputTokens, outputTokens, cacheHitTokens);

    // Update or create model record
    let record = conversationUsage.models.get(modelId);
    if (!record) {
        record = {
            modelId,
            displayName,
            inputTokens: 0,
            outputTokens: 0,
            cacheHitTokens: 0,
            cacheMissTokens: 0,
            totalTokens: 0,
            cost: 0,
            requestCount: 0,
        };
        conversationUsage.models.set(modelId, record);
    }

    record.inputTokens += inputTokens;
    record.outputTokens += outputTokens;
    record.cacheHitTokens += cacheHitTokens;
    record.cacheMissTokens += cacheMissTokens;
    record.totalTokens += totalTokens;
    record.cost += cost;
    record.requestCount += 1;

    // Update conversation totals
    conversationUsage.totalInputTokens += inputTokens;
    conversationUsage.totalOutputTokens += outputTokens;
    conversationUsage.totalCacheHitTokens += cacheHitTokens;
    conversationUsage.totalCacheMissTokens += cacheMissTokens;
    conversationUsage.totalTokens += totalTokens;
    conversationUsage.totalCost += cost;
    conversationUsage.totalRequests += 1;

    logger.debug("conversationUsage.recorded", {
        modelId,
        inputTokens,
        outputTokens,
        totalTokens,
        cost,
        conversationTotal: conversationUsage.totalTokens,
    });
}

/**
 * Calculate cost for a request.
 */
function calculateCost(
    modelId: string,
    inputTokens: number,
    outputTokens: number,
    cacheHitTokens: number
): number {
    const cost = getModelCost(modelId);
    // Cache hits are typically 50% cheaper (approximation)
    const effectiveInputTokens = inputTokens - cacheHitTokens * 0.5;
    return (effectiveInputTokens / 1_000_000) * cost.input + (outputTokens / 1_000_000) * cost.output;
}

/**
 * Fetch current Go plan usage and attach to conversation summary.
 */
export async function refreshGoPlanUsage(secrets: vscode.SecretStorage): Promise<void> {
    try {
        const apiKey = await getProviderApiKey(OPENCODE_GO_PROVIDER_ID, secrets);
        if (!apiKey) {
            return;
        }
        const usage = await getGoUsageCached(apiKey, true); // Force refresh
        conversationUsage.goPlanUsage = usage ?? undefined;
    } catch (error) {
        logger.warn("conversationUsage.goPlanRefresh.failed", { error: String(error) });
    }
}

/**
 * Format conversation usage as a markdown table.
 */
export function formatConversationUsageTable(): string {
    if (conversationUsage.models.size === 0) {
        return "";
    }

    const lines: string[] = [];
    lines.push(`# ${l10n("Session Usage Summary")}\n`);
    lines.push(`${l10n("Totals include all conversations since the extension started. Prices are estimates, not actual charges.")}\n`);
    lines.push("| Model | Requests | Input | Output | Cache Hit | Total Tokens | Cost |");
    lines.push("|-------|----------|-------|--------|-----------|--------------|------|");

    // Sort models by total tokens descending
    const sortedModels = Array.from(conversationUsage.models.values()).sort(
        (a, b) => b.totalTokens - a.totalTokens
    );

    for (const record of sortedModels) {
        const modelShortName = record.displayName.split(" » ").pop() ?? record.displayName;
        lines.push(
            `| ${modelShortName} | ${record.requestCount} | ${formatTokens(record.inputTokens)} | ${formatTokens(record.outputTokens)} | ${formatTokens(record.cacheHitTokens)} | ${formatTokens(record.totalTokens)} | $${record.cost.toFixed(4)} |`
        );
    }

    // Add totals row
    lines.push("| **Total** | **" + conversationUsage.totalRequests + "** | **" + formatTokens(conversationUsage.totalInputTokens) + "** | **" + formatTokens(conversationUsage.totalOutputTokens) + "** | **" + formatTokens(conversationUsage.totalCacheHitTokens) + "** | **" + formatTokens(conversationUsage.totalTokens) + "** | **$" + conversationUsage.totalCost.toFixed(4) + "** |");

    // Add Go plan usage if available
    if (conversationUsage.goPlanUsage?.rolling) {
        const rolling = conversationUsage.goPlanUsage.rolling;
        lines.push("");
        lines.push(`**Go Plan (5h):** ${rolling.percent.toFixed(1)}% used`);
        if (rolling.resetsAt) {
            const resetTime = new Date(rolling.resetsAt);
            const now = new Date();
            const hoursUntilReset = (resetTime.getTime() - now.getTime()) / (1000 * 60 * 60);
            if (hoursUntilReset > 0) {
                lines.push(`_Resets in ${hoursUntilReset.toFixed(1)} hours_`);
            }
        }
    }

    return lines.join("\n");
}

/**
 * Format token count with K/M suffixes.
 */
function formatTokens(tokens: number): string {
    if (tokens >= 1_000_000) {
        return `${(tokens / 1_000_000).toFixed(1)}M`;
    }
    if (tokens >= 1_000) {
        return `${(tokens / 1_000).toFixed(1)}K`;
    }
    return tokens.toString();
}

/**
 * Get current conversation usage (for debugging/testing).
 */
export function getConversationUsage(): ConversationUsage {
    return conversationUsage;
}

/** Open the session usage table in a Markdown preview. */
export async function showConversationUsage(secrets: vscode.SecretStorage): Promise<void> {
    if (conversationUsage.models.size === 0) {
        await vscode.window.showInformationMessage(l10n("No model usage has been recorded yet."));
        return;
    }
    if ([...conversationUsage.models.keys()].some(id => id.startsWith(`${OPENCODE_GO_PROVIDER_ID}:`))) {
        await refreshGoPlanUsage(secrets);
    }
    const document = await vscode.workspace.openTextDocument({
        language: "markdown",
        content: formatConversationUsageTable(),
    });
    await vscode.commands.executeCommand("markdown.showPreview", document.uri);
}

/**
 * Reset conversation usage (e.g., when starting a new conversation).
 */
export function resetConversationUsage(): void {
    conversationUsage = {
        models: new Map(),
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalCacheHitTokens: 0,
        totalCacheMissTokens: 0,
        totalTokens: 0,
        totalCost: 0,
        totalRequests: 0,
    };
    logger.info("conversationUsage.reset", {});
}
