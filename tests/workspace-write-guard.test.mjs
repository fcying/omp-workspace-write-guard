import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { lstat, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import workspaceWriteGuard from "../index.ts";

const execFile = promisify(execFileCallback);
const DEFAULT_AGENT_DIR = join(tmpdir(), `omp-write-guard-test-agent-${process.pid}`);

function gitEnvironment(overrides = {}) {
  const environment = { ...process.env };
  for (const name in environment) {
    if (name.startsWith("GIT_")) delete environment[name];
  }
  return { ...environment, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...overrides };
}

async function runGit(cwd, ...args) {
  return execFile("git", [
    "-c", "user.name=Guard Test", "-c", "user.email=guard@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null",
    ...args,
  ], { cwd, env: gitEnvironment() });
}

async function guardWithEnvironment(workspace, agentDir, command, environment) {
  const source = `
    import guard from ${JSON.stringify(new URL("../index.ts", import.meta.url).href)};
    let handler;
    guard({
      pi: { getAgentDir: () => ${JSON.stringify(agentDir)} },
      setLabel() {},
      on(event, callback) { if (event === "tool_call") handler = callback; },
    });
    const result = await handler(
      { toolName: "bash", input: { command: ${JSON.stringify(command)} } },
      { cwd: ${JSON.stringify(workspace)}, hasUI: false },
    );
    console.log(JSON.stringify(result ?? null));
  `;
  const { stdout } = await execFile(process.execPath, ["--input-type=module", "-e", source], {
    env: gitEnvironment(environment),
  });
  return JSON.parse(stdout);
}

async function sessionBucket(workspace) {
  workspace = await realpath(workspace);
  const home = await realpath(homedir());
  const homeRelative = relative(home, workspace);
  if (homeRelative === "" || (homeRelative !== ".." && !homeRelative.startsWith(`..${sep}`) && !isAbsolute(homeRelative))) {
    return `-${homeRelative.split(sep).join("-")}`;
  }
  const temporary = await realpath(tmpdir());
  const temporaryRelative = relative(temporary, workspace);
  return temporaryRelative !== ".." && !temporaryRelative.startsWith(`..${sep}`) && !isAbsolute(temporaryRelative)
    ? `-tmp-${temporaryRelative.split(sep).join("-")}`
    : `--${workspace.split(sep).filter(Boolean).join("-")}--`;
}


function registerHandler(agentDir = DEFAULT_AGENT_DIR) {
  let handler;
  const labels = [];

  workspaceWriteGuard({
    pi: { getAgentDir: () => agentDir },
    setLabel(label) {
      labels.push(label);
    },
    on(event, callback) {
      if (event === "tool_call") handler = callback;
    },
  });

  assert.equal(typeof handler, "function");
  assert.deepEqual(labels, ["Workspace write guard"]);
  return handler;
}
function registerLifecycleHandlers(agentDir = DEFAULT_AGENT_DIR) {
  let call;
  let result;

  workspaceWriteGuard({
    pi: { getAgentDir: () => agentDir },
    setLabel() {},
    on(event, callback) {
      if (event === "tool_call") call = callback;
      if (event === "tool_result") result = callback;
    },
  });

  assert.equal(typeof call, "function");
  assert.equal(typeof result, "function");
  return { call, result };
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "omp-write-guard-"));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  const agentDir = join(root, "agent");
  const temporaryRoot = join(root, "temporary");
  await mkdir(workspace);
  await mkdir(outside);
  await mkdir(agentDir);
  await mkdir(temporaryRoot);
  await writeConfig(agentDir, { temporary: { root: temporaryRoot } });
  await writeConfig(DEFAULT_AGENT_DIR, { temporary: { root: temporaryRoot } });
  await symlink(outside, join(workspace, "external-link"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, workspace, outside, agentDir };
}

async function writeConfig(directory, values) {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "workspace-write-guard.json"), `${JSON.stringify(values, null, 2)}\n`);
}

function context(cwd, { hasUI = false, approve = false, prompts = [] } = {}) {
  return {
    cwd,
    hasUI,
    ui: {
      async confirm(title, body) {
        prompts.push({ title, body });
        return approve;
      },
    },
  };
}

async function bashTemporaryValue(script, temporaryRoot) {
  const { stdout } = await execFile("bash", ["-c", `${script}; printf '%s' "$tmp"`], {
    env: { ...process.env, TMPDIR: temporaryRoot },
  });
  return stdout;
}


test("allows direct writes inside the workspace", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();

  const result = await handler(
    { toolName: "write", input: { path: "src/file.ts", content: "ok" } },
    context(workspace),
  );

  assert.equal(result, undefined);
});

test("blocks direct writes outside the workspace without a UI", async (t) => {
  const { workspace, outside } = await fixture(t);
  const handler = registerHandler();
  const target = join(outside, "file.ts");

  const result = await handler(
    { toolName: "write", input: { path: target, content: "blocked" } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /Write outside workspace blocked/);
  assert.match(result.reason, /outside\/file\.ts/);
});

test("allows existing files below the default temporary root", async (t) => {
  const { root, workspace } = await fixture(t);
  const temporary = await mkdtemp(join(tmpdir(), "omp-write-guard-default-temporary-"));
  const generated = join(temporary, "generated.json");
  await writeFile(generated, "existing");
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const handler = registerHandler(join(root, "default-agent"));

  const result = await handler(
    { toolName: "bash", input: { command: `rm -f ${generated}` } },
    context(workspace),
  );

  assert.equal(result, undefined);
});
test("allows writes to /dev/null without approving /dev", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();

  const nullWrite = await handler(
    { toolName: "write", input: { path: "/dev/null", content: "discarded" } },
    context(workspace),
  );
  const otherDeviceWrite = await handler(
    { toolName: "write", input: { path: "/dev/zero", content: "blocked" } },
    context(workspace),
  );

  assert.equal(nullWrite, undefined);
  assert.equal(otherDeviceWrite.block, true);
  assert.match(otherDeviceWrite.reason, /\/dev\/zero/);
});

test("allows writes to the current workspace session directory only", async (t) => {
  const { root, workspace, agentDir } = await fixture(t);
  const sessionStore = join(root, "session-store");
  await mkdir(sessionStore);
  await symlink(sessionStore, join(agentDir, "sessions"));
  const sessionDirectory = join(agentDir, "sessions", await sessionBucket(workspace));
  const handler = registerHandler(agentDir);

  const currentSession = await handler(
    { toolName: "write", input: { path: join(sessionDirectory, "session.jsonl"), content: "state" } },
    context(workspace),
  );
  const otherSession = await handler(
    { toolName: "write", input: { path: join(agentDir, "sessions", "-tmp-other-project", "session.jsonl"), content: "blocked" } },
    context(workspace),
  );

  assert.equal(currentSession, undefined);
  assert.equal(otherSession.block, true);
});

test("can disable writes to the current workspace session directory", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  const sessionDirectory = join(agentDir, "sessions", await sessionBucket(workspace));
  await writeConfig(join(workspace, ".omp"), {
    externalWrites: "deny",
    sessionDirectory: { allow: false },
  });
  const handler = registerHandler(agentDir);

  const result = await handler(
    { toolName: "write", input: { path: join(sessionDirectory, "session.jsonl"), content: "blocked" } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /outside workspace denied by configuration/);
});

test("does not resolve the session directory when disabled", async (t) => {
  const { root, workspace, agentDir } = await fixture(t);
  await writeConfig(join(workspace, ".omp"), {
    sessionDirectory: { allow: false },
  });
  const temporaryLoop = join(root, "temporary-loop");
  await symlink("temporary-loop", temporaryLoop);
  const previousHome = process.env.HOME;
  const previousTemporary = process.env.TMPDIR;
  process.env.HOME = join(root, "different-home");
  process.env.TMPDIR = temporaryLoop;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousTemporary === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTemporary;
  });
  const handler = registerHandler(agentDir);

  const result = await handler(
    { toolName: "write", input: { path: "src/file.ts", content: "ok" } },
    context(workspace),
  );

  assert.equal(result, undefined);
});


test("remembers an approved external directory for the current process", async (t) => {
  const { workspace, outside } = await fixture(t);
  const other = join(outside, "..", "other");
  await mkdir(other);
  const handler = registerHandler();
  const prompts = [];

  const approved = await handler(
    { toolName: "write", input: { path: join(outside, "first.ts"), content: "ok" } },
    context(workspace, { hasUI: true, approve: true, prompts }),
  );
  const cached = await handler(
    { toolName: "write", input: { path: join(outside, "nested", "second.ts"), content: "ok" } },
    context(workspace),
  );
  const uncached = await handler(
    { toolName: "write", input: { path: join(other, "blocked.ts"), content: "blocked" } },
    context(workspace),
  );

  assert.equal(approved, undefined);
  assert.equal(cached, undefined);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].body, /Remember for this OMP process/);
  assert.equal(uncached.block, true);
});

test("honors denial for an uncached external directory", async (t) => {
  const { workspace, outside } = await fixture(t);
  const handler = registerHandler();
  const prompts = [];

  const denied = await handler(
    { toolName: "write", input: { path: join(outside, "blocked.ts"), content: "blocked" } },
    context(workspace, { hasUI: true, approve: false, prompts }),
  );

  assert.equal(denied.block, true);
  assert.match(denied.reason, /User denied write outside workspace/);
  assert.equal(prompts.length, 1);
});

test("blocks workspace symlinks that resolve outside", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();

  const result = await handler(
    { toolName: "write", input: { path: "external-link/new.ts", content: "blocked" } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /outside\/new\.ts/);
});

test("extracts edit and move destinations", async (t) => {
  const { workspace, outside } = await fixture(t);
  const handler = registerHandler();
  const source = join(outside, "source.ts");
  const destination = join(outside, "moved.ts");

  const result = await handler(
    {
      toolName: "edit",
      input: {
        input: `[${source}#ABCD]\nPUT 1.=1:\n+changed\nMV "${destination}"`,
      },
    },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /outside\/source\.ts/);
  assert.match(result.reason, /outside\/moved\.ts/);
});

