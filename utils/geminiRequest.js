require('dotenv/config');
const axios = require('axios');
const {getAccessToken} = require("./functions");

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const SNACK_API_KEY = process.env.SNACK_API_KEY;
const VERTEX_JSON = process.env.VERTEX_JSON ? JSON.parse(process.env.VERTEX_JSON) : null;

const DEFAULT_GEMINI_MODEL = 'gemini-4-carbon';
const MAX_REQUEST_RETRIES = 3;

// 사용할 모델이 지원하는 리전 ID를 요청 순서대로 직접 추가하거나 수정하세요.
// Carbon과 Hydrogen은 us, eu 멀티리전과 global 엔드포인트를 지원합니다.
const VERTEX_REGIONS = [
    'us',
    'eu',
    'global',
];
const REQUESTS_PER_VERTEX_REGION = 2;
let nextVertexRequestSlot = 0;

// 최초 요청 이후 최대 3번 재시도하며, 재시도 사이에 1초, 2초, 3초 대기합니다.
async function withRequestRetry(request, apiName) {
    for (let retryCount = 0; retryCount <= MAX_REQUEST_RETRIES; retryCount++) {
        try {
            return await request();
        } catch (error) {
            if (retryCount === MAX_REQUEST_RETRIES) throw error;

            const delayMs = (retryCount + 1) * 1000;
            console.warn(`${apiName} 요청 재시도 ${retryCount + 1}/${MAX_REQUEST_RETRIES} (${delayMs}ms 후)`);
            await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
    }
}

// 호출자가 요청 헤더나 응답 본문을 전달받지 않고도 오류를 구분할 수 있게 합니다.
function apiRequestError(message, error) {
    const api = error.response?.data?.error;
    const wrapped = new Error(message);
    wrapped.httpStatus = error.response?.status ?? api?.code;
    wrapped.apiStatus = api?.status ?? error.code ?? error.cause?.code;
    if (Array.isArray(api?.details)) {
        wrapped.apiReason = api.details.find(detail => detail?.reason)?.reason;
    }
    return wrapped;
}

function extractReplyText(result) {
    const text = result.data?.candidates?.[0]?.content?.parts
        ?.filter((part) => !part.thought && typeof part.text === 'string')
        .map((part) => part.text).join('');
    if (typeof text !== 'string' || !text.trim()) {
        const error = new Error('응답을 받지 못했습니다.');
        error.code = result.data?.promptFeedback?.blockReason ||
            result.data?.candidates?.[0]?.finishReason || 'EMPTY_RESPONSE';
        throw error;
    }
    return text;
}

// HarmCategory와 HarmBlockThreshold 상수 정의
const HarmCategory = {
    HARM_CATEGORY_HARASSMENT: 'HARM_CATEGORY_HARASSMENT',
    HARM_CATEGORY_DANGEROUS_CONTENT: 'HARM_CATEGORY_DANGEROUS_CONTENT',
    HARM_CATEGORY_SEXUALLY_EXPLICIT: 'HARM_CATEGORY_SEXUALLY_EXPLICIT',
    HARM_CATEGORY_HATE_SPEECH: 'HARM_CATEGORY_HATE_SPEECH'
};

const HarmBlockThreshold = {
    BLOCK_NONE: 'BLOCK_NONE'
};

// 기본 안전 설정
const defaultSafetySettings = [
    {
        category: HarmCategory.HARM_CATEGORY_HARASSMENT,
        threshold: HarmBlockThreshold.BLOCK_NONE,
    },
    {
        category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
        threshold: HarmBlockThreshold.BLOCK_NONE,
    },
    {
        category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT,
        threshold: HarmBlockThreshold.BLOCK_NONE,
    },
    {
        category: HarmCategory.HARM_CATEGORY_HATE_SPEECH,
        threshold: HarmBlockThreshold.BLOCK_NONE,
    },
];

// 기본 생성 설정
const defaultGenerationConfig = {
    maxOutputTokens: 20000,
    temperature: 0.7,
};

function vertexModelUrl(region, model) {
    let hostname = `${region}-aiplatform.googleapis.com`;
    if (region === 'global') hostname = 'aiplatform.googleapis.com';
    if (region === 'us' || region === 'eu') hostname = `aiplatform.${region}.rep.googleapis.com`;
    return `https://${hostname}/v1/projects/${VERTEX_JSON.project_id}/locations/${region}/publishers/google/models/${model}`;
}

// 다음 답변과 같은 모델의 서버 토크나이저를 사용하되 답변용 리전 순번은 소비하지 않습니다.
async function countVertexTokens({ contents, systemInstruction }, model, generationConfig = {}) {
    if (!VERTEX_JSON) throw new Error('Vertex AI 사용에는 VERTEX_JSON 설정이 필요합니다.');
    const region = VERTEX_REGIONS[Math.floor(nextVertexRequestSlot / REQUESTS_PER_VERTEX_REGION)];
    try {
        const token = await getAccessToken(VERTEX_JSON.client_email, VERTEX_JSON.private_key);
        const { data } = await axios.post(
            `${vertexModelUrl(region, model)}:countTokens`,
            { contents, systemInstruction, generationConfig: { ...defaultGenerationConfig, ...generationConfig } },
            { headers: { Authorization: `Bearer ${token}` }, timeout: 30000 }
        );
        if (!Number.isSafeInteger(data?.totalTokens) || data.totalTokens < 0) {
            throw new Error('토큰 수가 반환되지 않았습니다.');
        }
        return data.totalTokens;
    } catch (error) {
        throw apiRequestError('Vertex AI 토큰 계산 실패', error);
    }
}

/**
 * Vertex AI에 요청을 보내는 범용 함수
 * @param {Array} chatHistory - 채팅 히스토리 배열 (role과 parts를 포함한 객체들)
 * @param {Object} generationConfig - 생성 설정 (maxOutputTokens, temperature 등)
 * @param {string} model - 사용할 Gemini 모델
 * @param {Object} [systemInstruction] - 시스템 프롬프트 ({ parts: [{ text }] })
 * @param {{googleSearch?: boolean}} [options] - Google 검색 활성화 (검색 요청은 재시도하지 않음)
 * @returns {Promise<string|{text: string, sources: Array<{title: string, uri: string}>}>} 일반 답변 또는 검색 결과
 */
async function sendVertexRequest(chatHistory, generationConfig = {}, model = DEFAULT_GEMINI_MODEL, systemInstruction, { googleSearch = false } = {}) {
    if (!VERTEX_JSON) throw new Error('Vertex AI 사용에는 VERTEX_JSON 설정이 필요합니다.');
    if (!VERTEX_REGIONS.length) {
        throw new Error('VERTEX_REGIONS에 Vertex AI 리전을 하나 이상 지정해주세요.');
    }

    // 토큰을 기다리기 전에 최초 시도 리전을 배정해 동시 호출의 순서를 유지합니다.
    let regionIndex = Math.floor(nextVertexRequestSlot / REQUESTS_PER_VERTEX_REGION);
    nextVertexRequestSlot = (nextVertexRequestSlot + 1) % (VERTEX_REGIONS.length * REQUESTS_PER_VERTEX_REGION);

    const request = async () => {
        const region = VERTEX_REGIONS[regionIndex];

        try {
            // 액세스 토큰 가져오기
            const token = await getAccessToken(VERTEX_JSON.client_email, VERTEX_JSON.private_key);

            // 기본 설정과 사용자 설정 병합
            const config = { ...defaultGenerationConfig, ...generationConfig };

            // Vertex AI에 POST 리퀘스트 보내기
            const result = await axios.post(
                `${vertexModelUrl(region, model)}:generateContent`,
                {
                    contents: chatHistory,
                    ...(systemInstruction ? { systemInstruction } : {}),
                    ...(googleSearch ? { tools: [{ googleSearch: {} }] } : {}),
                    generationConfig: config,
                    safetySettings: defaultSafetySettings,
                },
                {
                    headers: {
                        Authorization: `Bearer ${token}`,
                        "Content-Type": "application/json"
                    }
                }
            );

            // 응답 데이터 구조에 맞게 텍스트 추출
            const text = extractReplyText(result);
            if (googleSearch) {
                const metadata = result.data?.candidates?.[0]?.groundingMetadata;
                const sources = [...new Map((metadata?.groundingChunks || [])
                    .filter((chunk) => /^https?:\/\//i.test(chunk.web?.uri || ''))
                    .map(({ web }) => [web.uri, { title: web.title || '', uri: web.uri }])).values()];
                if (!sources.length) {
                    throw new Error('Google 검색 출처가 반환되지 않았습니다. 검색 결과를 확인할 수 없습니다.');
                }
                return { text, sources };
            }
            return text;

        } catch (error) {
            // 잘못된 입력을 그대로 반환하는 오류에도 첨부 데이터가 노출되지 않게 합니다.
            const hasMedia = Array.isArray(chatHistory) &&
                chatHistory.some(message => message?.parts?.some(part => part.inlineData));
            const status = error.response?.status;
            const detail = hasMedia ? `이미지 요청 실패 (${status || '연결 오류'})` : error.response?.data ?? error.message;
            console.error(`Vertex AI ${region} 요청 중 오류 발생:`, detail);

            // 리전 장애로 재시도할 때는 해당 호출의 리전만 바꿉니다.
            if (!googleSearch && (status === 429 || status >= 500 || (!error.response && error.request))) {
                regionIndex = (regionIndex + 1) % VERTEX_REGIONS.length;
            }
            throw apiRequestError(hasMedia ? 'Vertex AI 이미지 요청 실패' : `Vertex AI 요청 실패: ${error.message}`, error);
        }
    };
    // 검색 요청은 이미 일일 한도에서 차감됩니다. 재시도로 추가 검색이 발생하지 않게 합니다.
    return googleSearch ? request() : withRequestRetry(request, 'Vertex AI');
}

/**
 * Gemini AI에 요청을 보내는 범용 함수
 * @param {Array} chatHistory - 채팅 히스토리 배열 (role과 parts를 포함한 객체들)
 * @param {Object} generationConfig - 생성 설정 (maxOutputTokens, temperature 등)
 * @param {Object} [systemInstruction] - 시스템 프롬프트 ({ parts: [{ text }] })
 * @returns {Promise<string>} AI 응답 텍스트
 */
async function sendGeminiRequest(chatHistory, generationConfig = {}, systemInstruction) {
    return withRequestRetry(async () => {
        try {
            // 기본 설정과 사용자 설정 병합
            const config = { ...defaultGenerationConfig, ...generationConfig };

            // Taiyaki AI 프록시에 POST 요청 보내기
            const result = await axios.post(
                `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro-preview:generateContent?key=${GEMINI_API_KEY}`,
                {
                    contents: chatHistory,
                    ...(systemInstruction ? { systemInstruction } : {}),
                    generationConfig: config,
                    safetySettings: defaultSafetySettings,
                },
                {
                    headers: {
                        "Content-Type": "application/json"
                    },
                    timeout: 180000 // 180초 타임아웃
                }
            );

            // 응답 데이터 구조에 맞게 텍스트 추출
            return extractReplyText(result);

        } catch (error) {
            if (error.response) {
                console.error(
                  'Gemini AI 요청 중 오류 발생:',
                  JSON.stringify(error.response.data, null, 2)
                );
            } else {
                console.error('Gemini AI 요청 중 오류 발생:', error.message);
            }
            throw apiRequestError(`Gemini AI 요청 실패: ${error.message}`, error);
        }
    }, 'Gemini AI');
}

/**
 * 자동으로 Vertex AI 또는 Gemini AI를 선택하여 요청을 보내는 함수
 * @param {Array} chatHistory - 채팅 히스토리 배열
 * @param {Object} generationConfig - 생성 설정
 * @param {string} preferredAPI - 선호하는 API ('vertex' 또는 'gemini'), 기본값은 'vertex'
 * @returns {Promise<string>} AI 응답 텍스트
 */
async function sendAIRequest(chatHistory, generationConfig = {}, preferredAPI = 'vertex') {
    try {
        if (preferredAPI === 'vertex') {
            return await sendVertexRequest(chatHistory, generationConfig);
        } else if (preferredAPI === 'gemini') {
            return await sendGeminiRequest(chatHistory, generationConfig);
        } else {
            throw new Error('지원하지 않는 API입니다. "vertex" 또는 "gemini"를 사용해주세요.');
        }
    } catch (error) {
        console.error('AI 요청 실패:', error);
        throw error;
    }
}

module.exports = {
    countVertexTokens,
    sendVertexRequest,
    sendGeminiRequest,
    sendAIRequest,
    defaultSafetySettings,
    defaultGenerationConfig
};
