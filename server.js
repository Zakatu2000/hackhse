/**
 * SoftUp Backend Server
 * 
 * Интеграции:
 * - SaluteSpeech API (Сбер): Speech-to-Text + Emotions
 * - OpenRouter API: LLM анализ (DeepSeek R1T2 Chimera + Grok 4.1 Fast fallback)
 * - SQLite: Локальная база данных
 */

const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const cors = require('cors');
const path = require('path');
const multer = require('multer');
const fs = require('fs');
const axios = require('axios');
const https = require('https');
const ffmpeg = require('fluent-ffmpeg');
const crypto = require('crypto');
require('dotenv').config();

// FFmpeg для конвертации аудио
const ffmpegPath = require('ffmpeg-static');
ffmpeg.setFfmpegPath(ffmpegPath);

// HTTPS агент без проверки сертификата для Sber API
const httpsAgent = new https.Agent({ rejectUnauthorized: false });

// ============================================
// КОНФИГУРАЦИЯ
// ============================================

const app = express();
const port = 3000;
const db = new sqlite3.Database('./database.sqlite');

// API Ключи
const SALUTE_AUTH_DATA = process.env.SALUTE_AUTH_DATA || 'MDE5YWQwYTQtNjgxZS03MGU1LWFlMWMtOTc3YzgzOTgwOTdkOmU3ZmQxYTEyLTY4NjctNDQ2Mi1iMzkwLTAyMzE2Mjg4NGJhZA==';
const SALUTE_SCOPE = 'SALUTE_SPEECH_PERS';
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;

// OpenRouter модели (бесплатные)
const OPENROUTER_MODELS = {
  primary: 'tngtech/deepseek-r1t2-chimera:free',  // DeepSeek R1T2 Chimera
  fallback: 'x-ai/grok-4.1-fast:free'             // Grok 4.1 Fast
};

// SaluteSpeech API URLs
const SALUTE_OAUTH_URL = 'https://ngw.devices.sberbank.ru:9443/api/v2/oauth';
const SALUTE_RECOGNIZE_URL = 'https://smartspeech.sber.ru/rest/v1/speech:recognize';
const SALUTE_MAX_FILE_MB = 2;
const SALUTE_MAX_FILE_BYTES = SALUTE_MAX_FILE_MB * 1024 * 1024;

// Кэш токена
let saluteTokenCache = {
  token: null,
  expiresAt: 0
};

// Проверка наличия ключей
if (!SALUTE_AUTH_DATA) {
  console.error('❌ SALUTE_AUTH_DATA не найден');
}
if (!OPENROUTER_API_KEY) {
  console.error('❌ OPENROUTER_API_KEY не найден в .env');
}

// ============================================
// НАСТРОЙКА MULTER (загрузка файлов)
// ============================================

const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir);
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => cb(null, `${Date.now()}-${file.originalname}`)
});
const upload = multer({ storage });

// ============================================
// MIDDLEWARE
// ============================================

app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));
app.use('/uploads', express.static('uploads'));

// ============================================
// AUDIO CONVERSION
// ============================================

/**
 * Конвертирует аудио файл в WAV формат
 * @param {string} inputPath - путь к исходному файлу
 * @returns {Promise<string>} - путь к сконвертированному WAV файлу
 */
function convertToWav(inputPath) {
  return new Promise((resolve, reject) => {
    const outputPath = inputPath.replace(/\.[^/.]+$/, '.wav');
    
    console.log('🔄 Конвертация в WAV...');
    console.log('   Входной файл:', inputPath);
    console.log('   Выходной файл:', outputPath);
    
    ffmpeg(inputPath)
      .toFormat('wav')
      .audioCodec('pcm_s16le')
      .audioFrequency(16000)
      .audioChannels(1)
      .on('start', (cmd) => {
        console.log('   FFmpeg команда:', cmd);
      })
      .on('error', (err) => {
        console.error('❌ Ошибка конвертации:', err.message);
        reject(err);
      })
      .on('end', () => {
        const stats = fs.statSync(outputPath);
        console.log('✅ Конвертация завершена:', (stats.size / 1024 / 1024).toFixed(2), 'MB');
        resolve(outputPath);
      })
      .save(outputPath);
  });
}

// ============================================
// SALUTE SPEECH SERVICE
// ============================================

/**
 * Генерирует UUID для RqUID
 */
function generateUUID() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}

/**
 * Получает OAuth токен для SaluteSpeech API
 * Кэширует токен до истечения срока
 */