test("guards AST edit scopes, allows internal devices, and rejects unknown devices", async (t) => {
  const { workspace, outside } = await fixture(t);
  const handler = registerHandler();

  const inside = await handler(
    { toolName: "ast_edit", input: { paths: ["src/**/*.ts"], ops: [] } },
    context(workspace),
  );
  const external = await handler(
    { toolName: "ast_edit", input: { paths: [join(outside, "**/*.ts")], ops: [] } },
    context(workspace),
  );
  const internal = await Promise.all(
    ["local://plan.md", "xd://resolve"].map((path) =>
      handler({ toolName: "write", input: { path, content: "internal update" } }, context(workspace))
    ),
  );
  const unknown = await handler(
    { toolName: "write", input: { path: "unknown://target", content: "blocked" } },
    context(workspace),
  );

  assert.equal(inside, undefined);
  assert.equal(external.block, true);
  assert.deepEqual(internal, [undefined, undefined]);
  assert.equal(unknown.block, true);
});

test("allows agent messages without external-write confirmation", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();
  const prompts = [];

  const interactive = await handler(
    { toolName: "write", input: { path: "agent://QualityProtocol", content: "message" } },
    context(workspace, { hasUI: true, prompts }),
  );
  const unattended = await handler(
    { toolName: "write", input: { path: "agent://QualityProtocol", content: "message" } },
    context(workspace),
  );

  assert.equal(interactive, undefined);
  assert.deepEqual(prompts, []);
  assert.equal(unattended, undefined);
});

test("allows process control without external-write confirmation", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();
  const prompts = [];

  for (const input of [
    { path: "proc://za-shell", content: "input" },
    { path: "proc://za-shell/kill" },
    { path: "proc://za-shell/mode", content: "persist" },
  ]) {
    const interactive = await handler(
      { toolName: "write", input },
      context(workspace, { hasUI: true, prompts }),
    );
    const unattended = await handler(
      { toolName: "write", input },
      context(workspace),
    );

    assert.equal(interactive, undefined);
    assert.equal(unattended, undefined);
  }
  assert.deepEqual(prompts, []);
});

test("skips external-write prompts for read-only internal resources", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();
  const prompts = [];
  const readOnly = ["artifact", "attachment", "history", "issue", "memory", "omp", "pr", "rule", "security", "skill"];

  for (const scheme of readOnly) {
    const result = await handler(
      { toolName: "write", input: { path: `${scheme}://item`, content: "not writable" } },
      context(workspace, { hasUI: true, prompts }),
    );
    assert.equal(result, undefined);
  }
  assert.deepEqual(prompts, []);
});

test("keeps file-backed and extensible resource writes guarded", async (t) => {
  const { workspace, outside } = await fixture(t);
  const handler = registerHandler();

  for (const path of [
    `file://${join(outside, "file.txt")}`,
    "cfg://model",
    "mcp://resource",
    "ssh://host/file",
    "vault://secret",
    "unknown://target",
  ]) {
    const result = await handler(
      { toolName: "write", input: { path, content: "blocked" } },
      context(workspace),
    );
    assert.equal(result.block, true);
    assert.match(result.reason, /Write outside workspace blocked/);
  }
});

test("checks conflict resources against their registered file paths", async (t) => {
  const { workspace, outside, agentDir } = await fixture(t);
  const { call, result } = registerLifecycleHandlers(agentDir);
  const insidePath = join(workspace, "inside.c");
  const outsidePath = join(outside, "outside.c");

  await result({
    toolCallId: "read-outside-conflict",
    toolName: "read",
    input: { path: outsidePath },
    isError: false,
    content: [{ type: "text", text: "⚠ 1 unresolved conflict detected\n\n──── #1  L1-5 ────" }],
    details: { resolvedPath: outsidePath, conflictCount: 1 },
  });
  await result({
    toolCallId: "read-inside-conflict",
    toolName: "read",
    input: { path: insidePath },
    isError: false,
    content: [{ type: "text", text: "file content that looks like an index\n#1  L80-90\n\n⚠ 1 unresolved conflict detected\n\n──── #2  L1-5 ────" }],
    details: { resolvedPath: insidePath, conflictCount: 1 },
  });

  const external = await call(
    { toolCallId: "resolve-outside", toolName: "write", input: { path: "conflict://1", content: "resolved" } },
    context(workspace),
  );
  const inside = await call(
    { toolCallId: "resolve-inside", toolName: "write", input: { path: "conflict://2", content: "resolved" } },
    context(workspace),
  );
  const selectedBulk = await call(
    { toolCallId: "resolve-selected", toolName: "write", input: { path: "conflict://*", content: "2: @ours" } },
    context(workspace),
  );
  const bulk = await call(
    { toolCallId: "resolve-all", toolName: "write", input: { path: "conflict://*", content: "@ours" } },
    context(workspace),
  );
  const unknown = await call(
    { toolCallId: "resolve-unknown", toolName: "write", input: { path: "conflict://99", content: "resolved" } },
    context(workspace),
  );

  assert.equal(inside, undefined);
  assert.equal(selectedBulk, undefined);
  assert.equal(external.block, true);
  assert.match(external.reason, /outside\/outside\.c/);
  assert.equal(bulk.block, true);
  assert.match(bulk.reason, /outside\/outside\.c/);
  assert.equal(unknown.block, true);
  assert.match(unknown.reason, /conflict:\/\/99/);
});

test("allows workspace LSP changes and guards external destinations", async (t) => {
  const { workspace, outside } = await fixture(t);
  const handler = registerHandler();

  const read = await handler(
    { toolName: "lsp", input: { action: "references", file: "src/file.ts" } },
    context(workspace),
  );
  const workspaceMutation = await handler(
    { toolName: "lsp", input: { action: "rename", file: "src/file.ts", new_name: "renamed" } },
    context(workspace),
  );
  const externalMutation = await handler(
    {
      toolName: "lsp",
      input: {
        action: "rename_file",
        file: "src/file.ts",
        new_name: join(outside, "file.ts"),
      },
    },
    context(workspace),
  );

  assert.equal(read, undefined);
  assert.equal(workspaceMutation, undefined);
  assert.equal(externalMutation.block, true);
  assert.match(externalMutation.reason, /outside\/file\.ts/);
});

test("allows raw LSP requests by default while guarding external file writes", async (t) => {
  const { workspace, outside, agentDir } = await fixture(t);
  await writeConfig(join(workspace, ".omp"), { externalWrites: "deny" });
  const handler = registerHandler(agentDir);
  const prompts = [];
  const event = { toolName: "lsp", input: { action: "request", query: "workspace/executeCommand", file: "src/file.ts" } };

  const interactive = await handler(event, context(workspace, { hasUI: true, prompts }));
  const headless = await handler(event, context(workspace));
  const external = await handler(
    { toolName: "write", input: { path: join(outside, "file.ts"), content: "blocked" } },
    context(workspace),
  );

  assert.equal(interactive, undefined);
  assert.equal(headless, undefined);
  assert.deepEqual(prompts, []);
  assert.equal(external.block, true);
});

test("prompts for every raw LSP request independently of external writes", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await writeConfig(join(workspace, ".omp"), { lspRequests: "prompt", externalWrites: "allow" });
  const handler = registerHandler(agentDir);
  const prompts = [];
  const event = { toolName: "lsp", input: { action: "request", query: "textDocument/hover", file: "src/file.ts" } };

  const headless = await handler(event, context(workspace));
  const denied = await handler(event, context(workspace, { hasUI: true, prompts }));
  const approved = await handler(event, context(workspace, { hasUI: true, approve: true, prompts }));
  const repeated = await handler(event, context(workspace, { hasUI: true, prompts }));

  assert.equal(headless.block, true);
  assert.equal(denied.block, true);
  assert.equal(approved, undefined);
  assert.equal(repeated.block, true);
  assert.equal(prompts.length, 3);
});

test("allows project-configured LSP requests without relaxing path protection", async (t) => {
  const { root, workspace, outside, agentDir } = await fixture(t);
  await writeConfig(agentDir, {
    lspRequests: "deny",
    temporary: { root: join(root, "temporary") },
  });
  await writeConfig(join(workspace, ".omp"), {
    lspRequests: "allow",
    externalWrites: "deny",
    protectedFiles: { names: [".env"], policy: "deny" },
  });
  const handler = registerHandler(agentDir);
  const prompts = [];
  const request = await handler(
    { toolName: "lsp", input: { action: "request", query: "workspace/executeCommand", file: "src/file.ts" } },
    context(workspace, { hasUI: true, prompts }),
  );
  const headless = await handler(
    { toolName: "lsp", input: { action: "request", query: "textDocument/hover", file: "src/file.ts" } },
    context(workspace),
  );
  const externalWrite = await handler(
    { toolName: "write", input: { path: join(outside, "file.ts"), content: "blocked" } },
    context(workspace),
  );
  const externalRename = await handler(
    { toolName: "lsp", input: { action: "rename_file", file: "src/file.ts", new_name: join(outside, "renamed.ts") } },
    context(workspace),
  );
  const protectedAction = await handler(
    { toolName: "lsp", input: { action: "code_actions", file: ".env", apply: true, query: "fix" } },
    context(workspace),
  );

  assert.equal(request, undefined);
  assert.equal(headless, undefined);
  assert.deepEqual(prompts, []);
  assert.equal(externalWrite.block, true);
  assert.equal(externalRename.block, true);
  assert.equal(protectedAction.block, true);
});

test("denies raw LSP requests without prompting or blocking known local changes", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await writeConfig(join(workspace, ".omp"), { lspRequests: "deny", externalWrites: "allow" });
  const handler = registerHandler(agentDir);
  const prompts = [];
  const denied = await handler(
    { toolName: "lsp", input: { action: "request", query: "textDocument/hover", file: "src/file.ts" } },
    context(workspace, { hasUI: true, approve: true, prompts }),
  );
  const localRename = await handler(
    { toolName: "lsp", input: { action: "rename", file: "src/file.ts", new_name: "renamed" } },
    context(workspace),
  );

  assert.equal(denied.block, true);
  assert.deepEqual(prompts, []);
  assert.equal(localRename, undefined);
});

