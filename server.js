const express = require('express');
const axios = require('axios');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');

const { createQuizPayload } = require('./prdPrompt');

const app = express();

// ==========================================
// 1. 워커 설정
// ==========================================

const WORKERS = [
    {
        id: 1,
        name: 'WORKER-1',
        model: 'gemma-4-26b-a4b-it',
        apiKey: process.env.GEMINI_API_KEY_3
    },
    {
        id: 2,
        name: 'WORKER-2',
        model: 'gemma-4-31b-it',
        apiKey: process.env.GEMINI_API_KEY
    },
    {   
       id: 3,
       name: 'WORKER-3',
       model: 'gemma-4-26b-a4b-it',
       apiKey: process.env.GEMINI_API_KEY_2
    }
];

// ==========================================
// 2. 보안 설정
// ==========================================

const TOKEN_SECRET = process.env.TOKEN_SECRET || 'default-quiz-secret-key-32bytes';
const ENCRYPTION_KEY = crypto.createHash('sha256').update(String(TOKEN_SECRET)).digest();
const ALGORITHM = 'aes-256-gcm';

// ==========================================
// 3. 유틸리티
// ==========================================

function encrypt(text) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(ALGORITHM, ENCRYPTION_KEY, iv);

    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');

    const authTag = cipher.getAuthTag().toString('hex');

    return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

function decrypt(token) {
    const [ivHex, authTagHex, encryptedText] = token.split(':');

    const decipher = crypto.createDecipheriv(
        ALGORITHM,
        ENCRYPTION_KEY,
        Buffer.from(ivHex, 'hex')
    );

    decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));

    let decrypted = decipher.update(encryptedText, 'hex', 'utf8');
    decrypted += decipher.final('utf8');

    return decrypted;
}

function extractJsonFromText(rawText) {
    let text = rawText.trim();

    if (text.includes("```")) {
        text = text.replace(/```[a-z]*\n?/gi, "").replace(/```/g, "").trim();
    }

    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");

    if (start === -1 || end === -1) {
        throw new Error("JSON 구조를 찾을 수 없습니다.");
    }

    return text.slice(start, end + 1);
}

// ==========================================
// 4. API 재시도
// ==========================================
// 워커별 최근 503 발생 시각
const worker503Times = {
    'WORKER-1': 0,
    'WORKER-2': 0
};

async function postWithRetry(
    url,
    payload,
    apiKey,
    worker,
    maxRetries = 2
) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            return await axios.post(url, payload, {
                headers: {
                    'Content-Type': 'application/json',
                    'x-goog-api-key': apiKey
                },
                timeout: 110000
            });

        } catch (err) {
            const status = err.response?.status;

            console.error('[GEMINI API DEBUG]', {
    timestamp: new Date().toISOString(),
    attempt: attempt + 1,
    url,
    model: url.split('/models/')[1]?.split(':')[0],
    status,
    axiosCode: err.code,
    responseStatus: err.response?.statusText,
    errorStatus: err.response?.data?.error?.status,
    errorMessage: err.response?.data?.error?.message,
    errorCode: err.response?.data?.error?.code,
    responseHeaders: {
        requestId:
            err.response?.headers?.['x-request-id'] ||
            err.response?.headers?.['request-id'] ||
            err.response?.headers?.['x-goog-request-id'],
        retryAfter: err.response?.headers?.['retry-after']
    },
    payloadBytes: Buffer.byteLength(JSON.stringify(payload), 'utf8')
});

            if (
                (status === 429 || status >= 500) &&
                attempt < maxRetries
            ) {
                let delay = 3900 * Math.pow(2, attempt)+ Math.random() * 900;


                // 503 동시 발생 감지
if (status === 503) {
    console.log('문법 정상')

    worker503Times[worker.name] = Date.now();

    // 상대 워커의 503 발생 여부 확인
    await new Promise(resolve =>
        setTimeout(resolve, 2000)
    );

    const otherWorker =
        worker.name === 'WORKER-1'
            ? 'WORKER-2'
            : 'WORKER-1';

    const otherTime = worker503Times[otherWorker];

    const simultaneous503 =
        otherTime > 0 &&
        Math.abs(
            worker503Times[worker.name] - otherTime
        ) <= 4000;

    // WORKER-2에만 추가 8초
    if (
        simultaneous503 &&
        worker.name === 'WORKER-2'
    ) {
        delay += 8000;

        console.warn(
            '[WORKER-2] 동시 503 감지: 추가 8초 지연'
        );
    }
}
                console.warn(
                    `[${worker.name}] ${delay / 1000}초 후 재시도`
                );

                await new Promise(resolve =>
                    setTimeout(resolve, delay)
                );

                continue;
            }

            throw err;
        }
    }
}

