/**
 * When someone leaves, does switching their account off actually lock them out?
 *
 * Written for a real departure: the head of sales left, and he was a manager
 * who could read every prospect conversation in the business. "Remove access,
 * keep the data" has to mean both halves, so this checks both.
 *
 * There are four ways back into this app, and a check on the login form only
 * closes one of them:
 *
 *   1. LOGIN      — the password still exists and still hashes correctly.
 *   2. THE COOKIE — signed, 30-day, with nothing server-side that can revoke
 *                   it. The most dangerous one: without a check on every
 *                   request, switching an account off would do nothing at all
 *                   to whoever already had a session open.
 *   3. PASSWORD RESET — their own inbox is all they would need, and they still
 *                   control it the day after they leave.
 *   4. BEING THE LAST MANAGER — switching off the only administrator would
 *                   lock everyone out, so it must be refused.
 *
 * And the other half: their calls, scores and coaching history must survive,
 * still carry their name, and still be readable by a manager.
 *
 *   npx tsx scripts/verify-disabled-account.ts
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "disabled-"));
const dataDir = path.join(root, "reviews");
fs.mkdirSync(dataDir, { recursive: true });
const usersFile = path.join(root, "users.json");

const OWNER_PW = "ownerpw12345";
const LEAVER_PW = "leaverpw12345";
const REP_PW = "reppw123456";

function user(id: string, name: string, email: string, role: string, pw: string) {
  const salt = crypto.randomBytes(16).toString("hex");
  return {
    id, name, email, role, salt,
    hash: crypto.scryptSync(pw, salt, 64).toString("hex"),
    createdAt: new Date(0).toISOString(),
  };
}
const OWNER = "u-owner", LEAVER = "u-leaver", REP = "u-rep";
fs.writeFileSync(usersFile, JSON.stringify([
  user(OWNER, "Owner", "owner@test.local", "manager", OWNER_PW),
  user(LEAVER, "Leaver", "leaver@test.local", "manager", LEAVER_PW),
  user(REP, "Rep", "rep@test.local", "rep", REP_PW),
]));

/** A call the departing manager ran himself — the data that must survive. */
fs.writeFileSync(path.join(dataDir, "r-leaver.json"), JSON.stringify({
  id: "r-leaver", filename: "c.mp3", createdAt: "2026-08-01T00:00:00.000Z", callDate: "2026-08-01",
  status: "completed", rep: "Leaver", repId: LEAVER, client: "Maria",
  repAudioFile: "r-leaver-rep.mp3", clientAudioFile: "r-leaver-client.mp3",
  coach: { released: true, reviewed: true, notes: "keep me", updatedAt: "2026-08-05T00:00:00.000Z" },
  result: {
    frameworkId: "accelerator-program",
    metrics: {
      durationMs: 3600000, salespersonTalkRatio: 0.5,
      paceWpm: { salesperson: 150, prospect: 120 },
      pauses: [], pauseCount: 40, longestMonologues: [], interruptions: [],
      questionCounts: { salesperson: 60, prospect: 20 },
      fillerWordCounts: { salesperson: 20, prospect: 5 },
    },
    review: {
      overallScore: 7, summary: "s",
      scorecard: [{ criterionId: "c1", criterionName: "Rapport", score: 4, rationale: "r" }],
      objections: [], whatWentRight: [], whatWentWrong: [], coaching: [], deliveryAssessment: "d",
    },
    transcript: { utterances: [], durationMs: 3600000, text: "hello" },
  },
}));

const PORT = 8798;
process.env.PORT = String(PORT);
process.env.DATA_DIR = dataDir;
process.env.AUDIO_DIR = path.join(root, "audio");
process.env.USERS_FILE = usersFile;
process.env.TOKENS_FILE = path.join(root, "tokens.json");
process.env.SESSION_SECRET = "fixed-secret-so-cookies-are-stable";
process.env.ANTHROPIC_API_KEY ??= "test";
process.env.ASSEMBLYAI_API_KEY ??= "test";

const { server } = await import("../server/index.ts");
const base = `http://127.0.0.1:${PORT}`;
for (let i = 0; i < 60; i++) {
  try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* booting */ }
  await new Promise((r) => setTimeout(r, 250));
}