test("fails closed for invalid LSP request policy without blocking known queries", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await writeConfig(join(workspace, ".omp"), { lspRequests: "sometimes" });
  const handler = registerHandler(agentDir);
  const request = await handler(
    { toolName: "lsp", input: { action: "request", query: "textDocument/hover", file: "src/file.ts" } },
    context(workspace),
  );
  const read = await handler(
    { toolName: "lsp", input: { action: "references", file: "src/file.ts" } },
    context(workspace),
  );

  assert.equal(request.block, true);
  assert.match(request.reason, /lspRequests must be allow, deny, or prompt/);
  assert.equal(read, undefined);
});

test("allows common Bash reads, project runners, and workspace writes", async (t) => {
  const { workspace } = await fixture(t);
  await runGit(workspace, "init", "--quiet");
  const handler = registerHandler();
  const commands = [
    "git rev-parse HEAD",
    "just test",
    "git add .",
    "touch generated.txt",
    "printf ok > generated.txt",
    "run-tests 2>&1",
    "git init -b main nested-repo",
    "git switch feature-branch && git rebase base-branch",
    "git init --initial-branch=main nested-repo-long",
  ];

  for (const command of commands) {
    const result = await handler({ toolName: "bash", input: { command } }, context(workspace));
    assert.equal(result, undefined, command);
  }
});

test("allows Git staging and commits beside a symlinked protected file", async (t) => {
  const { root, workspace, agentDir } = await fixture(t);
  await runGit(workspace, "init", "--quiet");
  await mkdir(join(workspace, "docker"));
  await mkdir(join(workspace, "src"));
  const protectedFile = join(workspace, "docker", "shrc.local");
  const protectedAlias = join(root, ".shrc.local");
  await writeFile(protectedFile, "protected\n");
  await symlink(protectedFile, protectedAlias);
  await writeConfig(join(workspace, ".omp"), {
    protectedPaths: { paths: [protectedAlias], policy: "deny" },
  });
  const handler = registerHandler(agentDir);
  const prompts = [];

  for (const input of [
    { command: "git add src/file.ts" },
    { command: 'git commit -m "update notes"' },
    { command: "git -C src add file.ts" },
    { command: 'cd src && git commit -m "update notes"' },
    { command: "git --git-dir=.git --work-tree=. add ." },
    { command: 'command git -c user.name=Test commit -m "update notes"' },
    { command: "git add file.ts", cwd: join(workspace, "src") },
  ]) {
    const result = await handler(
      { toolName: "bash", input },
      context(workspace, { hasUI: true, prompts }),
    );
    assert.equal(result, undefined, input.command);
  }
  assert.deepEqual(prompts, []);

  for (const command of ["rm -rf docker", "mv docker relocated", "git reset --hard", "git checkout -- docker/shrc.local"]) {
    const result = await handler({ toolName: "bash", input: { command } }, context(workspace));
    assert.equal(result.block, true, command);
  }
  const directWrite = await handler(
    { toolName: "write", input: { path: protectedAlias, content: "blocked" } },
    context(workspace),
  );
  assert.equal(directWrite.block, true);
});

test("keeps protected Git metadata guarded for add and commit", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await runGit(workspace, "init", "--quiet");
  await writeConfig(join(workspace, ".omp"), {
    protectedPaths: { paths: [join(workspace, ".git", "index")], policy: "deny" },
  });
  const handler = registerHandler(agentDir);
  for (const command of ["git add .", 'git commit -m "update"']) {
    const result = await handler({ toolName: "bash", input: { command } }, context(workspace));
    assert.equal(result.block, true, command);
  }
});

test("guards Git metadata reached through a symlink or explicit Git directory", async (t) => {
  const { workspace, outside, agentDir } = await fixture(t);
  await runGit(outside, "init", "--quiet");
  await symlink(join(outside, ".git"), join(workspace, ".git"));
  await writeConfig(join(workspace, ".omp"), { externalWrites: "deny" });
  const handler = registerHandler(agentDir);
  for (const command of [
    "git add .",
    `git --git-dir=${join(outside, ".git")} --work-tree=. commit -m update`,
    `GIT_DIR=${join(outside, ".git")} git add .`,
    `env GIT_DIR=${join(outside, ".git")} git commit -m update`,
  ]) {
    const result = await handler({ toolName: "bash", input: { command } }, context(workspace));
    assert.equal(result.block, true, command);
    assert.match(result.reason, /Write outside workspace denied/);
  }
});

test("guards separate Git directories referenced by a gitfile", async (t) => {
  const { workspace, outside, agentDir } = await fixture(t);
  const metadata = join(outside, "metadata");
  await runGit(workspace, "init", "--quiet", `--separate-git-dir=${metadata}`);
  await writeConfig(join(workspace, ".omp"), { externalWrites: "deny" });
  const handler = registerHandler(agentDir);
  const result = await handler(
    { toolName: "bash", input: { command: "git commit -m update" } },
    context(workspace),
  );
  assert.equal(result.block, true);
  assert.match(result.reason, /outside\/metadata/);
});

test("checks shared worktree metadata even when its private Git directory is allowed", async (t) => {
  const { root, outside, agentDir } = await fixture(t);
  const workspace = join(root, "linked-workspace");
  await runGit(outside, "init", "--quiet");
  await writeFile(join(outside, "tracked.txt"), "initial\n");
  await runGit(outside, "add", "tracked.txt");
  await runGit(outside, "commit", "--quiet", "-m", "initial");
  await runGit(outside, "worktree", "add", "--detach", workspace);
  await writeConfig(join(workspace, ".omp"), {
    externalWrites: "deny",
    allowPaths: [join(outside, ".git", "worktrees")],
  });
  const handler = registerHandler(agentDir);
  const result = await handler(
    { toolName: "bash", input: { command: "git commit -m update" } },
    context(workspace),
  );
  assert.equal(result.block, true);
  assert.match(result.reason, /outside\/\.git/);
});

test("guards command-scoped Git index and object directory overrides", async (t) => {
  const { workspace, outside, agentDir } = await fixture(t);
  await runGit(workspace, "init", "--quiet");
  await mkdir(join(outside, "objects"));
  await writeConfig(join(workspace, ".omp"), { externalWrites: "deny" });
  const handler = registerHandler(agentDir);
  for (const command of [
    `GIT_INDEX_FILE=${join(outside, "index")} git add .`,
    `env GIT_OBJECT_DIRECTORY=${join(outside, "objects")} git commit -m update`,
  ]) {
    const result = await handler({ toolName: "bash", input: { command } }, context(workspace));
    assert.equal(result.block, true, command);
    assert.match(result.reason, /Write outside workspace denied/);
  }
});

test("fails closed without caching approval when Git metadata cannot be resolved", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await writeConfig(join(workspace, ".omp"), {
    externalWrites: "allow",
    protectedPaths: { paths: [join(workspace, "secret")], policy: "prompt" },
  });
  const handler = registerHandler(agentDir);
  const prompts = [];
  const event = { toolName: "bash", input: { command: "git add ." } };
  const headless = await handler(event, context(workspace));
  const approved = await handler(event, context(workspace, { hasUI: true, approve: true, prompts }));
  const repeated = await handler(event, context(workspace));
  assert.equal(headless.block, true);
  assert.equal(approved, undefined);
  assert.equal(repeated.block, true);
  assert.equal(prompts.length, 1);
});

test("resolves commit metadata without running the requested commit or its hooks", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await runGit(workspace, "init", "--quiet");
  await writeFile(join(workspace, "tracked.txt"), "initial\n");
  await runGit(workspace, "add", "tracked.txt");
  const hooks = join(workspace, "hooks");
  const marker = join(workspace, "hook-ran");
  await mkdir(hooks);
  await writeFile(join(hooks, "pre-commit"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  const handler = registerHandler(agentDir);
  const result = await handler(
    { toolName: "bash", input: { command: `git -c core.hooksPath=${hooks} commit -m initial` } },
    context(workspace),
  );
  assert.equal(result, undefined);
  await assert.rejects(lstat(marker), { code: "ENOENT" });
  await assert.rejects(runGit(workspace, "rev-parse", "--verify", "HEAD"));
});

test("isolates real Git fixtures from inherited repository and trace overrides", async (t) => {
  const { workspace, outside } = await fixture(t);
  await runGit(workspace, "init", "--quiet");
  await runGit(outside, "init", "--quiet");
  await writeFile(join(workspace, "tracked.txt"), "local\n");
  const callerIndex = join(outside, "caller-index");
  const trace = join(outside, "caller-trace");
  await writeFile(callerIndex, "caller index must not change\n");
  const source = `
    import { execFile as callback } from "node:child_process";
    import { promisify } from "node:util";
    const execFile = promisify(callback);
    ${gitEnvironment.toString()}
    ${runGit.toString()}
    await runGit(${JSON.stringify(workspace)}, "add", "tracked.txt");
  `;
  await execFile(process.execPath, ["--input-type=module", "-e", source], {
    env: gitEnvironment({
      GIT_DIR: join(outside, ".git"), GIT_WORK_TREE: workspace,
      GIT_COMMON_DIR: join(outside, ".git"), GIT_INDEX_FILE: callerIndex,
      GIT_OBJECT_DIRECTORY: join(outside, ".git", "objects"), GIT_TRACE: trace,
    }),
  });
  assert.equal(await readFile(callerIndex, "utf8"), "caller index must not change\n");
  await assert.rejects(lstat(trace), { code: "ENOENT" });
  const { stdout } = await runGit(workspace, "ls-files", "--stage", "tracked.txt");
  assert.match(stdout, /100644 [0-9a-f]+ 0\ttracked\.txt\n/);
  const other = await runGit(outside, "ls-files");
  assert.equal(other.stdout, "");
});

test("guards original Git trace files independently of metadata paths", async (t) => {
  const { workspace, outside, agentDir } = await fixture(t);
  await runGit(workspace, "init", "--quiet");
  const trace = join(workspace, "protected.log");
  await writeFile(trace, "unchanged\n");
  await writeConfig(join(workspace, ".omp"), {
    externalWrites: "allow",
    protectedPaths: { paths: [trace], policy: "deny" },
  });
  const handler = registerHandler(agentDir);
  for (const name of ["GIT_TRACE", "GIT_TRACE_SETUP", "GIT_TRACE2", "GIT_TRACE2_EVENT", "GIT_TRACE2_PERF"]) {
    const command = `${name}=${trace} git add .`;
    const result = await handler({ toolName: "bash", input: { command } }, context(workspace));
    assert.equal(result.block, true, name);
    const inherited = await guardWithEnvironment(workspace, agentDir, "git add .", { [name]: trace });
    assert.equal(inherited.block, true, `inherited ${name}`);
  }
  assert.equal(await readFile(trace, "utf8"), "unchanged\n");
  const externalWorkspace = join(outside, "repo");
  await mkdir(externalWorkspace);
  await runGit(externalWorkspace, "init", "--quiet");
  await writeConfig(join(externalWorkspace, ".omp"), { externalWrites: "deny" });
  const external = await handler({ toolName: "bash", input: { command: `GIT_TRACE=${trace} git add .` } }, context(externalWorkspace));
  assert.equal(external.block, true);
});

test("requires approval for protected trace files and allows descriptor-only tracing", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await runGit(workspace, "init", "--quiet");
  const trace = join(workspace, "protected.log");
  await writeConfig(join(workspace, ".omp"), {
    externalWrites: "allow",
    protectedPaths: { paths: [trace], policy: "prompt" },
  });
  const handler = registerHandler(agentDir);
  const event = { toolName: "bash", input: { command: `GIT_TRACE=${trace} git commit -m update` } };
  const prompts = [];
  assert.equal((await handler(event, context(workspace))).block, true);
  assert.equal(await handler(event, context(workspace, { hasUI: true, approve: true, prompts })), undefined);
  assert.equal((await handler(event, context(workspace))).block, true);
  assert.equal(prompts.length, 1);
  await assert.rejects(lstat(trace), { code: "ENOENT" });
  for (const value of ["0", "1", "2", "false", "true"]) {
    const result = await handler({ toolName: "bash", input: { command: `GIT_TRACE=${value} git add .` } }, context(workspace));
    assert.equal(result, undefined, value);
  }
});