// ==========================================
// 5. 개별 퀴즈 생성
// ==========================================

async function generateSingleQuiz(topic, seenQuestions, worker, onFailure) {
    if (!worker.apiKey) {
        console.error(`[${worker.name}] API 키 미설정`);
        onFailure?.();
        return null;
    }

    const API_URL =
        `https://generativelanguage.googleapis.com/v1beta/models/${worker.model}:generateContent`;

    try {
        const payload = createQuizPayload(topic, seenQuestions);

        console.log(`\n[${worker.name}] 주제: ${topic} 생성 중...`);

        const response = await postWithRetry(
    API_URL,
    payload,
    worker.apiKey,
    worker
);

        console.log(`[${worker.name}] API 응답 상태: ${response.status}`);

        const candidate = response.data?.candidates?.[0];

        if (!candidate || !candidate.content?.parts) {
            console.error(
                `[${worker.name}] 응답 구조 오류:`,
                JSON.stringify(response.data, null, 2)
            );
            onFailure?.();
            return null;
        }

        const parts = candidate.content.parts;

// 1. text 속성이 있는 파트를 찾음
const textPart = parts.find(p => p.text);

if (textPart) {
    const rawText = textPart.text;
    
    // 2. 정규표현식을 사용하여 가장 바깥쪽의 { ... } 구간만 추출
    // [\s\S]* 는 줄바꿈을 포함한 모든 문자를 의미합니다.
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);

    if (jsonMatch) {
        try {
            // 3. 추출된 JSON 문자열만 파싱
            const jsonData = JSON.parse(jsonMatch[0]);
            console.log(`[${worker.name}] JSON 추출 성공:`, jsonData);
            
            // 여기서부터 jsonData 사용
        } catch (e) {
            console.error(`[${worker.name}] JSON 파싱 에러 (문법 오류):`, e.message);
            console.error(`[${worker.name}] 추출된 문자열:`, jsonMatch[0]);
        }
    } else {
        console.error(`[${worker.name}] 에러: 텍스트 내에 JSON 구조({ })를 찾을 수 없음`);
        console.error(`[${worker.name}] 원본 텍스트:`, rawText);
    }
} else {
    console.error(`[${worker.name}] 에러: text 파트를 찾을 수 없음`);
}
        

        const cleanJson = extractJsonFromText(textPart.text);

        const parsed = JSON.parse(cleanJson);

        if (
            !parsed.question ||
            !parsed.choices ||
            parsed.choices.length !== 4
        ) {
            console.error(`[${worker.name}] JSON 필드 부족:`, parsed);
            onFailure?.();
            return null;
        }

        console.log(`[${worker.name}] [SUCCESS] ${topic} 생성 완료`);

        return {
            topic: topic,
            question: parsed.question,
            choices: parsed.choices,
            correctAnswerIndex: parsed.correctAnswerIndex ?? 0,
            correctAnswerText:
                parsed.correctAnswerText ||
                parsed.choices[parsed.correctAnswerIndex ?? 0],
            explanation: parsed.explanation
        };

    } catch (err) {
        if (err.response) {
            console.error(
                `[${worker.name}] [API ERROR - ${topic}]`,
                {
                    status: err.response.status,
                    data: err.response.data
                }
            );
        } else {
            console.error(
                `[${worker.name}] [CLIENT ERROR - ${topic}]`,
                err.message
            );
        }

        onFailure?.();
        return null;
    }
}

async function runWorker(worker, topics, seenQuestions, onItemFailure) {
    console.log(`\n========== ${worker.name} 시작 ==========`);
    console.log(`[${worker.name}] 모델: ${worker.model}`);
    console.log(`[${worker.name}] 작업 수: ${topics.length}`);

    if (!worker.apiKey) {
        console.error(`[${worker.name}] API 키 미설정 - 작업 건너뜀`);
        onItemFailure?.();
        return [];
    }

    const successfulResults = [];

    for (let i = 0; i < topics.length; i++) {

        // 두 번째 작업부터 20초 대기
        if (i > 0) {
            console.log(`[${worker.name}] 다음 작업까지 18초 대기`);
            await new Promise(resolve => setTimeout(resolve, 18000));
        }

        const topic = topics[i];

        const result = await generateSingleQuiz(
            topic,
            seenQuestions,
            worker,
            onItemFailure
        );

        await new Promise(r => setTimeout(r, 8600));

        if (result !== null) {
            successfulResults.push(result);
        }
    }

    console.log(
        `[${worker.name}] 완료: ${successfulResults.length}/${topics.length}`
    );

    return successfulResults;
}

// ==========================================
// 7. 주제 설정
// ==========================================

const ALL_TOPICS = [
    "문화예술",
    "환경",
    "과학",
    "역사",
    "디지털 리터러시",
    "인권 리터러시",
    "한글 맞춤법",
    "코딩",
    "안전 및 건강상식",
    "경제",
    "지리",
    "정치",
    "심리학"
];

