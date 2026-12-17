// prdPrompt.js

function createQuizPayload(topic) {
  const promptText = `
[ROLE]
너는 상식 퀴즈 생성 전문가이다.

[TASK]
반드시 google_search 도구를 사용하여 ${topic}에 대한 중급 난도 상식 퀴즈를 생성하라. 

[ABSOLUTE RULE]
1. ***학술적이며 지엽적인 용어는 금지.***
2. 문제 생성 전, 해당 주제의 **무작위 관점과 무작위 육하원칙**을 골라서 핵심 개념을 논리적으로 설계할 것.
3. 공신력 높은 문헌 및 정보와 정확한 사실 및 용어를 확인할 것.
4. 불필요한 내용 및 인삿말 없이 **오직 순수한 JSON 객체 하나만 출력하라.**
5. 복수 정답으로 오류출제 절대 금지.
6. choices는 정확히 4개의 보기 문자열이며, correctAnswerIndex는 0부터 시작.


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

  return {
    contents: [{
      role: 'user',
      parts: [{ text: promptText }]
    }],
    // ✅ 에러 메시지에 따라 google_search로 수정함
    tools: [{ google_search: {} }], 
    generationConfig: { 
      // ❌ responseMimeType: "application/json" 을 반드시 제거해야 400 에러가 안 납니다.
      // 대신 프롬프트와 extractJsonFromText 함수로 JSON을 뽑아냅니다.
      thinkingConfig: {
        "thinkingLevel": "HIGH"
      },
      temperature: 0.3 
    }
  };
}

module.exports = { createQuizPayload };