test("does not write trace files before denying Git metadata access", async (t) => {
  const { workspace, outside, agentDir } = await fixture(t);
  await runGit(workspace, "init", "--quiet");
  const trace = join(outside, "trace.log");
  const setupTrace = join(outside, "setup.log");
  const trace2 = join(outside, "trace2.log");
  const eventTrace = join(outside, "event.log");
  const perfTrace = join(outside, "perf.log");
  await writeFile(trace, "existing\n");
  await writeConfig(join(workspace, ".omp"), {
    externalWrites: "deny",
    protectedPaths: { paths: [join(workspace, ".git")], policy: "deny" },
  });
  const handler = registerHandler(agentDir);
  const result = await handler({
    toolName: "bash",
    input: { command: `GIT_TRACE=${trace} GIT_TRACE_SETUP=${setupTrace} GIT_TRACE2=${trace2} GIT_TRACE2_EVENT=${eventTrace} GIT_TRACE2_PERF=${perfTrace} git add .` },
  }, context(workspace));

  assert.equal(result.block, true);
  assert.equal(await readFile(trace, "utf8"), "existing\n");
  for (const path of [setupTrace, trace2, eventTrace, perfTrace]) {
    await assert.rejects(lstat(path), { code: "ENOENT" });
  }
});

test("disables configured trace2 destinations during metadata probing", async (t) => {
  const { root, workspace, outside, agentDir } = await fixture(t);
  await runGit(workspace, "init", "--quiet");
  const gitConfig = join(root, "gitconfig");
  const trace = join(outside, "trace2-config.log");
  await writeFile(gitConfig, `[trace2]\n\tnormalTarget = ${trace}\n\teventTarget = ${trace}\n\tperfTarget = ${trace}\n`);
  await writeConfig(join(workspace, ".omp"), {
    protectedPaths: { paths: [join(workspace, ".git")], policy: "deny" },
  });
  const handler = registerHandler(agentDir);
  const result = await handler({
    toolName: "bash",
    input: { command: `GIT_CONFIG_GLOBAL=${gitConfig} git add .` },
  }, context(workspace));

  assert.equal(result.block, true);
  await assert.rejects(lstat(trace), { code: "ENOENT" });
});

test("keeps dynamic Git metadata behind deny-protected paths when external writes are allowed", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await runGit(workspace, "init", "--quiet");
  await writeConfig(join(workspace, ".omp"), {
    externalWrites: "allow",
    protectedPaths: { paths: [join(workspace, ".git", "index")], policy: "deny" },
  });
  const handler = registerHandler(agentDir);
  const prompts = [];
  for (const command of [
    'git -c user.name="$USER" add .',
    'GIT_INDEX_FILE="$INDEX_FILE" git commit -m update',
    'cd "$REPO" && git add .',
  ]) {
    const result = await handler(
      { toolName: "bash", input: { command } },
      context(workspace, { hasUI: true, approve: true, prompts }),
    );
    assert.equal(result.block, true, command);
  }
  assert.deepEqual(prompts, []);
});

test("requires non-cached protected-path approval for dynamic Git metadata", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await runGit(workspace, "init", "--quiet");
  await writeConfig(join(workspace, ".omp"), {
    externalWrites: "allow",
    protectedPaths: { paths: [join(workspace, ".git", "index")], policy: "prompt" },
  });
  const handler = registerHandler(agentDir);
  const prompts = [];
  const event = { toolName: "bash", input: { command: 'git -c user.name="$USER" add .' } };
  const headless = await handler(event, context(workspace));
  const approved = await handler(event, context(workspace, { hasUI: true, approve: true, prompts }));
  const repeated = await handler(event, context(workspace));

  assert.equal(headless.block, true);
  assert.equal(approved, undefined);
  assert.equal(repeated.block, true);
  assert.equal(prompts.length, 1);
});

test("guards the lock path of a custom Git index before it exists", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await runGit(workspace, "init", "--quiet");
  const lock = join(workspace, "alt-index.lock");
  await writeConfig(join(workspace, ".omp"), {
    protectedPaths: { paths: [lock], policy: "deny" },
  });
  const handler = registerHandler(agentDir);
  for (const command of ["GIT_INDEX_FILE=alt-index git add .", "GIT_INDEX_FILE=alt-index git commit -m update"]) {
    const result = await handler({ toolName: "bash", input: { command } }, context(workspace));
    assert.equal(result.block, true, command);
  }
  await assert.rejects(lstat(lock), { code: "ENOENT" });
});

test("guards the resolved lock path of a symlinked Git index", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await runGit(workspace, "init", "--quiet");
  await mkdir(join(workspace, "state"));
  const index = join(workspace, "state", "index");
  await writeFile(index, "");
  await symlink(index, join(workspace, "linked-index"));
  await writeConfig(join(workspace, ".omp"), {
    protectedPaths: { paths: [`${index}.lock`], policy: "deny" },
  });
  const handler = registerHandler(agentDir);
  const result = await handler(
    { toolName: "bash", input: { command: "GIT_INDEX_FILE=linked-index git add ." } },
    context(workspace),
  );

  assert.equal(result.block, true);
});

test("fails closed for environment-changing wrappers instead of probing inherited Git metadata", async (t) => {
  const { workspace, outside, agentDir } = await fixture(t);
  await runGit(workspace, "init", "--quiet");
  await runGit(outside, "init", "--quiet");
  await writeConfig(join(workspace, ".omp"), { externalWrites: "deny" });
  const inherited = { GIT_DIR: join(workspace, ".git") };
  for (const wrapper of [
    "env --unset=GIT_DIR",
    "env -u GIT_DIR",
    "env -uGIT_DIR",
    "env -i",
    "env --ignore-environment",
    "env -",
    "env env --unset=GIT_DIR",
    "sudo",
  ]) {
    const command = `${wrapper} git -C ${outside} add tracked.txt`;
    const result = await guardWithEnvironment(workspace, agentDir, command, inherited);
    assert.equal(result.block, true, command);
  }
  const local = await guardWithEnvironment(workspace, agentDir, "git add .", inherited);
  assert.equal(local, null);
});

test("keeps shell Git environment changes behind path protection", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await runGit(workspace, "init", "--quiet");
  await writeConfig(join(workspace, ".omp"), {
    externalWrites: "allow",
    protectedPaths: { paths: [join(workspace, "alt-index")], policy: "deny" },
  });
  const inherited = { GIT_INDEX_FILE: join(workspace, "default-index") };
  for (const command of [
    "export GIT_INDEX_FILE=alt-index; git add tracked.txt",
    "GIT_INDEX_FILE=alt-index; git add tracked.txt",
    "declare -x GIT_INDEX_FILE=alt-index; git add tracked.txt",
    "printf -v GIT_INDEX_FILE %s alt-index; git add tracked.txt",
    "env -- GIT_INDEX_FILE=alt-index git add tracked.txt",
  ]) {
    const result = await guardWithEnvironment(workspace, agentDir, command, inherited);
    assert.equal(result.block, true, command);
  }
});

test("fails closed for Git append assignments and unparsed shell groups", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await runGit(workspace, "init", "--quiet");
  await writeConfig(join(workspace, ".omp"), {
    externalWrites: "allow",
    protectedPaths: { paths: [join(workspace, "alt-index")], policy: "deny" },
  });
  for (const command of [
    "export GIT_INDEX_FILE+=-index; git add tracked.txt",
    "GIT_INDEX_FILE+=-index; git add tracked.txt",
    "GIT_INDEX_FILE+=-index git add tracked.txt",
    "declare -x GIT_INDEX_FILE+=-index; git commit -m update",
    "{ export GIT_INDEX_FILE=alt-index; }; git add tracked.txt",
    "{ export GIT_INDEX_FILE=alt-index; }; git commit -m update",
  ]) {
    const result = await guardWithEnvironment(workspace, agentDir, command, { GIT_INDEX_FILE: "alt" });
    assert.equal(result.block, true, command);
  }
});