let MASTER_QUIZ_DATA = [];

// ==========================================
// 8. Express 설정
// ==========================================

app.use(cors());
app.use(express.json());

// ==========================================
// 9. 퀴즈 생성 API
// ==========================================

app.post('/api/quiz', async (req, res) => {

    try {
        const history = Array.isArray(req.body?.history)
            ? req.body.history
            : [];

        const seenQuestions = history
            .map(h => (h.question || '').trim())
            .filter(Boolean);

        const shuffledTopics = [...ALL_TOPICS]
            .sort(() => Math.random() - 0.5)
            .slice(0, 5);

        // 첫 번째 주제는 워커 작업 분배와 별개로 먼저 생성
        const firstTopic = shuffledTopics[0];
        const worker1Topics = shuffledTopics.slice(1, 3);
        const worker2Topics = shuffledTopics.slice(3, 5);

        MASTER_QUIZ_DATA = [];

        console.log('\n================================');
        console.log('[첫 번째 문제 선행 생성]');
        console.log('================================');

        // 선행 문제는 WORKER-3의 모델/API 키로 독립 생성
        const firstQuiz = await generateSingleQuiz(
            firstTopic,
            seenQuestions,
            WORKERS[2]
        );

        const workerSeenQuestions = firstQuiz
            ? [...seenQuestions, firstQuiz.question]
            : seenQuestions;

        console.log('\n================================');
        console.log('[WORKER-1, WORKER-2 비동기 생성 시작]');
        console.log('================================');

        // WORKER-1: 남은 문제 중 2개를 즉시 비동기 생성
        const worker1Promise = runWorker(
            WORKERS[0],
            worker1Topics,
            workerSeenQuestions
        );

        // WORKER-1 시작 시점으로부터 42초 후 WORKER-2 시작
        await new Promise(resolve => setTimeout(resolve, 42000));

        // WORKER-2: 나머지 2개를 비동기 생성
        const worker2Promise = runWorker(
            WORKERS[1],
            worker2Topics,
            workerSeenQuestions
        );

        // 두 워커의 작업이 모두 끝날 때까지 대기
        const workerResults = await Promise.all([
            worker1Promise,
            worker2Promise
        ]);

        // ----------------------------------
        // 결과 통합
        // ----------------------------------

        MASTER_QUIZ_DATA = [
            ...(firstQuiz ? [firstQuiz] : []),
            ...workerResults.flat()
        ];

        console.log(
            `[최종 결과] ${MASTER_QUIZ_DATA.length}/5개 생성 성공`
        );

        if (MASTER_QUIZ_DATA.length === 0) {
            return res.status(503).json({
                errorCode: "DATA_UNAVAILABLE"
            });
        }

        // ----------------------------------
        // 정답 암호화
        // ----------------------------------

        const sanitized = MASTER_QUIZ_DATA.map((q, idx) => {

            const { correctAnswerIndex, ...rest } = q;

            return {
                ...rest,
                id: idx + 1,
                token: encrypt(
                    JSON.stringify({
                        id: idx + 1,
                        correctAnswerIndex
                    })
                )
            };
        });

        return res.status(200).json(sanitized);

    } catch (err) {

        console.error(
            '[QUIZ API ERROR]',
            err.message
        );

        return res.status(500).json({
            errorCode: "INTERNAL_SERVER_ERROR"
        });
    }
});

// ==========================================
// 10. 정답 확인 API
// ==========================================

app.get('/api/answer-key', async (req, res) => {

    const tokenInput =
        req.query.tokens ||
        req.query.token ||
        req.headers['x-quiz-token'];

    if (tokenInput) {
        try {
            const tokenList = Array.isArray(tokenInput)
                ? tokenInput
                : String(tokenInput).split(',');

            const answerKey = {};

            for (const t of tokenList) {
                const decoded = JSON.parse(
                    decrypt(t.trim())
                );

                answerKey[decoded.id] =
                    decoded.correctAnswerIndex;
            }

            return res.status(200).json(answerKey);

        } catch (err) {
            return res.status(400).json({
                errorCode: "INVALID_TOKEN"
            });
        }
    }

    return res.status(503).json({
        errorCode: "DATA_UNAVAILABLE"
    });
});

// ==========================================
// 11. 퀴즈 초기화 API
// ==========================================

app.post('/api/reset-quiz', (req, res) => {
    MASTER_QUIZ_DATA = [];

    res.json({
        success: true
    });
});

// ==========================================
// 12. 정적 파일
// ==========================================

app.use(express.static(__dirname));

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// ==========================================
// 13. Vercel 서버리스 export
// ==========================================

module.exports = app;
