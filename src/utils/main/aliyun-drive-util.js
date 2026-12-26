const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");

const DEFAULT_API_BASE = "https://openapi.alipan.com";
const DEFAULT_REMOTE_DIR = "/KoodoReader";
const DEFAULT_PART_SIZE = 20 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60000;
const UPLOAD_TIMEOUT_MS = 300000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

const BOOK_FORMATS = new Set([
  "epub",
  "pdf",
  "txt",
  "mobi",
  "azw3",
  "azw",
  "fb2",
  "umd",
  "cbr",
  "cbz",
  "cbt",
  "cb7",
  "pptx",
  "ppt",
  "xps",
  "oxps",
  "djvu",
  "djv",
  "ofd",
  "md",
  "docx",
  "doc",
  "rtf",
  "caj",
  "html",
  "xml",
  "xhtml",
  "mhtml",
  "htm",
  "kdz",
]);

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

class AliyunDriveError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = "AliyunDriveError";
    if (status) this.status = status;
    if (code) this.code = code;
  }
}

const cleanRemoteDir = (value) => {
  let dir = String(value === undefined || value === null ? "" : value)
    .trim()
    .replace(/\\/g, "/");
  if (!dir) dir = DEFAULT_REMOTE_DIR;
  if (!dir.startsWith("/")) dir = "/" + dir;
  const parts = dir.split("/").filter(Boolean);
  if (parts.some((part) => part === "." || part === ".." || part.includes("\0"))) {
    throw new Error(`Invalid Aliyun Drive directory: ${value}`);
  }
  return "/" + parts.join("/");
};

const cleanRelativePath = (value) => {
  const normalized = String(value === undefined || value === null ? "" : value)
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  if (!normalized) return "";
  const parts = normalized.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.includes("\0"))) {
    throw new Error(`Invalid Aliyun Drive path: ${value}`);
  }
  return parts.join("/");
};

const joinRemotePath = (baseDir, relativePath) => {
  const base = cleanRemoteDir(baseDir);
  const rel = cleanRelativePath(relativePath);
  if (!rel) return base;
  return base === "/" ? `/${rel}` : `${base}/${rel}`;
};

const cleanFileName = (value) => {
  const relative = cleanRelativePath(value);
  if (!relative || relative.includes("/")) {
    throw new Error(`Invalid Aliyun Drive file name: ${value}`);
  }
  return relative;
};

const sha1Hex = (buffer) =>
  crypto.createHash("sha1").update(buffer).digest("hex");
const md5Hex = (value) =>
  crypto.createHash("md5").update(value).digest("hex");

const getProofCode = (buffer, accessToken) => {
  if (!buffer || buffer.length === 0) return "";
  const hash = md5Hex(accessToken || "");
  const index = Number(BigInt("0x" + hash.slice(0, 16)) % BigInt(buffer.length));
  const end = Math.min(index + 8, buffer.length);
  return buffer.subarray(index, end).toString("base64");
};

const decodeJwtExpiry = (token) => {
  try {
    const segments = String(token || "").split(".");
    if (segments.length !== 3) return 0;
    const payload = JSON.parse(
      Buffer.from(segments[1], "base64url").toString("utf8")
    );
    return payload && payload.exp ? Number(payload.exp) * 1000 : 0;
  } catch (error) {
    return 0;
  }
};

const normalizeApiBase = (value) =>
  String(value || DEFAULT_API_BASE).trim().replace(/\/+$/, "");

