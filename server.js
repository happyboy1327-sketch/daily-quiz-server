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
    timeout: 120000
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
            // 요청 직전 0.3~1.2초 랜덤 지연
            await sleep(3000 + Math.random() * 880);
            return await geminiClient.post(url, payload, {
                headers: { 'x-goog-api-key': apiKey }
            });
        } catch (err) {
            const status = err.response?.status;

            if (isLastProblem && status === 503) {
                console.warn(`[${worker.name}] 마지막 문제 503 발생: 즉시 다른 워커로 이관`);
                throw err;
            }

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

            if ((status === 429 || status >= 500) && attempt < maxRetries) {
                let delay = 6200 * Math.pow(2, attempt) + Math.random() * 880;

                if (status === 503) {
                    worker503Times[worker.name] = Date.now();
                    await sleep(2200);

                    const otherWorker =
                        worker.name === 'WORKER-1' ? 'WORKER-2' : 'WORKER-1';
                    const otherTime = worker503Times[otherWorker];
                    const simultaneous503 =
                        otherTime > 0 &&
                        Math.abs(worker503Times[worker.name] - otherTime) <= 7000;

                    if (simultaneous503 && worker.name === 'WORKER-2') {
                        delay += 4600;
                        console.warn('[WORKER-2] 동시 503 감지: 추가 4.6초 지연');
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
        onFailure?.();
        return null;
    }
/*숨기지마*/
    const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';
    const GEMINI_PROXY_BASE_URL = (
        process.env.GEMINI_PROXY_URL || GEMINI_BASE_URL
    ).replace(/\/+$/, '');


    const API_URL =
        `${GEMINI_PROXY_BASE_URL}/v1beta/models/${encodeURIComponent(worker.model)}:generateContent`;


    try {
        const payload = createQuizPayload(topic);

        console.log(`\n[${worker.name}] 주제: ${topic} 생성 중...`);

        const response = await postWithRetry(
            API_URL, payload, worker.apiKey, 
            worker, 2, isLastProblem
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
const BASE_DELAY_MS = 12000;      // 기본 대기 시간 (25초)
const EXTENDED_DELAY_MS = 24000;  // 타 워커 작업 착수 감지 시 연장 대기 시간 (34초)

// 슬롯 시작 간격 (0이면 동시에 시작. 첫 503 동시 발생이 걱정되면 늘리기)
const SLOT_START_STAGGER_MS = 45500;

// 병렬 처리에 사용할 워커 (슬롯 A = WORKER-1, 슬롯 B = WORKER-2)
const POOL_WORKERS = [WORKERS[0], WORKERS[1]].slice(0, MAX_PARALLEL);

// 서버(워커 프로세스) 최초 부팅 시 단 1회만 5초 대기하는 Promise
/*const bootDelayPromise = (async () => {
    console.log('[워커 부팅] 최초 부팅 감지: 5초 지연 시작...');
    await sleep(5000);
    console.log('[워커 부팅] 5초 지연 완료. 요청 처리 준비됨.');
})();*/

/**
 * 징검다리식 워커 풀 (실패 작업 타 워커 이관 및 동적 대기 시간 적용)
 */
async function runWorkerPool(workers, topics) {
    /*await*/
    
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

    let runningWorkers = workers.filter(w => w.apiKey).length;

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
            
            const jobIndex = queue.findIndex(item =>
    (item.notBefore ?? 0) <= Date.now() &&
    (item.failedBy !== worker.name || runningWorkers <= 1)
);

            // 당장 내가 가져갈 작업은 없지만 다른 워커가 마지막 문제를 처리 중일 때 대기
            if (jobIndex === -1) {
                await sleep(1100);
                continue;
            }

            const [job] = queue.splice(jobIndex, 1);
            activeJobs++;
            lastJobStartTime[worker.name] = Date.now();

            const result = await generateSingleQuiz(
    job.topic,
    worker,
    undefined,
    job.index === topics.length - 1
);

if (result !== null) {
    results[job.index] = result;
    done++;
} else if (
    job.index === topics.length - 1 &&
    job.attempts < MAX_REASSIGN_ATTEMPTS &&
    workers.some(w => w.apiKey && w.name !== worker.name)
) {
    job.attempts++;
    job.failedBy = worker.name;
    job.notBefore = Date.now() + 5200;
    queue.push(job);

    console.warn(
        `[${worker.name}] 마지막 문제 '${job.topic}' 생성 실패 -> 다른 워커로 이관 (재할당 ${job.attempts}/${MAX_REASSIGN_ATTEMPTS})`
    );
} else {
    console.error(
        `[${worker.name}] '${job.topic}' 최종 실패 (이관 조건 미충족 또는 재할당 횟수 초과)`
    );
}

activeJobs--;   // 재투입까지 끝난 뒤에 감소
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
        runningWorkers--;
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

    try {
        const shuffledTopics = [...ALL_TOPICS]
            .sort(() => Math.random() - 0.5)
            .slice(0, 5);

        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

        MASTER_QUIZ_DATA = [];

        console.log('\n================================');
        console.log(`[워커 풀 시작] 최대 ${MAX_PARALLEL}개 병렬 / 완료 후 ${BASE_DELAY_MS / 1000}초 지연`);
        console.log('================================');
        await sleep(6000);

        console.log('6초 지연되었고 워크ㅓ 가동 ㅅㅂ');

        // 5개 주제를 공유 큐에 넣고, 2개 슬롯이 징검다리식으로 처리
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
