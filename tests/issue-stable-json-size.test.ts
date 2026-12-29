import test from "node:test";
import assert from "node:assert/strict";
import {
    _resetPluginStateForTest,
    _stableJsonEqualForTest,
    _stableJsonLengthForTest,
    _stableJsonUtf8BytesForTest,
    rememberPluginMessages,
} from "../src/plugin.ts";
import { getSession, _resetSessionsForTest } from "../src/session.ts";

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST = "0";

// Oracle: the canonical serializer from before it became streaming. Small
// values must produce exactly the same length (UTF-16 units and UTF-8 bytes).
function stableJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
    if (value !== null && typeof value === "object") {
        const obj = value as Record<string, unknown>;
        return `{${Object.keys(obj).filter((k) => obj[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}

test("streaming stableJson size helpers match the canonical serializer", () => {
    const sparse = [1, , 3];
    const values: unknown[] = [
        null,
        true,
        false,
        0,
        -12.5,
        NaN,
        Infinity,
        "plain",
        "quote \" backslash \\ newline \n control \u0000",
        "é 中文 \u2028 \u2029 😀 lone \ud800",
        undefined,
        [1, "a", null, undefined, () => {}, Symbol("s")],
        sparse,
        { a: 1, b: "x", c: undefined, d: null, e: ["😀", "a\nb"], "k\"ey": "v\\al" },
        { nested: { z: [true, false, { "é": "中文" }] } },
    ];
    for (const [index, value] of values.entries()) {
        const expected = stableJson(value);
        assert.equal(_stableJsonLengthForTest(value), expected.length, `UTF-16 length for case ${index}`);
        assert.equal(_stableJsonUtf8BytesForTest(value), Buffer.byteLength(expected, "utf8"), `UTF-8 bytes for case ${index}`);
    }
});

test("streaming stableJson equality matches canonical serialization across chunk boundaries", () => {
    const values: unknown[] = [
        null,
        "x",
        [1, , 3],
        { a: "é", b: [true, null, { c: "😀" }] },
    ];
    for (const value of values) {
        assert.equal(_stableJsonEqualForTest(value, value), true);
        assert.equal(_stableJsonEqualForTest(value, structuredClone(value)), true);
    }
    assert.equal(_stableJsonEqualForTest([1, 2, 3], [1, 2, 4]), false);
    assert.equal(_stableJsonEqualForTest({ a: 1 }, { a: 1, b: 2 }), false);
    assert.equal(_stableJsonEqualForTest([1, 2], [1, 2, 3]), false);
});

test("an over-limit snapshot is rejected by counted size, never by Invalid string length", { timeout: 60_000 }, () => {
    _resetPluginStateForTest();
    _resetSessionsForTest();
    const session = getSession("stable-json-huge");
    session.metadata.pluginAgent = "test";
    const text = "x".repeat(600);
    const sample = { id: "m0000000", role: "user" as const, contentType: "text" as const, text };
    const oneLength = stableJson(sample).length;
    // Enough messages that the canonical JSON exceeds V8's max string length
    // (0x20000000); serializing it would throw RangeError: Invalid string length.
    const count = Math.ceil((0x20000000 - 2) / (oneLength + 1)) + 1;
    const messages = Array.from({ length: count }, (_, i) => ({
        id: `m${String(i).padStart(7, "0")}`,
        role: "user" as const,
        contentType: "text" as const,
        text,
    }));
    const canonicalLength = 2 + count * oneLength + (count - 1);
    assert.ok(canonicalLength > 0x1fffffe8, `canonical length ${canonicalLength} must exceed V8 max string length`);
    assert.equal(_stableJsonLengthForTest(messages), canonicalLength);

    assert.doesNotThrow(() => rememberPluginMessages(session.id, messages, messages));
    assert.equal(session.pluginSnapshot, undefined, "over-limit snapshot must be dropped by the cap");
    assert.equal(session.metadata.publicSnapshotCapped, true);
    assert.equal(session.metadata.publicSnapshotBytes, undefined);
    _resetPluginStateForTest();
});