test("does not expand quoted or escaped Git tilde paths into the home directory", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await runGit(workspace, "init", "--quiet");
  await mkdir(join(workspace, "~"));
  await writeConfig(join(workspace, ".omp"), {
    externalWrites: "allow",
    protectedPaths: { paths: [join(workspace, "~", "alt-index")], policy: "deny" },
  });
  const handler = registerHandler(agentDir);
  for (const command of [
    "GIT_INDEX_FILE='~/alt-index' git add .",
    'GIT_INDEX_FILE="~/alt-index" git commit -m update',
    "GIT_INDEX_FILE=\\~/alt-index git add .",
  ]) {
    const result = await handler({ toolName: "bash", input: { command } }, context(workspace));
    assert.equal(result.block, true, command);
  }
});

test("does not cache approval or retain uncertain Git environment state across Bash calls", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await runGit(workspace, "init", "--quiet");
  await writeConfig(join(workspace, ".omp"), {
    externalWrites: "allow",
    protectedPaths: { paths: [join(workspace, "alt-index")], policy: "prompt" },
  });
  const handler = registerHandler(agentDir);
  const prompts = [];
  const event = { toolName: "bash", input: { command: "export GIT_INDEX_FILE=alt-index; git add tracked.txt" } };
  const headless = await handler(event, context(workspace));
  const approved = await handler(event, context(workspace, { hasUI: true, approve: true, prompts }));
  const repeated = await handler(event, context(workspace));
  const normal = await handler({ toolName: "bash", input: { command: "git add ." } }, context(workspace));

  assert.equal(headless.block, true);
  assert.equal(approved, undefined);
  assert.equal(repeated.block, true);
  assert.equal(prompts.length, 1);
  assert.equal(normal, undefined);
});

test("allows ordinary Git environment prefixes and unrelated shell exports", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await runGit(workspace, "init", "--quiet");
  await writeConfig(join(workspace, ".omp"), {
    protectedPaths: { paths: [join(workspace, "protected.txt")], policy: "deny" },
  });
  const handler = registerHandler(agentDir);
  for (const command of [
    "export BUILD_MODE=release; git add .",
    "env GIT_INDEX_FILE=allowed-index git add .",
    "GIT_INDEX_FILE=state/sudo git add .",
    "env -- git add .",
    "git add . && git commit -m update",
  ]) {
    const result = await handler({ toolName: "bash", input: { command } }, context(workspace));
    assert.equal(result, undefined, command);
  }
});

test("allows a same-command cleanup of an mktemp directory", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await writeConfig(join(workspace, ".omp"), { temporary: { root: tmpdir(), allowAll: false } });
  const handler = registerHandler(agentDir);

  const result = await handler(
    { toolName: "bash", input: { command: 'tmp=$(mktemp -d) && rm -rf "$tmp"' } },
    context(workspace),
  );

  assert.equal(result, undefined);
});

test("blocks cleanup through an unrelated shell variable", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();

  const result = await handler(
    { toolName: "bash", input: { command: 'target=/outside && rm -rf "$target"' } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /rm: \$target/);
});

test("blocks cleanup after an array assignment that does not run mktemp", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();

  const result = await handler(
    { toolName: "bash", input: { command: 'tmp=(mktemp -d) && rm -rf "$tmp"' } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /rm: \$tmp/);
});

test("blocks cleanup after command-scoped mktemp assignment", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();

  const result = await handler(
    { toolName: "bash", input: { command: 'tmp=/outside; tmp=$(mktemp -d) true; rm -rf "$tmp"' } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /rm: \$tmp/);
});

test("enforces protected paths for same-command mktemp cleanup", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await writeConfig(join(workspace, ".omp"), {
    protectedPaths: { paths: [tmpdir()], policy: "deny" },
  });
  const handler = registerHandler(agentDir);

  const result = await handler(
    { toolName: "bash", input: { command: 'tmp=$(mktemp -d) && rm -rf "$tmp"' } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /Protected path access denied/);
});

test("does not allow mktemp cleanup outside the configured temporary root", async (t) => {
  const { root, workspace, agentDir } = await fixture(t);
  const configuredRoot = join(root, "configured-temporary");
  await mkdir(configuredRoot);
  await writeConfig(join(workspace, ".omp"), {
    externalWrites: "deny",
    temporary: { root: configuredRoot },
  });
  const handler = registerHandler(agentDir);

  const result = await handler(
    { toolName: "bash", input: { command: 'tmp=$(mktemp -d) && rm -rf "$tmp"' } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /tmp=\$\(mktemp -d\)/);
});

test("does not auto-allow mktemp cleanup with an explicit temporary environment", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();

  const result = await handler(
    { toolName: "bash", input: { command: 'TMPDIR=/tmp tmp=$(mktemp -d) && rm -rf "$tmp"' } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /rm: \$tmp/);
});

test("blocks cleanup after multi-variable reassignment", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();

  const result = await handler(
    { toolName: "bash", input: { command: 'tmp=$(mktemp -d); tmp=/outside other=value; rm -rf "$tmp"' } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /rm: \$tmp/);
});

test("blocks cleanup after a piped mktemp assignment", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();

  const result = await handler(
    { toolName: "bash", input: { command: 'tmp=/outside; tmp=$(mktemp -d) | true; rm -rf "$tmp"' } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /rm: \$tmp/);
});

test("blocks cleanup after a final piped mktemp assignment", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();

  const result = await handler(
    { toolName: "bash", input: { command: 'tmp=/outside; true | tmp=$(mktemp -d); rm -rf "$tmp"' } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /rm: \$tmp/);
});

test("blocks cleanup after a background mktemp assignment", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();

  const result = await handler(
    { toolName: "bash", input: { command: 'tmp=/outside; tmp=$(mktemp -d) & rm -rf "$tmp"' } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /rm: \$tmp/);
});

test("blocks cleanup after exporting a reassigned temporary variable", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();

  const result = await handler(
    { toolName: "bash", input: { command: 'tmp=$(mktemp -d); export tmp=/outside; rm -rf "$tmp"' } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /rm: \$tmp/);
});

test("blocks cleanup after a skipped conditional mktemp assignment", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();

  const result = await handler(
    { toolName: "bash", input: { command: 'tmp=/outside; false && tmp=$(mktemp -d); rm -rf "$tmp"' } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /rm: \$tmp/);
});

test("blocks cleanup after printf rewrites a temporary variable", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();

  const result = await handler(
    { toolName: "bash", input: { command: 'tmp=$(mktemp -d); printf -v tmp /outside; rm -rf "$tmp"' } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /rm: \$tmp/);
});

test("blocks cleanup after read rewrites a temporary variable", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();

  const result = await handler(
    { toolName: "bash", input: { command: 'tmp=$(mktemp -d); read tmp; rm -rf "$tmp"' } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /rm: \$tmp/);
});

test("blocks cleanup after mapfile rewrites a temporary variable", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();

  const result = await handler(
    { toolName: "bash", input: { command: 'tmp=$(mktemp -d); mapfile tmp; rm -rf "$tmp"' } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /rm: \$tmp/);
});

test("blocks cleanup after readarray rewrites a temporary variable", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();

  const result = await handler(
    { toolName: "bash", input: { command: 'tmp=$(mktemp -d); readarray tmp; rm -rf "$tmp"' } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /rm: \$tmp/);
});

test("matches Bash temporary-variable state before cleanup", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  const temporaryRoot = tmpdir();
  await writeConfig(join(workspace, ".omp"), { temporary: { root: temporaryRoot, allowAll: false } });
  const handler = registerHandler(agentDir);
  const cases = [
    { script: "tmp=$(mktemp -d)", temporary: true, allowed: true },
    { script: "tmp=/outside; false && tmp=$(mktemp -d)", temporary: false, allowed: false },
    { script: "tmp=/outside; tmp=$(mktemp -d) | true", temporary: false, allowed: false },
    { script: "tmp=/outside; true | tmp=$(mktemp -d)", temporary: false, allowed: false },
    { script: "tmp=/outside; tmp=$(mktemp -d) & wait", temporary: false, allowed: false },
    { script: "tmp=$(mktemp -d); tmp=/outside other=value", temporary: false, allowed: false },
    { script: "tmp=$(mktemp -d); printf -v tmp /outside", temporary: false, allowed: false },
    { script: "tmp=$(mktemp -d); read tmp </dev/null", temporary: false, allowed: false },
    { script: "tmp=$(mktemp -d); export tmp=/outside", temporary: false, allowed: false },
    { script: "tmp=$(mktemp -d); mapfile tmp </dev/null", temporary: false, allowed: false },
    { script: "tmp=$(mktemp -d); readarray tmp </dev/null", temporary: false, allowed: false },
    { script: "tmp=$(mktemp -d); unset tmp", temporary: false, allowed: false },
  ];

  for (const scenario of cases) {
    const value = await bashTemporaryValue(scenario.script, temporaryRoot);
    const result = await handler(
      { toolName: "bash", input: { command: `${scenario.script}; rm -rf "$tmp"` } },
      context(workspace),
    );

    assert.equal(value.startsWith(`${temporaryRoot}/`), scenario.temporary, scenario.script);
    assert.equal(result === undefined, scenario.allowed, scenario.script);
    if (value.startsWith(`${temporaryRoot}/`)) await rm(value, { recursive: true, force: true });
  }
});

