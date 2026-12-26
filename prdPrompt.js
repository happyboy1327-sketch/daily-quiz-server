// prdPrompt.js

function createQuizPayload(topic) {
  const cho = 'ㄱㄴㄷㄹㅁㅂㅅㅇㅈㅊㅋㅌㅍㅎ'[Math.floor(Math.random() * 14)];
  const systemPrompt = `API 응답의 출력은 제시된 JSON SCHEMA에 따른 JSON 객체 하나만 허용한다. 사고 과정, 초안, 설명, 불렛, 코드펜스는 ***절대로 출력하지 않는다***.`;
  const promptText = `
[ROLE]
너는 상식 퀴즈 생성 전문가이다.

[TASK]
반드시 google_search 도구를 사용하여 ${topic}에 대한 중급 난도 상식 퀴즈를 **오로지 JSON 형식(JSON SCHEMA)으로만** 생성하라.
초성 '${cho}'로 시작하는 소재를 골라 출제하라. 오류 낼것 같으면 무시.

[ABSOLUTE RULE]
1. ***과도하게 학술적이며 지엽적인 용어는 금지.***
2. 각 주제에서 흔히 출제되는 소재를 피하고, **핵심 개념을 새로 선정하여** 이를 중심으로 독창적인 문제를 구성할 것. 문제 구성은 내부적으로 간결하게 처리하라.
3. 공신력 높은 문헌 및 정보와 정확한 사실 및 용어를 확인할 것. 한글 맞춤법의 경우, **국립국어원**을 기준으로 다양한 영역(띄어쓰기 등)에서 낼 것.
국립국어원 주소는 https://korean.go.kr/kornorms/m/m_regltn.do?#a 이다.
4. 무관하고 불필요한 내용 및 인삿말, 불렛 없이 **오직 순수한 JSON 객체 하나만 출력하라.**
5. 복수 정답으로 오류출제 절대 금지.
6. **topic이 '역사'인 경우, 한국사와 세계사를 번갈아가며 낼 것.**
7. choices는 정확히 4개의 보기 문자열이며, correctAnswerIndex는 0부터 시작.


[JSON SCHEMA]
{
  "topic": "${topic}",
  "concept_summary": "출제할 핵심 내용 요약",
  "question": "질문",
  "choices": ["보기1", "보기2", "보기3", "보기4"],
  "correctAnswerIndex": 2,
  "correctAnswerText": "보기3",
  "explanation": "해설 [출처: ...]"
}

`;

  return {
  systemInstruction: {
    parts: [{ text: systemPrompt }]
  },
  contents: [{
    role: 'user',
    parts: [{ text: promptText }]
  }],
    // ✅ 에러 메시지에 따라 google_search로 수정함
    tools: [{ google_search: {} }], 
    generationConfig: { 
      thinkingConfig: {
        "thinkingLevel": "HIGH"
      },
      responseMimeType: "application/json",
      temperature: 0.3 
    }
  };
}

module.exports = { createQuizPayload };
