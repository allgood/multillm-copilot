import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Module = require("node:module");
const originalLoad = Module._load;
const originalFetch = globalThis.fetch;
const logger = { debug() {}, info() {}, warn() {}, error() {}, sanitizeHeaders: headers => headers };
class TextPart { constructor(value) { this.value = value; } }
class DataPart { constructor(data, mimeType) { this.data = data; this.mimeType = mimeType; } }
const vscode = {
    env: { appRoot: "/nonexistent" },
    workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
    LanguageModelChatMessageRole: { User: 1 },
    LanguageModelTextPart: TextPart,
    LanguageModelDataPart: DataPart,
};
let candidates = [];
let mode = "openai";
let posted;
let apiModelId;
let recordedModel;
let keyProvider;
const providers = {
    parseCompositeModelId(id) {
        const index = id.indexOf(":");
        return { providerId: id.slice(0, index), modelId: id.slice(index + 1) };
    },
    getModelConfig(id) {
        if (id !== "opencode-go:real-model") { return undefined; }
        return { id: "real-model", owned_by: "opencode-go", baseUrl: "https://example.test/v1", apiMode: mode, thinkingMode: "always" };
    },
    getProviderApiKey: async id => { keyProvider = id; return "test-key"; },
};
class Api {
    constructor(id) { apiModelId = id; }
    async convertMessages() { return []; }
    prepareRequestBody(body) { return body; }
    async processStreamingResponse(_body, progress) {
        progress.report(new TextPart("Answer"));
        this.onUsage({ promptTokens: 10, completionTokens: 2 });
    }
}
const mocks = {
    vscode,
    "./logger": { logger },
    "./providers": providers,
    "./provideModel": { prepareLanguageModelChatInformation: async () => candidates },
    "./temperaturePreset": { DEFAULT_PRESET_ID: "default", applyTemperaturePreset() {} },
    "./utils": {
        createRetryConfig: () => ({}), executeWithRetry: fn => fn(),
        getInferenceBaseUrlOverride: () => undefined, validateBaseUrl: () => undefined,
    },
    "./sessionRouting": {
        resolveSessionId: () => ({ sessionId: "session", registered: true }),
        isUpstreamProviderFailureError: () => false,
    },
    "./localize": { l10n: key => key, l10nFormat: key => key },
    "./provideToken": { textTokenLength: async () => 0 },
    "./statusBar": { updateContextStatusBar: async () => 10, recordUsage() {}, updateCumulativeTooltip() {}, updateStatusBarWithApiPrompt() {} },
    "./openai/openaiApi": { OpenaiApi: Api },
    "./openai/responsesApi": { ResponsesApi: Api },
    "./anthropic/anthropicApi": { AnthropicApi: Api },
    "./commonApi": { CommonApi: { prepareHeaders: () => ({ "x-opencode-session": "session" }) } },
    "./requestUsageLog": { buildRequestUsageLog: () => ({}) },
    "./vision/imageProxy": {},
    "./vision/types": {},
    "./vision/historyPart": {},
    "./conversationUsage": {
        recordConversationUsage: id => { recordedModel = id; },
        formatConversationUsageTable: () => "Usage summary",
        refreshGoPlanUsage: async () => {},
    },
};

Module._load = function (request, parent, isMain) {
    return Object.hasOwn(mocks, request) ? mocks[request] : originalLoad.call(this, request, parent, isMain);
};
globalThis.fetch = async (_url, init) => {
    posted = JSON.parse(init.body);
    return { ok: true, body: {} };
};

try {
    const { createAutoModelInfo, selectBestModel } = require("../out/autoModelSelector.js");
    const { MultiLLMChatModelProvider } = require("../out/provider.js");
    const auto = createAutoModelInfo("opencode-go", "Go");
    const real = { id: "opencode-go:real-model", name: "Real", family: "OpenCodeGo", maxInputTokens: 128000, maxOutputTokens: 8192, capabilities: { toolCalling: true } };
    const other = { ...real, id: "other:real-model", family: "opencode-go" };
    const token = { isCancellationRequested: false, onCancellationRequested() {} };
    const messages = [{ role: 1, content: [new TextPart("hello")] }];
    const provider = new MultiLLMChatModelProvider({}, {});

    assert.equal(selectBestModel([auto, other], "simple", "opencode-go"), undefined);
    assert.equal(selectBestModel([auto, other, real], "simple", "opencode-go").modelId, real.id);

    for (mode of ["openai", "openai-responses", "anthropic"]) {
        candidates = [auto, other, real];
        posted = undefined;
        const parts = [];
        await provider.provideLanguageModelChatResponse(auto, messages, {}, { report(part) { parts.push(part); } }, token);
        assert.equal(posted.model, "real-model", mode);
        assert.equal(apiModelId, real.id, mode);
        assert.equal(recordedModel, real.id, mode);
        assert.equal(keyProvider, "opencode-go", mode);
        assert.deepEqual(parts.filter(part => part instanceof TextPart).map(part => part.value), ["Answer"], mode);
        assert.deepEqual(parts.filter(part => part instanceof DataPart).map(part => part.mimeType), ["usage"], mode);
    }

    candidates = [auto, other];
    posted = undefined;
    const oldError = console.error;
    console.error = () => {};
    try {
        await assert.rejects(provider.provideLanguageModelChatResponse(auto, messages, {}, { report() {} }, token), /No available model/);
    } finally {
        console.error = oldError;
    }
    assert.equal(posted, undefined);
    console.log("auto model routing: ok");
} finally {
    Module._load = originalLoad;
    globalThis.fetch = originalFetch;
}
