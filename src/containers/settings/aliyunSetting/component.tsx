import { useEffect, useRef, useState } from "react";
import { useTranslation, Trans } from "react-i18next";
import toast from "react-hot-toast";
import { isElectron } from "react-device-detect";
import TokenService from "../../../utils/storage/tokenService";
import {
  getAliyunDocConfig,
  removeCloudConfig,
} from "../../../utils/file/common";
import { openInBrowser, vexComfirmAsync } from "../../../utils/common";
import { useAppStore } from "../../../store/useAppStore";
import "./aliyunSetting.css";

const DEFAULT_REMOTE_DIR = "/KoodoReader";
const ALIYUN_API_BASE = "https://openapi.alipan.com";

type AliyunDocState = {
  configured: boolean;
  loading: boolean;
  remoteDir: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  refreshToken: string;
  accessToken: string;
  expiresAt: number;
  authCode: string;
  loginOpened: boolean;
};

const normalizeRemoteDir = (value: string) => {
  let dir = (value || "").trim().replace(/\\/g, "/");
  if (!dir) dir = DEFAULT_REMOTE_DIR;
  if (!dir.startsWith("/")) dir = "/" + dir;
  const parts = dir.split("/").filter((part) => Boolean(part));
  if (parts.some((part) => part === "." || part === "..")) {
    return "";
  }
  return "/" + parts.join("/");
};

