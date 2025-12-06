const sqlite3 = require('sqlite3').verbose();
const db = new sqlite3.Database('./database.sqlite');

db.serialize(() => {
  db.run("ALTER TABLE conversations ADD COLUMN key_moments_json TEXT", (err) => {
    if (err) console.log("Column key_moments_json might already exist or error:", err.message);
    else console.log("Added key_moments_json column");
  });

  db.run("ALTER TABLE conversations ADD COLUMN skills_json TEXT", (err) => {
    if (err) console.log("Column skills_json might already exist or error:", err.message);
    else console.log("Added skills_json column");
  });
});

db.close();