const isSupportedBookName = (name) => {
  const ext = String(name || "").split(".").pop().toLowerCase();
  return BOOK_FORMATS.has(ext);
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class AliyunDriveSyncUtil {
  constructor(config = {}) {
    this.config = config || {};
    this.service = "aliyun";
    this.storagePath = this.config.storagePath || "";
    this.apiBase = normalizeApiBase(this.config.apiBase);
    this.remoteDir = cleanRemoteDir(this.config.remoteDir);
    this.partSizeBytes =
      Number(this.config.partSizeBytes) > 0
        ? Number(this.config.partSizeBytes)
        : DEFAULT_PART_SIZE;
    this.taskQueue = new SyncTaskQueue();
    this.driveId = "";
    this.driveIdPromise = null;
    this.refreshPromise = null;
    this._queue = Promise.resolve();
  }

  runExclusive(fn) {
    const result = this._queue.then(fn, fn);
    this._queue = result.catch(() => {});
    return result;
  }

  getServiceConfig() {
    return {
      service: "aliyun",
      remoteDir: this.remoteDir,
      apiBase: this.apiBase,
      clientId: String(this.config.clientId || "").trim(),
      clientSecret: String(this.config.clientSecret || "").trim(),
      redirectUri: String(this.config.redirectUri || "").trim(),
      refreshToken: String(this.config.refreshToken || "").trim(),
      accessToken: String(this.config.accessToken || "").trim(),
      expiresAt: Number(this.config.expiresAt || 0),
    };
  }

  async persistTokens() {
    if (typeof this.config.onTokenUpdate === "function") {
      try {
        await this.config.onTokenUpdate(this.getServiceConfig());
      } catch (error) {
        console.error(
          "[AliyunDrive] Failed to persist refreshed token:",
          error instanceof Error ? error.message : String(error)
        );
      }
    }
  }

  getExpiresAt() {
    const raw = Number(this.config.expiresAt || 0);
    if (raw > 0) return raw;
    return decodeJwtExpiry(this.config.accessToken);
  }

  canRefresh() {
    return Boolean(
      this.config.refreshToken &&
        this.config.clientId &&
        this.config.clientSecret
    );
  }

  async rawTokenRequest(body) {
    const url = `${this.apiBase}/oauth/access_token`;
    let response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new AliyunDriveError(`Aliyun Drive token request failed: ${message}`);
    }
    const text = await response.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch (error) {
      data = {};
    }
    if (!response.ok || data.code || !data.access_token) {
      const message =
        data.message ||
        data.error_description ||
        data.error ||
        `HTTP ${response.status}`;
      throw new AliyunDriveError(
        `Aliyun Drive token request failed: ${message}`,
        response.status,
        data.code || data.error
      );
    }
    return data;
  }

  async refreshAccessToken() {
    if (this.refreshPromise) return this.refreshPromise;
    if (!this.canRefresh()) {
      throw new AliyunDriveError(
        "Aliyun Drive refresh token requires Client ID and Client Secret"
      );
    }
    this.refreshPromise = (async () => {
      const data = await this.rawTokenRequest({
        client_id: String(this.config.clientId || "").trim(),
        client_secret: String(this.config.clientSecret || "").trim(),
        grant_type: "refresh_token",
        refresh_token: String(this.config.refreshToken || "").trim(),
      });
      this.config.accessToken = data.access_token;
      if (data.refresh_token) {
        this.config.refreshToken = data.refresh_token;
      }
      const expiresIn = Number(data.expires_in || 0);
      this.config.expiresAt =
        expiresIn > 0
          ? Date.now() + expiresIn * 1000
          : decodeJwtExpiry(data.access_token) || Date.now() + 3600 * 1000;
      await this.persistTokens();
      return this.config.accessToken;
    })().finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  async ensureAccessToken(force = false) {
    if (
      !force &&
      this.config.accessToken &&
      this.getExpiresAt() > Date.now() + 60 * 1000
    ) {
      return this.config.accessToken;
    }
    if (this.canRefresh() && (force || !this.config.accessToken || this.getExpiresAt() <= Date.now() + 60 * 1000)) {
      await this.refreshAccessToken();
      return this.config.accessToken;
    }
    if (this.config.accessToken) {
      return this.config.accessToken;
    }
    throw new AliyunDriveError(
      "Aliyun Drive is not configured. Provide a Refresh Token with Client ID/Secret or an Access Token."
    );
  }

  isNotFoundError(error) {
    if (!error) return false;
    const status = Number(error.status || 0);
    if (status === 404) return true;
    const code = String(error.code || "");
    const message = String(error.message || "");
    return (
      /not[_ .-]?found|file.*not.*exist|folder.*not.*exist/i.test(code) ||
      /file not found|folder not found|path not found|does not exist/i.test(message) ||
      /NotFound/i.test(code)
    );
  }

  formatError(error) {
    if (!error) return "Unknown Aliyun Drive error";
    if (error instanceof AliyunDriveError) return error.message;
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return "Aliyun Drive request timed out";
    }
    return error instanceof Error ? error.message : String(error);
  }

  async request(apiPath, body, options = {}) {
    const method = options.method || "POST";
    const retryAuth = options.retryAuth !== false;
    const timeout = options.timeout || REQUEST_TIMEOUT_MS;
    const token = await this.ensureAccessToken();
    const url = `${this.apiBase}${apiPath}`;
    let response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw new AliyunDriveError(`Aliyun Drive request timed out: ${apiPath}`);
      }
      throw new AliyunDriveError(`Aliyun Drive network error: ${message}`);
    }
    const text = await response.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch (error) {
      data = {};
    }
    if (response.status === 401 && retryAuth && this.canRefresh()) {
      await this.refreshAccessToken();
      return this.request(apiPath, body, { ...options, retryAuth: false });
    }
    if (!response.ok || (data && data.code)) {
      const message =
        data.message ||
        data.msg ||
        data.error ||
        `HTTP ${response.status}`;
      throw new AliyunDriveError(
        `Aliyun Drive API error (${apiPath}): ${message}`,
        response.status,
        data.code
      );
    }
    return data;
  }

  async getDriveId() {
    if (this.driveId) return this.driveId;
    if (this.driveIdPromise) return this.driveIdPromise;
    this.driveIdPromise = (async () => {
      const data = await this.request("/adrive/v1.0/user/getDriveInfo", {});
      const driveId = data && data.default_drive_id;
      if (!driveId) {
        throw new AliyunDriveError(
          "Unable to resolve the default Aliyun Drive ID"
        );
      }
      this.driveId = driveId;
      return driveId;
    })().finally(() => {
      this.driveIdPromise = null;
    });
    return this.driveIdPromise;
  }

  async getFileByPath(absolutePath) {
    const driveId = await this.getDriveId();
    return this.request("/adrive/v1.0/openFile/get_by_path", {
      drive_id: driveId,
      file_path: cleanRemoteDir(absolutePath),
    });
  }

  async getFolderIdByPath(absolutePath, create = false) {
    const normalized = cleanRemoteDir(absolutePath);
    const driveId = await this.getDriveId();
    if (normalized === "/") return "root";
    try {
      const direct = await this.request("/adrive/v1.0/openFile/get_by_path", {
        drive_id: driveId,
        file_path: normalized,
      });
      if (direct && direct.file_id) return direct.file_id;
    } catch (error) {
      if (!this.isNotFoundError(error)) throw error;
    }
    const segments = normalized.split("/").filter(Boolean);
    let parentId = "root";
    let currentPath = "";
    for (const segment of segments) {
      currentPath += "/" + segment;
      try {
        const result = await this.request("/adrive/v1.0/openFile/get_by_path", {
          drive_id: driveId,
          file_path: currentPath,
        });
        if (result && result.file_id) {
          parentId = result.file_id;
          continue;
        }
      } catch (error) {
        if (!this.isNotFoundError(error)) throw error;
      }
      if (!create) return null;
      try {
        const created = await this.request("/adrive/v1.0/openFile/create", {
          drive_id: driveId,
          parent_file_id: parentId,
          name: segment,
          type: "folder",
          check_name_mode: "refuse",
        });
        parentId = created.file_id;
      } catch (error) {
        // A concurrent device may have just created the directory.
        try {
          const existing = await this.request(
            "/adrive/v1.0/openFile/get_by_path",
            { drive_id: driveId, file_path: currentPath }
          );
          if (existing && existing.file_id) {
            parentId = existing.file_id;
            continue;
          }
        } catch (innerError) {
          // fall through to the original error
        }
        throw error;
      }
    }
    return parentId;
  }

  async ensureRemoteBaseDir() {
    const id = await this.getFolderIdByPath(this.remoteDir, true);
    if (!id) {
      throw new AliyunDriveError(
        `Unable to create Aliyun Drive folder: ${this.remoteDir}`
      );
    }
    return id;
  }

  async listFolderItems(parentFileId) {
    const driveId = await this.getDriveId();
    const items = [];
    let marker = "";
    for (let page = 0; page < 1000; page++) {
      const data = await this.request("/adrive/v1.0/openFile/list", {
        drive_id: driveId,
        parent_file_id: parentFileId,
        marker: marker || undefined,
        limit: 100,
      });
      const pageItems = Array.isArray(data.items) ? data.items : [];
      for (const item of pageItems) {
        if (!item || item.trashed === true) continue;
        if (item.punish_flag === 2) continue;
        items.push(item);
      }
      marker = data.next_marker || "";
      if (!marker) break;
    }
    return items;
  }

  remoteFolderForType(type) {
    const cleanType = String(type || "book")
      .replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, "");
    if (!cleanType || cleanType === "book") {
      return this.remoteDir;
    }
    if (cleanType === "cover") {
      return joinRemotePath(this.remoteDir, ".covers");
    }
    return joinRemotePath(this.remoteDir, cleanType);
  }

  async listNamedFiles(type, folderPath, filterBookExtensions) {
    const folderId = await this.getFolderIdByPath(folderPath, false);
    if (!folderId) return [];
    const items = await this.listFolderItems(folderId);
    return items
      .filter((item) => item && item.type === "file" && item.name)
      .filter((item) => !filterBookExtensions || isSupportedBookName(item.name))
      .map((item) => item.name);
  }

  resolveLocalPath(type, localName) {
    if (!this.storagePath) {
      throw new Error("Missing storagePath for Aliyun Drive sync");
    }
    const root = path.resolve(this.storagePath);
    const target = path.resolve(
      root,
      String(type || ""),
      String(localName || "")
    );
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new Error(
        `Refusing to access path outside data directory: ${localName}`
      );
    }
    return target;
  }

  resolveStorageFilePath(relativePath) {
    if (!this.storagePath) {
      throw new Error("Missing storagePath for Aliyun Drive sync");
    }
    const root = path.resolve(this.storagePath);
    const target = path.resolve(root, String(relativePath || ""));
    if (!target.startsWith(root + path.sep)) {
      throw new Error(
        `Refusing to access path outside data directory: ${relativePath}`
      );
    }
    return target;
  }

  async getRemoteFileByType(type, remoteName) {
    const folderPath = this.remoteFolderForType(type);
    const relativeName = cleanRelativePath(remoteName);
    if (!relativeName) {
      throw new Error(`Invalid Aliyun Drive file name: ${remoteName}`);
    }
    const absolutePath = joinRemotePath(folderPath, relativeName);
    try {
      const data = await this.getFileByPath(absolutePath);
      if (data && data.file_id && data.type !== "folder") {
        return data;
      }
      return null;
    } catch (error) {
      if (this.isNotFoundError(error)) return null;
      throw error;
    }
  }

  async getDownloadUrl(fileId) {
    const driveId = await this.getDriveId();
    const data = await this.request("/adrive/v1.0/openFile/getDownloadUrl", {
      drive_id: driveId,
      file_id: fileId,
      expire_sec: 14400,
    });
    if (!data || !data.url) {
      throw new AliyunDriveError("Aliyun Drive did not return a download URL");
    }
    return data.url;
  }

  async streamDownloadToFile(url, destination) {
    this.taskQueue.setDownloadedSize(0);
    await fsp.mkdir(path.dirname(destination), { recursive: true });
    const tempPath = `${destination}.part-${process.pid}-${Date.now()}`;
    let response;
    try {
      response = await fetch(url, {
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new AliyunDriveError(`Aliyun Drive download failed: ${message}`);
    }
    if (!response.ok) {
      throw new AliyunDriveError(
        `Aliyun Drive download failed: HTTP ${response.status}`
      );
    }
    let fileHandle;
    try {
      fileHandle = await fsp.open(tempPath, "w");
      let downloaded = 0;
      if (response.body && typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.length) {
            await fileHandle.write(value);
            downloaded += value.length;
            this.taskQueue.setDownloadedSize(downloaded);
          }
        }
      } else {
        const buffer = Buffer.from(await response.arrayBuffer());
        await fileHandle.write(buffer);
        downloaded = buffer.length;
        this.taskQueue.setDownloadedSize(downloaded);
      }
      await fileHandle.close();
      fileHandle = null;
      await fsp.rename(tempPath, destination);
      return downloaded;
    } catch (error) {
      if (fileHandle) {
        try {
          await fileHandle.close();
        } catch (closeError) {
          // ignore cleanup failure
        }
      }
      try {
        await fsp.rm(tempPath, { force: true });
      } catch (cleanupError) {
        // ignore cleanup failure
      }
      throw error;
    }
  }

  async isExist(fileName, type) {
    const names = await this.listFiles(type);
    const target = String(fileName || "");
    if (!target) return false;
    const matched = names.find(
      (name) =>
        name === target ||
        name.startsWith(target + ".") ||
        name.includes(target)
    );
    return matched || false;
  }

  async listFiles(type) {
    const folderPath = this.remoteFolderForType(type);
    return this.listNamedFiles(
      type,
      folderPath,
      String(type || "book") === "book"
    );
  }

  async listPickerFiles(relativePath) {
    const rel = cleanRelativePath(relativePath);
    const absolutePath = rel
      ? joinRemotePath(this.remoteDir, rel)
      : this.remoteDir;
    const folderId = await this.getFolderIdByPath(absolutePath, false);
    if (!folderId) return [];
    const items = await this.listFolderItems(folderId);
    return items
      .map((item) => ({
        name: item.name,
        size: Number(item.size) || 0,
        type: item.type === "folder" ? "folder" : "file",
        modified: item.updated_at || item.modified || "",
      }))
      .sort((a, b) => {
        if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
        return String(a.name).localeCompare(String(b.name));
      });
  }

  async downloadRemoteFileToPath(relativeSourcePath, destinationPath) {
    this.taskQueue.totalTasks++;
    try {
      return await this.runExclusive(async () => {
        const rel = cleanRelativePath(relativeSourcePath);
        if (!rel) {
          throw new Error("Missing Aliyun Drive source path");
        }
        const absolutePath = joinRemotePath(this.remoteDir, rel);
        const file = await this.getFileByPath(absolutePath).catch((error) => {
          if (this.isNotFoundError(error)) return null;
          throw error;
        });
        if (!file || !file.file_id) {
          throw new Error(`File not found in Aliyun Drive: ${rel}`);
        }
        const url = await this.getDownloadUrl(file.file_id);
        const destination = this.resolveStorageFilePath(destinationPath);
        await this.streamDownloadToFile(url, destination);
        this.taskQueue.completedTasks++;
        return true;
      });
    } catch (error) {
      this.taskQueue.hasFailedTasks = true;
      throw error;
    }
  }

  async downloadFile(remoteName, localName, type) {
    this.taskQueue.totalTasks++;
    try {
      return await this.runExclusive(async () => {
        const remoteFile = await this.getRemoteFileByType(type, remoteName);
        if (!remoteFile) return false;
        const url = await this.getDownloadUrl(remoteFile.file_id);
        const destination = this.resolveLocalPath(type, localName);
        await this.streamDownloadToFile(url, destination);
        this.taskQueue.completedTasks++;
        return true;
      });
    } catch (error) {
      this.taskQueue.hasFailedTasks = true;
      throw error;
    }
  }

  async findRemoteFileByName(folderId, name) {
    const driveId = await this.getDriveId();
    const items = await this.listFolderItems(folderId);
    const matches = items.filter(
      (item) => item && item.type === "file" && item.name === name
    );
    return { driveId, matches };
  }

  async trashFile(driveId, fileId) {
    await this.request("/adrive/v1.0/openFile/recyclebin/trash", {
      drive_id: driveId,
      file_id: fileId,
    });
  }

  async uploadBufferToFolder(buffer, folderId, fileName) {
    const driveId = await this.getDriveId();
    const accessToken = await this.ensureAccessToken();
    const partCount = Math.max(1, Math.ceil(buffer.length / this.partSizeBytes || 0));
    const partSize = this.partSizeBytes;
    const sha1 = sha1Hex(buffer);
    const proof = getProofCode(buffer, accessToken);
    const now = new Date();
    const nowString = now.toISOString().replace(/\.\d{3}Z$/, ".000Z");
    const createBody = {
      drive_id: driveId,
      parent_file_id: folderId,
      name: fileName,
      type: "file",
      check_name_mode: "ignore",
      local_modified_at: nowString,
      local_created_at: nowString,
      size: buffer.length,
      content_hash: sha1,
      content_hash_name: "sha1",
      proof_version: "v1",
      proof_code: proof,
      part_info_list: Array.from({ length: partCount }, (_, index) => ({
        part_number: index + 1,
      })),
    };
    const created = await this.request("/adrive/v1.0/openFile/create", createBody);
    const fileId = created.file_id;
    const uploadId = created.upload_id;
    if (!fileId) {
      throw new AliyunDriveError("Aliyun Drive did not return a file ID");
    }
    let partInfoList = Array.isArray(created.part_info_list)
      ? created.part_info_list
      : [];
    if (!created.rapid_upload) {
      if (!partInfoList.length || partInfoList.length < partCount) {
        const uploadData = await this.request(
          "/adrive/v1.0/openFile/getUploadUrl",
          {
            drive_id: driveId,
            file_id: fileId,
            upload_id: uploadId,
            part_info_list: Array.from({ length: partCount }, (_, index) => ({
              part_number: index + 1,
            })),
          }
        );
        partInfoList = Array.isArray(uploadData.part_info_list)
          ? uploadData.part_info_list
          : [];
      }
      for (let partIndex = 0; partIndex < partCount; partIndex++) {
        const info = partInfoList[partIndex];
        if (!info || !info.upload_url) {
          throw new AliyunDriveError(
            `Aliyun Drive did not return an upload URL for part ${partIndex + 1}`
          );
        }
        const start = partIndex * partSize;
        const end = Math.min(start + partSize, buffer.length);
        const chunk = buffer.subarray(start, end);
        let lastError;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            const response = await fetch(info.upload_url, {
              method: "PUT",
              body: chunk,
              headers: { "Content-Length": String(chunk.length) },
              signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
            });
            if (response.ok || response.status === 409) {
              lastError = null;
              break;
            }
            lastError = new AliyunDriveError(
              `Aliyun Drive part upload failed: HTTP ${response.status}`
            );
          } catch (error) {
            lastError =
              error instanceof Error
                ? new AliyunDriveError(
                    `Aliyun Drive part upload failed: ${error.message}`
                  )
                : new AliyunDriveError("Aliyun Drive part upload failed");
          }
          if (attempt < 3) await sleep(500 * attempt);
        }
        if (lastError) throw lastError;
      }
    }
    if (uploadId) {
      await this.request("/adrive/v1.0/openFile/complete", {
        drive_id: driveId,
        file_id: fileId,
        upload_id: uploadId,
      });
    }
    return fileId;
  }

  async uploadFile(localName, remoteName, type) {
    this.taskQueue.totalTasks++;
    try {
      return await this.runExclusive(async () => {
        const cleanType = String(type || "book");
        const fileName = cleanFileName(remoteName || localName);
        const localPath = this.resolveLocalPath(cleanType, localName);
        const buffer = await fsp.readFile(localPath);
        const folderPath = this.remoteFolderForType(cleanType);
        const folderId = await this.getFolderIdByPath(folderPath, true);
        if (!folderId) {
          throw new AliyunDriveError(
            `Unable to create Aliyun Drive folder: ${folderPath}`
          );
        }
        const { driveId, matches } = await this.findRemoteFileByName(
          folderId,
          fileName
        );
        for (const item of matches) {
          await this.trashFile(driveId, item.file_id);
        }
        await this.uploadBufferToFolder(buffer, folderId, fileName);
        this.taskQueue.completedTasks++;
        return true;
      });
    } catch (error) {
      console.error(
        "[AliyunDrive] uploadFile failed:",
        this.formatError(error)
      );
      this.taskQueue.hasFailedTasks = true;
      return false;
    }
  }

  async deleteFile(remoteName, type) {
    this.taskQueue.totalTasks++;
    try {
      return await this.runExclusive(async () => {
        const remoteFile = await this.getRemoteFileByType(type, remoteName);
        if (!remoteFile || !remoteFile.file_id) {
          this.taskQueue.completedTasks++;
          return true;
        }
        const driveId = await this.getDriveId();
        await this.trashFile(driveId, remoteFile.file_id);
        this.taskQueue.completedTasks++;
        return true;
      });
    } catch (error) {
      console.error(
        "[AliyunDrive] deleteFile failed:",
        this.formatError(error)
      );
      this.taskQueue.hasFailedTasks = true;
      return false;
    }
  }

  async testConnection() {
    try {
      await this.ensureAccessToken();
      const driveId = await this.getDriveId();
      const folderId = await this.ensureRemoteBaseDir();
      return {
        ok: true,
        message: `Connected to Aliyun Drive (${driveId}), folder ready: ${this.remoteDir} (${folderId})`,
      };
    } catch (error) {
      return {
        ok: false,
        message: this.formatError(error),
      };
    }
  }

  getStats() {
    return this.taskQueue.getStats();
  }

  getDownloadedSize() {
    return this.taskQueue.getDownloadedSize();
  }

  clearQueue() {}

  resetCounters() {
    this.taskQueue.resetCounters();
  }

  async flush() {
    return true;
  }
}

