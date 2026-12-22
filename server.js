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
        apiKey: process.env.GEMINI_API_KEY_2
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

app.disable('x-powered-by');

app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-XSS-Protection', '1; mode=block');

    if (req.path === '/api/quiz') {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    } else {
        res.setHeader('Cache-Control', 'public, s-maxage=3600, max-age=3600');
    }
    next();
});

function extractJsonFromText(rawText) {
    if (typeof rawText !== 'string' || !rawText.trim()) {
        throw new Error('응답 텍스트가 비어 있습니다.');
    }

    let text = rawText.trim();

    // 1. 코드펜스 제거 (json, JSON, 일반 코드펜스 지원)
    text = text
        .replace(/```(?:json)?\s*/gi, '')
        .replace(/```\s*/g, '')
        .replace(/^``(?:json)?\s*/i, '')
        .replace(/``\s*$/g, '')
        .trim();

    // 2. JSON 시작 위치 탐색
    const start = text.indexOf('{');

    if (start === -1) {
        throw new Error('JSON 시작 위치를 찾을 수 없습니다.');
    }

    // 3. 문자열 내부의 중괄호를 구분하며 JSON 끝 위치 탐색
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = start; i < text.length; i++) {
        const char = text[i];

        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (char === '\\') {
                escaped = true;
            } else if (char === '"') {
                inString = false;
            }
            continue;
        }

        if (char === '"') {
            inString = true;
        } else if (char === '{') {
            depth++;
        } else if (char === '}') {
            depth--;

            if (depth === 0) {
                return text.slice(start, i + 1);
            }
        }
    }

    throw new Error('JSON 구조가 완성되지 않았습니다.');
}

const geminiClient = axios.create({
    headers: { 'Content-Type': 'application/json' },
    timeout: 98800
});

// ==========================================
// 4. 전역 직렬 게이트 & API 재시도
// ==========================================

const BASE_DELAY_MS = 14000;
const GOOGLE_MIN_GAP_MS = BASE_DELAY_MS;
const GOOGLE_503_EXTRA_GAP_MS = 4600;
const GOOGLE_503_WINDOW_MS = 7000;
const WORKER_2_START_DELAY_MS = 37000;

let googleChain = Promise.resolve();
let lastGoogleEndAt = 0;
let lastGoogle503At = 0;
let worker1StartedAt = 0;

function createAbortError() {
    const err = new Error('요청이 취소되었습니다.');
    err.name = 'AbortError';
    err.code = 'ERR_CANCELED';
    return err;
}

function isAbortError(err) {
    return err?.code === 'ERR_CANCELED' || err?.name === 'AbortError' || err?.name === 'CanceledError';
}

function sleep(ms, signal) {
    if (ms <= 0) return Promise.resolve();

    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            return reject(createAbortError());
        }

        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);

        const onAbort = () => {
            clearTimeout(timer);
            reject(createAbortError());
        };

        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

// 정상 호출, 503 재시도, WORKER-3 비상 호출 모두 이 게이트를 통과:
// - Google 동시 실행(in-flight) 항상 1개 보장
// - 직전 Google 응답 "완료 시점"부터 최소 GOOGLE_MIN_GAP_MS 간격 강제
function runOnGooglePaced(taskFn, signal) {
    const run = googleChain.then(async () => {
        if (signal?.aborted) {
            throw createAbortError();
        }

        let requiredGap = GOOGLE_MIN_GAP_MS;
        if (lastGoogle503At > 0 && Date.now() - lastGoogle503At <= GOOGLE_503_WINDOW_MS) {
            requiredGap += GOOGLE_503_EXTRA_GAP_MS;
        }

        const waitMs = Math.max(0, lastGoogleEndAt + requiredGap - Date.now());
        if (waitMs > 0) {
            console.log(`[GOOGLE GATE] 직전 완료 후 간격 보장: ${(waitMs / 1000).toFixed(1)}초 대기`);
            await sleep(waitMs, signal);
        }

        if (signal?.aborted) {
            throw createAbortError();
        }

        try {
            return await taskFn();
        } finally {
            lastGoogleEndAt = Date.now();
        }
    });

    // 이전 요청 실패 시에도 직렬 큐가 끊어지지 않도록 방지
    googleChain = run.catch(() => {});
    return run;
}

