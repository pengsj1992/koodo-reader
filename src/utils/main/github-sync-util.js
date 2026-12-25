const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");

const GITHUB_API = "https://api.github.com";
const API_VERSION = "2022-11-28";
// GitHub rejects blobs larger than 100MB; keep a safety margin.
const MAX_BLOB_BYTES = 95 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30000;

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

class GitHubApiError extends Error {
  constructor(status, message, code) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
    if (code) this.code = code;
  }
}

const gitBlobSha = (data) =>
  crypto
    .createHash("sha1")
    .update(`blob ${data.length}\0`)
    .update(data)
    .digest("hex");

const encodeBranch = (branch) =>
  String(branch)
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");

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
 * GitHub sync provider for the Electron main process.
 *
 * It mirrors the public surface of Koodo Reader's bundled SyncUtil (local
 * staging through `storagePath`, remote paths `<type>/<name>`) but stores the
 * data in a private GitHub repository using the Git Data API. All mutations
 * made during one sync are buffered and committed atomically by flush().
 */
class GithubSyncUtil {
  constructor(config = {}) {
    this.config = config || {};
    this.service = "github";
    this.storagePath = this.config.storagePath || "";
    this.taskQueue = new SyncTaskQueue();

    const rawRepo = String(
      this.config.repo || this.config.repository || ""
    )
      .trim()
      .replace(/^https?:\/\/github\.com\//, "")
      .replace(/\.git$/, "")
      .replace(/\/+$/, "");
    const parts = rawRepo.split("/");
    this.owner = parts[0] || "";
    this.repo = parts[1] || "";
    this.branch = String(this.config.branch || "main").trim() || "main";
    this.token = String(this.config.token || "").trim();

    this.session = null;
    this.sessionPromise = null;
    this.headCommitSha = "";
    this.baseTreeSha = "";
    this.headCommitDate = "";
    this.files = new Map();
    this.pending = new Map();
    this.blobCache = new Map();
    this.flushPromise = null;
  }

  validateConfig() {
    if (!this.owner || !this.repo || this.owner.includes("/") || !this.token) {
      throw new Error(
        "GitHub sync is missing repository or token configuration"
      );
    }
  }

  async request(method, apiPath, body, options = {}) {
    this.validateConfig();
    const url = `${GITHUB_API}/repos/${encodeURIComponent(
      this.owner
    )}/${encodeURIComponent(this.repo)}${apiPath}`;
    const headers = {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": API_VERSION,
      "User-Agent": "koodo-reader-github-sync",
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const init = {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    };
    if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) {
      init.signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    }
    let response;
    try {
      response = await fetch(url, init);
    } catch (error) {
      throw new GitHubApiError(
        0,
        `GitHub request failed: ${error && error.message ? error.message : error}`
      );
    }
    const text = await response.text();
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
    }
    if (!response.ok) {
      if (options.allowNotFound && response.status === 404) {
        return null;
      }
      let message =
        (payload && payload.message) ||
        `GitHub API request failed with status ${response.status}`;
      if (response.status === 404) {
        message =
          "Repository or branch not found, please check the repository, branch and token permissions";
      }
      let code;
      if (method === "PATCH" && (response.status === 409 || response.status === 422)) {
        code = "GITHUB_REF_CONFLICT";
      }
      if (
        response.status === 403 &&
        response.headers.get("x-ratelimit-remaining") === "0"
      ) {
        throw new GitHubApiError(
          403,
          "GitHub API rate limit exceeded, please retry later",
          "GITHUB_RATE_LIMIT"
        );
      }
      throw new GitHubApiError(response.status, message, code);
    }
    return payload;
  }

  async ensureSession() {
    if (this.session) return;
    if (this.sessionPromise) {
      await this.sessionPromise;
      return;
    }
    this.sessionPromise = this.loadSession().finally(() => {
      this.sessionPromise = null;
    });
    await this.sessionPromise;
  }

  async loadSession() {
    const ref = await this.request(
      "GET",
      `/git/ref/heads/${encodeBranch(this.branch)}`
    );
    if (!ref || !ref.object || !ref.object.sha) {
      throw new GitHubApiError(
        404,
        `Branch "${this.branch}" was not found in ${this.owner}/${this.repo}`
      );
    }
    const commit = await this.request("GET", `/git/commits/${ref.object.sha}`);
    const treeSha = commit.tree.sha;
    const tree = await this.request(
      "GET",
      `/git/trees/${treeSha}?recursive=1`
    );
    let files = new Map();
    if (tree && tree.truncated) {
      files = await this.loadTreeRecursive(treeSha);
    } else {
      for (const entry of (tree && tree.tree) || []) {
        if (entry.type === "blob") {
          files.set(entry.path, { sha: entry.sha, size: entry.size || 0 });
        }
      }
    }
    this.headCommitSha = ref.object.sha;
    this.baseTreeSha = treeSha;
    this.headCommitDate = commit.committer?.date || "";
    this.files = files;
    this.session = true;
  }

