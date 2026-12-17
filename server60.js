const express = require('express');
const path = require('path');
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());
app.use(express.static(__dirname));

const ALLOWED_MODELS = new Set(["gemma-4-31b-it", "gemma-4-26b-a4b-it"]);

app.post("/api/quiz", async (req, res) => {
  const { model, count } = req.body || {};
  if (!ALLOWED_MODELS.has(model) || count !== 4) {
    return res.status(400).json({ error: "[서버 오류] 지원되지 않는 모델 또는 문항 수입니다." });
  }

  const apiUrl = process.env.MODEL_API_URL;
  const apiKey = process.env.MODEL_API_KEY;
  if (!apiUrl || !apiKey) {
    return res.status(500).json({ error: "[서버 오류] MODEL_API_URL 또는 MODEL_API_KEY가 설정되지 않았습니다." });
  }

  try {
    const upstream = await fetch(apiUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        response_mime_type: "application/json",
        contents: [
          {
            role: "user",
            parts: [
              {
                text:
                  "사실 검증이 끝난 상식 퀴즈 4문항을 만들어 JSON으로만 답하세요. " +
                  "4문항의 주제는 각각 달라야 합니다. " +
                  '형식: {"questions":[{"topic":"주제","question":"질문","options":["보기1","보기2","보기3","보기4"],"answerIndex":0,"explanation":"해설"}]}'
              }
            ]
          }
        ]
      })
    });

    if (!upstream.ok) {
      return res.status(502).json({ error: `[서버 오류] 업스트림 HTTP ${upstream.status}` });
    }

    const raw = await upstream.json();
    const text = raw?.candidates?.[0]?.content?.parts?.[0]?.text ?? raw?.text ?? "";
    const parsed = JSON.parse(text);

    if (!Array.isArray(parsed?.questions) || parsed.questions.length !== 4) {
      return res.status(502).json({ error: "[서버 오류] 4문항 형식이 아닙니다." });
    }

    const topics = new Set(parsed.questions.map((q) => q.topic));
    if (topics.size !== 4) {
      return res.status(502).json({ error: "[서버 오류] 4문항의 주제가 중복되었습니다." });
    }

    return res.json({ questions: parsed.questions });
  } catch (err) {
    return res.status(500).json({ error: `[서버 오류] ${err.message}` });
  }
});

app.use(express.static(__dirname));

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// ==========================================
// 13. Vercel 서버리스 export
// ==========================================

module.exports = app;
