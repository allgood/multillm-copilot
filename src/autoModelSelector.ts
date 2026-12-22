import * as vscode from "vscode";
import type { LanguageModelChatInformation, LanguageModelChatRequestMessage } from "vscode";
import type { MultiLLMModelItem } from "./types";
import { getModelConfig, parseCompositeModelId } from "./providers";
import { logger } from "./logger";

/**
 * Task type classification for model selection.
 */
export type TaskType = 
    | "reasoning"      // Complex logic, problem solving
    | "coding"         // Code generation, refactoring
    | "vision"         // Image analysis
    | "simple"         // Quick answers, formatting
    | "long_context";  // Large document processing

/**
 * Model scoring result for auto-selection.
 */
interface ModelScore {
    modelId: string;
    score: number;
    reasons: string[];
}

/**
 * Analyze messages to determine task type.
 */
export function classifyTask(messages: readonly LanguageModelChatRequestMessage[]): TaskType {
    const lastMessage = messages[messages.length - 1];
    if (!lastMessage || lastMessage.role !== vscode.LanguageModelChatMessageRole.User) {
        return "simple";
    }

    const content = lastMessage.content
        .map(c => {
            if (typeof c === "string") return c;
            if (c instanceof vscode.LanguageModelTextPart) return c.value;
            return "";
        })
        .join(" ");

    const contentLower = content.toLowerCase();

    // Check for vision tasks (images in messages)
    const hasImages = messages.some(msg => 
        msg.content.some(part => 
            part instanceof vscode.LanguageModelDataPart && 
            part.mimeType.startsWith("image/")
        )
    );
    if (hasImages) {
        return "vision";
    }

    // Check for reasoning tasks
    const reasoningKeywords = [
        "analyze", "explain why", "solve", "prove", "theorem",
        "complex", "difficult", "challenge", "puzzle", "logic",
        "step by step", "think through", "reasoning"
    ];
    if (reasoningKeywords.some(kw => contentLower.includes(kw))) {
        return "reasoning";
    }

    // Check for long context
    const totalLength = messages.reduce((sum, msg) => {
        const msgContent = msg.content
            .map(c => {
                if (typeof c === "string") return c;
                if (c instanceof vscode.LanguageModelTextPart) return c.value;
                return "";
            })
            .join(" ");
        return sum + msgContent.length;
    }, 0);
    if (totalLength > 50000) { // ~12k tokens
        return "long_context";
    }

    // Check for coding tasks
    const codingKeywords = [
        "code", "function", "class", "implement", "refactor",
        "debug", "fix", "write", "create", "build", "program",
        "```", "import", "export", "const ", "let ", "var "
    ];
    if (codingKeywords.some(kw => contentLower.includes(kw))) {
        return "coding";
    }

    return "simple";
}

/**
 * Score a model for a given task type.
 */
function scoreModelForTask(
    modelInfo: LanguageModelChatInformation,
    modelConfig: MultiLLMModelItem | undefined,
    taskType: TaskType
): ModelScore {
    const reasons: string[] = [];
    let score = 0;

    const capabilities = modelInfo.capabilities;
    const contextLength = modelInfo.maxInputTokens;
    const maxOutput = modelInfo.maxOutputTokens;

    switch (taskType) {
        case "vision":
            if (modelConfig?.vision) {
                score += 100;
                reasons.push("supports vision");
            } else {
                score -= 1000; // Disqualify non-vision models
                reasons.push("no vision support");
            }
            break;

        case "reasoning":
            // Prefer models with reasoning support
            if (modelConfig?.thinkingMode === "always" || modelConfig?.thinkingMode === "switchable") {
                score += 50;
                reasons.push("reasoning support");
            }
            // Prefer larger context for complex reasoning
            if (contextLength >= 128000) {
                score += 20;
                reasons.push("large context");
            }
            // Prefer higher output limits
            if (maxOutput >= 8192) {
                score += 15;
                reasons.push("high output limit");
            }
            break;

        case "coding":
            // Prefer models with good coding capabilities
            if (modelConfig?.thinkingMode === "always" || modelConfig?.thinkingMode === "switchable") {
                score += 30;
                reasons.push("reasoning for code");
            }
            // Prefer larger context for code understanding
            if (contextLength >= 128000) {
                score += 25;
                reasons.push("large context for code");
            }
            // Prefer higher output limits for code generation
            if (maxOutput >= 8192) {
                score += 20;
                reasons.push("high output for code");
            }
            // Tool calling is important
            if (capabilities?.toolCalling) {
                score += 10;
                reasons.push("tool calling");
            }
            break;

        case "long_context":
            // Strongly prefer large context windows
            if (contextLength >= 200000) {
                score += 100;
                reasons.push("very large context");
            } else if (contextLength >= 128000) {
                score += 60;
                reasons.push("large context");
            } else if (contextLength >= 64000) {
                score += 30;
                reasons.push("medium context");
            }
            break;

        case "simple":
            // For simple tasks, prefer faster/cheaper models
            // Lower context requirements
            if (contextLength < 64000) {
                score += 10;
                reasons.push("efficient for simple tasks");
            }
            // No need for reasoning
            if (modelConfig?.thinkingMode !== "always") {
                score += 5;
                reasons.push("no overhead reasoning");
            }
            break;
    }

    // Cost consideration (if available)
    if (modelConfig?.cost) {
        const totalCost = modelConfig.cost.input + modelConfig.cost.output;
        if (totalCost < 0.001) {
            score += 5;
            reasons.push("low cost");
        }
    }

    return {
        modelId: modelInfo.id,
        score,
        reasons
    };
}

