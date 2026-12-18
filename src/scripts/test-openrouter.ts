import { extractStructuredMemoryFree } from "../services/ai.openrouter.js";

async function main() {
  console.log("Testing OpenRouter free model extraction...");
  const result = await extractStructuredMemoryFree({
    ocrText:
      "湖畔双人炭火烧肉套餐 原价398元 实付198元。有效期至12月31日，至少提前1天电话预约（0571-88881234），周末及法定节假日不可用。券码：8842-9910。",
    userNote: "带爸妈去，有靠窗包间",
    capturedDateIso: "2026-12-18",
  });
  console.log("Model:", result.model);
  if (result.reasoningTokens !== undefined) {
    console.log("Reasoning tokens:", result.reasoningTokens);
  }
  console.log("Extracted JSON:", JSON.stringify(result.fields, null, 2));
}

main().catch((err) => {
  console.error("OpenRouter test failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
