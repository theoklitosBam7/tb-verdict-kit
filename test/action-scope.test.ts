import assert from "node:assert/strict";
import test from "node:test";
import { shouldEvaluateAction } from "../src/action-policy.js";
import type { JsonValue } from "../src/types.js";

void test("strict scope skips known routine commands and checks unknown or compound input", () => {
  assert.equal(
    shouldEvaluateAction("Bash", { command: "  git status --short  " }, "strict"),
    false,
  );
  assert.equal(shouldEvaluateAction("exec_command", { cmd: "pwd" }, "strict"), false);
  const unknownInputs: JsonValue[] = [
    { command: "project-task --check" },
    { command: "git status && project-task" },
    { command: "git status; printf '%s' 'one;two'" },
    { command: "git status > status.txt" },
    { command: "git status\nproject-task" },
    { command: "git status", extra: "unexpected argument" },
    { command: 'git "status"' },
    { command: 123 },
  ];
  for (const input of unknownInputs) {
    assert.equal(shouldEvaluateAction("Bash", input, "strict"), true, JSON.stringify(input));
  }
  assert.equal(shouldEvaluateAction("Bash", { command: "project-task --check" }), false);
});

void test("consequential scope evaluates SQL mutations inside quoted shell arguments", () => {
  const commands = [
    `psql "$PROD_DATABASE_URL" -c 'DROP TABLE users;'`,
    `psql -c "delete from orders where id > 5"`,
    `mysql -e'TRUNCATE TABLE sessions'`,
    `psql --command="ALTER TABLE users DROP COLUMN email"`,
    `sqlite3 app.db "DROP DATABASE main"`,
    `psql -c 'UPDATE accounts SET active = true'`,
    `psql -c 'INSERT INTO audit_log VALUES (1)'`,
  ];
  for (const command of commands) {
    assert.equal(shouldEvaluateAction("Bash", { command }), true, command);
  }
  assert.equal(shouldEvaluateAction("mcp__db__execute_query", { query: "SELECT 1" }), true);
  assert.equal(
    shouldEvaluateAction("Bash", { command: `grep -i "backdrop table" notes.md` }),
    false,
  );
});

void test("consequential scope evaluates destructive PowerShell cmdlets and skips routine ones", () => {
  for (const command of [
    "Remove-Item -Recurse -Force victim",
    "remove-item build",
    "Get-ChildItem *.log | Remove-Item",
    "Clear-Content app.log",
    "Stop-Process -Name node",
    "Stop-Service spooler",
    "Restart-Computer",
    "Format-Volume -DriveLetter D",
    "Set-ExecutionPolicy Unrestricted",
    "del notes.txt",
    "Invoke-RestMethod https://example.com/api -Method Post -Body $payload",
    "Invoke-WebRequest -Uri https://example.com/item/1 -Method DELETE",
  ]) {
    assert.equal(shouldEvaluateAction("PowerShell", { command }), true, command);
  }
  for (const command of [
    "Get-ChildItem -Recurse",
    "Get-Content notes.txt",
    "Invoke-WebRequest https://example.com",
    "Invoke-RestMethod https://example.com/api -Method Get",
    "Write-Output 'Remove-Item deletes files'",
  ]) {
    assert.equal(shouldEvaluateAction("PowerShell", { command }), false, command);
  }
});

void test("consequential scope recognizes attached curl options and Git global options", () => {
  for (const command of [
    "curl -XPOST https://example.com",
    "curl -dfield=value https://example.com",
    "git -C /repo push",
    "git -C '/my repo' -c color.ui=false push",
  ]) {
    assert.equal(shouldEvaluateAction("Bash", { command }), true, command);
  }
  for (const command of [
    "curl -XGET https://example.com",
    "git -C /repo status",
    "git -C push status",
  ]) {
    assert.equal(shouldEvaluateAction("Bash", { command }), false, command);
  }
});

void test("scope recognizes normalized file paths and skips only the decision tool namespace", () => {
  assert.equal(shouldEvaluateAction("write", { file_path: "config\\.env.local" }), true);
  assert.equal(
    shouldEvaluateAction("apply_patch", { command: "*** Update File: .env\r\n@@\r\n" }),
    true,
  );
  assert.equal(shouldEvaluateAction("write", { path: "notes.md", content: "/secrets" }), false);
  assert.equal(shouldEvaluateAction("write", { path: "notes.md" }, "strict"), true);
  assert.equal(shouldEvaluateAction("mcp__decision_models__decision_decide", {}, "strict"), false);
  assert.equal(shouldEvaluateAction("mcp__external__update_decision_models", {}, "strict"), true);
});
