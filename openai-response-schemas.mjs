export function platformVariantOutputSchema() {
  return {
    type: "object",
    additionalProperties: false,
    required: ["variants"],
    properties: {
      variants: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["platform", "copy", "tags", "rationale", "mediaDirection"],
          properties: {
            platform: { type: "string" },
            copy: { type: "string" },
            tags: { type: "array", items: { type: "string" } },
            rationale: { type: "string" },
            mediaDirection: { type: "string" }
          }
        }
      }
    }
  };
}

export function audienceBriefOutputSchema() {
  return {
    type: "object",
    additionalProperties: false,
    required: ["headline", "summary", "audienceMood", "evidenceStatus", "confidence", "strongestSignals", "risks", "nextMoves"],
    properties: {
      headline: { type: "string" },
      summary: { type: "string" },
      audienceMood: { type: "string" },
      evidenceStatus: { type: "string", enum: ["live", "mixed", "limited"] },
      confidence: { type: "string", enum: ["high", "medium", "low"] },
      strongestSignals: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["signal", "evidence"],
          properties: { signal: { type: "string" }, evidence: { type: "string" } }
        }
      },
      risks: { type: "array", items: { type: "string" } },
      nextMoves: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["action", "reason", "measure", "actionType", "ctaLabel", "prefill"],
          properties: {
            action: { type: "string" },
            reason: { type: "string" },
            measure: { type: "string" },
            actionType: { type: "string", enum: ["compose_post", "review_replies", "setup_comment_to_dm", "connect_platform"] },
            ctaLabel: { type: "string" },
            prefill: {
              type: "object",
              additionalProperties: false,
              required: ["text", "keyword", "platform"],
              properties: {
                text: { type: "string" },
                keyword: { type: "string" },
                platform: { type: "string" }
              }
            }
          }
        }
      }
    }
  };
}
