const { execFile } = require("child_process");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");

// GitHub rejects blobs larger than 100MB; keep a safety margin.
const MAX_BLOB_BYTES = 95 * 1024 * 1024;
const GIT_TIMEOUT_MS = 120000;
const GIT_TEST_TIMEOUT_MS = 60000;

class SyncTaskQueue {
  constructor() {
    this.totalTasks = 0;
    this.completedTasks = 0;
    this.runningTasks = 0;
    this.hasFailedTasks = false;
    this.downloadedSize = 0;
  }
  getStats() {
    return {
      total: this.totalTasks,
      completed: this.completedTasks,
      pending: 0,
      running: this.runningTasks,
      hasFailedTasks: this.hasFailedTasks,
    };
  }
  clearQueue() {}
  resetCounters() {
    this.totalTasks = 0;
    this.completedTasks = 0;
    this.hasFailedTasks = false;
    this.downloadedSize = 0;
  }
  getDownloadedSize() {
    return this.downloadedSize;
  }
  setDownloadedSize(size) {
    this.downloadedSize = size;
  }
}

const cleanRemotePath = (value) => {
  const normalized = String(value || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
  if (
    !normalized ||
    normalized.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw new Error(`Invalid repository path: ${value}`);
  }
  return normalized;
};

/**
 * GitHub SSH sync provider for the Electron main process.
 *
 * Uses the local `git` CLI and the user's existing SSH key/agent instead of a
 * fine-grained token or the GitHub API. A small working clone is kept under the
 * Koodo user-data sibling directory; one sync session is committed and pushed
 * as a single atomic commit by flush().
 */
class GithubSshSyncUtil {
  constructor(config = {}) {
    this.config = config || {};
    this.service = "github";
    this.storagePath = this.config.storagePath || "";
    this.taskQueue = new SyncTaskQueue();

    let rawRepo = String(this.config.repo || this.config.repository || "")
      .trim()
      .replace(/^git@github\.com:/, "")
      .replace(/^ssh:\/\/git@github\.com\//, "")
      .replace(/^https?:\/\/github\.com\//, "")
      .replace(/\.git$/, "")
      .replace(/\/+$/, "");
    const parts = rawRepo.split("/");
    this.owner = parts[0] || "";
    this.repo = parts[1] || "";
    this.branch = String(this.config.branch || "main").trim() || "main";
    this.remoteUrl =
      this.config.remoteUrl || `git@github.com:${this.owner}/${this.repo}.git`;

    this.cacheRoot = path.resolve(
      this.config.syncCachePath ||
        path.join(
          path.dirname(this.storagePath || "."),
          ".github-sync-cache"
        )
    );
    const cacheKey = crypto
      .createHash("sha256")
      .update(`${this.remoteUrl}\n${this.branch}`)
      .digest("hex")
      .slice(0, 16);
    this.workdir = path.join(this.cacheRoot, cacheKey);

    this.prepared = false;
    this.preparePromise = null;
    this.flushPromise = null;
    this.headCommitDate = "";
    this.files = new Map();
    this.pending = new Map();
  }

  validateConfig() {
    const validPart = /^[A-Za-z0-9_.-]+$/;
    if (!this.owner || !this.repo || !validPart.test(this.owner) || !validPart.test(this.repo)) {
      throw new Error(
        "GitHub SSH sync is missing a valid repository configuration (owner/repo)"
      );
    }
    if (
      !this.branch ||
      this.branch.startsWith("-") ||
      this.branch.includes("..") ||
      !/^[A-Za-z0-9._/-]+$/.test(this.branch)
    ) {
      throw new Error(`Invalid GitHub branch name: ${this.branch}`);
    }
  }

  gitEnv() {
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    };
    // Fail fast instead of hanging on a passphrase/host-key prompt in the
    // GUI process. Respect an explicit user GIT_SSH_COMMAND if present.
    if (!env.GIT_SSH_COMMAND) {
      env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
    }
    return env;
  }

  runGit(args, options = {}) {
    return new Promise((resolve, reject) => {
      execFile(
        "git",
        args,
        {
          cwd: options.cwd || this.cacheRoot,
          env: this.gitEnv(),
          timeout: options.timeout || GIT_TIMEOUT_MS,
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (error) {
            error.stdout = stdout || "";
            error.stderr = stderr || "";
            reject(error);
            return;
          }
          resolve(stdout || "");
        }
      );
    });
  }

  formatGitError(error, action) {
    const details = String(
      (error && error.stderr) ||
        (error && error.stdout) ||
        (error && error.message) ||
        "unknown error"
    ).trim();
    const exitCode = error && error.code;
    if (exitCode === "ENOENT") {
      return new Error(
        "git command was not found. Install git and make sure it is available in PATH to use SSH sync."
      );
    }
    if (/Permission denied \(publickey\)/i.test(details)) {
      return new Error(
        "SSH authentication failed. Add your local SSH key to GitHub and verify `ssh -T git@github.com` succeeds."
      );
    }
    if (
      /Host key verification failed/i.test(details) ||
      /No .* host key is known/i.test(details)
    ) {
      return new Error(
        "GitHub SSH host key is not trusted yet. Run `ssh -T git@github.com` in a terminal once to add github.com to known_hosts."
      );
    }
    if (
      /couldn't find remote ref|remote ref does not exist|not found|Repository not found|does not appear to be a git repository/i.test(
        details
      )
    ) {
      return new Error(
        `GitHub SSH repository or branch "${this.branch}" was not found: ${this.owner}/${this.repo}`
      );
    }
    if (
      /Could not resolve hostname|Connection timed out|Network is unreachable|Connection refused/i.test(
        details
      )
    ) {
      return new Error(`GitHub SSH network error: ${details}`);
    }
    return new Error(`git ${action} failed: ${details}`);
  }

  async pathExists(target) {
    try {
      await fsp.access(target);
      return true;
    } catch {
      return false;
    }
  }

  resolveLocalPath(type, name) {
    if (!this.storagePath) {
      throw new Error("Missing storagePath for GitHub sync");
    }
    const root = path.resolve(this.storagePath);
    const target = path.resolve(root, String(type || ""), String(name || ""));
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new Error(`Refusing to access path outside data directory: ${name}`);
    }
    return target;
  }

  resolveWorktreePath(relativePath) {
    const root = path.resolve(this.workdir);
    const target = path.resolve(root, relativePath);
    if (!target.startsWith(root + path.sep)) {
      throw new Error(`Refusing to access repository path: ${relativePath}`);
    }
    return target;
  }

  async scanFiles() {
    const result = new Map();
    const walk = async (dir, prefix = "") => {
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name === ".git") continue;
        const relativePath = prefix
          ? `${prefix}/${entry.name}`
          : entry.name;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath, relativePath);
        } else if (entry.isFile()) {
          const stat = await fsp.stat(fullPath);
          result.set(relativePath, { size: stat.size });
        }
      }
    };
    await walk(this.workdir);
    return result;
  }

  async prepare() {
    this.validateConfig();
    await fsp.mkdir(this.cacheRoot, { recursive: true });
    await fsp.mkdir(this.workdir, { recursive: true });
    try {
      const initialized = await this.pathExists(
        path.join(this.workdir, ".git")
      );
      if (!initialized) {
        await this.runGit(["init", "-q"], { cwd: this.workdir });
        await this.runGit(
          ["remote", "add", "origin", this.remoteUrl],
          { cwd: this.workdir }
        );
      } else {
        await this.runGit(
          ["remote", "set-url", "origin", this.remoteUrl],
          { cwd: this.workdir }
        );
      }
      await this.runGit(
        ["config", "user.name", "Koodo Reader Sync"],
        { cwd: this.workdir }
      );
      await this.runGit(
        ["config", "user.email", "koodo-reader-sync@users.noreply.github.com"],
        { cwd: this.workdir }
      );
      await this.runGit(["config", "core.autocrlf", "false"], {
        cwd: this.workdir,
      });
      await this.runGit(["config", "commit.gpgsign", "false"], {
        cwd: this.workdir,
      });
      await this.runGit(
        [
          "fetch",
          "-q",
          "--prune",
          "origin",
          `+refs/heads/${this.branch}:refs/remotes/origin/${this.branch}`,
        ],
        { cwd: this.workdir }
      );
      await this.runGit(
        ["checkout", "-q", "-B", this.branch, `origin/${this.branch}`],
        { cwd: this.workdir }
      );
      await this.runGit(
        ["reset", "--hard", "-q", `origin/${this.branch}`],
        { cwd: this.workdir }
      );
      await this.runGit(["clean", "-qfd"], { cwd: this.workdir });
      this.headCommitDate = (
        await this.runGit(
          ["log", "-1", "--format=%cI", `origin/${this.branch}`],
          { cwd: this.workdir }
        )
      ).trim();
      this.files = await this.scanFiles();
      this.prepared = true;
    } catch (error) {
      throw this.formatGitError(error, "prepare");
    }
  }

  async ensurePrepared() {
    if (this.prepared) return;
    if (this.preparePromise) {
      await this.preparePromise;
      return;
    }
    const promise = this.prepare().finally(() => {
      this.preparePromise = null;
    });
    this.preparePromise = promise;
    await promise;
  }

  async testConnection() {
    try {
      this.validateConfig();
      await fsp.mkdir(this.cacheRoot, { recursive: true });
      await this.runGit(["--version"], {
        cwd: this.cacheRoot,
        timeout: 15000,
      });
      const output = await this.runGit(
        [
          "ls-remote",
          "--heads",
          this.remoteUrl,
          `refs/heads/${this.branch}`,
        ],
        { cwd: this.cacheRoot, timeout: GIT_TEST_TIMEOUT_MS }
      );
      if (!output.trim()) {
        return {
          ok: false,
          message: `Branch "${this.branch}" was not found in ${this.owner}/${this.repo}`,
        };
      }
      return { ok: true, message: "" };
    } catch (error) {
      return {
        ok: false,
        message: this.formatGitError(error, "connection test").message,
      };
    }
  }

  visibleEntries() {
    const entries = new Map(this.files);
    for (const [key, change] of this.pending) {
      if (change.kind === "delete") {
        entries.delete(key);
      } else {
        entries.set(key, { size: change.data.length, pending: true });
      }
    }
    return entries;
  }

  listTypeNames(type) {
    const prefix = `${type}/`;
    const names = [];
    for (const [entryPath, meta] of this.visibleEntries()) {
      if (!entryPath.startsWith(prefix)) continue;
      const name = entryPath.slice(prefix.length);
      if (!name || name.includes("/")) continue;
      names.push({ name, size: meta.size || 0 });
    }
    return names;
  }

  async getRemoteFile(relativePath) {
    const change = this.pending.get(relativePath);
    if (change) {
      if (change.kind === "delete") return null;
      return change.data;
    }
    if (!this.files.has(relativePath)) return null;
    return await fsp.readFile(this.resolveWorktreePath(relativePath));
  }

  async uploadFile(localName, remoteName, type) {
    this.taskQueue.totalTasks++;
    try {
      await this.ensurePrepared();
      const relativePath = cleanRemotePath(`${type}/${remoteName}`);
      const localPath = this.resolveLocalPath(type, localName);
      const data = await fsp.readFile(localPath);
      if (data.length > MAX_BLOB_BYTES) {
        throw new Error(
          `File "${relativePath}" is too large for GitHub (${data.length} bytes, limit ${MAX_BLOB_BYTES})`
        );
      }
      this.pending.set(relativePath, { kind: "put", data });
      this.taskQueue.completedTasks++;
      return true;
    } catch (error) {
      console.error("[GitHubSshSync] uploadFile failed:", error);
      this.taskQueue.hasFailedTasks = true;
      return false;
    }
  }

  async downloadFile(remoteName, localName, type) {
    this.taskQueue.totalTasks++;
    try {
      await this.ensurePrepared();
      const relativePath = cleanRemotePath(`${type}/${remoteName}`);
      const data = await this.getRemoteFile(relativePath);
      if (data === null) {
        return false;
      }
      const localPath = this.resolveLocalPath(type, localName);
      await fsp.mkdir(path.dirname(localPath), { recursive: true });
      const tempPath = `${localPath}.part-${process.pid}-${Date.now()}`;
      await fsp.writeFile(tempPath, data);
      await fsp.rename(tempPath, localPath);
      this.taskQueue.setDownloadedSize(data.length);
      this.taskQueue.completedTasks++;
      return true;
    } catch (error) {
      console.error("[GitHubSshSync] downloadFile failed:", error);
      this.taskQueue.hasFailedTasks = true;
      throw error;
    }
  }

  async deleteFile(remoteName, type) {
    this.taskQueue.totalTasks++;
    try {
      await this.ensurePrepared();
      const relativePath = cleanRemotePath(`${type}/${remoteName}`);
      const pendingPut = this.pending.get(relativePath);
      if (pendingPut && pendingPut.kind === "put") {
        this.pending.delete(relativePath);
        this.taskQueue.completedTasks++;
        return true;
      }
      if (this.files.has(relativePath)) {
        this.pending.set(relativePath, { kind: "delete" });
      }
      this.taskQueue.completedTasks++;
      return true;
    } catch (error) {
      console.error("[GitHubSshSync] deleteFile failed:", error);
      this.taskQueue.hasFailedTasks = true;
      return false;
    }
  }

  async listFiles(type) {
    await this.ensurePrepared();
    return this.listTypeNames(type).map((item) => item.name);
  }

  async listFileInfos(type) {
    await this.ensurePrepared();
    return this.listTypeNames(type).map((item) => ({
      name: item.name,
      size: item.size,
      type: "file",
      modified: this.headCommitDate || "",
    }));
  }

  async isExist(fileName, type) {
    const names = await this.listFiles(type);
    return names.find((name) => name.indexOf(fileName) !== -1) || false;
  }

  async downloadAllFiles() {
    await this.ensurePrepared();
    for (const type of ["book", "config", "cover", "font"]) {
      const names = await this.listFiles(type);
      for (const name of names) {
        await this.downloadFile(name, name, type);
      }
    }
  }

  getAuthUrl() {
    return "";
  }

  getStats() {
    return this.taskQueue.getStats();
  }

  clearQueue() {
    this.resetSession();
  }

  resetCounters() {
    this.taskQueue.resetCounters();
    this.resetSession();
  }

  resetSession() {
    this.prepared = false;
    this.preparePromise = null;
    this.flushPromise = null;
    this.headCommitDate = "";
    this.files = new Map();
    this.pending = new Map();
  }

  getDownloadedSize() {
    return this.taskQueue.getDownloadedSize();
  }

  buildCommitMessage(entries) {
    const now = new Date().toISOString();
    const summary = entries.map(
      (entry) => `${entry.path}${entry.delete ? " (delete)" : ""}`
    );
    const shown = summary.slice(0, 50);
    const more =
      summary.length > shown.length
        ? `\n... and ${summary.length - shown.length} more`
        : "";
    return `Koodo Reader sync ${now}\n\n${shown.join("\n")}${more}\n`;
  }

  async flush() {
    if (!this.prepared && this.pending.size === 0) {
      return true;
    }
    if (this.flushPromise) {
      return await this.flushPromise;
    }
    this.flushPromise = this.flushInternal().finally(() => {
      this.flushPromise = null;
    });
    return await this.flushPromise;
  }

  async flushInternal() {
    if (this.pending.size === 0) return true;
    await this.ensurePrepared();

    const entries = [];
    const nextFiles = new Map(this.files);
    for (const [relativePath, change] of this.pending) {
      const target = this.resolveWorktreePath(relativePath);
      if (change.kind === "delete") {
        if (this.files.has(relativePath)) {
          await fsp.rm(target, { force: true });
          entries.push({ path: relativePath, delete: true });
          nextFiles.delete(relativePath);
        }
        continue;
      }
      const existing = this.files.has(relativePath)
        ? await fsp.readFile(target).catch(() => null)
        : null;
      if (existing && existing.equals(change.data)) continue;
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, change.data);
      entries.push({ path: relativePath });
      nextFiles.set(relativePath, { size: change.data.length });
    }
    if (entries.length === 0) {
      this.pending.clear();
      return true;
    }
    entries.sort((a, b) => a.path.localeCompare(b.path));

    try {
      await this.runGit(["add", "-A"], { cwd: this.workdir });
      const status = (
        await this.runGit(["status", "--porcelain"], { cwd: this.workdir })
      ).trim();
      if (!status) {
        this.pending.clear();
        return true;
      }
      await this.runGit(
        ["commit", "-q", "-m", this.buildCommitMessage(entries)],
        { cwd: this.workdir }
      );
    } catch (error) {
      this.prepared = false;
      throw this.formatGitError(error, "commit");
    }

    try {
      await this.runGit(
        ["push", "-q", "origin", `HEAD:refs/heads/${this.branch}`],
        { cwd: this.workdir }
      );
    } catch (error) {
      const details = `${error.stderr || ""}\n${error.stdout || ""}\n${
        error.message || ""
      }`;
      if (
        /non-fast-forward|fetch first|Updates were rejected|\[rejected\]/i.test(
          details
        )
      ) {
        const conflictError = new Error(
          "GITHUB_REF_CONFLICT: the data repository was updated by another device, please sync again"
        );
        conflictError.code = "GITHUB_REF_CONFLICT";
        this.resetSession();
        throw conflictError;
      }
      this.prepared = false;
      throw this.formatGitError(error, "push");
    }

    this.files = nextFiles;
    this.headCommitDate = new Date().toISOString();
    this.pending.clear();
    return true;
  }
}

module.exports = GithubSshSyncUtil;
