const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');

const app = express();

// ==========================================
// 1. Google Apps Script 설정
// ==========================================

const GAS_WEB_APP_URL =
    process.env.GAS_WEB_APP_URL ||
    'https://script.google.com/macros/s/AKfycby3m1KHhx7s18lLEPziB0GS9B-Eo-2nsob4BOtj7hDP3i9_VOe57XjghjA1MslyPh2CQg/exec';

const GAS_TIMEOUT_MS = 89000;
const MAX_PARALLEL = 2;

// ==========================================
// 2. 보안 설정
// ==========================================

const TOKEN_SECRET =
    process.env.TOKEN_SECRET || 'default-quiz-secret-key-32bytes';

const ENCRYPTION_KEY = crypto
    .createHash('sha256')
    .update(String(TOKEN_SECRET))
    .digest();

const ALGORITHM = 'aes-256-gcm';

function encrypt(text) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(ALGORITHM, ENCRYPTION_KEY, iv);

    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');

    const authTag = cipher.getAuthTag().toString('hex');
    return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

function decrypt(token) {
    if (typeof token !== 'string') {
        throw new Error('토큰 형식이 올바르지 않습니다.');
    }

    const [ivHex, authTagHex, encryptedText] = token.split(':');

    if (!ivHex || !authTagHex || !encryptedText) {
        throw new Error('토큰 구조가 올바르지 않습니다.');
    }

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

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

app.use(cors({
    origin: 'https://daily-quiz10.vercel.app',
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: [
        'Content-Type',
        'Authorization',
        'X-Requested-With',
        'Accept',
        'x-quiz-token'
    ]
}));

app.use(express.json());

// ==========================================
// 3. 주제 설정 및 저장 변수
// ==========================================

const ALL_TOPICS = [
    '문화예술',
    '환경',
    '과학',
    '역사',
    '디지털 리터러시',
    '인권 리터러시',
    '한글 맞춤법',
    '코딩',
    '안전 및 건강상식',
    '경제',
    '지리',
    '정치',
    '심리학'
];

// 반드시 유지: 생성된 원본 퀴즈 데이터 저장 변수
let MASTER_QUIZ_DATA = [];

// Fisher-Yates 방식의 무작위 셔플
function shuffleArray(items) {
    const shuffled = [...items];

    for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }

    return shuffled;
}

// ==========================================
// 4. Google Apps Script 퀴즈 생성
// ==========================================