  async loadTreeRecursive(treeSha, prefix = "") {
    const result = new Map();
    const tree = await this.request("GET", `/git/trees/${treeSha}`);
    for (const entry of (tree && tree.tree) || []) {
      const entryPath = prefix ? `${prefix}/${entry.path}` : entry.path;
      if (entry.type === "blob") {
        result.set(entryPath, { sha: entry.sha, size: entry.size || 0 });
      } else if (entry.type === "tree") {
        const sub = await this.loadTreeRecursive(entry.sha, entryPath);
        for (const [key, value] of sub) result.set(key, value);
      }
    }
    return result;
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

  visibleEntries() {
    const entries = new Map(this.files);
    for (const [key, change] of this.pending) {
      if (change.kind === "delete") {
        entries.delete(key);
      } else {
        entries.set(key, {
          sha: gitBlobSha(change.data),
          size: change.data.length,
          pending: true,
        });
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
    const meta = this.files.get(relativePath);
    if (!meta) return null;
    if (!this.blobCache.has(meta.sha)) {
      const promise = this.request(
        "GET",
        `/git/blobs/${meta.sha}`
      ).then((blob) => {
        if (!blob) return Buffer.alloc(0);
        if (blob.encoding === "base64") {
          return Buffer.from(String(blob.content || "").replace(/\s/g, ""), "base64");
        }
        return Buffer.from(String(blob.content || ""), "utf8");
      });
      this.blobCache.set(meta.sha, promise);
      promise.catch(() => this.blobCache.delete(meta.sha));
    }
    return await this.blobCache.get(meta.sha);
  }

  async uploadFile(localName, remoteName, type) {
    this.taskQueue.totalTasks++;
    try {
      await this.ensureSession();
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
      console.error("[GitHubSync] uploadFile failed:", error);
      this.taskQueue.hasFailedTasks = true;
      return false;
    }
  }

  async downloadFile(remoteName, localName, type) {
    this.taskQueue.totalTasks++;
    try {
      await this.ensureSession();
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
      console.error("[GitHubSync] downloadFile failed:", error);
      this.taskQueue.hasFailedTasks = true;
      throw error;
    }
  }

  async deleteFile(remoteName, type) {
    this.taskQueue.totalTasks++;
    try {
      await this.ensureSession();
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
      console.error("[GitHubSync] deleteFile failed:", error);
      this.taskQueue.hasFailedTasks = true;
      return false;
    }
  }

  async listFiles(type) {
    await this.ensureSession();
    return this.listTypeNames(type).map((item) => item.name);
  }

  async listFileInfos(type) {
    await this.ensureSession();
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
    await this.ensureSession();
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
    this.session = null;
    this.sessionPromise = null;
    this.headCommitSha = "";
    this.baseTreeSha = "";
    this.headCommitDate = "";
    this.files = new Map();
    this.pending = new Map();
    this.blobCache = new Map();
    this.flushPromise = null;
  }
  getDownloadedSize() {
    return this.taskQueue.getDownloadedSize();
  }

  buildCommitMessage(entries) {
    const now = new Date().toISOString();
    const summary = entries.map(
      (entry) => `${entry.path}${entry.sha === null ? " (delete)" : ""}`
    );
    const shown = summary.slice(0, 50);
    const more =
      summary.length > shown.length
        ? `\n... and ${summary.length - shown.length} more`
        : "";
    return `Koodo Reader sync ${now}\n\n${shown.join("\n")}${more}\n`;
  }

  async flush() {
    if (!this.session && this.pending.size === 0) {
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
    await this.ensureSession();
    if (this.pending.size === 0) return true;

    const entries = [];
    const nextFiles = new Map(this.files);
    for (const [relativePath, change] of this.pending) {
      if (change.kind === "delete") {
        if (this.files.has(relativePath)) {
          entries.push({
            path: relativePath,
            mode: "100644",
            type: "blob",
            sha: null,
          });
        }
        nextFiles.delete(relativePath);
        continue;
      }
      const existing = this.files.get(relativePath);
      const sha = gitBlobSha(change.data);
      if (existing && existing.sha === sha) continue;
      const blob = await this.request("POST", "/git/blobs", {
        content: change.data.toString("base64"),
        encoding: "base64",
      });
      entries.push({
        path: relativePath,
        mode: "100644",
        type: "blob",
        sha: blob.sha,
      });
      nextFiles.set(relativePath, {
        sha: blob.sha,
        size: change.data.length,
      });
    }
    if (entries.length === 0) {
      this.pending.clear();
      return true;
    }
    entries.sort((a, b) => a.path.localeCompare(b.path));

    const tree = await this.request("POST", "/git/trees", {
      base_tree: this.baseTreeSha,
      tree: entries,
    });
    const commit = await this.request("POST", "/git/commits", {
      message: this.buildCommitMessage(entries),
      tree: tree.sha,
      parents: [this.headCommitSha],
    });
    try {
      await this.request(
        "PATCH",
        `/git/refs/heads/${encodeBranch(this.branch)}`,
        { sha: commit.sha, force: false }
      );
    } catch (error) {
      if (
        error instanceof GitHubApiError &&
        (error.code === "GITHUB_REF_CONFLICT" ||
          error.status === 409 ||
          error.status === 422)
      ) {
        error.code = "GITHUB_REF_CONFLICT";
        error.message =
          "GITHUB_REF_CONFLICT: the data repository was updated by another device, please sync again";
        this.resetSession();
      }
      throw error;
    }
    this.headCommitSha = commit.sha;
    this.baseTreeSha = tree.sha;
    this.headCommitDate = commit.committer?.date || new Date().toISOString();
    this.files = nextFiles;
    this.pending.clear();
    this.blobCache.clear();
    return true;
  }
}

module.exports = GithubSyncUtil;
module.exports.GitHubApiError = GitHubApiError;
module.exports.gitBlobSha = gitBlobSha;