async function getSaluteToken() {
  // Проверяем кэш (с запасом 5 минут)
  if (saluteTokenCache.token && Date.now() < saluteTokenCache.expiresAt - 300000) {
    return saluteTokenCache.token;
  }
  
  console.log('🔑 Получение OAuth токена SaluteSpeech...');
  
  try {
    const response = await axios.post(SALUTE_OAUTH_URL, 
      `scope=${SALUTE_SCOPE}`,
      {
        headers: {
          'Authorization': `Basic ${SALUTE_AUTH_DATA}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'RqUID': generateUUID()
        },
        timeout: 30000,
        httpsAgent
      }
    );

    saluteTokenCache = {
      token: response.data.access_token,
      expiresAt: response.data.expires_at
    };
    
    console.log('✅ Токен получен!');
    return response.data.access_token;
  } catch (error) {
    console.error('❌ Ошибка получения токена:', error.response?.data || error.message);
    throw new Error('Failed to get SaluteSpeech token');
  }
}

/**
 * Распознаёт речь через SaluteSpeech API
 * @param {string} filePath - путь к аудио файлу
 * @returns {Promise<object>} - результат распознавания
 */
async function recognizeWithSalute(filePath) {
  console.log('🎤 Распознавание через SaluteSpeech...');
  console.log('   Файл:', filePath);
  
  // Получаем токен
  const token = await getSaluteToken();
  
  // Конвертируем в WAV (16кГц PCM) для максимальной совместимости
  let processedPath = filePath;
  let needsCleanup = false;
  
  if (!filePath.endsWith('.wav')) {
    try {
      processedPath = await convertToWav(filePath);
      needsCleanup = true;
    } catch (convError) {
      console.warn('⚠️ Не удалось сконвертировать в WAV, используем оригинал:', convError.message);
      processedPath = filePath;
      needsCleanup = false;
    }
  }
  
  const contentType = 'audio/x-pcm;bit=16;rate=16000';

  // Хелпер отправки запроса
  const sendBuffer = async (buffer) => {
    return axios.post(SALUTE_RECOGNIZE_URL, buffer, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': contentType,
      },
      params: {
        language: 'ru-RU',
        enable_profanity_filter: false,
        punctuation: true
      },
      timeout: 120000,
      maxContentLength: Infinity,
      maxBodyLength: Infinity,
      httpsAgent
    });
  };

  try {
    const audioData = fs.readFileSync(processedPath);
    const audioSizeMb = audioData.length / 1024 / 1024;
    console.log('   Размер:', audioData.length, 'bytes', `(~${audioSizeMb.toFixed(2)} MB)`);

    if (audioData.length > SALUTE_MAX_FILE_BYTES) {
      throw new Error(`Файл после конвертации ${audioSizeMb.toFixed(2)} MB превышает лимит ${SALUTE_MAX_FILE_MB} MB SaluteSpeech`);
    }

    const response = await sendBuffer(audioData);
    console.log('✅ Распознавание завершено!');
    
    if (needsCleanup && processedPath !== filePath && fs.existsSync(processedPath)) {
      fs.unlinkSync(processedPath);
      console.log('🗑️ Временный WAV файл удалён');
    }
    
    return formatSaluteResult(response.data);
    
  } catch (error) {
    if (needsCleanup && processedPath !== filePath && fs.existsSync(processedPath)) {
      fs.unlinkSync(processedPath);
    }
    console.error('❌ Ошибка распознавания:', error.response?.data || error.message);
    throw new Error(`SaluteSpeech recognition failed: ${error.response?.data?.message || error.message}`);
  }
}

/**
 * Форматирует результат SaluteSpeech в стандартный формат
 * @param {object} saluteResult - результат от SaluteSpeech
 * @returns {object} - форматированный результат
 */
function formatSaluteResult(saluteResult) {
  // SaluteSpeech возвращает:
  // { result: ["текст"], emotions: [{negative, neutral, positive}], status: 200 }
  
  const textArray = saluteResult.result || [];
  const fullText = textArray.join(' ').trim();
  const emotions = saluteResult.emotions || [];
  
  // Базовая эмоция из первого результата
  let dominantEmotion = 'neutral';
  if (emotions.length > 0) {
    const emo = emotions[0];
    if (emo.positive > emo.negative && emo.positive > emo.neutral) {
      dominantEmotion = 'positive';
    } else if (emo.negative > emo.positive && emo.negative > emo.neutral) {
      dominantEmotion = 'negative';
    }
  }
  
  // Так как SaluteSpeech не поддерживает диаризацию в базовом API,
  // весь текст считаем одной репликой
  const formattedTranscript = fullText ? `Говорящий: ${fullText}` : '';
  
  return {
    transcript: formattedTranscript,
    fullText: fullText,
    utterances: fullText ? [{ speaker: 0, text: fullText }] : [],
    emotions: emotions.map((emo, idx) => ({
      speaker: 'Говорящий',
      text: textArray[idx]?.substring(0, 50) || '',
      sentiment: dominantEmotion,
      confidence: Math.max(emo.positive || 0, emo.negative || 0, emo.neutral || 0),
      start: 0,
      end: 0
    })),
    language: 'ru',
    duration: 0,
    // Сохраняем оригинальные эмоции для анализа
    rawEmotions: emotions
  };
}

// ============================================
// OPENROUTER SERVICE
// ============================================

/**
 * Отправляет запрос к OpenRouter с указанной моделью
 * @param {string} model - название модели
 * @param {string} systemPrompt - системный промпт
 * @param {string} userPrompt - пользовательский промпт
 * @returns {Promise<string>} - ответ модели
 */
async function callOpenRouter(model, systemPrompt, userPrompt) {
  console.log(`🤖 Вызов OpenRouter: ${model}`);
  
  const response = await axios.post('https://openrouter.ai/api/v1/chat/completions', {
    model: model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ],
    temperature: 0.4,
    max_tokens: 20000
  }, {
    headers: {
      'Authorization': `Bearer ${OPENROUTER_API_KEY}`,
      'HTTP-Referer': 'http://localhost:3000',
      'X-Title': 'SoftUp Sales Coach',
      'Content-Type': 'application/json'
    },
    timeout: 60000
  });

  const content = response.data.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error('OpenRouter вернул пустой ответ');
  }
  
  console.log(`✅ Получен ответ от ${model}`);
  return content;
}

/**
 * Анализирует транскрипт с помощью LLM (с fallback)
 * @param {object} transcriptionData - данные транскрипции от SaluteSpeech
 * @returns {Promise<object>} - результат анализа
 */
async function analyzeWithOpenRouter(transcriptionData) {
  const systemPrompt = `Ты — эксперт по коммуникациям и презентациям (Presentation Coach).

Задача: обработать цельный монолог спикера (один говорящий) и выдать краткий разбор soft skills.

Формат ответа — строго JSON (без Markdown):
{
  "dialogue_reconstruction": [
    {
      "speaker": "Speaker",
      "text": "Короткий очищенный фрагмент речи",
      "emotion": "neutral|positive|negative|irritated"
    }
  ],
  "analysis": {
    "summary": "Саммари монолога в 2 предложениях",
    "outcome": "",
    "manager_score": 0-10,
    "critical_mistakes": ["Ошибка 1", "Ошибка 2"],
    "success_points": ["Успех 1", "Успех 2"],
    "soft_skills": {
      "empathy": 0-10,
      "active_listening": 0-10,
      "objection_handling": 0-10,
      "confidence": 0-10,
      "structure": 0-10,
      "emotional_control": 0-10
    },
    "parasite_words": 0,
    "recommendations": "Короткие рекомендации по улучшению речи",
    "key_moments": [
      {
        "quote": "Цитата из монолога",
        "comment": "Почему это важно (хорошо или плохо)",
        "type": "positive|negative"
      }
    ]
  }
}

Требования:
- Монолог цельный, без распределения ролей, speaker всегда "Speaker".
- Оставь только информативные фразы, убери служебные междометия.
- Верни ТОЛЬКО валидный JSON без markdown-обёрток.`;

  const userPrompt = `Текст для анализа (монолог спикера):

${transcriptionData.fullText || transcriptionData.transcript || ''}
`;

  try {
    const response = await callOpenRouter(OPENROUTER_MODELS.primary, systemPrompt, userPrompt);
    return parseAnalysisResponse(response, transcriptionData);
  } catch (primaryError) {
    console.error(`⚠️ Ошибка основной модели (${OPENROUTER_MODELS.primary}):`, primaryError.message);
    try {
      console.log(`🔄 Переключение на fallback модель: ${OPENROUTER_MODELS.fallback}`);
      const response = await callOpenRouter(OPENROUTER_MODELS.fallback, systemPrompt, userPrompt);
      return parseAnalysisResponse(response, transcriptionData);
    } catch (fallbackError) {
      console.error(`❌ Ошибка fallback модели:`, fallbackError.message);
      return getDefaultAnalysis(transcriptionData);
    }
  }
}

/**
 * Парсит ответ LLM в структурированный объект
 * @param {string} response - текстовый ответ от LLM
 * @returns {object} - структурированный анализ
 */
function parseAnalysisResponse(response, transcriptionData) {
  try {
    let jsonString = response
      .replace(/```json\s*/gi, '')
      .replace(/```\s*/gi, '')
      .trim();
    
    const jsonMatch = jsonString.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      jsonString = jsonMatch[0];
    }
    
    const parsed = JSON.parse(jsonString);
    const dialogue = Array.isArray(parsed.dialogue_reconstruction) ? parsed.dialogue_reconstruction : [];
    const analysis = parsed.analysis || {};
    const soft = analysis.soft_skills || {};
    
    return {
      sqs: clamp((analysis.manager_score || 7) * 10, 0, 100),
      summary: analysis.summary || 'Анализ монолога выполнен.',
      recommendations: analysis.recommendations || 'Продолжайте развивать навыки коммуникации.',
      strength: (analysis.success_points && analysis.success_points[0]) || 'Убедительное представление продукта',
      growth: (analysis.critical_mistakes && analysis.critical_mistakes[0]) || 'Работа с возражениями',
      outcome: analysis.outcome || 'unknown',
      parasite_words: analysis.parasite_words || 0,
      dialogue,
      keyMoments: analysis.key_moments || [],
      softSkills: {
        empathy: clamp((soft.empathy || 7) * 10, 0, 100),
        listening: clamp((soft.active_listening || 7) * 10, 0, 100),
        objections: clamp((soft.objection_handling || 7) * 10, 0, 100),
        confidence: clamp((soft.confidence || 7) * 10, 0, 100),
        structure: clamp((soft.structure || 7) * 10, 0, 100),
        emotional: clamp((soft.emotional_control || 7) * 10, 0, 100)
      }
    };
  } catch (error) {
    console.error('⚠️ Ошибка парсинга JSON ответа:', error.message);
    console.error('Сырой ответ:', response.substring(0, 500));
    return getDefaultAnalysis(transcriptionData);
  }
}

/**
 * Возвращает дефолтный анализ при полной неудаче API
 * @param {object} transcriptionData - данные транскрипции
 * @returns {object} - дефолтный анализ
 */
function getDefaultAnalysis(transcriptionData) {
  console.log('⚠️ Используем дефолтный анализ');
  
  const text = transcriptionData.fullText || transcriptionData.transcript || '';
  const dialogue = text
    ? text.split(/(?<=[.!?])\s+/).filter(Boolean).map(sentence => ({
        speaker: 'Manager',
        text: sentence,
        emotion: 'neutral'
      }))
    : [];
  
  return {
    sqs: 70,
    summary: 'Разговор проанализирован. Для более точного анализа требуется повтор.',
    strength: 'Базовые коммуникативные навыки',
    growth: 'Не выявлено уточнения потребностей',
    recommendations: 'Переслушайте разговор и проработайте возражения клиента.',
    dialogue,
    keyMoments: [],
    softSkills: {
      empathy: 70,
      listening: 70,
      objections: 65,
      confidence: 70,
      structure: 60,
      emotional: 80
    },
    parasite_words: 0,
    outcome: 'unknown'
  };
}

// ============================================
// УТИЛИТЫ
// ============================================

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.wav':
      return 'audio/wav';
    case '.webm':
      return 'audio/webm';
    case '.ogg':
      return 'audio/ogg';
    case '.mp3':
      return 'audio/mpeg';
    default:
      return 'application/octet-stream';
  }
}

function buildTranscriptFromDialogue(dialogue = [], transcriptionData = {}) {
  if (Array.isArray(dialogue) && dialogue.length > 0) {
    return dialogue
      .map(turn => `${turn.speaker || 'Speaker'}: ${turn.text || ''}`.trim())
      .join('\n');
  }
  return transcriptionData.transcript || transcriptionData.fullText || '';
}

// Дописывает текст в существующую запись разговора
function appendTranscript(conversationId, textToAppend = '') {
  if (!conversationId || !textToAppend) return Promise.resolve();

  return new Promise((resolve, reject) => {
    db.run(
      `UPDATE conversations 
       SET transcript_text = TRIM(COALESCE(transcript_text, '') || ' ' || ?) 
       WHERE id = ?`,
      [textToAppend, conversationId],
      function(err) {
        if (err) return reject(err);
        resolve();
      }
    );
  });
}

// ============================================
// AUTH ENDPOINTS
// ============================================

// Регистрация
app.post('/api/register', (req, res) => {
  const name = (req.body.name || '').trim();
  const nickname = (req.body.nickname || '').trim();
  const description = (req.body.description || '').trim();
  const password = req.body.password || '';
  
  if (!name || !nickname || !password) {
    return res.status(400).json({ error: 'Заполните ФИО, никнейм и пароль' });
  }

  if (password.length < 6) {
    return res.status(400).json({ error: 'Пароль должен быть не менее 6 символов' });
  }

  const hashedPassword = hashPassword(password);
  
  // Привязываем всех новых к команде A
  const team = 'A';
  const avatar = name.split(' ').map(n => n[0]).join('').toUpperCase().substring(0, 2);
  const role = 'Участник';

  // Проверка на дубликат никнейма до вставки
  db.get("SELECT id FROM users WHERE nickname = ?", [nickname], (checkErr, row) => {
    if (checkErr) {
      return res.status(500).json({ error: checkErr.message });
    }
    if (row) {
      return res.status(409).json({ error: 'Никнейм уже занят' });
    }

    db.run(
      "INSERT INTO users (name, nickname, password, description, role, avatar, team) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [name, nickname, hashedPassword, description, role, avatar, team],
      function(err) {
        if (err) {
          if (err.message.includes('UNIQUE constraint failed')) {
            return res.status(409).json({ error: 'Никнейм уже занят' });
          }
          return res.status(500).json({ error: err.message });
        }
        
        const userId = this.lastID;

        // Создаем начальные навыки для пользователя
        db.run(
          `INSERT INTO user_skills (user_id, confidence, empathy, structure, objections, listening, emotional, sqs_total) 
           VALUES (?, 50, 50, 50, 50, 50, 50, 50)`,
          [userId],
          (skillErr) => {
            if (skillErr) console.error('Error creating default skills:', skillErr);
          }
        );

        res.json({ 
          message: "success", 
          user: { id: userId, name, nickname, role, team } 
        });
      }
    );
  });
});

// Вход
app.post('/api/login', (req, res) => {
  const { nickname, password } = req.body;

  if (!nickname || !password) {
    return res.status(400).json({ error: 'Заполните никнейм и пароль' });
  }

  const hashedPassword = hashPassword(password);
  
  db.get("SELECT * FROM users WHERE nickname = ? AND password = ?", [nickname, hashedPassword], (err, row) => {
    if (err) {
      return res.status(500).json({ error: err.message });
    }
    if (!row) {
      return res.status(401).json({ error: 'Неверный никнейм или пароль' });
    }
    
    // Не возвращаем пароль
    const { password: _, ...user } = row;
    res.json({ message: "success", user });
  });
});

function hashPassword(password) {
  return crypto.createHash('sha256').update(password).digest('hex');
}

// ============================================
// DATA ENDPOINTS
// ============================================

// Создать пустую заготовку разговора (используется для потоковой записи)
app.post('/api/conversations/start', (req, res) => {
  const userId = req.body.userId || 1;
  const now = new Date();
  const date = now.toLocaleDateString('ru-RU');
  const time = now.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

  db.run(`
    INSERT INTO conversations 
    (user_id, date, time, type, duration, sqs, summary, recommendations, transcript_text, emotions_json, audio_record_id, parasite_words, skills_json, key_moments_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [
    userId,
    date,
    time,
    "Симулятор (аудио)",
    null,
    null,
    null,
    null,
    '',
    JSON.stringify([]),
    null,
    0,
    null,
    null
  ], function(err) {
    if (err) {
      console.error("❌ Ошибка создания разговора:", err);
      return res.status(500).json({ error: err.message });
    }
    return res.json({ message: "success", conversationId: this.lastID });
  });
});

// Получить конкретный разговор
app.get('/api/conversations/:id', (req, res) => {
  const id = req.params.id;
  db.get("SELECT * FROM conversations WHERE id = ?", [id], (err, row) => {
    if (err) {
      res.status(400).json({ error: err.message });
      return;
    }
    if (!row) {
      res.status(404).json({ error: "Разговор не найден" });
      return;
    }
    res.json({ message: "success", data: row });
  });
});

// Получить пользователя
app.get('/api/users/:id', (req, res) => {
  const id = req.params.id;
  db.get("SELECT * FROM users WHERE id = ?", [id], (err, row) => {
    if (err) {
      res.status(400).json({ error: err.message });
      return;
    }
    res.json({ message: "success", data: row });
  });
});

// Получить навыки пользователя
app.get('/api/users/:id/skills', (req, res) => {
  const id = req.params.id;
  db.get("SELECT * FROM user_skills WHERE user_id = ?", [id], (err, row) => {
    if (err) {
      res.status(400).json({ error: err.message });
      return;
    }
    res.json({ message: "success", data: row });
  });
});

// Получить разговоры пользователя
app.get('/api/users/:id/conversations', (req, res) => {
  const id = req.params.id;
  db.all("SELECT * FROM conversations WHERE user_id = ? ORDER BY id DESC", [id], (err, rows) => {
    if (err) {
      res.status(400).json({ error: err.message });
      return;
    }
    res.json({ message: "success", data: rows });
  });
});

// Получить курсы
app.get('/api/courses', (req, res) => {
  db.all("SELECT * FROM courses", [], (err, rows) => {
    if (err) {
      res.status(400).json({ error: err.message });
      return;
    }
    res.json({ message: "success", data: rows });
  });
});

// Получить обучение пользователя
app.get('/api/users/:id/training', (req, res) => {
  const id = req.params.id;
  const sql = `
    SELECT ut.*, c.name, c.skills, c.duration 
    FROM user_training ut 
    JOIN courses c ON ut.course_id = c.id 
    WHERE ut.user_id = ?
  `;
  db.all(sql, [id], (err, rows) => {
    if (err) {
      res.status(400).json({ error: err.message });
      return;
    }
    res.json({ message: "success", data: rows });
  });
});

// ============================================
// Транскрипция отдельных аудио чанков (<50s)
// ============================================

app.post('/api/transcribe-chunk', upload.single('audio'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Файл не загружен' });
  }

  const filePath = req.file.path;
  const chunkIndex = req.body.chunkIndex !== undefined ? Number(req.body.chunkIndex) : null;
  const conversationId = req.body.conversationId ? Number(req.body.conversationId) : null;

  try {
    const stats = fs.statSync(filePath);
    const sizeMb = stats.size / 1024 / 1024;
    console.log(`🎧 Чанк ${chunkIndex ?? '?'}: ${sizeMb.toFixed(2)} MB`);

    if (stats.size > SALUTE_MAX_FILE_BYTES) {
      return res.status(413).json({ error: `Размер файла превышает лимит ${SALUTE_MAX_FILE_MB} МБ для SaluteSpeech` });
    }

    const transcriptionData = await recognizeWithSalute(filePath);

    // Если передан conversationId — сразу дописываем текст в разговор
    if (conversationId) {
      try {
        await appendTranscript(conversationId, transcriptionData.fullText || transcriptionData.transcript || '');
      } catch (appendErr) {
        console.error('⚠️ Не удалось дописать транскрипт в разговор:', appendErr.message);
      }
    }

    res.json({
      message: "success",
      chunkIndex,
      transcript: transcriptionData.transcript,
      fullText: transcriptionData.fullText,
      emotions: transcriptionData.emotions,
      duration: transcriptionData.duration,
      conversationId: conversationId || null
    });
  } catch (error) {
    console.error('❌ Ошибка распознавания чанка:', error.message);
    res.status(500).json({ error: error.message });
  } finally {
    fs.unlink(filePath, () => {});
  }
});

// ============================================
// Анализ объединённого транскрипта (без аудио)
// ============================================

app.post('/api/analyze-transcript', async (req, res) => {
  const startTime = Date.now();
  const transcript = (req.body.transcript || '').trim();
  const emotions = Array.isArray(req.body.emotions) ? req.body.emotions : [];
  const userId = req.body.userId || 1;
  const durationSeconds = Number(req.body.durationSeconds) || 0;

  if (!transcript) {
    return res.status(400).json({ error: 'Пустой текст для анализа' });
  }

  try {
    const transcriptionData = {
      transcript: `Говорящий: ${transcript}`,
      fullText: transcript,
      utterances: transcript ? [{ speaker: 0, text: transcript }] : [],
      emotions,
      rawEmotions: emotions,
      language: 'ru',
      duration: durationSeconds
    };

    const analysis = await analyzeWithOpenRouter(transcriptionData);
    const reconstructedTranscript = buildTranscriptFromDialogue(analysis.dialogue, transcriptionData);
    const dialoguePayload = analysis.dialogue && analysis.dialogue.length > 0 
      ? analysis.dialogue 
      : transcriptionData.emotions;

    const date = new Date().toLocaleDateString('ru-RU');
    const time = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    const duration = durationSeconds 
      ? `${Math.floor(durationSeconds / 60)} мин ${Math.round(durationSeconds % 60)} сек`
      : '~1 мин';

    db.run(`
      INSERT INTO conversations 
      (user_id, date, time, type, duration, sqs, summary, recommendations, transcript_text, emotions_json, audio_record_id, parasite_words, skills_json, key_moments_json) 
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      userId,
      date,
      time,
      "Симулятор (текст)",
      duration,
      analysis.sqs,
      analysis.summary,
      analysis.recommendations,
      transcript, // сохраняем полный исходный текст без сжатия LLM
      JSON.stringify(dialoguePayload),
      null,
      analysis.parasite_words,
      JSON.stringify(analysis.softSkills),
      JSON.stringify(analysis.keyMoments)
    ], function(err) {
      if (err) {
        console.error("❌ Ошибка сохранения conversation (text):", err);
        return res.status(500).json({ error: err.message });
      }
      
      const conversationId = this.lastID;
      const elapsedTime = ((Date.now() - startTime) / 1000).toFixed(1);
      
      console.log(`\n✅ Текстовый анализ сохранён! Conversation ID: ${conversationId}`);
      console.log(`⏱️ Общее время обработки: ${elapsedTime}s`);
      console.log('='.repeat(50) + '\n');
      
      res.json({
        message: "success",
        conversationId,
        sqs: analysis.sqs,
        summary: analysis.summary,
        strength: analysis.strength,
        growth: analysis.growth,
        recommendations: analysis.recommendations,
        transcript: transcript, // отдаём полный монолог
        dialogue: analysis.dialogue,
        softSkills: analysis.softSkills,
        outcome: analysis.outcome,
        emotions: dialoguePayload,
        parasite_words: analysis.parasite_words,
        processingTime: elapsedTime
      });
    });

  } catch (error) {
    console.error('\n❌ ОШИБКА ТЕКСТОВОГО АНАЛИЗА:', error.message);
    console.error(error.stack);
    
    res.status(500).json({ 
      error: error.message,
      details: 'Проверьте консоль сервера для деталей'
    });
  }
});

// Финализация длинной записи: берём накопленный транскрипт в БД, делаем анализ и обновляем ту же запись
app.post('/api/conversations/finalize', async (req, res) => {
  const startTime = Date.now();
  const conversationId = Number(req.body.conversationId);
  const userId = req.body.userId || 1;
  const emotions = Array.isArray(req.body.emotions) ? req.body.emotions : [];
  const durationSeconds = Number(req.body.durationSeconds) || 0;
  const manualTranscript = (req.body.transcript || '').trim();

  if (!conversationId) {
    return res.status(400).json({ error: 'conversationId обязателен' });
  }

  try {
    // Получаем накопленный текст из БД (или берём присланный)
    const conversation = await new Promise((resolve, reject) => {
      db.get("SELECT * FROM conversations WHERE id = ?", [conversationId], (err, row) => {
        if (err) return reject(err);
        resolve(row);
      });
    });

    if (!conversation) {
      return res.status(404).json({ error: 'Разговор не найден' });
    }

    const transcriptText = manualTranscript || conversation.transcript_text || '';
    if (!transcriptText) {
      return res.status(400).json({ error: 'Пустой текст для анализа' });
    }

    const transcriptionData = {
      transcript: `Говорящий: ${transcriptText}`,
      fullText: transcriptText,
      utterances: transcriptText ? [{ speaker: 0, text: transcriptText }] : [],
      emotions,
      rawEmotions: emotions,
      language: 'ru',
      duration: durationSeconds
    };

    const analysis = await analyzeWithOpenRouter(transcriptionData);
    const reconstructedTranscript = buildTranscriptFromDialogue(analysis.dialogue, transcriptionData);
    const dialoguePayload = analysis.dialogue && analysis.dialogue.length > 0 
      ? analysis.dialogue 
      : transcriptionData.emotions;

    const date = conversation.date || new Date().toLocaleDateString('ru-RU');
    const time = conversation.time || new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    const duration = durationSeconds 
      ? `${Math.floor(durationSeconds / 60)} мин ${Math.round(durationSeconds % 60)} сек`
      : conversation.duration || '~1 мин';

    await new Promise((resolve, reject) => {
      db.run(`
        UPDATE conversations
        SET date = ?, time = ?, type = ?, duration = ?, sqs = ?, summary = ?, recommendations = ?, transcript_text = ?, emotions_json = ?, parasite_words = ?, skills_json = ?, key_moments_json = ?
        WHERE id = ?
      `, [
        date,
        time,
        conversation.type || "Симулятор (аудио)",
        duration,
        analysis.sqs,
        analysis.summary,
        analysis.recommendations,
        transcriptText, // сохраняем полный монолог
        JSON.stringify(dialoguePayload),
        analysis.parasite_words,
        JSON.stringify(analysis.softSkills),
        JSON.stringify(analysis.keyMoments),
        conversationId
      ], (err) => {
        if (err) return reject(err);
        resolve();
      });
    });

    const elapsedTime = ((Date.now() - startTime) / 1000).toFixed(1);

    res.json({
      message: "success",
      conversationId,
      sqs: analysis.sqs,
      summary: analysis.summary,
      strength: analysis.strength,
      growth: analysis.growth,
      recommendations: analysis.recommendations,
      transcript: transcriptText, // отдаём полный монолог
      dialogue: analysis.dialogue,
      softSkills: analysis.softSkills,
      outcome: analysis.outcome,
      emotions: dialoguePayload,
      parasite_words: analysis.parasite_words,
      processingTime: elapsedTime
    });
  } catch (error) {
    console.error('\n❌ ОШИБКА ФИНАЛИЗАЦИИ:', error.message);
    console.error(error.stack);
    
    res.status(500).json({ 
      error: error.message,
      details: 'Проверьте консоль сервера для деталей'
    });
  }
});

// ============================================
// ГЛАВНЫЙ ENDPOINT: Загрузка и анализ аудио
// ============================================

app.post('/api/upload-audio', upload.single('audio'), async (req, res) => {
  const startTime = Date.now();
  
  if (!req.file) {
    return res.status(400).json({ error: 'Файл не загружен' });
  }

  const userId = req.body.userId || 1;
  const filePath = req.file.path;
  
  console.log('\n' + '='.repeat(50));
  console.log(`📁 Новый файл: ${req.file.originalname}`);
  console.log(`👤 User ID: ${userId}`);
  console.log('='.repeat(50));

  try {
    // ШАГ 1: Транскрипция через SaluteSpeech
    console.log('\n📝 ШАГ 1: Транскрипция через SaluteSpeech...');
    const transcriptionData = await recognizeWithSalute(filePath);
    console.log(`✅ Транскрипция получена: ${transcriptionData.fullText.length} символов`);
    
    // ШАГ 2: Анализ через OpenRouter
    console.log('\n🧠 ШАГ 2: Анализ через OpenRouter...');
    const analysis = await analyzeWithOpenRouter(transcriptionData);
    console.log(`✅ Анализ завершён: SQS = ${analysis.sqs}`);
    
    const reconstructedTranscript = buildTranscriptFromDialogue(analysis.dialogue, transcriptionData);
    const dialoguePayload = analysis.dialogue && analysis.dialogue.length > 0 
      ? analysis.dialogue 
      : transcriptionData.emotions;
    
    // ШАГ 3: Сохранение в базу данных
    console.log('\n💾 ШАГ 3: Сохранение в базу данных...');
    
    const date = new Date().toLocaleDateString('ru-RU');
    const time = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    const duration = transcriptionData.duration 
      ? `${Math.floor(transcriptionData.duration / 60)} мин ${Math.round(transcriptionData.duration % 60)} сек`
      : '~1 мин';

    // Сохраняем аудио запись
    db.run(
      "INSERT INTO audio_records (user_id, file_path, created_at) VALUES (?, ?, ?)",
      [userId, filePath, new Date().toISOString()],
      function(err) {
        if (err) {
          console.error("❌ Ошибка сохранения audio_record:", err);
          return res.status(500).json({ error: err.message });
        }
        
        const audioId = this.lastID;
        
        // Сохраняем разговор
        db.run(`
          INSERT INTO conversations 
          (user_id, date, time, type, duration, sqs, summary, recommendations, transcript_text, emotions_json, audio_record_id, parasite_words, skills_json, key_moments_json) 
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          userId,
          date,
          time,
          "Симулятор",
          duration,
          analysis.sqs,
          analysis.summary,
          analysis.recommendations,
          reconstructedTranscript,
          JSON.stringify(dialoguePayload),
          audioId,
          analysis.parasite_words,
          JSON.stringify(analysis.softSkills),
          JSON.stringify(analysis.keyMoments)
        ], function(err) {
          if (err) {
            console.error("❌ Ошибка сохранения conversation:", err);
            return res.status(500).json({ error: err.message });
          }
          
          const conversationId = this.lastID;
          const elapsedTime = ((Date.now() - startTime) / 1000).toFixed(1);
          
          console.log(`\n✅ Всё сохранено! Conversation ID: ${conversationId}`);
          console.log(`⏱️ Общее время обработки: ${elapsedTime}s`);
          console.log('='.repeat(50) + '\n');
          
          // Возвращаем результат клиенту
          res.json({
            message: "success",
            conversationId: conversationId,
            sqs: analysis.sqs,
            summary: analysis.summary,
            strength: analysis.strength,
            growth: analysis.growth,
            recommendations: analysis.recommendations,
            transcript: reconstructedTranscript,
            dialogue: analysis.dialogue,
            softSkills: analysis.softSkills,
            outcome: analysis.outcome,
            emotions: dialoguePayload,
            parasite_words: analysis.parasite_words,
            processingTime: elapsedTime
          });
        });
      }
    );

  } catch (error) {
    console.error('\n❌ ОШИБКА ОБРАБОТКИ:', error.message);
    console.error(error.stack);
    
    // Удаляем файл при ошибке
    try {
      fs.unlinkSync(filePath);
    } catch (e) {}
    
    res.status(500).json({ 
      error: error.message,
      details: 'Проверьте консоль сервера для деталей'
    });
  }
});

