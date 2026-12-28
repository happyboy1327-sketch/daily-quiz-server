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
    
    if (req.path.startsWith('/api/')) {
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
    timeout: 110000
});

// ==========================================
// 4. API 재시도
// ==========================================
// 워커별 최근 503 발생 시각
const worker503Times = {
    'WORKER-1': 0,
    'WORKER-2': 0
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function timetro() {
    // 한국 시간(Asia/Seoul) 기준 현재 '시' 구하기
    const kstHour = Number(
        new Intl.DateTimeFormat('en-US', {
            timeZone: 'Asia/Seoul',
            hour: 'numeric',
            hour12: false
        }).format(new Date())
    );

    return (kstHour >= 16 && kstHour < 22) ? 8200 : 7000;
}


// 400 이상 HTTP 에러 및 타임아웃 누적 카운터 (4회 이상 시 재시도 1회로 축소)
async function postWithRetry(
    url,
    payload,
    apiKey,
    worker,
    maxRetries = 2,
    isLastProblem = false
) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
            return await geminiClient.post(url, payload, {
                headers: { 'x-goog-api-key': apiKey }
            });
        } catch (err) {
            const status = err.response?.status;

            console.error('[GEMINI API DEBUG]', {
                timestamp: new Date().toISOString(),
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

            // 맨 마지막까지 처리 중인 문제는 503 한 번이면 재시도 없이 WORKER-3으로
            if (status === 503 && typeof isLastProblem === 'function' && isLastProblem() && worker.name !== 'WORKER-3') {
                throw err;
            }

            if ((status === 429 || status >= 500) && attempt < maxRetries && worker.name !== 'WORKER-3') {
                let delay = timetro() * Math.pow(2, attempt) + Math.random() * 780;

                if (status === 503) {
                    worker503Times[worker.name] = Date.now();
                    await sleep(2500);

                    const otherWorker =
                        worker.name === 'WORKER-1' ? 'WORKER-2' : 'WORKER-1';
                    const otherTime = worker503Times[otherWorker];
                    const simultaneous503 =
                        otherTime > 0 &&
                        Math.abs(worker503Times[worker.name] - otherTime) <= 7000;

                    if (simultaneous503 && worker.name === 'WORKER-2') {
                        delay += 3000;
                        console.warn('[WORKER-2] 동시 503 감지: 추가 3초 지연');
                    }
                }

                console.warn(`[${worker.name}] ${delay / 1000}초 후 재시도 (${attempt + 1}/${maxRetries})`);
                await sleep(delay);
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
        onFailure?.(new Error('API 키 미설정'));
        return null;
    }

    const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';
    const GEMINI_PROXY_BASE_URL = (
        process.env.GEMINI_PROXY_URL || GEMINI_BASE_URL
    ).replace(/\/+$/, '');

    // WORKER-2만 프록시를 사용하고, 나머지 워커는 기존 Google API를 직접 호출
    const API_BASE_URL =
        worker.name === 'WORKER-2'
            ? GEMINI_BASE_URL
            : GEMINI_PROXY_BASE_URL;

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
            isLastProblem
        );

        console.log(`[${worker.name}] API 응답 상태: ${response.status}`);

const candidate = response.data?.candidates?.[0];
        const parts = candidate?.content?.parts;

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
        console.error(`[${worker.name}] [FAILED - ${topic}]`, {
            status: err.response?.status,
            message: err.message,
            data: err.response?.data
        });

        onFailure?.(err);
        return null;
    }
}

const MAX_PARALLEL = 2;

const BASE_DELAY_MS = 15500;
const EXTENDED_DELAY_MS = 22600;

const SLOT_START_STAGGER_MS = 36000;

const POOL_WORKERS = WORKERS
    .slice(0, MAX_PARALLEL)
    .filter(w => w.apiKey);

const EMERGENCY_WORKER = WORKERS.find(
    w => w.name === 'WORKER-3' && w.apiKey
);


