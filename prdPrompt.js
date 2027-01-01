const { randomInt } = require('node:crypto');

const CHO_LIST = ['ㄱ', 'ㄴ', 'ㄷ', 'ㄹ', 'ㅁ', 'ㅂ', 'ㅅ', 'ㅇ', 'ㅈ', 'ㅋ', 'ㅌ', 'ㅍ', 'ㅎ'];
let choPool = [];
let lastCho = '';

// 13개 초성을 겹치지 않게 한 바퀴씩 순환시키는 가장 간단한 함수
function getNextCho() {
  if (choPool.length === 0) {
    choPool = [...CHO_LIST];
    // 피셔-예이츠 셔플로 무작위 섞기
    for (let i = choPool.length - 1; i > 0; i--) {
      const j = randomInt(0, i + 1);
      [choPool[i], choPool[j]] = [choPool[j], choPool[i]];
    }
    // 13개가 다 돌아서 새로 섞었을 때, 직전 라운드 마지막 글자와 첫 글자가 겹치면 자리 교체
    if (choPool[choPool.length - 1] === lastCho) {
      [choPool[0], choPool[choPool.length - 1]] = [choPool[choPool.length - 1], choPool[0]];
    }
  }

  lastCho = choPool.pop();
  return lastCho;
}

function createQuizPayload(topic) {
  const isKoreanSpelling = topic === '한글 맞춤법';
  const cho = getNextCho();

  const systemPrompt = isKoreanSpelling
    ? `API 응답의 출력은 제시된 JSON OUTPUT에 따른 JSON 객체 하나만 허용한다. 확실하게 검증된 사실만 출제하라.` 
    : `API 응답의 출력은 제시된 JSON OUTPUT에 따른 JSON 객체 하나만 허용한다. 오탈자를 절대로 넣지 말고, 확실하게 검증된 문법과 단어, 문장만 출제하라.`;

  // '한글 맞춤법' 주제일 때만 적용할 전용 규칙
  const koreanSpellingRule = topic === '한글 맞춤법' ? `
5. ***한글 맞춤법을 낼 때는 반드시 국립국어원 국어 규범 및 한글 맞춤법 2026년-2027년 현행 규정에서만 낼 것. (표준국어대사전 금지)***
• 사이시옷 (제30항)
• 소리에 관한 것 (제5~13항)
• 형태에 관한 것 (제14~40항)
• 띄어쓰기 (제41~50항)
• 구별하여 적어야 하는 말들 (**제57항, 띄어쓰기나 사이시옷 규정이 절대로 아님**)
6. 실제로 해당 조항에 명시된 단어의 한자어 어원과 실제 문맥상 의미를 대조하고, 의미에 맞는 표기를 검증할 것. 
단순히 발음이나 유사한 단어만으로 정답을 결정하지 말고, 고의로 만든 오탈자는 절대 금물.` : '';

  const promptText = `
[ROLE]
너는 논리적으로 파고드는 "${topic}" 분야의 상식 퀴즈 제작 전문가다.

[TASK]
반드시 **"${topic}"** 주제에만 해당하는 상식 퀴즈를 **오로지 JSON 형식(JSON OUTPUT)으로만** 추출하고, 가급적 초성 '${cho}'(으)로 시작하는 핵심 개념이나 용어를 우선 선정하되, 적절한 개념이 없다면 다른 자연스러운 개념으로 출제하라. (난도: 중)
다른 분야(예: 한글 맞춤법 등 요청된 주제 외 분야)의 문제는 절대 출제하지 마라.

[ABSOLUTE RULE]
1. ***과도하게 지엽적인 용어와 흔히 출제되는 소재를 배제하고 논리적이고 독창적인 문제를 구성할 것.*** 질문(qu)을 오탈자 없이 생성할 것.
2. 공신력 높은 문헌 및 정보와 정확한 사실 및 용어를 확인하고 출처를 똑바로 적확히 표기할 것.
3. ch는 정확히 4개의 보기 문자열이며, anx는 0부터 시작. ch는 전부 다른 문자열일 것.
4. 정답을 결정하는 유일한 조건과 기준을 설정한 후에 질문을 구성할 것. ***보기 간 개념적 유사성까지 검증하여 정답이 반드시 하나만 존재하도록 출제할 것.***
• 질문만으로 정답과 오답을 구별할 수 없다면 출제하지 마라.
• 유사한 현상을 보이지만 발생 원인이 다른 개념은 명확히 구별하라.
${koreanSpellingRule}

[JSON OUTPUT]
{ "t": "${topic}", "cps": "출제할 핵심 내용 요약", "qu": "질문", "ch": ["보기1", "보기2", "보기3", "보기4"], "anx": 2, "atx": "보기3", "exl": "해설 [출처: ...]" }
`;

  const payload = {
    systemInstruction: {
      parts: [{ text: systemPrompt }]
    },
    contents: [{
      role: 'user',
      parts: [{ text: promptText }]
    }],
    generationConfig: {
      thinkingConfig: {
        thinkingLevel: 'minimal'
      },
      temperature: 0.21
    }
  };

  if (isKoreanSpelling) {
    payload.tools = [{ googleSearch: {} }];
  }

  return payload;
}

module.exports = { createQuizPayload };