async function postWithRetry(
    url,
    payload,
    apiKey,
    worker,
    maxRetries = 2,
    signal
) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (signal?.aborted) {
            throw createAbortError();
        }

        try {
            return await runOnGooglePaced(
                () =>
                    geminiClient.post(url, payload, {
                        headers: { 'x-goog-api-key': apiKey },
                        signal
                    }),
                signal
            );
        } catch (err) {
            if (isAbortError(err) || signal?.aborted) {
                throw err;
            }

            const status = err.response?.status;

            console.error('[GEMINI API DEBUG]', {
                timestamp: new Date().toISOString(),
                worker: worker.name,
                attempt: attempt + 1,
                maxRetries,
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

            if ((status === 429 || status >= 500) && attempt < maxRetries) {
                let delay = 5600 * Math.pow(2, attempt) + Math.random() * 770;

                if (status === 503) {
                    lastGoogle503At = Date.now();
                    delay += 2100;
                }

                const retryAfterSec = Number(err.response?.headers?.['retry-after']);
                if (status === 429 && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
                    delay = Math.max(delay, retryAfterSec * 1000);
                }

                console.warn(`[${worker.name}] ${(delay / 1000).toFixed(1)}초 후 재시도 (${attempt + 1}/${maxRetries})`);
                await sleep(delay, signal);
                continue;
            }

            throw err;
        }
    }
}

// ==========================================
// 5. 개별 퀴즈 생성
// ==========================================

async function generateSingleQuiz(topic, worker, onFailure, signal) {
    if (!worker.apiKey) {
        const missingKeyErr = new Error(`[${worker.name}] API 키 미설정`);
        console.error(missingKeyErr.message);
        onFailure?.(missingKeyErr);
        return null;
    }

    const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';
    const GEMINI_PROXY_BASE_URL = (
        process.env.GEMINI_PROXY_URL || GEMINI_BASE_URL
    ).replace(/\/+$/, '');

    // WORKER-2만 프록시를 사용하고, 나머지 워커(WORKER-1, WORKER-3)는 Google API를 직접 호출
    const API_BASE_URL =
        worker.name === 'WORKER-2'
            ? GEMINI_PROXY_BASE_URL
            : GEMINI_BASE_URL;

    const API_URL =
        `${API_BASE_URL}/v1beta/models/${encodeURIComponent(worker.model)}:generateContent`;

    console.log(`\n[${worker.name}] 주제: ${topic} 생성 중...`);

    try {
        const payload = createQuizPayload(topic);

        const response = await postWithRetry(
            API_URL,
            payload,
            worker.apiKey,
            worker,
            2,
            signal
        );

        console.log(`[${worker.name}] API 응답 상태: ${response.status}`);

        const candidate = response.data?.candidates?.[0];
        const parts = candidate?.content?.parts;

        if (!Array.isArray(parts)) {
            throw new Error('응답 parts 배열이 없습니다.');
        }

        // thought 표시된 파트는 제외하고, 텍스트 파트를 전부 모음
        const textParts = parts
            .filter(p =>
                typeof p.text === 'string' &&
                p.text.trim() &&
                p.thought !== true
            )
            .map(p => p.text.trim());

        if (textParts.length === 0) {
            throw new Error('텍스트 응답이 없습니다.');
        }

        console.log(
            `[${worker.name}] parts=${parts.length}, textParts=${textParts.length}, finishReason=${candidate?.finishReason}`
        );

        // 마지막 파트부터 거꾸로 훑으며 JSON으로 파싱되는 첫 파트를 채택
        let parsed = null;
        for (let i = textParts.length - 1; i >= 0; i--) {
            try {
                parsed = JSON.parse(extractJsonFromText(textParts[i]));
                break;
            } catch (_) {
                // 다음 파트 시도
            }
        }

        if (!parsed) {
            console.error(
                `[${worker.name}] 모든 파트에서 JSON 추출 실패`,
                textParts.map(t => t.slice(0, 220))
            );
            throw new Error('JSON 추출 실패');
        }

        if (
            typeof parsed.question !== 'string' ||
            !Array.isArray(parsed.choices) ||
            parsed.choices.length !== 4 ||
            !Number.isInteger(parsed.correctAnswerIndex) ||
            parsed.correctAnswerIndex < 0 ||
            parsed.correctAnswerIndex > 3 ||
            typeof parsed.explanation !== 'string'
        ) {
            throw new Error('퀴즈 데이터 검증 실패');
        }

        console.log(`[${worker.name}] [SUCCESS] ${topic} 생성 완료`);

        return {
            topic,
            question: parsed.question,
            choices: parsed.choices,
            correctAnswerIndex: parsed.correctAnswerIndex,
            correctAnswerText:
                parsed.correctAnswerText ||
                parsed.choices[parsed.correctAnswerIndex],
            explanation: parsed.explanation
        };

    } catch (err) {
        if (isAbortError(err) || signal?.aborted) {
            console.warn(`[${worker.name}] [ABORTED - ${topic}]`);
            onFailure?.(err);
            return null;
        }

        console.error(`[${worker.name}] [FAILED - ${topic}]`, {
            status: err.response?.status,
            message: err.message,
            data: err.response?.data
        });

        onFailure?.(err);
        return null;
    }
}