test("applies allowPaths, protectedPaths, and externalWrites precedence", async (t) => {
  const { root, workspace, outside, agentDir } = await fixture(t);
  const other = join(root, "other");
  const protectedExternal = join(outside, "protected");
  const protectedWorkspace = join(workspace, "protected");
  await mkdir(other);
  await writeConfig(join(workspace, ".omp"), {
    externalWrites: "deny",
    allowPaths: [outside],
    protectedPaths: { paths: [protectedExternal, protectedWorkspace], policy: "deny" },
  });
  const handler = registerHandler(agentDir);
  const prompts = [];

  const allowed = await handler(
    { toolName: "write", input: { path: join(outside, "allowed.txt"), content: "ok" } },
    context(workspace),
  );
  const deniedExternal = await handler(
    { toolName: "write", input: { path: join(protectedExternal, "blocked.txt"), content: "no" } },
    context(workspace, { hasUI: true, approve: true, prompts }),
  );
  const deniedWorkspace = await handler(
    { toolName: "write", input: { path: join(protectedWorkspace, "blocked.txt"), content: "no" } },
    context(workspace, { hasUI: true, approve: true, prompts }),
  );
  const deniedRead = await handler(
    { toolName: "read", input: { path: join(protectedWorkspace, "secret.txt") } },
    context(workspace, { hasUI: true, approve: true, prompts }),
  );
  const deniedAliasRead = await handler(
    { toolName: "read", input: { path: join(workspace, "external-link", "protected", "secret.txt") } },
    context(workspace, { hasUI: true, approve: true, prompts }),
  );
  const deniedUnlisted = await handler(
    { toolName: "write", input: { path: join(other, "blocked.txt"), content: "no" } },
    context(workspace, { hasUI: true, approve: true, prompts }),
  );

  assert.equal(allowed, undefined);
  assert.match(deniedExternal.reason, /Protected path access denied by configuration/);
  assert.match(deniedWorkspace.reason, /Protected path access denied by configuration/);
  assert.match(deniedRead.reason, /Protected path access denied by configuration/);
  assert.match(deniedAliasRead.reason, /Protected path access denied by configuration/);
  assert.match(deniedUnlisted.reason, /denied by configuration/);
  assert.equal(prompts.length, 0);
});

test("keeps direct writes below a configured temporary root guarded when disabled", async (t) => {
  const { root, workspace, agentDir } = await fixture(t);
  const temporaryRoot = join(root, "temporary");
  await writeFile(join(temporaryRoot, "generated.json"), "existing");
  await writeConfig(join(workspace, ".omp"), {
    externalWrites: "deny",
    temporary: { root: temporaryRoot, allowAll: false },
  });
  const handler = registerHandler(agentDir);

  const result = await handler(
    { toolName: "write", input: { path: join(temporaryRoot, "generated.json"), content: "blocked" } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /denied by configuration/);
});

test("allows direct writes below a configured temporary root", async (t) => {
  const { root, workspace, agentDir } = await fixture(t);
  const temporaryRoot = join(root, "temporary");
  const protectedTarget = join(temporaryRoot, "protected", "file.txt");
  await mkdir(join(temporaryRoot, "protected"), { recursive: true });
  await writeConfig(join(workspace, ".omp"), {
    externalWrites: "deny",
    protectedPaths: { paths: [join(temporaryRoot, "protected")], policy: "deny" },
    temporary: { root: temporaryRoot, allowAll: true },
  });
  const handler = registerHandler(agentDir);

  const directWrite = await handler(
    { toolName: "write", input: { path: join(temporaryRoot, "generated.json"), content: "ok" } },
    context(workspace),
  );
  const rootDeletion = await handler(
    { toolName: "bash", input: { command: `rm -rf ${temporaryRoot}` } },
    context(workspace),
  );
  const cleanup = await handler(
    { toolName: "bash", input: { command: `rm -f ${join(temporaryRoot, "generated.json")}` } },
    context(workspace),
  );
  const protectedWrite = await handler(
    { toolName: "write", input: { path: protectedTarget, content: "no" } },
    context(workspace),
  );

  assert.equal(directWrite, undefined);
  assert.equal(cleanup, undefined);
  assert.equal(rootDeletion.block, true);
  assert.match(rootDeletion.reason, /denied by configuration/);
  assert.equal(protectedWrite.block, true);
  assert.match(protectedWrite.reason, /Protected path access denied/);
});


test("prompts for each explicit protected file read and write", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  const protectedPath = join(workspace, ".env");
  await writeFile(protectedPath, "TOKEN=secret\n");
  await writeConfig(join(workspace, ".omp"), {
    protectedFiles: { names: [".env"], policy: "prompt" },
  });
  const handler = registerHandler(agentDir);
  const prompts = [];
  const approvedContext = context(workspace, { hasUI: true, approve: true, prompts });

  const read = await handler(
    { toolName: "read", input: { path: ".env:1-1" } },
    approvedContext,
  );
  const grep = await handler(
    { toolName: "grep", input: { path: ".env;notes.txt", pattern: "TOKEN" } },
    approvedContext,
  );
  const write = await handler(
    { toolName: "write", input: { path: ".env", content: "TOKEN=updated\n" } },
    approvedContext,
  );
  const ordinary = await handler(
    { toolName: "read", input: { path: ".env.local" } },
    context(workspace),
  );

  assert.equal(read, undefined);
  assert.equal(grep, undefined);
  assert.equal(write, undefined);
  assert.equal(ordinary, undefined);
  assert.equal(prompts.length, 3);
  assert.deepEqual(prompts.map(({ title }) => title), [
    "Allow protected file access?",
    "Allow protected file access?",
    "Allow protected file access?",
  ]);
  assert.ok(prompts[0].body.includes(`protected file (read): ${protectedPath}`));
  assert.ok(prompts[2].body.includes(`protected file (write): ${protectedPath}`));
});

test("fails closed for protected file prompts without a UI", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await writeConfig(join(workspace, ".omp"), {
    protectedFiles: { names: [".env"], policy: "prompt" },
  });
  const handler = registerHandler(agentDir);

  const result = await handler(
    { toolName: "read", input: { path: ".env" } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /Protected access blocked without interactive approval/);
  assert.match(result.reason, /protected file [(]read[)]: .*[.]env/);
});

test("prompts for each protected path access and parent modification", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  const protectedDirectory = join(workspace, "protected");
  const protectedFile = join(protectedDirectory, "secret.txt");
  await mkdir(protectedDirectory);
  await writeFile(protectedFile, "secret\n");
  await writeConfig(join(workspace, ".omp"), {
    protectedPaths: { paths: [protectedDirectory], policy: "prompt" },
  });
  const handler = registerHandler(agentDir);
  const prompts = [];
  const approvedContext = context(workspace, { hasUI: true, approve: true, prompts });

  const read = await handler(
    { toolName: "read", input: { path: protectedFile } },
    approvedContext,
  );
  const write = await handler(
    { toolName: "write", input: { path: protectedFile, content: "updated\n" } },
    approvedContext,
  );
  const parentDelete = await handler(
    { toolName: "delete", input: { path: workspace } },
    approvedContext,
  );
  const withoutUi = await handler(
    { toolName: "read", input: { path: protectedFile } },
    context(workspace),
  );
  const ordinary = await handler(
    { toolName: "read", input: { path: join(workspace, "ordinary.txt") } },
    context(workspace),
  );

  assert.equal(read, undefined);
  assert.equal(write, undefined);
  assert.equal(parentDelete, undefined);
  assert.equal(prompts.length, 3);
  assert.ok(prompts.every(({ title }) => title === "Allow protected path access?"));
  assert.match(prompts[0].body, /Protected targets:/);
  assert.match(prompts[0].body, /protected path [(]read[)]:/);
  assert.match(prompts[1].body, /protected path [(]write[)]:/);
  assert.match(prompts[2].body, /protected path [(]write[)]:/);
  assert.match(withoutUi.reason, /Protected access blocked without interactive approval/);
  assert.equal(ordinary, undefined);
});

 test("prompts with the matched protection rules and outside target in one dialog", async (t) => {
  const { workspace, outside, agentDir } = await fixture(t);
  const protectedDirectory = join(workspace, "secrets");
  const protectedFile = join(protectedDirectory, ".env");
  const outsideFile = join(outside, "report.txt");
  await mkdir(protectedDirectory);
  await writeFile(protectedFile, "TOKEN=secret\n");
  await writeConfig(join(workspace, ".omp"), {
    externalWrites: "prompt",
    protectedPaths: { paths: [protectedDirectory], policy: "prompt" },
    protectedFiles: { names: [".env"], policy: "prompt" },
  });
  const handler = registerHandler(agentDir);
  const prompts = [];
  const result = await handler(
    { toolName: "write", input: { path: [protectedFile, outsideFile], content: "updated\n" } },
    context(workspace, { hasUI: true, approve: true, prompts }),
  );

  assert.equal(result, undefined);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].title, "Allow protected file and path access plus outside operation?");
  assert.match(prompts[0].body, /protected file \(write\):/);
  assert.match(prompts[0].body, /protected path \(write\):/);
  assert.match(prompts[0].body, /Targets:\n- .*report\.txt/);
});

test("denies protected files without prompting and resolves symbolic links", async (t) => {
  const { workspace, outside, agentDir } = await fixture(t);
  const protectedPath = join(outside, ".env");
  const alias = join(workspace, "settings.txt");
  await writeFile(protectedPath, "TOKEN=secret\n");
  await symlink(protectedPath, alias);
  await writeConfig(join(workspace, ".omp"), {
    protectedFiles: { names: [".env"], policy: "deny" },
  });
  const handler = registerHandler(agentDir);
  const prompts = [];

  const read = await handler(
    { toolName: "read", input: { path: alias } },
    context(workspace, { hasUI: true, approve: true, prompts }),
  );
  const write = await handler(
    { toolName: "write", input: { path: protectedPath, content: "TOKEN=updated\n" } },
    context(workspace, { hasUI: true, approve: true, prompts }),
  );

  assert.equal(read.block, true);
  assert.match(read.reason, /Protected file access denied by configuration/);
  assert.match(read.reason, /settings\.txt.*\.env/);
  assert.equal(write.block, true);
  assert.match(write.reason, /Protected file access denied by configuration/);
  assert.equal(prompts.length, 0);
});

