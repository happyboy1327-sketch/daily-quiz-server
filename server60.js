const express = require('express');
const path = require('path');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

const ALLOWED_MODELS = new Set(["gemma-4-31b-it", "gemma-4-26b-a4b-it"]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function extractFirstJsonObject(str) {
  const start = str.indexOf("{");
  if (start === -1) return str;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (!inString) {
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          return str.slice(start, i + 1);
        }
      }
    }
  }
  return str.slice(start);
}

async function callUpstreamQuiz(model, apiKey) {
  const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

  return fetch(apiUrl, {
    method: "POST",
    signal: AbortSignal.timeout(120000),
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey
    },
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            {
              text:
                "사실 검증이 끝난 상식 퀴즈 4문항을 만들어 JSON으로만 답하세요. " +
                "설명, 머리말, 불릿(*), 마크다운 코드블록 없이 오직 JSON 객체만 출력하세요. " +
                "4문항의 주제는 각각 달라야 합니다. " +
                '형식: {"questions":[{"topic":"주제","question":"질문","options":["보기1","보기2","보기3","보기4"],"answerIndex":0,"explanation":"해설"}]}'
            }
          ]
        }
      ],
      generationConfig: {
        responseMimeType: "application/json"
      }
    })
  });
}

app.post("/api/quiz", async (req, res) => {
  const { model, count } = req.body || {};
  if (!ALLOWED_MODELS.has(model) || count !== 4) {
    return res.status(400).json({ error: "[서버 오류] 지원되지 않는 모델 또는 문항 수입니다." });
  }

  const apiKey = process.env.MODEL_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: "[서버 오류] MODEL_API_KEY가 설정되지 않았습니다." });
  }

  try {
    const candidates = [model, ...Array.from(ALLOWED_MODELS).filter((m) => m !== model)];

    let upstream;
    for (const targetModel of candidates) {
      for (let attempt = 0; attempt < 2; attempt++) {
        upstream = await callUpstreamQuiz(targetModel, apiKey);
        if (upstream.status !== 503) break;
        await sleep(800 * (attempt + 1));
      }
      if (upstream && upstream.ok) break;
    }

    if (!upstream || !upstream.ok) {
      const status = upstream ? upstream.status : 502;
      const errText = upstream ? await upstream.text() : "";
      console.error("[서버 오류] 업스트림 실패:", status, errText);
      return res.status(502).json({
        error: `[서버 오류] 업스트림 HTTP ${status}`,
        detail: errText.slice(0, 500)
      });
    }

    const raw = await upstream.json();
    const parts = raw?.candidates?.[0]?.content?.parts ?? [];
    let text = parts
      .filter((p) => !p?.thought)
      .map((p) => p?.text ?? "")
      .join("\n")
      .trim();

    text = text.replace(/^```(?:json)?\s*|\s*```$/gi, "").trim();
    text = extractFirstJsonObject(text);

    const parsed = JSON.parse(text);
    const normalized = Array.isArray(parsed) ? { questions: parsed } : parsed;

    if (!Array.isArray(normalized?.questions) || normalized.questions.length !== 4) {
      console.error("[서버 오류] 문항 형식 불일치:", JSON.stringify(parsed).slice(0, 500));
      return res.status(502).json({ error: "[서버 오류] 4문항 형식이 아닙니다." });
    }

    const topics = new Set(normalized.questions.map((q) => q.topic));
    if (topics.size !== 4) {
      return res.status(502).json({ error: "[서버 오류] 4문항의 주제가 중복되었습니다." });
    }

    return res.json({ questions: normalized.questions });
  } catch (err) {
    console.error("[서버 오류] 예외 발생:", err);
    return res.status(500).json({ error: `[서버 오류] ${err.message}` });
  }
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

module.exports = app;