async function runWorkerPool(workers, topics, emergencyWorker) {

    const queue = topics.map((topic, index) => ({
        topic,
        index,
        attempts: 0,
        failedBy: null,
        notBefore: 0
    }));

    const results = new Array(topics.length).fill(null);

    const lastJobStartTime = {};

    const MAX_REASSIGN_ATTEMPTS = 1;

    

    let activeJobs = 0;
    let runningWorkers = workers.filter(w => w.apiKey).length;

    async function runSlot(worker, slotNo) {

        if (slotNo > 0 && SLOT_START_STAGGER_MS > 0) {
            await sleep(SLOT_START_STAGGER_MS);
        }

        console.log(`[${worker.name}] 슬롯 시작`);

        let done = 0;

        try {
            while (true) {

                const now = Date.now();

                const jobIndex = queue.findIndex(job =>
                    job.notBefore <= now &&
                    (
                        job.failedBy !== worker.name
                    )
                );

                if (jobIndex === -1) {

                    if (queue.length === 0 && activeJobs === 0) {
                        break;
                    }

                    await sleep(600);
                    continue;
                }

                const [job] = queue.splice(jobIndex, 1);

                activeJobs++;
                lastJobStartTime[worker.name] = Date.now();

                let result = null;
                let emergencyResult = null;

                try {
                    result = await generateSingleQuiz(
                        job.topic,
                        worker,
                        null,
                        () => queue.length === 0 && activeJobs === 1 // 503 시점에 판단
                    );
                } finally {
                    activeJobs--;
                }
                const isActualLastProblem = queue.length === 0 && activeJobs === 0

                if (result) {
                    results[job.index] = result;
                    done++;

                } else if (
                    isActualLastProblem &&
                    job.attempts < MAX_REASSIGN_ATTEMPTS &&
                    emergencyWorker?.apiKey
                ) {
                    console.warn(
                        `[${worker.name}] 마지막 문제 503 -> 3.2초 후 WORKER-3 단독 재생성`
                    );
                    job.attempts++;
                    job.failedBy = worker.name;
                    await sleep(3200);

                    emergencyResult = await generateSingleQuiz(
                        job.topic,
                        emergencyWorker,
                        null,
                        true
                    );

                    results[job.index] = emergencyResult;
                    if (!emergencyResult) console.error('[WORKER-3] 마지막 문제 비상 생성 실패');

                } else {
                    console.error(
                        `[${worker.name}] ${job.topic} 최종 실패`
                    );
                }

                // 다음 작업 전 대기
                const hasRemainingForSelf = queue.some(
                    job => job.failedBy !== worker.name
                );

                if (hasRemainingForSelf) {

                    const waitStart = Date.now();
                    let targetDelay = BASE_DELAY_MS;
                    console.log(
                    `[${worker.name}] 기본 ${BASE_DELAY_MS / 1000}초 대기 시작 (남은 ${queue.length}개)`
                );

                    while (Date.now() - waitStart < targetDelay) {

                        const otherStarted = Object.entries(
                            lastJobStartTime
                        ).some(([name, time]) =>
                            name !== worker.name &&
                            time >= waitStart
                        );

                        if (
                            otherStarted &&
                            targetDelay <= BASE_DELAY_MS
                        ) {
                            targetDelay = EXTENDED_DELAY_MS;

                            console.log(
                                `[${worker.name}] 타 워커 작업 감지 -> 대기시간 연장`
                            );
                        }

                        await sleep(500);
                    }
                }
            }

        } finally {
            runningWorkers--;

            console.log(
                `[${worker.name}] 슬롯 종료: ${done}개 성공`
            );
        }
    }

    await Promise.all(
        workers.map((worker, index) => runSlot(worker, index))
    );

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

app.post('/api/gemma/quiz', async (req, res) => {

    try {
        const shuffledTopics = [...ALL_TOPICS]
            .sort(() => Math.random() - 0.5)
            .slice(0, 5);

        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

        MASTER_QUIZ_DATA = [];

        console.log('\n================================');
        console.log(`[워커 풀 시작] 최대 ${MAX_PARALLEL}개 병렬 / 완료 후 ${BASE_DELAY_MS / 1000}초 지연`);
        console.log('================================');
        await sleep(3000);

        console.log('3초 지연되었고 워크ㅓ 가동 ㅅㅂ');

        // 5개 주제를 공유 큐에 넣고, 2개 슬롯이 징검다리식으로 처리
        // (결과는 주제 순서대로 반환, 실패한 문제는 제외)
        MASTER_QUIZ_DATA = await runWorkerPool(
            POOL_WORKERS,
            shuffledTopics,
            EMERGENCY_WORKER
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

app.get('/api/gemma/answer-key', async (req, res) => {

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

app.post('/api/gemma/reset-quiz', (req, res) => {
    MASTER_QUIZ_DATA = [];

    res.json({
        success: true
    });
});

// 2. Express 전역 에러 핸들러 (항상 JSON 반환)
app.use((err, req, res, next) => {
    console.error('[EXPRESS ERROR]', err);

    if (res.headersSent) {
        return next(err);
    }

    if (err?.type === 'entity.parse.failed') {
        return res.status(400).json({
            errorCode: 'INVALID_JSON_BODY'
        });
    }

    res.status(err?.status || 500).json({
        errorCode: 'INTERNAL_SERVER_ERROR'
    });
});

//prdPrompt.js의 createQuizPayload 구조를 보여주시면, 기존 설정을 덮어쓰지 않도록 정확히 합치는 코드로 맞춰드릴 수 있습니다.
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