const AliyunDriveSetting = () => {
  const { t } = useTranslation();
  const handleSetting = useAppStore((s) => s.handleSetting);
  const handleImportDialog = useAppStore((s) => s.handleImportDialog);
  const [state, setState] = useState<AliyunDocState>({
    configured: false,
    loading: true,
    remoteDir: DEFAULT_REMOTE_DIR,
    clientId: "",
    clientSecret: "",
    redirectUri: "http://127.0.0.1:53123/callback",
    refreshToken: "",
    accessToken: "",
    expiresAt: 0,
    authCode: "",
    loginOpened: false,
  });
  const oauthStateRef = useRef("");
  const loadedTokensRef = useRef({
    refreshToken: "",
    accessToken: "",
    expiresAt: 0,
  });

  useEffect(() => {
    let active = true;
    const loadConfig = async () => {
      try {
        const config = await getAliyunDocConfig();
        if (!active) return;
        if (config) {
          loadedTokensRef.current = {
            refreshToken: config.refreshToken || "",
            accessToken: config.accessToken || "",
            expiresAt: Number(config.expiresAt || 0),
          };
          setState((prev) => ({
            ...prev,
            loading: false,
            configured: true,
            remoteDir: config.remoteDir || DEFAULT_REMOTE_DIR,
            clientId: config.clientId || "",
            clientSecret: config.clientSecret || "",
            redirectUri: config.redirectUri || prev.redirectUri,
            refreshToken: config.refreshToken || "",
            accessToken: config.accessToken || "",
            expiresAt: Number(config.expiresAt || 0),
          }));
        } else {
          setState((prev) => ({ ...prev, loading: false }));
        }
      } catch (error) {
        if (active) setState((prev) => ({ ...prev, loading: false }));
      }
    };
    if (isElectron) {
      loadConfig();
    } else {
      setState((prev) => ({ ...prev, loading: false }));
    }
    return () => {
      active = false;
    };
  }, []);

  if (!isElectron) {
    return null;
  }

  const updateState = (partial: Partial<AliyunDocState>) => {
    setState((prev) => ({ ...prev, ...partial }));
  };

  const buildConfig = () => {
    const remoteDir = normalizeRemoteDir(state.remoteDir);
    if (!remoteDir) {
      toast.error(t("Invalid remote document directory"));
      return null;
    }
    return {
      service: "aliyun",
      apiBase: ALIYUN_API_BASE,
      remoteDir,
      clientId: state.clientId.trim(),
      clientSecret: state.clientSecret.trim(),
      redirectUri: state.redirectUri.trim(),
      refreshToken: state.refreshToken.trim(),
      accessToken: state.accessToken.trim(),
      expiresAt: Number(state.expiresAt || 0),
    };
  };

  const validateCredentials = (config: any) => {
    if (!config.remoteDir) {
      toast.error(t("Invalid remote document directory"));
      return false;
    }
    if (!config.refreshToken && !config.accessToken) {
      toast.error(t("Please provide a Refresh Token or Access Token"));
      return false;
    }
    if (
      config.refreshToken &&
      config.clientId &&
      !config.clientSecret
    ) {
      toast.error(t("Please provide the matching Client Secret"));
      return false;
    }
    return true;
  };

  const saveConfig = async (config: any, successMessage: string) => {
    await TokenService.setToken("aliyun_token", JSON.stringify(config));
    removeCloudConfig("aliyun");
    if (isElectron) {
      await window.electronAPI.invoke("cloud-close", { service: "aliyun" });
    }
    setState((prev) => ({
      ...prev,
      configured: true,
      remoteDir: config.remoteDir,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      redirectUri: config.redirectUri,
      refreshToken: config.refreshToken,
      accessToken: config.accessToken,
      expiresAt: config.expiresAt || 0,
      authCode: "",
      loginOpened: false,
    }));
    loadedTokensRef.current = {
      refreshToken: config.refreshToken || "",
      accessToken: config.accessToken || "",
      expiresAt: Number(config.expiresAt || 0),
    };
    toast.success(t(successMessage));
  };

  const handleSave = async () => {
    const config = buildConfig();
    if (!config) return;
    if (!validateCredentials(config)) return;
    try {
      const latest = await getAliyunDocConfig();
      if (
        latest &&
        config.refreshToken === loadedTokensRef.current.refreshToken &&
        config.accessToken === loadedTokensRef.current.accessToken
      ) {
        config.refreshToken = latest.refreshToken || config.refreshToken;
        config.accessToken = latest.accessToken || config.accessToken;
        config.expiresAt = Number(latest.expiresAt || 0);
      }
      await saveConfig(config, "Aliyun Drive configuration saved");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : String(error)
      );
    }
  };

  const handleTest = async () => {
    const config = buildConfig();
    if (!config) return;
    if (!validateCredentials(config)) return;
    toast.loading(t("Testing connection"), { id: "aliyun-test" });
    try {
      const result = await window.electronAPI.invoke("aliyun-test", config);
      toast.dismiss("aliyun-test");
      if (result && result.ok) {
        toast.success(
          t("Aliyun Drive connection successful") +
            (result.message ? ": " + result.message : "")
        );
      } else {
        toast.error(
          t("Aliyun Drive connection failed") +
            (result && result.message ? ": " + result.message : "")
        );
      }
    } catch (error) {
      toast.dismiss("aliyun-test");
      toast.error(
        t("Aliyun Drive connection failed") +
          ": " +
          (error instanceof Error ? error.message : String(error))
      );
    }
  };

  const handleStartLogin = () => {
    const clientId = state.clientId.trim();
    const redirectUri = state.redirectUri.trim();
    if (!clientId || !redirectUri) {
      toast.error(t("Please configure Client ID and redirect URI first"));
      return;
    }
    if (!state.clientSecret.trim()) {
      toast.error(t("Please configure Client ID and Client Secret first"));
      return;
    }
    const oauthState = `${Date.now()}-${Math.random()
      .toString(36)
      .slice(2)}`;
    oauthStateRef.current = oauthState;
    const params = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "user:base,file:all:read,file:all:write",
      state: oauthState,
    });
    openInBrowser(`${ALIYUN_API_BASE}/oauth/authorize?${params.toString()}`);
    updateState({ loginOpened: true });
  };

  const handleCompleteLogin = async () => {
    let rawValue = state.authCode.trim();
    if (!rawValue) {
      toast.error(t("Please enter the authorization code or redirect URL"));
      return;
    }
    let code = rawValue;
    if (/^https?:\/\//i.test(rawValue)) {
      try {
        const parsed = new URL(rawValue);
        const returnedState = parsed.searchParams.get("state");
        if (
          oauthStateRef.current &&
          returnedState &&
          returnedState !== oauthStateRef.current
        ) {
          toast.error(t("OAuth state mismatch, please start login again"));
          return;
        }
        const hashParams = new URLSearchParams(
          parsed.hash.replace(/^#/, "")
        );
        code =
          parsed.searchParams.get("code") ||
          hashParams.get("code") ||
          "";
      } catch (error) {
        toast.error(t("Invalid redirect URL"));
        return;
      }
    }
    if (!code) {
      toast.error(t("Please enter the authorization code or redirect URL"));
      return;
    }
    if (!state.clientId.trim() || !state.clientSecret.trim()) {
      toast.error(t("Please configure Client ID and Client Secret first"));
      return;
    }
    toast.loading(t("Completing login"), { id: "aliyun-oauth" });
    try {
      const result = await window.electronAPI.invoke(
        "aliyun-oauth-exchange",
        {
          apiBase: ALIYUN_API_BASE,
          clientId: state.clientId.trim(),
          clientSecret: state.clientSecret.trim(),
          redirectUri: state.redirectUri.trim(),
          code,
        }
      );
      toast.dismiss("aliyun-oauth");
      if (!result || !result.ok) {
        toast.error(
          t("Authorization failed") +
            (result && result.message ? ": " + result.message : "")
        );
        return;
      }
      const config = buildConfig();
      if (!config) return;
      config.accessToken = result.access_token || "";
      config.refreshToken = result.refresh_token || config.refreshToken;
      config.expiresAt = Number(result.expires_at || 0);
      await saveConfig(config, "Authorization successful");
    } catch (error) {
      toast.dismiss("aliyun-oauth");
      toast.error(
        t("Authorization failed") +
          ": " +
          (error instanceof Error ? error.message : String(error))
      );
    }
  };

  const handleRemove = async () => {
    const confirmed = await vexComfirmAsync(
      t("Remove Aliyun Drive document configuration?"),
      t("Remove")
    );
    if (!confirmed) return;
    await TokenService.setToken("aliyun_token", "");
    removeCloudConfig("aliyun");
    await window.electronAPI.invoke("cloud-close", { service: "aliyun" });
    loadedTokensRef.current = {
      refreshToken: "",
      accessToken: "",
      expiresAt: 0,
    };
    setState((prev) => ({
      ...prev,
      configured: false,
      remoteDir: DEFAULT_REMOTE_DIR,
      clientId: "",
      clientSecret: "",
      redirectUri: "http://127.0.0.1:53123/callback",
      refreshToken: "",
      accessToken: "",
      expiresAt: 0,
      authCode: "",
      loginOpened: false,
    }));
    toast.success(t("Aliyun Drive configuration removed"));
  };

  const handleOpenImport = async () => {
    const config = await getAliyunDocConfig();
    if (!config) {
      toast.error(
        t("Please configure Aliyun Drive documents in Sync and backup settings first")
      );
      return;
    }
    handleSetting(false);
    setTimeout(() => {
      handleImportDialog(true);
    }, 100);
  };

  const renderField = (
    label: string,
    value: string,
    onChange: (value: string) => void,
    options: {
      type?: string;
      placeholder?: string;
      note?: string;
      example?: string;
    } = {}
  ) => (
    <div className="aliyun-doc-field" key={label}>
      <div className="aliyun-doc-label">{t(label)}</div>
      <input
        type={options.type || "text"}
        className="token-dialog-username-box aliyun-doc-input"
        value={value}
        placeholder={options.placeholder}
        onChange={(event) => onChange(event.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      {options.example && (
        <div className="aliyun-doc-note">
          {t("Example")}: {options.example}
        </div>
      )}
      {options.note && (
        <div className="aliyun-doc-note">{t(options.note)}</div>
      )}
    </div>
  );

  return (
    <div className="aliyun-doc-setting">
      <div className="setting-dialog-new-title">
        <Trans>Aliyun Drive documents</Trans>
        <span className="aliyun-doc-status">
          {state.configured ? t("Configured") : t("Not configured")}
        </span>
      </div>
      <p className="setting-option-subtitle">
        <Trans>
          A separate storage for ebook documents. Koodo Reader still syncs
          configuration, reading progress and notes through the default sync
          option. Locally imported books are uploaded to the configured Aliyun
          Drive directory, and remote files are downloaded only when imported
          or opened.
        </Trans>
      </p>
      {state.loading ? (
        <div className="aliyun-doc-loading">{t("Loading...")}</div>
      ) : (
        <>
          {renderField(
            "Remote document directory",
            state.remoteDir,
            (value) => updateState({ remoteDir: value }),
            {
              example: DEFAULT_REMOTE_DIR,
              note: "Directory on Aliyun Drive used for uploading locally imported books and browsing documents to import",
            }
          )}
          {renderField(
            "Client ID",
            state.clientId,
            (value) => updateState({ clientId: value }),
            {
              note: "Client ID of your Aliyun Drive Open Platform application",
            }
          )}
          {renderField(
            "Client Secret",
            state.clientSecret,
            (value) => updateState({ clientSecret: value }),
            { type: "password" }
          )}
          {renderField(
            "OAuth redirect URI",
            state.redirectUri,
            (value) => updateState({ redirectUri: value }),
            {
              note: "Must exactly match the redirect URI configured in the Aliyun Drive Open Platform application",
            }
          )}
          {renderField(
            "Refresh Token",
            state.refreshToken,
            (value) => updateState({ refreshToken: value }),
            { type: "password" }
          )}
          {renderField(
            "Access Token (optional)",
            state.accessToken,
            (value) => updateState({ accessToken: value }),
            { type: "password" }
          )}
          <p className="aliyun-doc-note aliyun-doc-hint">
            <Trans>
              Refresh Token requires the matching Client ID and Client Secret
              to refresh; otherwise provide a new Access Token. Tokens are
              stored locally and are not written to the GitHub repository.
            </Trans>
          </p>

          <div className="aliyun-doc-actions">
            <div className="voice-add-confirm" onClick={handleSave}>
              {t("Save")}
            </div>
            <div className="voice-add-confirm" onClick={handleTest}>
              {t("Test")}
            </div>
            <div
              className="voice-add-confirm"
              onClick={handleOpenImport}
            >
              {t("Import from Aliyun Drive")}
            </div>
            {state.configured && (
              <div className="voice-add-cancel" onClick={handleRemove}>
                {t("Remove")}
              </div>
            )}
          </div>

          <div className="setting-dialog-new-title aliyun-doc-subtitle">
            <Trans>Log in with Aliyun Drive</Trans>
          </div>
          <p className="setting-option-subtitle">
            <Trans>
              Register an application on the Aliyun Drive Open Platform and add
              the redirect URI above. Click the login button to open the
              authorization page, then paste the redirect URL or authorization
              code below.
            </Trans>
          </p>
          <div className="aliyun-doc-actions">
            <div className="voice-add-confirm" onClick={handleStartLogin}>
              {t("Log in with Aliyun Drive")}
            </div>
          </div>
          {renderField(
            "Authorization code or redirect URL",
            state.authCode,
            (value) => updateState({ authCode: value }),
            { placeholder: t("Authorization code or redirect URL") }
          )}
          <div className="aliyun-doc-actions">
            <div className="voice-add-confirm" onClick={handleCompleteLogin}>
              {t("Complete login")}
            </div>
          </div>
        </>
      )}
    </div>
  );
};

export default AliyunDriveSetting;