/**
 * Select the best model for a task from available models.
 */
export function selectBestModel(
    availableModels: readonly LanguageModelChatInformation[],
    taskType: TaskType,
    providerFilter?: string
): { modelId: string; score: number; reasons: string[] } | undefined {
    const scores: ModelScore[] = [];

    for (const modelInfo of availableModels) {
        // Family is a display grouping and can differ from the provider ID.
        if (isAutoModel(modelInfo.id) ||
            (providerFilter && parseCompositeModelId(modelInfo.id).providerId !== providerFilter)) {
            continue;
        }

        const modelConfig = getModelConfig(modelInfo.id);
        if (!modelConfig) {
            continue;
        }
        const score = scoreModelForTask(modelInfo, modelConfig, taskType);
        scores.push(score);
    }

    if (scores.length === 0) {
        return undefined;
    }

    // Sort by score descending
    scores.sort((a, b) => b.score - a.score);

    const best = scores[0];
    logger.info("autoModel.selected", {
        taskType,
        selectedModel: best.modelId,
        score: best.score,
        reasons: best.reasons,
        candidates: scores.length
    });

    return best;
}

/**
 * Get the auto model ID constant.
 */
export const AUTO_MODEL_ID = "auto";
export const AUTO_MODEL_DISPLAY_NAME = "Auto (Best Model)";

/**
 * Create a virtual "auto" model entry for the model picker.
 */
export function createAutoModelInfo(providerId: string, groupName: string): LanguageModelChatInformation {
    return {
        id: `${providerId}:${AUTO_MODEL_ID}`,
        name: `${groupName} » ${AUTO_MODEL_DISPLAY_NAME}`,
        detail: groupName,
        tooltip: "Automatically selects the best model based on task requirements",
        family: providerId,
        version: "1.0.0",
        maxInputTokens: 200000, // Show as supporting large context
        maxOutputTokens: 16384,
        isUserSelectable: true,
        capabilities: {
            toolCalling: true,
            imageInput: true, // Auto can route to vision models
        },
        configurationSchema: {
            properties: {
                reasoningEffort: {
                    type: "string",
                    title: "Reasoning Effort",
                    enum: ["disabled", "enabled", "high", "max"],
                    enumItemLabels: ["Disabled", "Enabled", "High", "Maximum"],
                    enumDescriptions: [
                        "Let auto-selection decide",
                        "Prefer reasoning models",
                        "Strongly prefer reasoning models",
                        "Always use reasoning models"
                    ],
                    default: "enabled",
                    group: "navigation",
                },
            },
        },
    } as LanguageModelChatInformation;
}

/**
 * Check if a model ID is the auto model.
 */
export function isAutoModel(modelId: string): boolean {
    return modelId.endsWith(`:${AUTO_MODEL_ID}`);
}

/**
 * Extract provider ID from an auto model ID.
 */
export function getAutoModelProviderId(modelId: string): string | undefined {
    if (!isAutoModel(modelId)) {
        return undefined;
    }
    const colonIdx = modelId.indexOf(":");
    return colonIdx > 0 ? modelId.slice(0, colonIdx) : undefined;
}
