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
        model: 'gemma-4-31b-it',
        apiKey: process.env.GEMINI_API_KEY_3
    },
    {
        id: 2,
        name: 'WORKER-2',
        model: 'gemma-4-26b-a4b-it',
        apiKey: process.env.GEMINI_API_KEY_2
    },
    {   
       id: 3,
       name: 'WORKER-3',
       model: 'gemma-4-26b-a4b-it',
       apiKey: process.env.GEMINI_API_KEY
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
            return await axios.post(url, payload, {
                headers: {
                    'Content-Type': 'application/json',
                    'x-goog-api-key': apiKey
                },
                timeout: JSON.stringify(payload).includes('한글 맞춤법') ? 142000 : 115000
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

async function generateSingleQuiz(topic, seenQuestions, worker, onFailure, isLastProblem = false) {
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

// 동시에 돌릴 슬롯 수 / 대기 시간 설정
const MAX_PARALLEL = 2;
const BASE_DELAY_MS = 19000;      // 기본 대기 시간 (18초)
const EXTENDED_DELAY_MS = 34000;  // 타 워커 작업 착수 감지 시 연장 대기 시간 (34초)

// 슬롯 시작 간격 (0이면 동시에 시작. 첫 503 동시 발생이 걱정되면 늘리기)
const SLOT_START_STAGGER_MS = 42550;

// 병렬 처리에 사용할 워커 (슬롯 A = WORKER-1, 슬롯 B = WORKER-2)
const POOL_WORKERS = [WORKERS[0], WORKERS[1]].slice(0, MAX_PARALLEL);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * 징검다리식 워커 풀 (실패 작업 타 워커 이관 및 동적 대기 시간 적용)
 */
async function runWorkerPool(workers, topics, seenQuestions) {
    // 각 작업에 시도 횟수(attempts)와 직전 실패 워커(failedBy) 기록
    const queue = topics.map((topic, index) => ({
        topic,
        index,
        attempts: 0,
        failedBy: null
    }));

    const results = new Array(topics.length).fill(null);
    const lastJobStartTime = {};

    // 현재 워커들이 처리 중인 작업 수 (마지막 1문제 실패 시 타 워커가 퇴근하지 않고 기다리게 함)
    let activeJobs = 0;

    // 문제당 타 워커로 넘겨 재시도할 최대 추가 횟수 (1 = 최초 1회 + 다른 워커 1회)
    const MAX_REASSIGN_ATTEMPTS = 1;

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

        // 큐에 작업이 있거나, 다른 워커가 아직 작업 중이면(실패해서 돌아올 수 있으므로) 대기 유지
        while (queue.length > 0 || activeJobs > 0) {
            // 본인이 방금 실패한 작업이 아닌 것 우선 탐색 (활성 워커가 1개뿐일 때는 예외 허용)
            const activeWorkerCount = workers.filter(w => Boolean(w.apiKey)).length;
            const jobIndex = queue.findIndex(
                item => item.failedBy !== worker.name || activeWorkerCount <= 1
            );

            // 당장 내가 가져갈 작업은 없지만 다른 워커가 마지막 문제를 처리 중일 때 대기
            if (jobIndex === -1) {
                await sleep(500);
                continue;
            }

            const [job] = queue.splice(jobIndex, 1);
            activeJobs++;
            lastJobStartTime[worker.name] = Date.now();

            const result = await generateSingleQuiz(
                job.topic,
                seenQuestions,
                worker,
                undefined,
                job.index === topics.length - 1
            );

            activeJobs--;

            if (result !== null) {
                results[job.index] = result;
                seenQuestions.push(result.question);
                done++;
            } else if (
    job.index === topics.length - 1 &&
    job.attempts < MAX_REASSIGN_ATTEMPTS &&
    workers.some(w => w.apiKey && w.name !== worker.name)
) {
    job.attempts++;
    job.failedBy = worker.name;
    queue.push(job);

    console.warn(
        `[${worker.name}] 마지막 문제 '${job.topic}' 생성 실패 -> 다른 워커로 이관 (재할당 ${job.attempts}/${MAX_REASSIGN_ATTEMPTS})`
    );
} else {
    console.error(
        `[${worker.name}] '${job.topic}' 최종 실패 (이관 조건 미충족 또는 재할당 횟수 초과)`
    );
}
            // 큐에 다른 워커가 처리할 남은 작업이 있을 때만 동적 대기 수행
            const hasRemainingForSelf = queue.some(item => item.failedBy !== worker.name);
            if (hasRemainingForSelf) {
                const waitStartTime = Date.now();
                let targetDelay = BASE_DELAY_MS;
                let isExtended = false;

                console.log(
                    `[${worker.name}] 기본 ${BASE_DELAY_MS / 1000}초 대기 시작 (남은 ${queue.length}개)`
                );

                while (Date.now() - waitStartTime < targetDelay) {
                    if (queue.length === 0 && activeJobs === 0) break;

                    if (!isExtended) {
                        const otherStartedDuringWait = Object.entries(lastJobStartTime).some(
                            ([otherName, startTime]) =>
                                otherName !== worker.name && startTime >= waitStartTime
                        );

                        if (otherStartedDuringWait) {
                            targetDelay = EXTENDED_DELAY_MS;
                            isExtended = true;
                            console.warn(
                                `[${worker.name}] 대기 중 타 워커 작업 착수 감지 -> 총 대기시간 ${EXTENDED_DELAY_MS / 1000}초로 연장`
                            );
                        }
                    }

                    const remaining = targetDelay - (Date.now() - waitStartTime);
                    if (remaining > 0) {
                        await sleep(Math.min(600, remaining));
                    }
                }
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
        console.log('5초 후 문부팅');
        await new Promise(resolve => setTimeout(resolve, 5000));
        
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
        console.log(`[워커 풀 시작] 최대 ${MAX_PARALLEL}개 병렬 / 완료 후 ${BASE_DELAY_MS / 1000}초 지연`);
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