// ============================================
// ГЛОБАЛЬНАЯ ОБРАБОТКА ОШИБОК
// ============================================

process.on('uncaughtException', (err) => {
  console.error('❌ UNCAUGHT EXCEPTION:', err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('❌ UNHANDLED REJECTION:', reason);
});

// ============================================
// ТЕСТ API КЛЮЧЕЙ
// ============================================

async function testSaluteConnection() {
  if (!SALUTE_AUTH_DATA) {
    console.log('⚠️  SaluteSpeech: ключ отсутствует');
    return false;
  }
  
  try {
    // Пробуем получить токен
    await getSaluteToken();
    console.log('✅ SaluteSpeech: токен получен');
    return true;
  } catch (error) {
    console.log(`❌ SaluteSpeech: ошибка авторизации (${error.message})`);
    return false;
  }
}

// ============================================
// ЗАПУСК СЕРВЕРА
// ============================================

app.listen(port, async () => {
  console.log('\n' + '='.repeat(50));
  console.log('🚀 SoftUp Server Started');
  console.log('='.repeat(50));
  console.log(`📍 URL: http://localhost:${port}`);
  console.log(`📁 Static: ${__dirname}`);
  console.log(`🎤 SaluteSpeech: ${SALUTE_AUTH_DATA ? '✅ Configured' : '❌ Missing'}`);
  console.log(`🤖 OpenRouter: ${OPENROUTER_API_KEY ? '✅ Configured' : '❌ Missing'}`);
  console.log(`📊 Primary Model: ${OPENROUTER_MODELS.primary}`);
  console.log(`🔄 Fallback Model: ${OPENROUTER_MODELS.fallback}`);
  console.log('='.repeat(50));
  
  // Тестируем SaluteSpeech
  console.log('\n🔍 Проверка подключений...');
  await testSaluteConnection();
  
  console.log('='.repeat(50));
  console.log(`\n👉 Open: http://localhost:${port}/simulator/index.html\n`);
});
