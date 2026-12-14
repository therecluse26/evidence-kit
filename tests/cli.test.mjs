// End-to-end tests of the CLI against a scratch git repository and a fake gh.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(KIT, "bin", "evidence.mjs");
let repo;
let binDir;
let stateFile;

function sh(cmd, cwd = repo) {
  return execFileSync("bash", ["-c", cmd], { cwd, encoding: "utf8" });
}

function ek(args, env = {}, cwd = repo) {
  // Without this, `node --test` run by evidence-kit would report to this test
  // runner instead of exiting with its own status.
  const { NODE_TEST_CONTEXT, ...base } = process.env;
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...base, PATH: `${binDir}:${process.env.PATH}`, GH_SHIM_STATE: stateFile, GH_TOKEN: "ghp_fake", ...env },
  });
  return { code: res.status, out: res.stdout, err: res.stderr };
}

function state() {
  return JSON.parse(fs.readFileSync(stateFile, "utf8"));
}

before(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "ek-repo-"));
  binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ek-bin-"));
  stateFile = path.join(binDir, "state.json");
  fs.writeFileSync(path.join(binDir, "gh"), `#!/usr/bin/env bash\nexec node ${JSON.stringify(path.join(KIT, "tests", "fixtures", "gh-shim.mjs"))} "$@"\n`);
  fs.chmodSync(path.join(binDir, "gh"), 0o755);
  sh(`git init -q -b main && git config user.email t@t && git config user.name t
      mkdir -p src tests
      printf 'export const add = (a, b) => a - b;\\n' > src/add.mjs
      printf '{"base":"main","test":"node --test {files}"}' > .evidence.json
      git add -A && git commit -qm init
      git checkout -qb fix
      printf 'export const add = (a, b) => a + b;\\n' > src/add.mjs
      printf 'import {test} from "node:test"; import assert from "node:assert"; import {add} from "../src/add.mjs";\\ntest("adds", () => assert.equal(add(2, 3), 5));\\n' > tests/add.test.mjs
      git add -A && git commit -qm "fix: add adds"`);
  const head = sh("git rev-parse HEAD").trim();
  fs.writeFileSync(stateFile, JSON.stringify({ calls: [], uploads: 0, nextId: 100, comments: [], statuses: [], pr: { number: 1, head, labels: [], body: "PR description" } }));
});

after(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(binDir, { recursive: true, force: true });
});

