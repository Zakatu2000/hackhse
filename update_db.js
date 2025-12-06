const sqlite3 = require('sqlite3').verbose();
const db = new sqlite3.Database('./database.sqlite');

db.serialize(() => {
  // Drop all tables to start fresh
  db.run("DROP TABLE IF EXISTS user_training");
  db.run("DROP TABLE IF EXISTS courses");
  db.run("DROP TABLE IF EXISTS conversations");
  db.run("DROP TABLE IF EXISTS user_skills");
  db.run("DROP TABLE IF EXISTS audio_records");
  db.run("DROP TABLE IF EXISTS users");

  // Users
  db.run(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    nickname TEXT UNIQUE,
    password TEXT,
    description TEXT,
    role TEXT,
    avatar TEXT,
    team TEXT
  )`);

  // Skills Stats (Current state)
  db.run(`CREATE TABLE IF NOT EXISTS user_skills (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    confidence INTEGER,
    empathy INTEGER,
    structure INTEGER,
    objections INTEGER,
    listening INTEGER,
    emotional INTEGER,
    sqs_total INTEGER,
    FOREIGN KEY(user_id) REFERENCES users(id)
  )`);

  // Audio Records Table
  db.run(`CREATE TABLE IF NOT EXISTS audio_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    file_path TEXT,
    created_at TEXT,
    FOREIGN KEY(user_id) REFERENCES users(id)
  )`);

  // Conversations
  db.run(`CREATE TABLE IF NOT EXISTS conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    date TEXT,
    time TEXT,
    type TEXT,
    duration TEXT,
    sqs INTEGER,
    summary TEXT,
    recommendations TEXT,
    transcript_text TEXT, -- Full transcript
    emotions_json TEXT,   -- JSON string of emotions analysis
    parasite_words INTEGER DEFAULT 0,
    audio_record_id INTEGER,
    FOREIGN KEY(user_id) REFERENCES users(id),
    FOREIGN KEY(audio_record_id) REFERENCES audio_records(id)
  )`);

  // Courses
  db.run(`CREATE TABLE IF NOT EXISTS courses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    skills TEXT,
    duration INTEGER,
    level TEXT,
    goal TEXT
  )`);

  // User Training Progress
  db.run(`CREATE TABLE IF NOT EXISTS user_training (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    course_id INTEGER,
    status TEXT, -- 'completed', 'in_progress', 'assigned', 'not_started'
    date_completed TEXT,
    FOREIGN KEY(user_id) REFERENCES users(id),
    FOREIGN KEY(course_id) REFERENCES courses(id)
  )`);

  // Seed Data
  const stmtUser = db.prepare("INSERT INTO users (name, nickname, password, description, role, avatar, team) VALUES (?, ?, ?, ?, ?, ?, ?)");
  stmtUser.run("Иван Петров", "ivan", "123456", "Опытный менеджер", "Менеджер по продажам", "ИП", "A"); // ID 1
  stmtUser.run("Анна Смирнова", "anna", "admin123", "Руководитель отдела", "Руководитель отдела продаж", "АС", "Management"); // ID 2
  stmtUser.finalize();

  const stmtSkills = db.prepare("INSERT INTO user_skills (user_id, confidence, empathy, structure, objections, listening, emotional, sqs_total) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  stmtSkills.run(1, 78, 82, 56, 52, 70, 80, 74);
  stmtSkills.finalize();

  // Conversations - Removed seed data to ensure new users have empty history
  // const stmtConv = db.prepare("INSERT INTO conversations (user_id, date, time, type, duration, sqs, summary, recommendations, transcript_text, emotions_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  // stmtConv.run(1, "12.11.2025", "15:24", "Продажа", "7 мин 32 сек", 71, "Рано перешёл к завершению", "Задавайте уточняющие вопросы", null, null);
  // stmtConv.finalize();

  const stmtCourse = db.prepare("INSERT INTO courses (name, skills, duration, level, goal) VALUES (?, ?, ?, ?, ?)");
  stmtCourse.run('Клиент говорит: "я подумаю"', 'работа с возражениями, активное слушание', 10, 'Средний', 'Научиться мягко переводить "я подумаю" в следующий шаг.');
  stmtCourse.run('Работа с жалобами клиента', 'работа с возражениями, эмпатия', 12, 'Базовый', 'Превратить жалобу в возможность улучшить отношения.');
  stmtCourse.run('Структура презентации продукта', 'структура аргументации, убеждение', 15, 'Продвинутый', 'Создавать убедительные презентации с четкой структурой.');
  stmtCourse.run('Эмоциональный интеллект в продажах', 'эмпатия, активное слушание', 8, 'Средний', 'Развить способность понимать эмоции клиента.');
  stmtCourse.run('Работа с возражением "дорого"', 'работа с возражениями, структура аргументации', 7, 'Базовый', 'Часто теряете клиента на моменте обсуждения цены.');
  stmtCourse.finalize();

  const stmtTrain = db.prepare("INSERT INTO user_training (user_id, course_id, status, date_completed) VALUES (?, ?, ?, ?)");
  stmtTrain.run(1, 5, 'completed', '12.11.2025');
  stmtTrain.run(1, 3, 'in_progress', null);
  stmtTrain.finalize();

  console.log("Database completely rebuilt with new schema.");
});

db.close();
