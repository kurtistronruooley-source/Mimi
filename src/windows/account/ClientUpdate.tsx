import { useEffect, useRef, useState } from "react";
import { authorizationDownloadUpdate, authorizationInstallUpdate, authorizationMessage, type AuthorizationState, type UpdateDownloadProgress } from "../../lib/authorization";

const size = (bytes: number) => `${(bytes / 1048576).toFixed(2)} MB`;

export function ClientUpdate({ update }: { update: NonNullable<AuthorizationState["update"]> }) {
  const [busy, setBusy] = useState(false), [downloaded, setDownloaded] = useState(false), [error, setError] = useState("");
  const [progress, setProgress] = useState<UpdateDownloadProgress | null>(null);
  const owner = useRef(0), running = useRef(false);
  useEffect(() => () => { owner.current++; }, []);
  async function run() {
    if (running.current) return;
    running.current = true;
    const attempt = ++owner.current;
    setBusy(true); setError("");
    try {
      if (!downloaded) {
        setProgress({ downloaded: 0, total: update.bytes, phase: "downloading" });
        await authorizationDownloadUpdate(next => {
          if (owner.current === attempt && next.total === update.bytes && Number.isSafeInteger(next.downloaded) && next.downloaded >= 0 && next.downloaded <= next.total) setProgress(next);
        });
        if (owner.current === attempt) { setProgress({ downloaded: update.bytes, total: update.bytes, phase: "ready" }); setDownloaded(true); }
      } else await authorizationInstallUpdate();
    }
    catch (error) {
      if (owner.current === attempt) {
        if (["update_checksum_failed", "update_not_downloaded", "update_unavailable"].includes(String(error))) setDownloaded(false);
        setError(authorizationMessage(error));
      }
    } finally { if (owner.current === attempt) { owner.current++; running.current = false; setBusy(false); } }
  }
  const percent = progress ? Math.floor(progress.downloaded / progress.total * 100) : 0;
  return <section className="account-update" aria-label="客户端更新"><h2>{update.required ? "必须更新客户端" : "有新版本可用"} · {update.version}</h2><p>{update.required ? "更新完成后才能继续使用。" : "可以稍后更新，当前版本仍可使用。"}安装将退出本程序并打开安装向导。</p>
    {progress && <div className="account-update-progress"><div><span>{error ? downloaded ? "下载完成，安装未启动" : "下载未完成" : downloaded ? "下载完成，校验通过" : progress.phase === "verifying" ? "正在校验安装包…" : "正在下载…"}</span><strong>{percent}%</strong></div><progress aria-label="更新包下载进度" max={progress.total} value={progress.downloaded}/><span>{size(progress.downloaded)} / {size(progress.total)}</span></div>}
    {error && <p className="account-error" role="alert">{error}</p>}<button className="account-primary" disabled={busy} onClick={() => void run()}>{busy ? downloaded ? "正在启动安装…" : progress?.phase === "verifying" ? "正在校验…" : `正在下载 ${percent}%` : downloaded ? "退出并安装更新" : `下载更新（${(update.bytes / 1048576).toFixed(1)} MB）`}</button></section>;
}
