import { describe, it, expect } from "vitest";
import { parseGatewayPayload, extractMessage } from "../src/gateway/events";

describe("parseGatewayPayload", () => {
  it("parses a valid envelope", () => {
    expect(parseGatewayPayload('{"op":0,"t":"MESSAGE_CREATE","s":5,"d":{"id":"1"}}')).toEqual({
      op: 0,
      t: "MESSAGE_CREATE",
      s: 5,
      d: { id: "1" },
    });
  });

  it("normalizes missing t/s to null", () => {
    expect(parseGatewayPayload('{"op":11}')).toEqual({ op: 11, t: null, s: null, d: undefined });
  });

  it("returns null on bad json, non-objects, or a missing op", () => {
    expect(parseGatewayPayload("not json")).toBeNull();
    expect(parseGatewayPayload("42")).toBeNull();
    expect(parseGatewayPayload('{"t":"X"}')).toBeNull();
  });
});

const messageCreate = (d: Record<string, unknown>) => ({ op: 0, t: "MESSAGE_CREATE", s: 1, d });

describe("extractMessage", () => {
  it("normalizes a MESSAGE_CREATE, including attachments and embeds", () => {
    const msg = extractMessage(
      messageCreate({
        id: "111",
        channel_id: "222",
        guild_id: "333",
        author: { id: "44", username: "picksbot", global_name: "Picks Bot" },
        content: "LeBron over 25.5",
        timestamp: "2026-07-19T10:00:00.000Z",
        attachments: [
          { url: "https://cdn.discordapp.com/a/x.png", filename: "x.png", content_type: "image/png", width: 800, height: 600 },
          { filename: "no-url.png" }, // dropped — no url
        ],
        embeds: [{ image: { url: "https://e/i.png" }, thumbnail: { url: "https://e/t.png" }, title: "T", description: "D" }],
      }),
    );
    expect(msg).toEqual({
      messageId: "111",
      channelId: "222",
      guildId: "333",
      author: { id: "44", username: "picksbot", displayName: "Picks Bot" },
      content: "LeBron over 25.5",
      timestamp: "2026-07-19T10:00:00.000Z",
      attachments: [
        { url: "https://cdn.discordapp.com/a/x.png", filename: "x.png", contentType: "image/png", width: 800, height: 600 },
      ],
      embeds: [{ imageUrl: "https://e/i.png", thumbnailUrl: "https://e/t.png", title: "T", description: "D" }],
      kind: "create",
    });
  });

  it("degrades gracefully when optional fields are absent", () => {
    const msg = extractMessage(messageCreate({ id: "1", channel_id: "2" }));
    expect(msg).toMatchObject({
      messageId: "1",
      channelId: "2",
      guildId: null,
      author: { id: "", username: "", displayName: null },
      content: "",
      timestamp: null,
      attachments: [],
      embeds: [],
    });
  });

  it("ignores non-message dispatches and non-dispatch ops", () => {
    expect(extractMessage({ op: 0, t: "TYPING_START", s: 1, d: { channel_id: "2" } })).toBeNull();
    expect(extractMessage({ op: 11, t: null, s: null, d: null })).toBeNull();
  });

  it("requires id and channel_id", () => {
    expect(extractMessage(messageCreate({ id: "1" }))).toBeNull();
    expect(extractMessage(messageCreate({ channel_id: "2" }))).toBeNull();
  });

  it("ignores MESSAGE_UPDATE unless includeUpdates is set", () => {
    const update = { op: 0, t: "MESSAGE_UPDATE", s: 1, d: { id: "1", channel_id: "2", content: "edited" } };
    expect(extractMessage(update)).toBeNull();
    expect(extractMessage(update, { includeUpdates: true })).toMatchObject({ kind: "update", content: "edited" });
  });
});