async function generateQuizByTopic(topic) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), GAS_TIMEOUT_MS);

    try {
        const response = await fetch(GAS_WEB_APP_URL, {
            method: 'POST',
            headers: {
                // GAS 요청의 CORS 프리플라이트 방지
                'Content-Type': 'text/plain;charset=utf-8'
            },
            body: JSON.stringify({ topic }),
            redirect: 'follow',
            signal: controller.signal
        });

        const responseText = await response.text();

        if (!response.ok) {
            throw new Error(
                `GAS HTTP 오류 ${response.status}: ${responseText.slice(0, 300)}`
            );
        }

        let result;

        try {
            result = JSON.parse(responseText);
        } catch {
            throw new Error(
                `GAS 응답이 JSON 형식이 아닙니다: ${responseText.slice(0, 300)}`
            );
        }

        // GAS에서 오류 객체를 반환하는 경우도 성공 데이터로 취급하지 않음
        if (
            result?.error ||
            result?.errorCode ||
            result?.success === false
        ) {
            throw new Error(
                `GAS 생성 오류: ${result.message || result.error || result.errorCode || '알 수 없는 오류'}`
            );
        }

        // GAS가 배열 또는 { data: ... } 형태로 반환하는 경우도 허용
        if (Array.isArray(result)) {
            result = result[0];
        } else if (result?.data && !result.question) {
            result = Array.isArray(result.data) ? result.data[0] : result.data;
        }

        // GAS 응답의 { topic, quizzes: [...] } 구조 처리
if (Array.isArray(result?.quizzes)) {
    if (result.quizzes.length === 0) {
        throw new Error(`GAS 응답의 quizzes 배열이 비어 있습니다: ${topic}`);
    }
    result = result.quizzes[0];
}

        if (!result || typeof result !== 'object') {
            throw new Error('GAS 응답 데이터가 비어 있습니다.');
        }

        const question = result.question;
        const choices = result.options;
        const explanation = result.explanation;
        const correctAnswerIndex = result.answer_index;
        const correctAnswerText = result.answer;

        if (
            typeof question !== 'string' ||
            !Array.isArray(choices) ||
            choices.length !== 4 ||
            !Number.isInteger(correctAnswerIndex) ||
            correctAnswerIndex < 0 ||
            correctAnswerIndex > 3 ||
            typeof correctAnswerText !== 'string' ||
            typeof explanation !== 'string'
        ) {
            console.error('[GAS 응답 형식 오류]', { topic, result });
            throw new Error(
                '퀴즈 데이터 검증 실패: question, options(4개), answer, answer_index(0~3), explanation 확인 필요'
            );
        }

        // GAS의 answer_index(0~3)를 기존 서버 내부 정답 인덱스로 사용
        // 프런트엔드 호환성을 위해 options는 choices로 변환
        return {
            topic,
            question,
            choices,
            correctAnswerIndex,
            correctAnswerText,
            explanation
        };

    } catch (err) {
        if (err.name === 'AbortError') {
            throw new Error(`GAS 요청 시간 초과 (${GAS_TIMEOUT_MS / 1000}초): ${topic}`);
        }
        throw err;
    } finally {
        clearTimeout(timeoutId);
    }
}

// ==========================================
// 5. 동시 실행 제한 처리
// ==========================================

// ==========================================
// 5. 동시 실행 제한 처리 (워커 슬롯 독점 보장)
// ==========================================

let poolLockPromise = Promise.resolve();

async function generateQuizPool(topics) {
    const runPool = async () => {
        const results = new Array(topics.length).fill(null);
        const queue = topics.map((topic, index) => ({ index, topic }));
        const workerCount = Math.min(MAX_PARALLEL, topics.length);

        const slots = Array.from({ length: workerCount }, (_, idx) => ({
            id: idx + 1,
            busy: false,
            currentTopic: null
        }));

        const maxAttempts = 2; // 최초 1회 + 실패 시 재시도 1회

        async function runWorkerSlot(slot) {
            while (queue.length > 0) {
                const job = queue.shift();
                if (!job) break;

                slot.busy = true;
                slot.currentTopic = job.topic;

                try {
                    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                        try {
                            console.log(
                                `[GAS 작업자-${slot.id}] ${job.topic} 생성 시작 (${attempt}/${maxAttempts})`
                            );

                            const quiz = await generateQuizByTopic(job.topic);
                            results[job.index] = quiz;

                            console.log(
                                `[GAS 작업자-${slot.id}] ${job.topic} 생성 성공 (${attempt}/${maxAttempts})`
                            );
                            break;
                        } catch (err) {
                            console.error(
                                `[GAS 작업자-${slot.id}] ${job.topic} 생성 실패 (${attempt}/${maxAttempts})`,
                                { message: err.message }
                            );

                            if (attempt < maxAttempts) {
                                console.log(
                                    `[GAS 작업자-${slot.id}] ${job.topic} 5초 후 재시도...`
                                );
                                await sleep(5000);
                            }
                        }
                    }
                } finally {
                    // 성공/실패/재시도/대기가 모두 끝난 뒤에만 다음 작업 수신 가능
                    slot.currentTopic = null;
                    slot.busy = false;
                }
            }
        }

        const workerPromises = [];
        for (let i = 0; i < workerCount; i++) {
            if (i > 0) {
                await sleep(8000);
            }
            workerPromises.push(runWorkerSlot(slots[i]));
        }

        await Promise.all(workerPromises);
        return results.filter(Boolean);
    };

    // 동일 인스턴스 내 /api/quiz 동시 호출 시 풀 중복 실행 방지
    const nextRun = poolLockPromise.then(runPool, runPool);
    poolLockPromise = nextRun.then(() => undefined, () => undefined);
    return nextRun;
}

