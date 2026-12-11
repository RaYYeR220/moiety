import { describe, expect, it } from "vitest";

import { epochEnd, epochStart } from "./epochs";
import {
  canonicalJson,
  chunkUtf8,
  commit,
  governanceDoc,
  hashText,
  joinLines,
  MAX_LINE_BYTES,
  messageFromMetadata,
  parseDoc,
  type QuestionDoc,
  verify,
} from "./question";

const bytes = (s: string) => new TextEncoder().encode(s).length;

describe("canonical JSON", () => {
  it("sorts keys at every level and drops whitespace", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: "x" } })).toBe('{"a":{"c":"x","d":[2,{"y":2,"z":1}]},"b":1}');
  });

  it("gives the same text for the same document whatever the key order", () => {
    const a: QuestionDoc = { v: 1, question: "Q?", rules: "R", closes: "2026-12-20T21:44:51.000Z" };
    const b = { closes: a.closes, rules: a.rules, question: a.question, v: 1 } as QuestionDoc;
    expect(commit(a)).toEqual(commit(b));
  });

  it("leaves out undefined members and refuses non-finite numbers", () => {
    expect(canonicalJson({ a: undefined, b: 2 })).toBe('{"b":2}');
    expect(() => canonicalJson({ a: Number.POSITIVE_INFINITY })).toThrow();
  });
});

describe("hashing", () => {
  it("is blake2b-256 over UTF-8", () => {
    // blake2b-256 of the empty string.
    expect(hashText("")).toBe("0e5751c026e543b2e8ab2eb06099daa1d1e5df47778f7787faab45cdf12fe3a8");
    expect(hashText("abc")).toBe("bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319");
    expect(hashText("abc")).toHaveLength(64);
  });

  it("verifies a document against a market's question", () => {
    const { text, hash } = commit({ v: 1, question: "Will it?", rules: "YES if it does.", closes: "2026-12-20T00:00:00.000Z" });
    expect(verify(text, hash)).toBe(true);
    expect(verify(text, hash.toUpperCase())).toBe(true);
    expect(verify(`${text} `, hash)).toBe(false);
  });
});

describe("CIP-20 lines", () => {
  it("splits into lines of at most 64 bytes that join back to the text", () => {
    const text = canonicalJson(
      governanceDoc({
        id: "gov_action1ddqf0puqav2lg3uxx2dnnj287hlnw93yvnkyj37ul764myfe4hrsq7exfux",
        tx: "6b40978780eb15f44786329b39c947f5ff37162464ec4947dcffb55d9139adc7",
        index: 0,
        type: "TreasuryWithdrawals",
        title: "Mesh SDK Maintenance 2026: the first year of yearly funding",
        expiresEpoch: 675,
        closes: epochEnd(675),
      }),
    );
    const lines = chunkUtf8(text);
    expect(lines.length).toBeGreaterThan(5);
    for (const line of lines) expect(bytes(line)).toBeLessThanOrEqual(MAX_LINE_BYTES);
    expect(joinLines(lines)).toBe(text);
  });

  it("never cuts inside a code point", () => {
    const text = "₳".repeat(30) + "🙂".repeat(20) + "é".repeat(40);
    const lines = chunkUtf8(text);
    for (const line of lines) {
      expect(bytes(line)).toBeLessThanOrEqual(MAX_LINE_BYTES);
      expect(line).not.toMatch(/�/);
    }
    expect(joinLines(lines)).toBe(text);
    expect(chunkUtf8("")).toEqual([""]);
  });

  it("reads the document back from transaction metadata", () => {
    const doc: QuestionDoc = { v: 1, question: "Will ₳ rise?", rules: "YES if it does. NO otherwise.", closes: "2027-01-01T00:00:00.000Z" };
    const { text, hash } = commit(doc);
    const metadata = [
      { label: "721", json_metadata: {} },
      { label: "674", json_metadata: { msg: chunkUtf8(text) } },
    ];
    const read = messageFromMetadata(metadata);
    expect(read).toBe(text);
    expect(verify(read!, hash)).toBe(true);
    expect(parseDoc(read!)).toEqual(doc);
    expect(messageFromMetadata([{ label: "1", json_metadata: { msg: ["x"] } }])).toBeNull();
    expect(messageFromMetadata(null)).toBeNull();
  });

  it("rejects text that is not a version-1 document", () => {
    expect(parseDoc("not json")).toBeNull();
    expect(parseDoc('{"v":2,"question":"q","rules":"r"}')).toBeNull();
  });
});

describe("governance documents", () => {
  it("names the action and the ledger condition", () => {
    const doc = governanceDoc({
      id: "gov_action1abc",
      tx: "ab".repeat(32),
      index: 0,
      type: "TreasuryWithdrawals",
      title: "A withdrawal",
      expiresEpoch: 675,
      closes: epochEnd(675),
    });
    expect(doc.question).toBe('Will "A withdrawal" be ratified by epoch 675?');
    expect(doc.rules).toContain("gov_action1abc");
    expect(doc.source).toMatchObject({ kind: "cardano-governance-action", expiresEpoch: 675 });
    expect(doc.closes).toBe("2026-12-25T21:44:51.000Z");
  });

  it("gives info actions a vote-share condition, since they are never ratified", () => {
    const doc = governanceDoc({ id: "gov_action1x", tx: "cd".repeat(32), index: 0, type: "InfoAction", title: "NCL", expiresEpoch: 679, closes: 0 });
    expect(doc.rules).toContain("never ratified");
    expect(doc.rules).toContain("drep_yes_pct");
  });

  it("knows mainnet epoch boundaries", () => {
    // Koios: epoch 673 starts at 1796939091 (POSIX seconds).
    expect(epochStart(673)).toBe(1_796_939_091_000);
    expect(epochEnd(673) - epochStart(673)).toBe(432_000_000);
  });
});