// ==========================================
// 6. 워커 풀
// ==========================================

const MAX_PARALLEL = 2;

const POOL_WORKERS = WORKERS
    .slice(0, MAX_PARALLEL)
    .filter(w => w.apiKey);

const EMERGENCY_WORKER = WORKERS.find(
    w => w.name === 'WORKER-3' && w.apiKey
);

async function runWorkerPool(workers, topics, emergencyWorker, signal) {
    if (workers.length === 0) {
        return [];
    }

    const queue = topics.map((topic, index) => ({
        topic,
        index,
        attempts: 0,
        failedBy: null
    }));

    const results = new Array(topics.length).fill(null);
    const MAX_REASSIGN_ATTEMPTS = 1;
    let activeJobs = 0;

    let worker1FirstGenStartedAt = 0;
    let resolveWorker1FirstGen;
    const worker1FirstGenPromise = new Promise(resolve => {
        resolveWorker1FirstGen = resolve;
    });

    async function runSlot(worker) {
        console.log(`[${worker.name}] 슬롯 시작`);

        if (worker.name === 'WORKER-1') {
            worker1StartedAt = Date.now();
       } else if (worker.name === 'WORKER-2' && worker1StartedAt > 0) {
            const waitMs = worker1StartedAt + WORKER_2_START_DELAY_MS - Date.now();
            if (waitMs > 0) {
               console.log(`[WORKER-2] WORKER-1 시작 후 ${(waitMs / 1000).toFixed(1)}초 대기`);
                await sleep(waitMs, signal);
            }
        }

        let done = 0;
        let isFirstJob = true;

        try {
            while (!signal?.aborted) {
                const jobIndex = queue.findIndex(
                    job => job.failedBy !== worker.name
                );

                if (jobIndex === -1) {
                    if (queue.length === 0 && activeJobs === 0) {
                        break;
                    }

                    try {
                        await sleep(530, signal);
                    } catch (err) {
                        if (isAbortError(err)) break;
                        throw err;
                    }
                    continue;
                }

                const [job] = queue.splice(jobIndex, 1);
                activeJobs++;

                let result = null;
                try {
                    if (worker.name === 'WORKER-1' && isFirstJob && worker1FirstGenStartedAt === 0) {
                        worker1FirstGenStartedAt = Date.now();
                        resolveWorker1FirstGen();
                    }

                    if (worker.name === 'WORKER-2' && isFirstJob) {
                        await worker1FirstGenPromise;
                        const waitMs = worker1FirstGenStartedAt + WORKER_2_START_DELAY_MS - Date.now();
                        if (waitMs > 0) {
                            console.log(`[WORKER-2] WORKER-1 생성 시작 후 ${(waitMs / 1000).toFixed(1)}초 대기`);
                            await sleep(waitMs, signal);
                        }
                    }

                    isFirstJob = false;
                    result = await generateSingleQuiz(
                        job.topic,
                        worker,
                        null,
                        signal
                    );
                } finally {
                    activeJobs--;
                }

                if (signal?.aborted) {
                    break;
                }

                if (result) {
                    results[job.index] = result;
                    done++;
                } else if (
                    job.index === topics.length - 1 &&
                    job.attempts < MAX_REASSIGN_ATTEMPTS &&
                    emergencyWorker?.apiKey
                ) {
                    console.warn(
                        `[${worker.name}] 마지막 문제 실패 -> WORKER-3 단독 재생성`
                    );
                    job.attempts++;
                    job.failedBy = worker.name;

                    const emergencyResult = await generateSingleQuiz(
                        job.topic,
                        emergencyWorker,
                        null,
                        signal
                    );

                    if (emergencyResult) {
                        results[job.index] = emergencyResult;
                        done++;
                    } else {
                        console.error('[WORKER-3] 마지막 문제 비상 생성 실패');
                    }
                } else {
                    console.error(
                        `[${worker.name}] ${job.topic} 최종 실패`
                    );
                }
            }
        } finally {
            console.log(`[${worker.name}] 슬롯 종료: ${done}개 성공`);
        }
    }

    await Promise.all(workers.map(worker => runSlot(worker)));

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

// ==========================================
// 8. Express 설정
// ==========================================

app.use(cors({
    origin: 'https://daily-quiz10.vercel.app', // 보안을 위해 실제 배포 후에는 'https://vercel.app'으로 변경 권장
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
    const abortController = new AbortController();
    const onResponseClose = () => {
        if (!res.writableEnded) {
            abortController.abort();
        }
    };
    res.on('close', onResponseClose);

    try {
        const shuffledTopics = [...ALL_TOPICS]
            .sort(() => Math.random() - 0.5)
            .slice(0, 5);

        console.log('\n================================');
        console.log(`[워커 풀 시작] Google 직렬 게이트 / 완료 후 최소 ${GOOGLE_MIN_GAP_MS / 1000}초 간격`);
        console.log('================================');

        // 5개 주제를 공유 큐에 넣고, 전역 직렬 게이트로 처리
        // (동시 요청 간 덮어쓰기를 막기 위해 전역 변수 대신 지역 변수 사용)
        const quizData = await runWorkerPool(
            POOL_WORKERS,
            shuffledTopics,
            EMERGENCY_WORKER,
            abortController.signal
        );

        if (abortController.signal.aborted || res.writableEnded) {
            return;
        }

        console.log(`[최종 결과] ${quizData.length}/5개 생성 성공`);

        if (quizData.length === 0) {
            return res.status(503).json({
                errorCode: "DATA_UNAVAILABLE"
            });
        }

        // ----------------------------------
        // 정답 암호화
        // ----------------------------------

        const sanitized = quizData.map((q, idx) => {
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
        if (abortController.signal.aborted || res.writableEnded) {
            return;
        }

        console.error('[QUIZ API ERROR]', err.message);

        return res.status(500).json({
            errorCode: "INTERNAL_SERVER_ERROR"
        });
    } finally {
        res.removeListener('close', onResponseClose);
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

                answerKey[decoded.id] = decoded.correctAnswerIndex;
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