// ==========================================
// 6. 퀴즈 생성 API
// ==========================================

app.post('/api/quiz', async (req, res) => {
    try {
        // 전체 주제를 무작위 셔플한 뒤 서로 다른 5개 주제 선택
        const shuffledTopics = shuffleArray(ALL_TOPICS).slice(0, 5);

        // 이전 퀴즈 데이터 초기화
        MASTER_QUIZ_DATA = [];

        console.log('\n================================');
        console.log('[GAS 퀴즈 생성 시작]');
        console.log(`선택된 주제: ${shuffledTopics.join(', ')}`);
        console.log(`최대 동시 실행: ${MAX_PARALLEL}`);
        console.log('================================');

        // 선택된 주제별로 GAS에 요청
        MASTER_QUIZ_DATA = await generateQuizPool(shuffledTopics);

        console.log(
            `[최종 결과] ${MASTER_QUIZ_DATA.length}/${shuffledTopics.length}개 생성 성공`
        );

        if (MASTER_QUIZ_DATA.length === 0) {
            return res.status(503).json({
                errorCode: 'DATA_UNAVAILABLE'
            });
        }

        // 정답 인덱스는 클라이언트에 직접 노출하지 않고 토큰으로 암호화
        const sanitized = MASTER_QUIZ_DATA.map((quiz, index) => {
            const { correctAnswerIndex, ...publicQuiz } = quiz;

            return {
                ...publicQuiz,
                id: index + 1,
                token: encrypt(JSON.stringify({
                    id: index + 1,
                    correctAnswerIndex
                }))
            };
        });

        return res.status(200).json(sanitized);

    } catch (err) {
        console.error('[QUIZ API ERROR]', err);

        return res.status(500).json({
            errorCode: 'INTERNAL_SERVER_ERROR'
        });
    }
});

// ==========================================
// 7. 정답 확인 API
// ==========================================

app.get('/api/answer-key', (req, res) => {
    const tokenInput =
        req.query.tokens ||
        req.query.token ||
        req.headers['x-quiz-token'];

    if (!tokenInput) {
        return res.status(503).json({
            errorCode: 'DATA_UNAVAILABLE'
        });
    }

    try {
        const tokenList = Array.isArray(tokenInput)
            ? tokenInput
            : String(tokenInput).split(',');

        const answerKey = {};

        for (const token of tokenList) {
            const decoded = JSON.parse(decrypt(token.trim()));

            if (
                !Number.isInteger(decoded.id) ||
                !Number.isInteger(decoded.correctAnswerIndex)
            ) {
                throw new Error('정답 토큰 데이터가 올바르지 않습니다.');
            }

            answerKey[decoded.id] = decoded.correctAnswerIndex;
        }

        return res.status(200).json(answerKey);

    } catch (err) {
        console.error('[ANSWER KEY ERROR]', err.message);

        return res.status(400).json({
            errorCode: 'INVALID_TOKEN'
        });
    }
});

// ==========================================
// 8. 퀴즈 초기화 API
// ==========================================

app.post('/api/reset-quiz', (req, res) => {
    MASTER_QUIZ_DATA = [];

    return res.status(200).json({
        success: true
    });
});

// ==========================================
// 9. Express 전역 에러 핸들러
// ==========================================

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

    return res.status(err?.status || 500).json({
        errorCode: 'INTERNAL_SERVER_ERROR'
    });
});

// ==========================================
// 10. 정적 파일
// ==========================================

app.use(express.static(__dirname));

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// ==========================================
// 11. Vercel 서버리스 export
// ==========================================

module.exports = app;
