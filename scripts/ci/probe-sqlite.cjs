// A restored dependency tree may contain a binary for another Node ABI.
// Opening the database loads the native binding. Requiring the package alone does not.
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const db = new Database(':memory:');
try {
  assert.equal(db.prepare('select 1').pluck().get(), 1);
} finally {
  db.close();
}
