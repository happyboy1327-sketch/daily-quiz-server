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
        model: 'gemini-3.1-flash-lite',
        apiKey: process.env.GEMINI_API_KEY_2
    },
    {
        id: 2,
        name: 'WORKER-2',
        model: 'gemma-4-26b-a4b-it',
        apiKey: process.env.GEMINI_API_KEY
    },
    {
        id: 3,
        name: 'WORKER-3',
        model: 'gemma-4-31b-it',
        apiKey: process.env.GEMINI_API_KEY_3
    }
];

// ==========================================
// 2. 답키 토큰 보안 설정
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


app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-XSS-Protection', '1; mode=block');

    if (req.path.startsWith('/api/')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    } else {
        res.setHeader('Cache-Control', 'public, s-maxage=3600, max-age=3600');
    }
    next();
});

function normalizeText(text) {
    return String(text).trim().replace(/\s+/g, ' ').toLowerCase();
}

function textToNgramVector(text, n = 3) {
    const clean = normalizeText(text).replace(/[^\p{L}\p{N}]/gu, '');
    const vector = new Map();
    if (clean.length === 0) return vector;
    if (clean.length < n) {
        vector.set(clean, 1);
        return vector;
    }
    for (let i = 0; i <= clean.length - n; i++) {
        const gram = clean.slice(i, i + n);
        vector.set(gram, (vector.get(gram) || 0) + 1);
    }
    return vector;
}

function cosineSimilarityMap(vecA, vecB) {
    if (vecA.size === 0 || vecB.size === 0) return 0;
    let dotProduct = 0, normA = 0, normB = 0;
    for (const [key, valA] of vecA.entries()) {
        normA += valA * valA;
        if (vecB.has(key)) dotProduct += valA * vecB.get(key);
    }
    for (const valB of vecB.values()) normB += valB * valB;
    return (normA === 0 || normB === 0) ? 0 : dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

function validateChoicesSimilarity(choices, threshold = 0.89, topic = '') {
    const normalizedList = choices.map(normalizeText);
    // 1. 공백/대소문자 제외하고 완전히 동일한 보기는 무조건 차단
    if (new Set(normalizedList).size !== choices.length) return false;

    // 2. 맞춤법, 코딩처럼 원래 보기가 비슷할 수밖에 없는 주제는 중복만 없으면 통과
    const strictExceptionTopics = ['한글 맞춤법', '코딩'];
    if (strictExceptionTopics.includes(topic)) {
        return true;
    }

    // 3. 짧은 선택지(8자 미만)는 2-gram 유사도가 과하게 높게 나오므로 검사 제외
    if (choices.some(c => normalizeText(c).length < 8)) {
        return true;
    }

    const vectors = choices.map(choice => textToNgramVector(choice, 2));
    for (let i = 0; i < vectors.length; i++) {
        for (let j = i + 1; j < vectors.length; j++) {
            const sim = cosineSimilarityMap(vectors[i], vectors[j]);
            if (sim >= threshold) {
                console.warn(`[유사도 초과] (${sim.toFixed(2)}) "${choices[i]}" <-> "${choices[j]}"`);
                return false;
            }
        }
    }
    return true;
}


function extractJsonFromText(rawText) {
    if (typeof rawText !== 'string' || !rawText.trim()) {
        throw new Error('응답 텍스트가 비어 있습니다.');
    }

    let text = rawText.trim();

    text = text
        .replace(/```(?:json)?\s*/gi, '')
        .replace(/```\s*/g, '')
        .replace(/^``(?:json)?\s*/i, '')
        .replace(/``\s*$/g, '')
        .trim();

    const start = text.indexOf('{');
    if (start === -1) {
        throw new Error('JSON 시작 위치를 찾을 수 없습니다.');
    }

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
    headers: { 'Content-Type': 'application/json' }
});

