document.addEventListener('DOMContentLoaded', () => {
  const btnRecord = document.getElementById('btn-record');
  const btnStop = document.getElementById('btn-stop');
  const timerDisplay = document.getElementById('timer');
  const visualizer = document.querySelector('.visualizer-container');
  const recorderView = document.getElementById('recorder-view');
  const processingView = document.getElementById('processing-view');
  const resultView = document.getElementById('result-view');
  const processingStep = document.querySelector('.processing-step');

  const CHUNK_MAX_DURATION_MS = 50 * 1000; // 50s чтобы держать размер < 2 МБ после WAV
  const CHUNK_RETRY_DELAY_MS = 800;
  const CHUNK_MAX_RETRIES = 2;
  const MEDIA_RECORDER_OPTS = { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 48000 };
  
  let mediaRecorder;
  let mediaStream;
  let currentChunkParts = [];
  let chunkPromises = [];
  let chunkTexts = [];
  let chunkEmotions = [];
  let chunkErrors = [];
  let chunkIndex = 0;
  let chunkTimeout;
  let isRecording = false;
  let processingStarted = false;
  let startTime;
  let timerInterval;
  let processingStartTime;
  let conversationId = null;

  // Check for browser support
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    alert('Ваш браузер не поддерживает запись звука. Пожалуйста, используйте Chrome или Firefox.');
    return;
  }

  btnRecord.addEventListener('click', startRecording);
  btnStop.addEventListener('click', stopRecording);

  async function startRecording() {
    try {
      // Создаём заготовку разговора на сервере
      conversationId = await startServerConversation();
      mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      chunkPromises = [];
      chunkTexts = [];
      chunkEmotions = [];
      chunkIndex = 0;
      processingStarted = false;
      isRecording = true;

      resultView.hidden = true;
      recorderView.hidden = false;

      startTime = Date.now();
      startNewChunk();
      
      // UI Updates
      btnRecord.hidden = true;
      btnStop.hidden = false;
      btnStop.disabled = false;
      visualizer.classList.add('active');
      
      // Timer
      timerInterval = setInterval(updateTimer, 1000);

    } catch (err) {
      console.error('Error accessing microphone:', err);
      alert('Не удалось получить доступ к микрофону.');
    }
  }

  function startNewChunk() {
    if (!mediaStream) return;

    currentChunkParts = [];
    mediaRecorder = createMediaRecorder(mediaStream);

    mediaRecorder.ondataavailable = event => {
      if (event.data && event.data.size > 0) {
        currentChunkParts.push(event.data);
      }
    };

    mediaRecorder.onstop = handleChunkStop;
    mediaRecorder.start();

    // Force-stop chunk at 50s to respect Salute limits
    chunkTimeout = setTimeout(() => {
      if (mediaRecorder && mediaRecorder.state === 'recording') {
        mediaRecorder.stop();
      }
    }, CHUNK_MAX_DURATION_MS);
  }

  function handleChunkStop() {
    clearTimeout(chunkTimeout);

    if (currentChunkParts.length > 0) {
      const chunkBlob = new Blob(currentChunkParts, { type: 'audio/webm' });
      queueChunkTranscription(chunkBlob, chunkIndex++);
    }
    currentChunkParts = [];

    // Continue recording seamlessly while user has not stopped
    if (isRecording) {
      startNewChunk();
      return;
    }

    finalizeRecording();
  }

  function stopRecording() {
    if (!isRecording && (!mediaRecorder || mediaRecorder.state === 'inactive')) {
      return;
    }

    isRecording = false;
    clearInterval(timerInterval);
    
    // UI Updates
    btnStop.disabled = true;
    visualizer.classList.remove('active');
    recorderView.hidden = true;
    processingView.hidden = false;
    
    // Start processing animation
    processingStartTime = Date.now();
    animateProcessingSteps();

    if (mediaRecorder && mediaRecorder.state === 'recording') {
      mediaRecorder.stop();
    } else {
      finalizeRecording();
    }
  }

  function stopMediaStream() {
    if (mediaStream) {
      mediaStream.getTracks().forEach(track => track.stop());
      mediaStream = null;
    }
  }

  function finalizeRecording() {
    if (processingStarted) return;
    processingStarted = true;
    stopMediaStream();

    if (!chunkPromises.length) {
      resetUI();
      return;
    }

    processRecordedChunks();
  }

  function updateTimer() {
    const elapsed = Math.floor((Date.now() - startTime) / 1000);
    const minutes = Math.floor(elapsed / 60).toString().padStart(2, '0');
    const seconds = (elapsed % 60).toString().padStart(2, '0');
    timerDisplay.textContent = `${minutes}:${seconds}`;
  }

  // Анимация этапов обработки
  function animateProcessingSteps() {
    const steps = [
      'Загрузка питча...',
      'Распознавание речи ...',
      'Определение блоков: проблема / решение / рынок...',
      'Оценка рисков и метрик успеха...',
      'AI-анализ защиты проекта...',
      'Формирование рекомендаций для презентации...'
    ];
    
    let stepIndex = 0;
    
    const interval = setInterval(() => {
      if (processingStep && stepIndex < steps.length) {
        processingStep.textContent = steps[stepIndex];
        stepIndex++;
      }
      
      // Зацикливаем последние этапы если обработка долгая
      if (stepIndex >= steps.length) {
        stepIndex = 3; // Возвращаемся к "Анализ эмоций"
      }
    }, 3000);
    
    // Сохраняем interval ID для очистки
    window.processingInterval = interval;
  }

  async function processRecordedChunks() {
    try {
      if (processingStep) {
        processingStep.textContent = 'Дожидаемся расшифровки частей...';
      }

      await Promise.all(chunkPromises);

      const hadErrors = chunkErrors.length > 0;

      const combinedTranscript = chunkTexts.filter(Boolean).join(' ').trim();
      if (!combinedTranscript && !conversationId) {
        throw new Error('Не удалось распознать речь. Попробуйте ещё раз.');
      }

      if (processingStep) {
        processingStep.textContent = 'AI-анализ объединённого текста...';
      }

      const allEmotions = chunkEmotions.flat().filter(Boolean);
      const analysisResult = await analyzeCombinedTranscript(combinedTranscript, allEmotions);

      // Очищаем интервал анимации
      if (window.processingInterval) {
        clearInterval(window.processingInterval);
      }

      showResult(analysisResult);

      if (hadErrors) {
        alert(`Анализ завершён, но были ошибки при части чанков: ${chunkErrors.join(' | ')}`);
      }

    } catch (error) {
      console.error('Error processing audio chunks:', error);
      
      // Очищаем интервал анимации
      if (window.processingInterval) {
        clearInterval(window.processingInterval);
      }
      
      alert(`Ошибка: ${error.message}`);
      resetUI();
    }
  }

  async function transcribeChunk(blob, index, attempt = 0) {
    try {
      const formData = new FormData();
      formData.append('audio', blob, `recording_part_${index + 1}.webm`);
      formData.append('chunkIndex', index);
      if (conversationId) {
        formData.append('conversationId', conversationId);
      }

      const response = await fetch('/api/transcribe-chunk', {
        method: 'POST',
        body: formData
      });

      if (!response.ok) {
        let message = 'Не удалось распознать аудио';
        try {
          const errorData = await response.json();
          message = errorData.error || message;
        } catch {
          try {
            const text = await response.text();
            if (text) message = text;
          } catch {}
        }
        throw new Error(`Часть ${index + 1}: ${message}`);
      }

      return response.json();
    } catch (error) {
      if (attempt < CHUNK_MAX_RETRIES) {
        await new Promise(resolve => setTimeout(resolve, CHUNK_RETRY_DELAY_MS));
        return transcribeChunk(blob, index, attempt + 1);
      }
      throw new Error(`Часть ${index + 1}: ${error.message || 'Не удалось распознать аудио'}`);
    }
  }

  async function analyzeCombinedTranscript(transcript, emotions = []) {
    const user = JSON.parse(localStorage.getItem('user'));
    const userId = user ? user.id : 1;

    const payload = {
      conversationId,
      transcript,
      emotions,
      userId,
      durationSeconds: Math.floor((Date.now() - startTime) / 1000)
    };

    const response = await fetch('/api/conversations/finalize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(errorData.error || 'Не удалось выполнить анализ текста');
    }

    return response.json();
  }

  async function startServerConversation() {
    const user = JSON.parse(localStorage.getItem('user'));
    const userId = user ? user.id : 1;
    const res = await fetch('/api/conversations/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId })
    });
    if (!res.ok) {
      throw new Error('Не удалось создать разговор на сервере');
    }
    const json = await res.json();
    return json.conversationId;
  }

  function queueChunkTranscription(blob, index) {
    const sizeMb = blob.size / 1024 / 1024;
    console.debug(`Chunk ${index + 1}: size ${sizeMb.toFixed(2)} MB`);
    if (sizeMb > 1.8) {
      console.warn(`Chunk ${index + 1} близок к лимиту 2 МБ, рассмотрите меньшую длительность`);
    }

    if (processingStep) {
      processingStep.textContent = `Расшифровка части ${index + 1}...`;
    }

    const promise = transcribeChunk(blob, index)
      .then(result => {
        chunkTexts[index] = result?.fullText || '';
        chunkEmotions[index] = Array.isArray(result?.emotions) ? result.emotions : [];
      })
      .catch(error => {
        console.error('Chunk transcription error:', error);
        const details = error?.message || 'Не удалось распознать аудио';
        chunkErrors.push(`Часть ${index + 1}: ${details}`);
        return null;
      });

    chunkPromises.push(promise);
  }

  function createMediaRecorder(stream) {
    try {
      return new MediaRecorder(stream, MEDIA_RECORDER_OPTS);
    } catch (e) {
      console.warn('Fallback MediaRecorder without custom opts:', e.message);
      return new MediaRecorder(stream);
    }
  }

  function resetUI() {
    isRecording = false;
    processingStarted = false;
    chunkPromises = [];
    chunkTexts = [];
    chunkEmotions = [];
    chunkErrors = [];
    chunkIndex = 0;
    currentChunkParts = [];
    conversationId = null;
    clearInterval(timerInterval);
    stopMediaStream();

    processingView.hidden = true;
    recorderView.hidden = false;
    btnRecord.hidden = false;
    btnStop.hidden = true;
    timerDisplay.textContent = '00:00';
  }

  function showResult(data) {
    processingView.hidden = true;
    resultView.hidden = false;

    // Рассчитываем цвет SQS
    const sqsColor = data.sqs >= 75 ? '#10b981' : data.sqs >= 55 ? '#f59e0b' : '#ef4444';
    
    // Populate Result Data
    const sqsElement = document.getElementById('result-sqs');
    sqsElement.innerHTML = `${data.sqs} <span class="out-of">/ 100</span>`;
    sqsElement.style.color = sqsColor;
    
    document.getElementById('result-summary').textContent = data.summary || 'Анализ защиты завершён';
    document.getElementById('result-strength').textContent = data.strength || 'Сильные стороны не определены';
    document.getElementById('result-growth').textContent = data.growth || 'Зоны роста не определены';
    
    // Показываем слова-паразиты
    const parasiteEl = document.getElementById('result-parasite-words');
    if (parasiteEl) {
      const count = data.parasite_words || 0;
      parasiteEl.textContent = count;
      if (count === 0) {
        parasiteEl.className = 'badge bg-success';
      } else if (count < 5) {
        parasiteEl.className = 'badge bg-warning text-dark';
      } else {
        parasiteEl.className = 'badge bg-danger';
      }
    }
    
    // Показываем время обработки если есть
    const processingTimeEl = document.getElementById('processing-time');
    if (processingTimeEl && data.processingTime) {
      processingTimeEl.textContent = `Время обработки: ${data.processingTime}s`;
      processingTimeEl.hidden = false;
    }
    
    // Показываем рекомендации если есть отдельный блок
    const recommendationsEl = document.getElementById('result-recommendations');
    if (recommendationsEl && data.recommendations) {
      recommendationsEl.textContent = data.recommendations;
    }
    
    // Показываем транскрипт если есть блок
    const transcriptEl = document.getElementById('result-transcript');
    if (transcriptEl && data.transcript) {
      transcriptEl.textContent = data.transcript;
    }
    
    // Setup Details Button
    const btnDetails = document.getElementById('btn-details');
    btnDetails.onclick = () => {
      window.location.href = '../sotrudnik/index.html';
    };
    
    // Показываем транскрипт по кнопке если есть
    const btnTranscript = document.getElementById('btn-transcript');
    if (btnTranscript && data.transcript) {
      btnTranscript.onclick = () => {
        const transcriptBlock = document.getElementById('transcript-block');
        if (transcriptBlock) {
          transcriptBlock.hidden = !transcriptBlock.hidden;
        } else {
          alert(`Транскрипт:\n\n${data.transcript}`);
        }
      };
    }
    
    console.log('Analysis result:', data);
  }
});