test("classify, regress, run, and render", () => {
  const c = ek(["classify", "--json"]);
  assert.equal(c.code, 0, c.err);
  assert.ok(JSON.parse(c.out).suggestions.some((s) => s.kind === "regression"));

  const r = ek(["regress", "--claim", "add() adds", "--tests", "tests/add.test.mjs", "--files", "src/add.mjs"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^PROVEN/);

  const t = ek(["run", "--kind", "cli", "--claim", "prints 5", "--expect-output", "^5$", "--", "node", "-e", "import('./src/add.mjs').then(m => console.log(m.add(2, 3)))"]);
  assert.equal(t.code, 0, t.err);
  assert.match(t.out, /^PROVEN/);

  assert.equal(sh("git worktree list | wc -l").trim(), "1", "worktrees are cleaned up");
});

test("post uploads media, rewrites references and replaces the old comment", () => {
  const png = path.join(repo, "shot.png");
  fs.writeFileSync(png, Buffer.from("89504e470d0a1a0a", "hex"));
  const m = ek(["media", "--kind", "screenshots", "--file", png, "--claim", "Looks right", "--status", "PROVEN", "--reason", "seen"]);
  assert.equal(m.code, 0, m.err);

  const p1 = ek(["post"]);
  assert.equal(p1.code, 0, p1.err);
  let s = state();
  assert.equal(s.comments.length, 1);
  assert.match(s.comments[0].body, /!\[Looks right\]\(https:\/\/github\.com\/user-attachments\/assets\//);
  assert.doesNotMatch(s.comments[0].body, /\]\(\.\//);

  // Second post: gh appends instead of rewriting; the comment is healed and the old one deleted.
  const p2 = ek(["post"], { GH_SHIM_MODE: "append" });
  assert.equal(p2.code, 0, p2.err);
  s = state();
  assert.equal(s.comments.length, 1, "old evidence comment was deleted");
  assert.equal(s.comments[0].id, 102);
  assert.doesNotMatch(s.comments[0].body, /\]\(\.\//);
  assert.match(s.comments[0].body, /^<!-- evidence-kit:v1 head=[0-9a-f]{40} statuses=PROVEN,PROVEN,PROVEN -->/);
});

test("post without attach support still posts text and notes the media", () => {
  const p = ek(["post"], { GH_TOKEN: "ghs_installation_token" });
  assert.equal(p.code, 0, p.err);
  assert.match(p.err, /installation token/);
  const s = state();
  assert.match(s.comments.at(-1).body, /not attached/);
});

test("post to the PR body keeps the rest of the description", () => {
  const p = ek(["post", "--target", "body"]);
  assert.equal(p.code, 0, p.err);
  const s = state();
  assert.match(s.pr.body, /^PR description\n\n<!-- evidence-kit:start -->/);
  const again = ek(["post", "--target", "body"]);
  assert.equal(again.code, 0, again.err);
  assert.equal(state().pr.body.split("evidence-kit:start").length - 1, 1, "section replaced, not duplicated");
});

test("check passes for current evidence and sets a commit status", () => {
  const ok = ek(["check", "--pr", "1", "--repo", "o/r", "--set-status"]);
  assert.equal(ok.code, 0, ok.out + ok.err);
  assert.match(ok.out, /^PASS/);
  assert.equal(state().statuses.at(-1).state, "success");
  assert.equal(state().statuses.at(-1).context, "evidence");
});

test("check fails when the PR head moved on", () => {
  const s = state();
  s.pr.head = "f".repeat(40);
  s.pr.body = "no marker";
  fs.writeFileSync(stateFile, JSON.stringify(s));
  const bad = ek(["check", "--pr", "1", "--repo", "o/r"]);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /^FAIL: The evidence is for an older commit/);
});

test("check --set-status exits 0 on stale evidence and records a failure status", () => {
  // Continues from the previous test: the PR head no longer matches the evidence.
  const before = state().statuses.length;
  const res = ek(["check", "--pr", "1", "--repo", "o/r", "--set-status"]);
  assert.equal(res.code, 0, res.out + res.err);
  assert.match(res.out, /^FAIL: The evidence is for an older commit/);
  const s = state();
  assert.equal(s.statuses.length, before + 1);
  assert.equal(s.statuses.at(-1).state, "failure");
  assert.equal(s.statuses.at(-1).context, "evidence");
});

test("check --set-status exits 1 when the status cannot be written", () => {
  const res = ek(["check", "--pr", "1", "--repo", "o/r", "--set-status"], { GH_SHIM_STATUS_FAIL: "1" });
  assert.equal(res.code, 1);
  assert.match(res.err, /could not set commit status/);
});

test("writing warnings never block, and several --reason flags become numbered steps", () => {
  const wordy = "Running the command prints the sum of two and three, which is five, and it also exits cleanly; nothing else is printed at all.";
  const r = ek(["run", "--kind", "cli", "--id", "wordy", "--claim", wordy, "--", "node", "-e", "console.log(5)"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /writing \[wordy\] claim: The claim joins facts with a semicolon/);
  assert.match(r.err, /references\/writing\.md/);

  const s = ek(["set", "wordy", "--claim", "The command prints 5.", "--reason", "The command prints 5.", "--reason", "It prints nothing else."]);
  assert.equal(s.code, 0, s.err);
  assert.doesNotMatch(s.err, /writing \[/);
  const md = ek(["render"]).out;
  assert.match(md, /### \d+\. The command prints 5\n\n\*\*What it shows\*\*\n\n1\. The command prints 5\.\n2\. It prints nothing else\./);
});

test("none clears other entries", () => {
  const n = ek(["none", "--reason", "Docs only"]);
  assert.equal(n.code, 0, n.err);
  const st = JSON.parse(ek(["status", "--json"]).out);
  assert.equal(st.entries.length, 1);
  assert.equal(st.entries[0].kind, "none");
});

test("hooks block gh pr create until evidence exists", () => {
  ek(["clean"]);
  const input = JSON.stringify({ tool_name: "Bash", tool_input: { command: "gh pr create --fill" }, cwd: repo });
  const res = spawnSync(process.execPath, [path.join(KIT, "hooks", "pre-tool.mjs")], { input, encoding: "utf8" });
  assert.match(res.stdout, /"permissionDecision":"deny"/);
  ek(["none", "--reason", "Docs only"]);
  const ok = spawnSync(process.execPath, [path.join(KIT, "hooks", "pre-tool.mjs")], { input, encoding: "utf8" });
  assert.equal(ok.stdout, "");
});

test("init merges .claude/settings.json, adds the AGENTS.md rule, and copies workflows", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ek-init-"));
  try {
    sh(`git init -q -b main
        mkdir -p .claude
        printf '{"permissions":{"allow":["Bash(npm test)"]},"enabledPlugins":{"other@x":true}}' > .claude/settings.json
        printf '# Agents\\n\\nUse pnpm.\\n' > AGENTS.md`, dir);
    const r = ek(["init", "--ci", "--with-agent"], {}, dir);
    assert.equal(r.code, 0, r.err);

    const settings = JSON.parse(fs.readFileSync(path.join(dir, ".claude", "settings.json"), "utf8"));
    assert.deepEqual(settings.permissions, { allow: ["Bash(npm test)"] }, "existing keys kept");
    assert.equal(settings.enabledPlugins["other@x"], true);
    assert.equal(settings.enabledPlugins["evidence-kit@evidence-kit"], true);
    assert.deepEqual(settings.extraKnownMarketplaces["evidence-kit"], { source: { source: "github", repo: "therecluse26/evidence-kit" } });

    const agents = fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8");
    assert.match(agents, /^# Agents\n\nUse pnpm\.\n\n<!-- evidence-kit:rule:start -->\n## Pull request evidence/);
    assert.match(agents, /<!-- evidence-kit:rule:end -->\n$/);
    for (const wf of ["evidence-gate.yml", "evidence-agent.yml"]) assert.ok(fs.existsSync(path.join(dir, ".github", "workflows", wf)), wf);
    assert.ok(fs.existsSync(path.join(dir, ".evidence.json")));

    // Idempotent: a second run changes nothing.
    const snapshot = sh("cat .claude/settings.json AGENTS.md .gitignore", dir);
    const again = ek(["init", "--ci", "--with-agent"], {}, dir);
    assert.equal(again.code, 0, again.err);
    assert.equal(sh("cat .claude/settings.json AGENTS.md .gitignore", dir), snapshot);

    // An explicit opt-out is respected unless --force.
    settings.enabledPlugins["evidence-kit@evidence-kit"] = false;
    fs.writeFileSync(path.join(dir, ".claude", "settings.json"), JSON.stringify(settings));
    const off = ek(["init"], {}, dir);
    assert.match(off.out, /disables evidence-kit@evidence-kit/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".claude", "settings.json"), "utf8")).enabledPlugins["evidence-kit@evidence-kit"], false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("init leaves an unparseable .claude/settings.json alone and creates AGENTS.md", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ek-init-"));
  try {
    sh(`git init -q -b main && mkdir -p .claude && printf '{ not json' > .claude/settings.json`, dir);
    const r = ek(["init"], {}, dir);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /left \.claude\/settings\.json alone/);
    assert.equal(fs.readFileSync(path.join(dir, ".claude", "settings.json"), "utf8"), "{ not json");
    assert.match(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8"), /evidence-kit:rule:start[\s\S]*prove-pr/);
    assert.ok(!fs.existsSync(path.join(dir, ".github")), "no workflows without --ci/--with-agent");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the agent workflow passes Claude Code exactly one credential", () => {
  const yml = fs.readFileSync(path.join(KIT, "templates", "workflows", "evidence-agent.yml"), "utf8");
  const step = yml.slice(yml.indexOf("- name: Record and post evidence"));
  const lines = step.slice(step.indexOf("run: |") + "run: |".length).split("\n").slice(1);
  const script = lines.slice(0, lines.findIndex((l) => l.includes("git config"))).map((l) => l.replace(/^ {10}/, "")).join("\n");
  assert.match(script, /unset EVIDENCE_ANTHROPIC_API_KEY/);
  const run = (secrets) => {
    const env = { PATH: process.env.PATH, ANTHROPIC_AUTH_TOKEN: "stray-auth", ...secrets };
    const r = spawnSync("bash", ["-e", "-c", `${script}\nenv | grep -E '^(ANTHROPIC|CLAUDE_CODE|EVIDENCE_ANTHROPIC)' | sort`], { env, encoding: "utf8" });
    return { code: r.status, out: r.stdout.trim().split("\n").filter((l) => /=/.test(l)), all: r.stdout + r.stderr };
  };
  const oauth = { CLAUDE_CODE_OAUTH_TOKEN: "oauth-1", EVIDENCE_ANTHROPIC_API_KEY: "" };
  const key = { CLAUDE_CODE_OAUTH_TOKEN: "", EVIDENCE_ANTHROPIC_API_KEY: "key-1" };
  assert.deepEqual(run(oauth).out, ["CLAUDE_CODE_OAUTH_TOKEN=oauth-1"]);
  assert.deepEqual(run({ ...oauth, EVIDENCE_ANTHROPIC_API_KEY: "key-1" }).out, ["CLAUDE_CODE_OAUTH_TOKEN=oauth-1"], "the subscription token wins");
  assert.deepEqual(run(key).out, ["ANTHROPIC_API_KEY=key-1", "ANTHROPIC_AUTH_TOKEN=stray-auth"]);
  const none = run({ CLAUDE_CODE_OAUTH_TOKEN: "", EVIDENCE_ANTHROPIC_API_KEY: "" });
  assert.notEqual(none.code, 0);
  assert.match(none.all, /::error::Add the CLAUDE_CODE_OAUTH_TOKEN or the ANTHROPIC_API_KEY secret/);
});