const failures: string[] = [];
const check = (n: string, ok: boolean, d = "") => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : ` ${d}`}`);
  if (!ok) failures.push(n);
};

const login = async (email: string, password: string) => {
  const res = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  return {
    status: res.status,
    cookie: res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "),
  };
};
const setDisabled = (id: string, disabled: boolean, cookie: string) =>
  fetch(`${base}/api/users/${id}/disabled`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ disabled }),
  });
const onDisk = () => JSON.parse(fs.readFileSync(usersFile, "utf8")) as Array<Record<string, unknown>>;
const record = (id: string) => onDisk().find((u) => u.id === id)!;

try {
  const owner = (await login("owner@test.local", OWNER_PW)).cookie;

  // Taken BEFORE the account is switched off — this is the cookie a real
  // leaver would still be holding in their browser.
  const leaver = await login("leaver@test.local", LEAVER_PW);
  check("the leaver can sign in while still on the team", leaver.status === 200);
  const stale = leaver.cookie;
  check("and their session reads calls", (await fetch(`${base}/api/reviews`, { headers: { cookie: stale } })).status === 200);

  console.log("\nSWITCHING THE ACCOUNT OFF:");
  const off = await setDisabled(LEAVER, true, owner);
  check("a manager can switch it off", off.status === 200, String(off.status));
  check("it is recorded as off, with a date", typeof record(LEAVER).disabledAt === "string");

  console.log("\nTHE FOUR WAYS BACK IN:");
  check(
    "1. login is refused",
    (await login("leaver@test.local", LEAVER_PW)).status === 401,
  );
  check(
    "2. the session cookie they already held is dead",
    (await fetch(`${base}/api/reviews`, { headers: { cookie: stale } })).status === 401,
  );
  check(
    "   — and it cannot read one call either",
    (await fetch(`${base}/api/reviews/r-leaver`, { headers: { cookie: stale } })).status === 401,
  );
  check(
    "   — nor act as a manager",
    (await fetch(`${base}/api/users`, { headers: { cookie: stale } })).status === 401,
  );
  const forgot = await fetch(`${base}/api/password/forgot`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "leaver@test.local" }),
  });
  check("3. forgot-password still answers the same as always", forgot.status === 200);
  check("   — but issues no reset token", record(LEAVER).resetHash === undefined);

  console.log("\nTHE DATA STAYS:");
  const list = await (await fetch(`${base}/api/reviews`, { headers: { cookie: owner } })).json();
  const theirCall = list.find((r: { id: string }) => r.id === "r-leaver");
  check("their call is still listed for a manager", Boolean(theirCall));
  check("it still carries their name", theirCall?.rep === "Leaver");
  check("the score survives", theirCall?.overallScore === 7);
  const detail = await (await fetch(`${base}/api/reviews/r-leaver`, { headers: { cookie: owner } })).json();
  check("the transcript survives", detail?.result?.transcript?.text === "hello");
  check("the coaching notes survive", detail?.coach?.notes === "keep me");
  check("the account record itself is kept, not deleted", Boolean(record(LEAVER)));
  check("their password is untouched", typeof record(LEAVER).hash === "string");

  console.log("\nTHE APP MUST NOT BE LOCKED OUT:");
  const lastOne = await setDisabled(OWNER, true, owner);
  check("the last active manager cannot be switched off", lastOne.status === 400, String(lastOne.status));
  check("that owner is still active", record(OWNER).disabledAt === undefined);
  check(
    "a rep cannot switch anyone off",
    (await setDisabled(REP, true, (await login("rep@test.local", REP_PW)).cookie)).status === 403,
  );

  console.log("\nIT IS REVERSIBLE:");
  const back = await setDisabled(LEAVER, false, owner);
  check("a manager can switch it back on", back.status === 200, String(back.status));
  const again = await login("leaver@test.local", LEAVER_PW);
  check("the original password still works", again.status === 200, String(again.status));
  check("and the account can read again", (await fetch(`${base}/api/reviews`, { headers: { cookie: again.cookie } })).status === 200);

} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(failures.length ? `\n${failures.length} FAILURE(S)` : "\nAll checks passed.");
process.exitCode = failures.length ? 1 : 0;
server.close();
