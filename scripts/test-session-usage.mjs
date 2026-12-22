import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Module = require("node:module");
const originalLoad = Module._load;
let message;
let documentOptions;
let preview;
let refreshes = 0;
const vscode = {
    window: { showInformationMessage: async text => { message = text; } },
    workspace: { openTextDocument: async options => { documentOptions = options; return { uri: "untitled:usage" }; } },
    commands: { executeCommand: async (...args) => { preview = args; } },
};
const mocks = {
    vscode,
    "./logger": { logger: { debug() {}, info() {}, warn() {} } },
    "./providers": { getProviderApiKey: async () => "key" },
    "./utils": { OPENCODE_GO_PROVIDER_ID: "opencode-go" },
    "./goUsage": { getGoUsageCached: async () => { refreshes++; return { rolling: { percent: 45 } }; } },
    "./localize": { l10n: text => text },
};
Module._load = function (request, parent, isMain) {
    return Object.hasOwn(mocks, request) ? mocks[request] : originalLoad.call(this, request, parent, isMain);
};

try {
    const usage = require("../out/conversationUsage.js");
    await usage.showConversationUsage({});
    assert.match(message, /No model usage/);
    assert.equal(preview, undefined);

    usage.recordConversationUsage("other:model", "Other", 10, 5);
    await usage.showConversationUsage({});
    assert.equal(refreshes, 0);
    assert.equal(documentOptions.language, "markdown");
    assert.match(documentOptions.content, /all conversations/);
    assert.match(documentOptions.content, /estimates/);
    assert.match(documentOptions.content, /\| Other \|/);
    assert.deepEqual(preview, ["markdown.showPreview", "untitled:usage"]);

    usage.recordConversationUsage("opencode-go:model", "Go", 2, 1);
    await usage.showConversationUsage({});
    assert.equal(refreshes, 1);
    assert.match(documentOptions.content, /Go Plan \(5h\):\*\* 45\.0%/);
    console.log("session usage display: ok");
} finally {
    Module._load = originalLoad;
}
