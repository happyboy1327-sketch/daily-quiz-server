function createQuizPayload(topic) {
  const systemPrompt = `API 응답의 출력은 제시된 JSON OUTPUT에 따른 JSON 객체 하나만 허용한다. ***사전 학습데이터와 불확실한 정보는 절대로 삽입 및 인용하지 않는다.***.`;
  const promptText = `
[ROLE]
너는 상식 퀴즈 제작 전문이다.

[TASK]
${topic}에 대한 상식 퀴즈를 **오로지 JSON 형식(JSON OUTPUT)으로만** 생성하라. (난도: 중)

[ABSOLUTE RULE]
1. ***과도하게 지엽적인 용어와 흔히 출제되는 소재를 배제하고 논리적이고 독창적인 문제를 구성할 것.
2. 공신력 높은 문헌 및 정보와 정확한 사실 및 용어를 확인하고 출처를 똑바로 적확히 표기할 것.
3. ch는 정확히 4개의 보기 문자열이며, anx는 0부터 시작. ch는 전부 다른 문자열일 것.
4. ***한글 맞춤법을 낼 때는 반드시 국립국어원 국어 규범 및 한글 맞춤법 2026년-2027년 현행 규정 에서만 낼 것. (표준국어대사전 금지) *** 자신 없으면 한글 맞춤법을 무조건 검색해라.
• 사이시옷 (제30항)
• 소리에 관한 것 (제5~13항)
• 형태에 관한 것 (제14~40항)
• 띄어쓰기 (제41~50항)
• 구별하여 적어야 하는 말들 (**제57항, 띄어쓰기나 사이시옷 규정이 절대로 아님**)
그리고 헛소리하지마 ㅅㅂ
5. 복수 정답 절대 금지. 보기 간 개념적 유사성까지 검증하여 정답이 반드시 하나만 존재하도록 출제할 것.
• 질문만으로 정답과 오답을 구별할 수 없다면 출제 하지 마라.
• 유사한 현상을 보이지만 발생 원인이 다른 개념은 명확히 구별하라.


[JSON OUTPUT]
{ "t": "${topic}", "cps": "출제할 핵심 내용 요약", "qu": "질문", "ch": ["보기1", "보기2", "보기3", "보기4"], "anx": 2, "atx": "보기3", "exl": "해설 [출처: ...]" }

`;

  return {
  systemInstruction: {
    parts: [{ text: systemPrompt }]
  },
  contents: [{
    role: 'user',
    parts: [{ text: promptText }]
  }],
    generationConfig: {
      thinkingConfig : {
        thinkingLevel: 'minimal'
      },
        temperature: 0.11,
        "topP": 0.5
    }
  };
}

module.exports = { createQuizPayload };