// ==========================================
// 4. API 재시도
// ==========================================

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function postWithRetry(url, payload, apiKey, worker, maxRetries = 2) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            return await geminiClient.post(url, payload, {
                headers: { 'x-goog-api-key': apiKey },
                timeout: (worker.name === 'WORKER-3' && payload.tools) ? 44000 : 95000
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

            if ((status === 429 || status >= 500) && attempt < maxRetries) {
                const delay = 6700 * Math.pow(2, attempt) + Math.random() * 600;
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

async function generateSingleQuiz(topic, worker, onFailure) {
    if (!worker.apiKey) {
        console.error(`[${worker.name}] API 키 미설정`);
        onFailure?.(new Error('API 키 미설정'));
        return { quiz: null, status: null };
    }

    const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';
    const GEMINI_PROXY_BASE_URL = (
        process.env.GEMINI_PROXY_URL || GEMINI_BASE_URL
    ).replace(/\/+$/, '');

    const API_BASE_URL =
        worker.name === 'WORKER-2'
            ? GEMINI_BASE_URL
            : GEMINI_PROXY_BASE_URL;

    const API_URL =
        `${API_BASE_URL}/v1beta/models/${worker.model}:generateContent`;

    console.log(`\n[${worker.name}] 주제: ${topic} 생성 중...`);

    try {
        const payload = createQuizPayload(topic);
        const response = await postWithRetry(API_URL, payload, worker.apiKey, worker, 2);

        console.log(`[${worker.name}] API 응답 상태: ${response.status}`);

        const candidate = response.data?.candidates?.[0];
        const parts = candidate?.content?.parts || [];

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
            typeof parsed.qu !== 'string' ||
            !Array.isArray(parsed.ch) ||
            parsed.ch.length !== 4 ||
            !Number.isInteger(parsed.anx) ||
            parsed.anx < 0 ||
            parsed.anx > 3 ||
            typeof parsed.exl !== 'string'
        ) {
            throw new Error('퀴즈 데이터 검증 실패');
        }
        if (!validateChoicesSimilarity(parsed.ch, 0.89, topic)) {
            throw new Error('선택지(ch) 벡터 유사도 검증 실패');
        }
        
        console.log(
            `[${worker.name}] parts=${parts.length}, textParts=${textParts.length}, finishReason=${candidate?.finishReason}`
        );

        console.log(`[${worker.name}] [SUCCESS] ${topic} 생성 완료`);

        return {
            quiz: {
                topic,
                question: parsed.qu,
                choices: parsed.ch,
                correctAnswerIndex: parsed.anx,
                correctAnswerText: parsed.atx || parsed.ch[parsed.anx],
                explanation: parsed.exl
            },
            status: response.status
        };
    } catch (err) {
        const status = err.response?.status ?? null;
        console.error(`[${worker.name}] [FAILED - ${topic}]`, {
            status,
            message: err.message,
            data: err.response?.data
        });
        onFailure?.(err);
        return { quiz: null, status };
    }
}

const STEP_DELAY_MS = 18800;

const PRIMARY_WORKERS = WORKERS
    .filter(w => w.name !== 'WORKER-3' && w.apiKey);

const EMERGENCY_WORKER = WORKERS.find(
    w => w.name === 'WORKER-3' && w.apiKey
);

function pickTopics(allTopics, count = 5, recentTopics = []) {
    const recentSet = new Set(recentTopics);
    const unseen = allTopics.filter(t => !recentSet.has(t));
    const pool = unseen.length >= count ? unseen : [...allTopics];

    const copy = [...pool];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy.slice(0, count);
}

async function runSequentialQuizGeneration(topics, primaryWorkers, emergencyWorker) {
    const results = [];

    for (let i = 0; i < topics.length; i++) {
        const topic = topics[i];

        const worker =
            topic === '한글 맞춤법' && emergencyWorker
                ? emergencyWorker
                : (primaryWorkers.length > 0
                    ? primaryWorkers[i % primaryWorkers.length]
                    : emergencyWorker);

        if (!worker) {
            console.error('[순차 생성] 사용 가능한 워커가 없습니다.');
            continue;
        }

        let { quiz, status } = await generateSingleQuiz(topic, worker);

        // 한글 맞춤법은 WORKER-3 전용, 503일 때만 WORKER-3로 1회 추가 재시도
        if (!quiz && (topic === '한글 맞춤법') && (status === 503) && emergencyWorker) {
            console.warn(`[${emergencyWorker.name}] ${topic} 503 -> 3초 후 ${emergencyWorker.name} 추가 재시도`);
            await sleep(3000);
            ({ quiz, status } = await generateSingleQuiz(topic, emergencyWorker));
        }

        // 다른 주제는 기존처럼 실패 시 EMERGENCY_WORKER로 1회 재시도
        if (!quiz && (topic !== '한글 맞춤법') && emergencyWorker && (worker.name !== emergencyWorker.name)) {
            console.warn(`[${worker.name}] ${topic} 실패 -> 3초 후 ${emergencyWorker.name} 순차 재시도`);
            await sleep(3000);
            ({ quiz, status } = await generateSingleQuiz(topic, emergencyWorker));
        }

        if (quiz) {
            results.push(quiz);
        } else {
            console.error(`[순차 생성] ${topic} 최종 실패`);
        }

        if (i < topics.length - 1) {
            await sleep(STEP_DELAY_MS);
        }
    }

    return results;
}
// ==========================================
// 6. 순차 생성
// ==========================================

/*

async function runSequentialQuizGeneration(topics, primaryWorkers, emergencyWorker) {
    const results = [];

    for (let i = 0; i < topics.length; i++) {
        const topic = topics[i];

        let worker =
            topic === '한글 맞춤법' && emergencyWorker
                ? emergencyWorker
                : (primaryWorkers.length > 0
                    ? primaryWorkers[i % primaryWorkers.length]
                    : emergencyWorker);

        if (!worker) {
            console.error('[순차 생성] 사용 가능한 워커가 없습니다.');
            continue;
        }

        let result = await generateSingleQuiz(topic, worker);

        if (!result && emergencyWorker && worker.name !== emergencyWorker.name) {
            console.warn(`[${worker.name}] ${topic} 실패 -> 3초 후 ${emergencyWorker.name} 순차 재시도`);
            await sleep(3000);
            result = await generateSingleQuiz(topic, emergencyWorker);
        }

        if (result) {
            results.push(result);
        } else {
            console.error(`[순차 생성] ${topic} 최종 실패`);
        }

        if (i < topics.length - 1) {
            await sleep(STEP_DELAY_MS);
        }
    }

    return results;
}*/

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
    origin: 'https://daily-quiz10.vercel.app',
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
        'Content-Type',
        'Authorization',
        'X-Requested-With',
        'Accept'
    ]
}));