test("does not protect file names by default", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  const handler = registerHandler(agentDir);

  const read = await handler(
    { toolName: "read", input: { path: ".env" } },
    context(workspace),
  );
  const write = await handler(
    { toolName: "write", input: { path: ".env", content: "TOKEN=value\n" } },
    context(workspace),
  );

  assert.equal(read, undefined);
  assert.equal(write, undefined);
});

test("expands environment variables in configured paths", async (t) => {
  const { root, workspace, agentDir } = await fixture(t);
  const variable = `OMP_WRITE_GUARD_TEST_ROOT_${process.pid}`;
  const previous = process.env[variable];
  process.env[variable] = root;
  t.after(() => {
    if (previous === undefined) delete process.env[variable];
    else process.env[variable] = previous;
  });

  const allowed = join(root, "environment-allowed");
  const denied = join(root, "environment-denied");
  const temporaryRoot = join(root, "environment-temporary");
  await mkdir(allowed);
  await mkdir(denied);
  await mkdir(temporaryRoot);
  await writeConfig(join(workspace, ".omp"), {
    externalWrites: "deny",
    allowPaths: [`$${variable}/environment-allowed`],
    protectedPaths: { paths: ["${" + variable + "}/environment-denied"] },
    temporary: { root: `$${variable}/environment-temporary` },
  });
  const handler = registerHandler(agentDir);

  const allowedWrite = await handler(
    { toolName: "write", input: { path: join(allowed, "file.txt"), content: "ok" } },
    context(workspace),
  );
  const deniedWrite = await handler(
    { toolName: "write", input: { path: join(denied, "file.txt"), content: "no" } },
    context(workspace),
  );
  const temporaryWrite = await handler(
    { toolName: "write", input: { path: join(temporaryRoot, "new-namespace", "file.txt"), content: "ok" } },
    context(workspace),
  );

  assert.equal(allowedWrite, undefined);
  assert.match(deniedWrite.reason, /Protected path access denied by configuration/);
  assert.equal(temporaryWrite, undefined);
});

test("fails closed when a configured environment variable is undefined", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  const variable = `OMP_WRITE_GUARD_MISSING_${process.pid}`;
  const previous = process.env[variable];
  delete process.env[variable];
  t.after(() => {
    if (previous !== undefined) process.env[variable] = previous;
  });
  await writeConfig(join(workspace, ".omp"), { protectedPaths: { paths: [`$${variable}/secret`] } });
  const handler = registerHandler(agentDir);

  const result = await handler(
    { toolName: "write", input: { path: "src/file.ts", content: "no" } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /configuration error/);
  assert.match(result.reason, new RegExp(`undefined or empty environment variable ${variable}`));
});

test("merges user and project configuration with project settings last", async (t) => {
  const { workspace, outside, agentDir } = await fixture(t);
  const protectedDirectory = join(workspace, "protected");
  await mkdir(protectedDirectory);
  await writeConfig(agentDir, {
    externalWrites: "deny",
    temporary: { allowOwned: false },
    protectedPaths: { paths: [protectedDirectory], policy: "deny" },
  });
  await writeConfig(join(workspace, ".omp"), {
    externalWrites: "allow",
    temporary: { allowOwned: true },
    protectedPaths: { policy: "prompt" },
  });
  const handler = registerHandler(agentDir);
  const prompts = [];

  const result = await handler(
    { toolName: "write", input: { path: join(outside, "allowed.txt"), content: "ok" } },
    context(workspace),
  );
  const protectedWrite = await handler(
    { toolName: "write", input: { path: join(protectedDirectory, "file.txt"), content: "ok" } },
    context(workspace, { hasUI: true, approve: true, prompts }),
  );

  assert.equal(result, undefined);
  assert.equal(protectedWrite, undefined);
  assert.equal(prompts.length, 1);
});

test("fails closed on invalid configuration without blocking read-only tools", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await writeConfig(join(workspace, ".omp"), { externalWrites: "sometimes" });
  const handler = registerHandler(agentDir);

  const read = await handler(
    { toolName: "lsp", input: { action: "references", file: "src/file.ts" } },
    context(workspace),
  );
  const write = await handler(
    { toolName: "write", input: { path: "src/file.ts", content: "no" } },
    context(workspace),
  );

  assert.equal(read, undefined);
  assert.equal(write.block, true);
  assert.match(write.reason, /configuration error/);
  assert.match(write.reason, /externalWrites must be allow, deny, or prompt/);
});

test("prompts for git push when configured", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await writeConfig(join(workspace, ".omp"), { gitPush: "prompt" });
  const handler = registerHandler(agentDir);
  const prompts = [];

  const headless = await handler(
    { toolName: "bash", input: { command: "git push" } },
    context(workspace),
  );
  const approved = await handler(
    { toolName: "bash", input: { command: "git push" } },
    context(workspace, { hasUI: true, approve: true, prompts }),
  );

  assert.equal(headless.block, true);
  assert.match(headless.reason, /blocked without interactive approval: git push/);
  assert.equal(approved, undefined);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].body, /git push/);
});

test("allows configured git push but still guards its external repository", async (t) => {
  const { workspace, outside, agentDir } = await fixture(t);
  await writeConfig(join(workspace, ".omp"), { gitPush: "allow" });
  const handler = registerHandler(agentDir);

  const local = await handler(
    { toolName: "bash", input: { command: "git push" } },
    context(workspace),
  );
  const external = await handler(
    { toolName: "bash", input: { command: `git -C ${outside} push` } },
    context(workspace),
  );

  assert.equal(local, undefined);
  assert.equal(external.block, true);
  assert.match(external.reason, /outside/);
});

test("disables automatic temporary ownership when configured", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  const temporary = await mkdtemp(join(tmpdir(), "omp-configured-temp-"));
  await rm(temporary, { recursive: true });
  t.after(() => rm(temporary, { recursive: true, force: true }));
  await writeConfig(join(workspace, ".omp"), { temporary: { allowOwned: false } });
  const handler = registerHandler(agentDir);

  const result = await handler(
    { toolName: "write", input: { path: join(temporary, "file.txt"), content: "no" } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /Write outside workspace blocked/);
});

test("blocks same-command mktemp cleanup when temporary ownership is disabled", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await writeConfig(join(workspace, ".omp"), { temporary: { allowOwned: false } });
  const handler = registerHandler(agentDir);

  const result = await handler(
    { toolName: "bash", input: { command: 'tmp=$(mktemp -d) && rm -rf "$tmp"' } },
    context(workspace),
  );

  assert.equal(result.block, true);
  assert.match(result.reason, /tmp=\$\(mktemp -d\)/);
});

test("does not remember an approved automatic mktemp root", async (t) => {
  const { workspace, agentDir } = await fixture(t);
  await writeConfig(join(workspace, ".omp"), { temporary: { allowOwned: false } });
  const handler = registerHandler(agentDir);
  const prompts = [];

  const approved = await handler(
    { toolName: "bash", input: { command: 'tmp=$(mktemp -d); rmdir "$tmp"' } },
    context(workspace, { hasUI: true, approve: true, prompts }),
  );
  const laterWrite = await handler(
    { toolName: "write", input: { path: join(tmpdir(), "workspace-write-guard-probe"), content: "blocked" } },
    context(workspace),
  );

  assert.equal(approved, undefined);
  assert.equal(prompts.length, 1);
  assert.doesNotMatch(prompts[0].body, /Remember for this OMP process/);
  assert.equal(laterWrite.block, true);
});

test("hard-blocks git push without prompting", async (t) => {
  const { workspace } = await fixture(t);
  const handler = registerHandler();
  const prompts = [];
  const commands = [
    "git push",
    "git push origin main",
    "git -C . push --force",
    "git -c advice.detachedHead=false push",
    "git --git-dir .git push",
    "sudo git push",
    "git status && git push",
  ];

  for (const command of commands) {
    const result = await handler(
      { toolName: "bash", input: { command } },
      context(workspace, { hasUI: true, approve: true, prompts }),
    );
    assert.equal(result.block, true, command);
    assert.equal(result.reason, "git push is blocked by workspace write guard configuration", command);
  }
  assert.equal(prompts.length, 0);
});

test("blocks explicit Bash writes outside the workspace", async (t) => {
  const { workspace, outside } = await fixture(t);
  const handler = registerHandler();
  const commands = [
    `touch ${join(outside, "touch.txt")}`,
    `printf ok > ${join(outside, "redirect.txt")}`,
    `cd ${outside} && mkdir nested`,
    "git -C ../outside add .",
    `git init -b main ${join(outside, "init-short")}`,
    `git init --initial-branch=main ${join(outside, "init-long")}`,
    `git init --separate-git-dir ${join(outside, "git-data")} local-worktree`,
    `git clone --depth 1 https://example.invalid/repo ${join(outside, "clone")}`,
    `git --git-dir ${join(outside, "repo.git")} add .`,
    `git --git-dir=${join(outside, "repo-inline.git")} add .`,
    `cp source.txt ${join(outside, "copy.txt")}`,
  ];

  for (const command of commands) {
    const result = await handler({ toolName: "bash", input: { command } }, context(workspace));
    assert.equal(result.block, true, command);
    assert.match(result.reason, /Write outside workspace blocked/, command);
  }
});

test("reuses an approved directory for Bash targets", async (t) => {
  const { workspace, outside } = await fixture(t);
  const handler = registerHandler();
  const prompts = [];

  const approved = await handler(
    { toolName: "bash", input: { command: `touch ${join(outside, "first.txt")}` } },
    context(workspace, { hasUI: true, approve: true, prompts }),
  );
  const cached = await handler(
    { toolName: "bash", input: { command: `printf ok > ${join(outside, "nested", "second.txt")}` } },
    context(workspace),
  );

  assert.equal(approved, undefined);
  assert.equal(cached, undefined);
  assert.equal(prompts.length, 1);
});

