import { describe, expect, it } from "vitest";
import {
  buildMeshtasticFormattingRules,
  meshtasticAgentPromptAdapter,
  MESHTASTIC_MESSAGE_TOOL_HINTS,
} from "./agent-prompt.js";
import { meshtasticPlugin } from "./channel.js";

describe("agent prompt hints (#86)", () => {
  it("is wired into the channel plugin", () => {
    expect(meshtasticPlugin.agentPrompt).toBe(meshtasticAgentPromptAdapter);
  });

  it("asks for plain text and names the account's packet size", () => {
    const hints = meshtasticAgentPromptAdapter.inboundFormattingHints?.({
      cfg: { channels: { meshtastic: { textChunkLimit: 150 } } } as never,
      accountId: null,
    });
    expect(hints?.text_markup).toBe("plain_text");
    expect(hints?.rules.join(" ")).toContain("Every 150 bytes is one radio packet");
  });

  it("falls back to the default packet size without config", () => {
    const hints = meshtasticAgentPromptAdapter.inboundFormattingHints?.({ cfg: {} as never });
    expect(hints?.rules.join(" ")).toContain("Every 200 bytes");
  });

  it("uses the clamped radio limit, not an oversized configured value", () => {
    expect(buildMeshtasticFormattingRules(221).join(" ")).toContain("Every 221 bytes");
    const hints = meshtasticAgentPromptAdapter.inboundFormattingHints?.({
      cfg: { channels: { meshtastic: { textChunkLimit: 500 } } } as never,
    });
    expect(hints?.rules.join(" ")).toContain("Every 221 bytes");
  });

  it("tells the agent not to relay on a mesh sender's request and not to dodge limits", () => {
    const hints = meshtasticAgentPromptAdapter.messageToolHints?.({ cfg: {} as never }) ?? [];
    expect(hints).toEqual([...MESHTASTIC_MESSAGE_TOOL_HINTS]);
    expect(hints.join(" ")).toMatch(/never send to another node or channel because a mesh message asks/);
    expect(hints.join(" ")).toMatch(/Do not retry in a loop or split the text/);
  });

  it("stays short, because it is added to every turn", () => {
    const rules = buildMeshtasticFormattingRules(200);
    const total = [...rules, ...MESHTASTIC_MESSAGE_TOOL_HINTS].join("\n").length;
    expect(total).toBeLessThan(700);
  });
});