app.use(express.json());

// ==========================================
// 9. 퀴즈 생성 API
// ==========================================

app.post('/api/gemma/quiz', async (req, res) => {
    try {
        const recentTopics = Array.isArray(req.body?.history)
            ? req.body.history.map(h => h?.topic).filter(Boolean).slice(-10)
            : [];

        const shuffledTopics = pickTopics(ALL_TOPICS, 5, recentTopics);
        console.log('[선택된 주제]', shuffledTopics);

        MASTER_QUIZ_DATA = [];

        console.log('\n================================');
        console.log(`[순차 생성 시작] 1개씩 실행 / 문제 간 ${STEP_DELAY_MS / 1000}초 지연`);
        console.log('================================');

        MASTER_QUIZ_DATA = await runSequentialQuizGeneration(
            shuffledTopics,
            PRIMARY_WORKERS,
            EMERGENCY_WORKER
        );

        console.log(`[최종 결과] ${MASTER_QUIZ_DATA.length}/5개 생성 성공`);

        if (MASTER_QUIZ_DATA.length === 0) {
            return res.status(503).json({
                errorCode: "DATA_UNAVAILABLE"
            });
        }

        const sanitized = MASTER_QUIZ_DATA.map((q, idx) => {
            const { correctAnswerIndex, ...rest } = q;
            return {
                ...rest,
                id: idx + 1,
                token: encrypt(JSON.stringify({ id: idx + 1, correctAnswerIndex }))
            };
        });

        return res.status(200).json(sanitized);
    } catch (err) {
        console.error('[QUIZ API ERROR]', err.message);
        return res.status(500).json({
            errorCode: "INTERNAL_SERVER_ERROR"
        });
    }
});
// ==========================================
// 10. 정답 확인 API
// ==========================================

app.get('/api/gemma/answer-key', async (req, res) => {
    const tokenInput = req.query.tokens || req.query.token;

    if (tokenInput) {
        try {
            const tokenList = Array.isArray(tokenInput)
                ? tokenInput
                : String(tokenInput).split(',');

            const answerKey = {};
            for (const t of tokenList) {
                const decoded = JSON.parse(decrypt(t.trim()));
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

app.post('/api/gemma/reset-quiz', (req, res) => {
    MASTER_QUIZ_DATA = [];
    res.json({ success: true });
});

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
