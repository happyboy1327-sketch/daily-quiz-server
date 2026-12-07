// prdPrompt.js

const QUIZ_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    topic: { type: "string" },
    concept_summary: { type: "string", description: "출제할 핵심 내용 짧게 1줄 요약" },
    question: { type: "string", description: "120자 이내의 질문" },
    choices: { type: "array", items: { type: "string" } },
    correctAnswerIndex: { type: "integer" },
    correctAnswerText: { type: "string" },
    explanation: { type: "string", description: "해설 [출처: ...]" }
  },
  required: [
    "topic",
    "concept_summary",
    "question",
    "choices",
    "correctAnswerIndex",
    "correctAnswerText",
    "explanation"
  ]
};

/**
 * @param {string} topic
 * @param {string[]} previousQuestions
 * @param {{ useSchema?: boolean }} options
 *   useSchema=true  : responseMimeType + responseJsonSchema 사용 (구조화 출력)
 *   useSchema=false : 기존 방식 (프롬프트로 JSON 유도 + extractJsonFromText)
 */
function createQuizPayload(topic, previousQuestions = [], { useSchema = true } = {}) {
  const outputRule = useSchema
    ? `
[OUTPUT RULE]
- 응답은 지정된 JSON 스키마에 맞춰 JSON 객체 하나만 출력하라.
- topic 값은 반드시 "${topic}" 그대로 사용하라.
- correctAnswerText는 choices[correctAnswerIndex]와 정확히 일치해야 한다.
- explanation은 "해설 [출처: ...]" 형식으로 작성하라.
`
    : `
[OUTPUT RULE - CRITICAL]
1. 반드시 아래의 JSON 형식을 준수하여 응답하라.
2. **JSON 외에 어떠한 설명, 인사말, 생각 과정, 검색 결과 요약도 포함하지 마라.**
3. **오직 순수한 JSON 객체 하나만 출력하라.**

[JSON SCHEMA]
{
  "topic": "${topic}",
  "concept_summary": "출제할 핵심 내용 짧게 1줄 요약",
  "question": "120자 이내의 질문",
  "choices": ["보기1", "보기2", "보기3", "보기4"],
  "correctAnswerIndex": 0,
  "correctAnswerText": "정답 텍스트",
  "explanation": "해설 [출처: ...]"
}
`;

  const promptText = `
[ROLE]
너는 전문적인 퀴즈 생성 에이전트이다.

[TASK]
${topic}에 대한 중급 난도 상식 퀴즈를 생성하라.

[INTERNAL PROCESS]
1. Thinking: 문제 생성 전, 해당 주제의 **새로운 소재**를 다루는 핵심 개념을 논리적으로 설계하라. **단골 소재 출제는 금지.**
2. Grounding: 반드시 google_search 도구를 사용하여 매번 다른 쿼리의 2025-2026년 기준 최신 정보와 정확한 사실을 확인하고 검색하라.
* 위 과정은 내부에서만 수행하여야 하며, 절대로 텍스트로 출력 금지.
${outputRule}
[CONSTRAINTS]
- ${topic}과 관련 없는 문제는 절대 금지.
- 맞춤법은 국립국어원 기준을 준수하여 다양한 영역에서 출제.
- 복수 정답으로 오류출제 절대 금지.
- choices는 정확히 4개의 보기 문자열 배열.
- correctAnswerIndex는 0부터 시작.
- 이전 문제와 중복 금지: ${previousQuestions.slice(-5).join("\n")}

`;

  const generationConfig = {
    thinkingConfig: {
      thinkingLevel: "HIGH"
    },
    temperature: 0.3
  };

  if (useSchema) {
    generationConfig.responseMimeType = "application/json";
    generationConfig.responseJsonSchema = QUIZ_RESPONSE_SCHEMA;
  }

  return {
    contents: [{
      role: 'user',
      parts: [{ text: promptText }]
    }],
    tools: [{ google_search: {} }],
    generationConfig
  };
}

module.exports = { createQuizPayload };
