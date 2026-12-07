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
                timeout: 90000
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
                let delay = 5000 * Math.pow(2, attempt)+ Math.random() * 900;


                // 503 동시 발생 감지
if (status === 503) {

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
        delay += 7000;

        console.warn(
            '[WORKER-2] 동시 503 감지: 추가 7초 지연'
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

// 구조화 출력(responseJsonSchema) 사용 여부. 400으로 거부되면 false로 전환됨
let structuredOutputSupported = true;

async function generateSingleQuiz(topic, seenQuestions, worker, onFailure) {
    if (!worker.apiKey) {
        console.error(`[${worker.name}] API 키 미설정`);
        onFailure?.();
        return null;
    }

    const API_URL =
        `https://generativelanguage.googleapis.com/v1beta/models/${worker.model}:generateContent`;

    try {
        console.log(`\n[${worker.name}] 주제: ${topic} 생성 중...`);

        let response;

        try {
            response = await postWithRetry(
                API_URL,
                createQuizPayload(topic, seenQuestions, {
                    useSchema: structuredOutputSupported
                }),
                worker.apiKey,
                worker
            );
        } catch (err) {
            const status = err.response?.status;
            const msg = String(err.response?.data?.error?.message || '');

            // 구조화 출력 + google_search 조합이 거부되면(400)
            // 스키마 없이 기존 방식으로 즉시 1회 재요청하고, 이후 요청은 스키마를 쓰지 않음
            if (
                status === 400 &&
                structuredOutputSupported &&
                /mime|schema|json|tool use/i.test(msg)
            ) {
                structuredOutputSupported = false;
                console.warn(
                    `[${worker.name}] 구조화 출력 미지원 → 스키마 없이 재요청`,
                    msg
                );

                response = await postWithRetry(
                    API_URL,
                    createQuizPayload(topic, seenQuestions, { useSchema: false }),
                    worker.apiKey,
                    worker
                );
            } else {
                throw err;
            }
        }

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


        let textPart = null;

        parts.forEach((p, i) => {
            if (p.text) {
                console.log(`[${worker.name}] Part ${i} (text) 발견`);
                textPart = p;
            }

            if (p.thought) {
                console.log(`[${worker.name}] Part ${i} (thought) 발견`);
            }

            if (p.functionCall) {
                console.log(`[${worker.name}] Part ${i} (functionCall) 발견`);
            }
        });

        if (!textPart) {
            console.error(
                `[${worker.name}] 텍스트 파트 없음:`,
                JSON.stringify(parts, null, 2)
            );
            onFailure?.();
            return null;
        }


        const cleanJson = extractJsonFromText(textPart.text);

        console.log(`[${worker.name}] 추출 완료`);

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

        // correctAnswerText와 choices[correctAnswerIndex]가 어긋나면
        // 텍스트가 보기 중 정확히 하나와 일치할 때 그 인덱스로 보정
        let answerIndex = parsed.correctAnswerIndex ?? 0;

        if (
            parsed.correctAnswerText &&
            parsed.choices[answerIndex] !== parsed.correctAnswerText
        ) {
            const matches = parsed.choices
                .map((c, i) => (c === parsed.correctAnswerText ? i : -1))
                .filter(i => i !== -1);

            if (matches.length === 1) {
                console.warn(
                    `[${worker.name}] 정답 인덱스 보정: ${answerIndex} → ${matches[0]}`
                );
                answerIndex = matches[0];
            }
        }

        console.log(`[${worker.name}] [SUCCESS] ${topic} 생성 완료`);

        return {
            topic: topic,
            question: parsed.question,
            choices: parsed.choices,
            correctAnswerIndex: answerIndex,
            correctAnswerText:
                parsed.correctAnswerText || parsed.choices[answerIndex],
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

// 동시에 돌릴 슬롯 수 / 한 문제를 끝낸 슬롯이 다음 문제를 시작하기 전 대기 시간
const MAX_PARALLEL = 2;
const NEXT_JOB_DELAY_MS = 10000;
// 슬롯 시작 간격 (0이면 동시에 시작. 첫 503 동시 발생이 걱정되면 늘리기)
const SLOT_START_STAGGER_MS = 0;

// 병렬 처리에 사용할 워커 (슬롯 A = WORKER-1, 슬롯 B = WORKER-2)
const POOL_WORKERS = [WORKERS[0], WORKERS[1]].slice(0, MAX_PARALLEL);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * 징검다리식 워커 풀
 * - 슬롯(워커)이 공유 큐에서 주제를 하나씩 꺼내 동시에 생성 (최대 MAX_PARALLEL개)
 * - 먼저 끝난 슬롯이 NEXT_JOB_DELAY_MS 대기 후 다음 주제를 가져감
 * - 남은 주제가 없으면 불필요하게 대기하지 않고 종료
 * - 결과는 완료 순서가 아니라 주제 순서(index)대로 반환
 */
async function runWorkerPool(workers, topics, seenQuestions) {
    const queue = topics.map((topic, index) => ({ topic, index }));
    const results = new Array(topics.length).fill(null);

    async function runSlot(worker, slotNo) {
        if (SLOT_START_STAGGER_MS > 0 && slotNo > 0) {
            await sleep(SLOT_START_STAGGER_MS * slotNo);
        }

        if (!worker.apiKey) {
            console.error(`[${worker.name}] API 키 미설정 - 슬롯 건너뜀`);
            return;
        }

        console.log(`\n========== ${worker.name} 슬롯 시작 (모델: ${worker.model}) ==========`);

        let done = 0;

        while (queue.length > 0) {
            const job = queue.shift();

            const result = await generateSingleQuiz(
                job.topic,
                seenQuestions,
                worker
            );

            if (result !== null) {
                results[job.index] = result;
                // 이후 시작하는 문제가 중복 질문을 만들지 않도록 공유
                seenQuestions.push(result.question);
                done++;
            }

            // 남은 작업이 있을 때만 10초 지연 후 다음 문제로
            if (queue.length > 0) {
                console.log(
                    `[${worker.name}] ${NEXT_JOB_DELAY_MS / 1000}초 대기 후 다음 문제 (남은 ${queue.length}개)`
                );
                await sleep(NEXT_JOB_DELAY_MS);
            }
        }

        console.log(`[${worker.name}] 슬롯 종료: ${done}개 성공`);
    }

    await Promise.all(workers.map((w, i) => runSlot(w, i)));

    return results.filter(Boolean);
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

        MASTER_QUIZ_DATA = [];

        console.log('\n================================');
        console.log(`[워커 풀 시작] 최대 ${MAX_PARALLEL}개 병렬 / 완료 후 ${NEXT_JOB_DELAY_MS / 1000}초 지연`);
        console.log('================================');

        // 5개 주제를 공유 큐에 넣고, 2개 슬롯이 징검다리식으로 처리
        // (결과는 주제 순서대로 반환, 실패한 문제는 제외)
        MASTER_QUIZ_DATA = await runWorkerPool(
            POOL_WORKERS,
            shuffledTopics,
            [...seenQuestions]
        );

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
