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
        apiKey: process.env.GEMINI_API_KEY
    },
    {
        id: 2,
        name: 'WORKER-2',
        model: 'gemma-4-26b-a4b-it',
        apiKey: process.env.GEMINI_API_KEY_3
    },
    {   
       id: 3,
       name: 'WORKER-3',
       model: 'gemma-4-26b-a4b-it',
       apiKey: process.env.GEMINI_API_KEY_3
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

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// 400 이상 HTTP 에러 및 타임아웃 누적 카운터 (4회 이상 시 재시도 1회로 축소)
let http4xxPlusErrorCount = 0;

async function postWithRetry(
    url,
    payload,
    apiKey,
    worker,
    maxRetries = 2,
    isLastProblem = false
) {
    // 누적 에러가 4번 이상 발생했으면 최대 재시도 횟수를 1회로 축소
    const effectiveMaxRetries = http4xxPlusErrorCount >= 4
        ? Math.min(maxRetries, 1)
        : maxRetries;

    for (let attempt = 0; attempt <= effectiveMaxRetries; attempt++) {
        try {
            await sleep(1500);
            
            return await axios.post(url, payload, {
                headers: {
                    'Content-Type': 'application/json',
                    'x-goog-api-key': apiKey
                },
                timeout: 142000
            });

        } catch (err) {
            const status = err.response?.status;

            // 마지막(5번째) 문제는 503 발생 즉시 현재 워커의 재시도를 중단하고
            // 워커 풀에 실패를 반환해 다른 워커가 한 번 이어받도록 한다.
            if (isLastProblem && status === 503) {
                console.warn(`[${worker.name}] 마지막 문제 503 발생: 즉시 다른 워커로 이관`);
                throw err;
            }

            // 400 이상의 모든 HTTP 에러 및 타임아웃(status === undefined) 카운트 증가
            if ((typeof status === 'number' && status >= 400) || status === undefined) {
                http4xxPlusErrorCount++;
                if (http4xxPlusErrorCount === 4) {
                    console.warn(
                        `[RETRY POLICY] 에러 누적 ${http4xxPlusErrorCount}회 도달 -> 이후 최대 재시도 횟수를 1회로 축소합니다.`
                    );
                }
            }

            console.error('[GEMINI API DEBUG]', {
                timestamp: new Date().toISOString(),
                attempt: attempt + 1,
                maxRetriesApplied: effectiveMaxRetries,
                http4xxPlusErrorCount,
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

            // 현재 요청 도중 4회에 도달했을 수 있으므로 매 실패 시점마다 재계산
            const currentMaxRetries = http4xxPlusErrorCount >= 4
                ? Math.min(maxRetries, 1)
                : maxRetries;

            if (
                (status === 429 || status >= 500) &&
                attempt < currentMaxRetries
            ) {
                let delay = 5200 * Math.pow(2, attempt) + Math.random() * 380;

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
                        ) <= 6000;

                    // WORKER-2에만 추가 지연
                    if (
                        simultaneous503 &&
                        worker.name === 'WORKER-2'
                    ) {
                        delay += 3600;

                        console.warn(
                            '[WORKER-2] 동시 503 감지: 추가 3.6초 지연'
                        );
                    }
                }

                console.warn(
                    `[${worker.name}] ${delay / 1000}초 후 재시도 (현재 누적 400+ 에러: ${http4xxPlusErrorCount}회)`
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

async function generateSingleQuiz(topic, worker, onFailure, isLastProblem = false) {
    if (!worker.apiKey) {
        console.error(`[${worker.name}] API 키 미설정`);
        onFailure?.();
        return null;
    }

    const API_URL =
        `https://generativelanguage.googleapis.com/v1beta/models/${worker.model}:generateContent`;

    try {
        const payload = createQuizPayload(topic);

        console.log(`\n[${worker.name}] 주제: ${topic} 생성 중...`);

        const response = await postWithRetry(
    API_URL,
    payload,
    worker.apiKey,
    worker,
    2,
    isLastProblem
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


        let textPart = null;

        parts.forEach((p, i) => {
            if (p.text) {
                console.log(`[${worker.name}] Part ${i} (text) 발견`);
                textPart = p;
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

// ==========================================
// 워커 풀 설정: 앞쪽 문제는 순차, 4·5번째 문제만 시차 병렬
// ==========================================
const SEQUENTIAL_DELAY_MS = 19000;   // 순차 구간에서 문제 사이 대기 시간 (19초)
const PARALLEL_FROM_INDEX = 3;       // 4번째 문제(인덱스 3)부터 병렬 구간
const PARALLEL_STAGGER_MS = 25000;   // 병렬 구간 문제 간 시작 시차 (25초)
const LAST_FAILOVER_WAIT_MS = 5500;  // 마지막 문제 실패 시 타 워커로 재시도하기 전 대기

const POOL_WORKERS = [WORKERS[0], WORKERS[1]];

/**
 * 1~3번째 문제: 한 번에 하나씩 순차 생성
 * 4번째, 5번째 문제: 25초 시차를 두고 병렬 생성 (서로 다른 워커 사용)
 * 마지막 문제가 실패하면 다른 워커로 1회 재시도
 */
async function runWorkerPool(workers, topics) {
    const activeWorkers = workers.filter(w => Boolean(w.apiKey));

    if (activeWorkers.length === 0) {
        console.error('[워커 풀] 사용 가능한 API 키가 없습니다.');
        return [];
    }

    const results = new Array(topics.length).fill(null);
    const lastIndex = topics.length - 1;

    // 문제 번호별 워커 배정 (번갈아 사용 -> 4번째와 5번째는 항상 서로 다른 워커)
    const pickWorker = index => activeWorkers[index % activeWorkers.length];

    async function runJob(index, worker) {
        const topic = topics[index];

        console.log(`\n---------- ${index + 1}번째 문제 시작 (${worker.name}) ----------`);

        let result = await generateSingleQuiz(
            topic,
            worker,
            undefined,
            index === lastIndex
        );

        if (result === null && index === lastIndex) {
            const backup = activeWorkers.find(w => w.name !== worker.name);

            if (backup) {
                console.warn(
                    `[${worker.name}] 마지막 문제 '${topic}' 생성 실패 -> ${backup.name}로 이관`
                );
                await sleep(LAST_FAILOVER_WAIT_MS);
                result = await generateSingleQuiz(topic, backup, undefined, true);
            }
        }

        if (result !== null) {
            results[index] = result;
        } else {
            console.error(`[${index + 1}번째 문제] '${topic}' 최종 실패`);
        }
    }

    // ---- 1) 순차 구간 ----
    const sequentialEnd = Math.min(PARALLEL_FROM_INDEX, topics.length);

    for (let i = 0; i < sequentialEnd; i++) {
        await runJob(i, pickWorker(i));

        if (i < topics.length - 1) {
            console.log(`[순차] ${SEQUENTIAL_DELAY_MS / 1000}초 대기 후 다음 문제`);
            await sleep(SEQUENTIAL_DELAY_MS);
        }
    }

    // ---- 2) 병렬 구간 (시작 시차 25초) ----
    const tail = [];

    for (let i = PARALLEL_FROM_INDEX; i < topics.length; i++) {
        const offset = (i - PARALLEL_FROM_INDEX) * PARALLEL_STAGGER_MS;

        tail.push((async () => {
            if (offset > 0) {
                console.log(`[병렬] ${i + 1}번째 문제는 ${offset / 1000}초 뒤 시작`);
                await sleep(offset);
            }
            await runJob(i, pickWorker(i));
        })());
    }

    await Promise.all(tail);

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

app.use(cors({
    origin: '*', // 보안을 위해 실제 배포 후에는 'https://vercel.app'으로 변경 권장
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
        'Content-Type',
        'Authorization',
        'X-Requested-With',
        'Accept',
        'x-quiz-token' // 10번 정답 확인 API에서 사용 중인 커스텀 헤더 허용
    ]
}));


app.use(express.json());

// ==========================================
// 9. 퀴즈 생성 API
// ==========================================

app.post('/api/quiz', async (req, res) => {

    try {
        const shuffledTopics = [...ALL_TOPICS]
            .sort(() => Math.random() - 0.5)
            .slice(0, 5);

        MASTER_QUIZ_DATA = [];

        console.log('\n================================');
        console.log(`[워커 풀 시작] 1~3번째 순차(문제 간 ${SEQUENTIAL_DELAY_MS / 1000}초 대기) / 4~5번째 ${PARALLEL_STAGGER_MS / 1000}초 시차 병렬`);
        console.log('================================');

        // 5개 주제 중 앞 3개는 순차, 마지막 2개는 시차 병렬로 처리
        // (결과는 주제 순서대로 반환, 실패한 문제는 제외)
        MASTER_QUIZ_DATA = await runWorkerPool(
            POOL_WORKERS,
            shuffledTopics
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
