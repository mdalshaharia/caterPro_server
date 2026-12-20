// Gemini API client — the only place that talks to the AI provider.
// The API key is read from the server environment on every call and never
// leaves the server.

function aiConfig() {
  return {
    apiKey: process.env.GEMINI_API_KEY,
    // gemini-2.5-flash was retired for newer accounts (404); 3.5-flash-lite is Google's suggested replacement.
    model: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
    baseUrl: (process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com").replace(/\/$/, ""),
  };
}

export function isAiConfigured() {
  return Boolean(aiConfig().apiKey);
}

export async function generateChatReply({ systemInstruction, history = [], message }) {
  const { apiKey, model, baseUrl } = aiConfig();
  const contents = [
    ...history.map((turn) => ({
      role: turn.role === "assistant" ? "model" : "user",
      parts: [{ text: turn.content }],
    })),
    { role: "user", parts: [{ text: message }] },
  ];

  const res = await fetch(`${baseUrl}/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents,
      generationConfig: { temperature: 0.4, maxOutputTokens: 1024 },
    }),
    signal: AbortSignal.timeout(30_000),
  });

  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    throw new Error("AI provider request failed");
  }
  const parts = data.candidates?.[0]?.content?.parts ?? [];
  const text = parts.map((part) => part.text ?? "").join("").trim();
  if (!text) {
    throw new Error("AI provider returned an empty response");
  }
  return text;
}