const buildAliyunAuthUrl = ({
  apiBase,
  clientId,
  redirectUri,
  state,
}) => {
  const base = normalizeApiBase(apiBase);
  const params = new URLSearchParams({
    response_type: "code",
    client_id: String(clientId || "").trim(),
    redirect_uri: String(redirectUri || "").trim(),
    scope: "user:base,file:all:read,file:all:write",
  });
  if (state) params.set("state", String(state));
  return `${base}/oauth/authorize?${params.toString()}`;
};

const exchangeAliyunOAuthCode = async ({
  apiBase,
  clientId,
  clientSecret,
  code,
  redirectUri,
}) => {
  const base = normalizeApiBase(apiBase);
  if (!clientId || !clientSecret) {
    throw new AliyunDriveError(
      "Client ID and Client Secret are required to complete OAuth login"
    );
  }
  if (!code) {
    throw new AliyunDriveError("Authorization code is required");
  }
  const response = await fetch(`${base}/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: String(clientId).trim(),
      client_secret: String(clientSecret).trim(),
      grant_type: "authorization_code",
      code: String(code).trim(),
      redirect_uri: String(redirectUri || "").trim(),
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch (error) {
    data = {};
  }
  if (!response.ok || data.code || !data.access_token) {
    const message =
      data.message || data.error_description || data.error || `HTTP ${response.status}`;
    throw new AliyunDriveError(
      `Aliyun Drive authorization failed: ${message}`,
      response.status,
      data.code || data.error
    );
  }
  const expiresIn = Number(data.expires_in || 0);
  const expiresAt =
    expiresIn > 0
      ? Date.now() + expiresIn * 1000
      : decodeJwtExpiry(data.access_token) || Date.now() + 3600 * 1000;
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token || "",
    expires_in: expiresIn,
    expires_at: expiresAt,
  };
};

module.exports = AliyunDriveSyncUtil;
module.exports.AliyunDriveSyncUtil = AliyunDriveSyncUtil;
module.exports.AliyunDriveError = AliyunDriveError;
module.exports.DEFAULT_REMOTE_DIR = DEFAULT_REMOTE_DIR;
module.exports.cleanRemoteDir = cleanRemoteDir;
module.exports.buildAliyunAuthUrl = buildAliyunAuthUrl;
module.exports.exchangeAliyunOAuthCode = exchangeAliyunOAuthCode;