test("owns a newly created temporary namespace for its lifecycle", async (t) => {
  const { root, workspace, agentDir } = await fixture(t);
  const { call, result } = registerLifecycleHandlers(agentDir);
  await writeConfig(join(workspace, ".omp"), { temporary: { root: join(root, "temporary"), allowAll: false } });
  const temporary = join(root, "temporary", "omp-owned-probe");
  t.after(() => rm(temporary, { recursive: true, force: true }));

  const creation = await call(
    { toolCallId: "create-temp", toolName: "bash", input: { command: `mkdir ${temporary}` } },
    context(workspace),
  );
  await mkdir(temporary);
  await result({ toolCallId: "create-temp", toolName: "bash", isError: false, content: [] });

  const update = await call(
    { toolCallId: "update-temp", toolName: "write", input: { path: join(temporary, "file.txt"), content: "ok" } },
    context(workspace),
  );
  const deletion = await call(
    { toolCallId: "delete-temp", toolName: "bash", input: { command: `rm -rf ${temporary}` } },
    context(workspace),
  );

  assert.equal(creation, undefined);
  assert.equal(update, undefined);
  assert.equal(deletion, undefined);
});

test("owns a temporary namespace reported by mktemp", async (t) => {
  const { root, workspace, agentDir } = await fixture(t);
  const temporaryRoot = join(root, "temporary");
  const template = join(temporaryRoot, "ruff-env-test.XXXXXX");
  const created = join(temporaryRoot, "ruff-env-test.aB3xY9");
  await writeConfig(join(workspace, ".omp"), { temporary: { root: temporaryRoot, allowAll: false } });
  const { call, result } = registerLifecycleHandlers(agentDir);

  const creation = await call(
    { toolCallId: "mktemp-create", toolName: "bash", input: { command: `command mktemp -d ${template}` } },
    context(workspace),
  );
  await mkdir(created);
  await result({
    toolCallId: "mktemp-create",
    toolName: "bash",
    input: {},
    isError: false,
    content: [{ type: "text", text: `${created}\n` }],
  });

  const update = await call(
    { toolCallId: "update-mktemp", toolName: "write", input: { path: join(created, "file.txt"), content: "ok" } },
    context(workspace),
  );
  const deletion = await call(
    { toolCallId: "delete-mktemp", toolName: "bash", input: { command: `rm -rf ${created}` } },
    context(workspace),
  );

  assert.equal(creation, undefined);
  assert.equal(update, undefined);
  assert.equal(deletion, undefined);
});

test("does not claim failed, existing, unreported, mismatched, or external mktemp paths", async (t) => {
  const { root, workspace, outside, agentDir } = await fixture(t);
  const temporaryRoot = join(root, "temporary");
  const template = join(temporaryRoot, "ruff-env-test.XXXXXX");
  const existing = join(temporaryRoot, "ruff-env-test.Exist1");
  const failed = join(temporaryRoot, "ruff-env-test.Failed");
  const unreported = join(temporaryRoot, "ruff-env-test.Silent");
  const mismatched = join(temporaryRoot, "other-temp.aB3xY9");
  await mkdir(existing, { recursive: true });
  await writeConfig(join(workspace, ".omp"), { temporary: { root: temporaryRoot, allowAll: false } });
  const { call, result } = registerLifecycleHandlers(agentDir);

  await call(
    { toolCallId: "mktemp-existing", toolName: "bash", input: { command: `mktemp -d ${template}` } },
    context(workspace),
  );
  await result({
    toolCallId: "mktemp-existing",
    toolName: "bash",
    input: {},
    isError: false,
    content: [{ type: "text", text: existing }],
  });

  await call(
    { toolCallId: "mktemp-failed", toolName: "bash", input: { command: `mktemp -d ${template}` } },
    context(workspace),
  );
  await mkdir(failed);
  await result({
    toolCallId: "mktemp-failed",
    toolName: "bash",
    input: {},
    isError: true,
    content: [{ type: "text", text: failed }],
  });

  await call(
    { toolCallId: "mktemp-unreported", toolName: "bash", input: { command: `mktemp -d ${template}` } },
    context(workspace),
  );
  await mkdir(unreported);
  await result({
    toolCallId: "mktemp-unreported",
    toolName: "bash",
    input: {},
    isError: false,
    content: [{ type: "text", text: "done" }],
  });

  await call(
    { toolCallId: "mktemp-mismatched", toolName: "bash", input: { command: `mktemp -d ${template}` } },
    context(workspace),
  );
  await mkdir(mismatched);
  await result({
    toolCallId: "mktemp-mismatched",
    toolName: "bash",
    input: {},
    isError: false,
    content: [{ type: "text", text: mismatched }],
  });

  const implicitCreation = await call(
    { toolCallId: "mktemp-implicit", toolName: "bash", input: { command: "mktemp -t ruff-env-test.XXXXXX" } },
    context(workspace),
  );

  const existingDeletion = await call(
    { toolCallId: "delete-existing-mktemp", toolName: "bash", input: { command: `rm -rf ${existing}` } },
    context(workspace),
  );
  const failedDeletion = await call(
    { toolCallId: "delete-failed-mktemp", toolName: "bash", input: { command: `rm -rf ${failed}` } },
    context(workspace),
  );
  const unreportedDeletion = await call(
    { toolCallId: "delete-unreported-mktemp", toolName: "bash", input: { command: `rm -rf ${unreported}` } },
    context(workspace),
  );
  const mismatchedDeletion = await call(
    { toolCallId: "delete-mismatched-mktemp", toolName: "bash", input: { command: `rm -rf ${mismatched}` } },
    context(workspace),
  );
  const externalCreation = await call(
    {
      toolCallId: "mktemp-external",
      toolName: "bash",
      input: { command: `mktemp -d ${join(outside, "ruff-env-test.XXXXXX")}` },
    },
    context(workspace),
  );

  assert.equal(existingDeletion.block, true);
  assert.equal(failedDeletion.block, true);
  assert.equal(unreportedDeletion.block, true);
  assert.equal(mismatchedDeletion.block, true);
  assert.equal(implicitCreation.block, true);
  assert.equal(externalCreation.block, true);
});

test("owns a temporary namespace reported by eval", async (t) => {
  const { root, workspace, agentDir } = await fixture(t);
  const created = join(root, "temporary", "set-omp-test");
  await writeConfig(join(workspace, ".omp"), { temporary: { root: join(root, "temporary"), allowAll: false } });
  t.after(() => rm(created, { recursive: true, force: true }));
  const { call, result } = registerLifecycleHandlers(agentDir);

  const execution = await call(
    { toolCallId: "eval-create-temp", toolName: "eval", input: { language: "python", code: "tempfile.mkdtemp()" } },
    context(workspace),
  );
  await mkdir(created);
  await result({
    toolCallId: "eval-create-temp",
    toolName: "eval",
    input: {},
    isError: false,
    content: [{ type: "text", text: created }],
  });

  const update = await call(
    { toolCallId: "update-eval-temp", toolName: "write", input: { path: join(created, "file.txt"), content: "ok" } },
    context(workspace),
  );
  const deletion = await call(
    { toolCallId: "delete-eval-temp", toolName: "bash", input: { command: `rm -rf ${created}` } },
    context(workspace),
  );

  assert.equal(execution, undefined);
  assert.equal(update, undefined);
  assert.equal(deletion, undefined);
});

test("does not claim pre-existing, failed, or unreported eval temporary namespaces", async (t) => {
  const { root, workspace, agentDir } = await fixture(t);
  const temporaryRoot = join(root, "temporary");
  const existing = join(temporaryRoot, "existing");
  const failed = join(temporaryRoot, "failed");
  const unreported = join(temporaryRoot, "unreported");
  await mkdir(existing, { recursive: true });
  await writeConfig(join(workspace, ".omp"), { temporary: { root: temporaryRoot, allowAll: false } });
  const { call, result } = registerLifecycleHandlers(agentDir);

  await call(
    { toolCallId: "eval-failed-temp", toolName: "eval", input: { language: "python", code: "raise RuntimeError()" } },
    context(workspace),
  );
  await mkdir(failed);
  await result({
    toolCallId: "eval-failed-temp",
    toolName: "eval",
    input: {},
    isError: true,
    content: [],
  });

  await call(
    { toolCallId: "eval-unreported-temp", toolName: "eval", input: { language: "python", code: "print('done')" } },
    context(workspace),
  );
  await mkdir(unreported);
  await result({
    toolCallId: "eval-unreported-temp",
    toolName: "eval",
    input: {},
    isError: false,
    content: [{ type: "text", text: "done" }],
  });

  const existingDeletion = await call(
    { toolCallId: "delete-existing-temp", toolName: "bash", input: { command: `rm -rf ${existing}` } },
    context(workspace),
  );
  const failedDeletion = await call(
    { toolCallId: "delete-failed-eval-temp", toolName: "bash", input: { command: `rm -rf ${failed}` } },
    context(workspace),
  );
  const unreportedDeletion = await call(
    { toolCallId: "delete-unreported-eval-temp", toolName: "bash", input: { command: `rm -rf ${unreported}` } },
    context(workspace),
  );

  assert.equal(existingDeletion.block, true);
  assert.equal(failedDeletion.block, true);
  assert.equal(unreportedDeletion.block, true);
});

test("does not claim existing or unsuccessfully created temporary namespaces", async (t) => {
  const { root, workspace, outside, agentDir } = await fixture(t);
  await writeConfig(join(workspace, ".omp"), { temporary: { root: join(root, "temporary"), allowAll: false } });
  const { call, result } = registerLifecycleHandlers(agentDir);
  const failed = join(root, "temporary", "omp-failed-probe");

  const existingWrite = await call(
    { toolCallId: "existing-temp", toolName: "bash", input: { command: `touch ${join(outside, "file.txt")}` } },
    context(workspace),
  );
  const failedCreation = await call(
    { toolCallId: "failed-temp", toolName: "write", input: { path: join(failed, "file.txt"), content: "no" } },
    context(workspace),
  );
  await result({ toolCallId: "failed-temp", toolName: "write", isError: true, content: [] });
  const deleteFailed = await call(
    { toolCallId: "delete-failed", toolName: "bash", input: { command: `rm -rf ${failed}` } },
    context(workspace),
  );

  assert.equal(existingWrite.block, true);
  assert.equal(failedCreation, undefined);
  assert.equal(deleteFailed.block, true);
});
