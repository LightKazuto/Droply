import { useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Film,
  FlaskConical,
  Loader2,
  Pause,
  Play,
  RotateCw,
  Trash2,
  XCircle,
} from "lucide-react";
import {
  PLATFORM_SPECS,
  type PostRecord,
  type TargetStatus,
} from "@droply/contracts";
import type { UploadLogEntry } from "@droply/shared";
import type { DesktopPostTargetRecord } from "../lib/db";
import { formatBytes, formatDuration } from "../lib/videoValidator";
import { PlatformIcon, platformBadgeClasses } from "./PlatformIcon";

interface QueueHistoryViewProps {
  posts: PostRecord[];
  targets: DesktopPostTargetRecord[];
  uploadLogs: UploadLogEntry[];
  dryRunMode: boolean;
  onRetryTarget: (targetId: string) => void;
  onPauseTarget: (targetId: string) => void;
  onResumeTarget: (targetId: string) => void;
  onRunScheduledNow: (targetId: string) => void;
  onCancelSchedule: (targetId: string) => void;
  onScheduleDraft: (targetIds: string[], at: number) => void;
  queueOffline: boolean;
  onRetryAllFailed: (postId: string) => void;
  onDeletePost: (postId: string) => void;
  onGoToComposer: () => void;
  onGoToAccounts: () => void;
}

type GroupKey = "action" | "active" | "draft" | "done";
type FilterKey = "all" | GroupKey;

const GROUPS: Array<{ id: GroupKey; label: string; empty: string }> = [
  {
    id: "action",
    label: "Perlu tindakan",
    empty: "Tidak ada yang perlu ditindaklanjuti.",
  },
  {
    id: "active",
    label: "Terjadwal & berjalan",
    empty: "Tidak ada jadwal atau proses yang berjalan.",
  },
  { id: "draft", label: "Draf", empty: "Tidak ada draf." },
  { id: "done", label: "Selesai", empty: "Belum ada postingan yang selesai." },
];

const RUNNING: TargetStatus[] = ["queued", "uploading", "processing"];
const WAITING: TargetStatus[] = ["scheduled", "needs_confirmation"];

function groupOf(targets: DesktopPostTargetRecord[]): GroupKey {
  if (
    targets.some((t) =>
      ["needs_confirmation", "failed", "cancelled"].includes(t.status),
    )
  )
    return "action";
  if (
    targets.some((t) => t.status === "scheduled" || RUNNING.includes(t.status))
  )
    return "active";
  if (targets.length === 0 || targets.some((t) => t.status === "draft"))
    return "draft";
  return "done";
}

const formatTime = (ms: number) =>
  new Date(ms).toLocaleString("id-ID", {
    dateStyle: "medium",
    timeStyle: "short",
  });

const accountName = (t: DesktopPostTargetRecord) =>
  t.accountHandle || PLATFORM_SPECS[t.platform].shortLabel;

const firstCommentLabel = (t: DesktopPostTargetRecord) =>
  t.firstCommentStatus === "posted"
    ? t.publishMode === "DRY_RUN"
      ? "Simulasi berhasil"
      : "Terkirim"
    : t.firstCommentStatus === "manual_required"
      ? "Perlu dikirim manual"
      : t.firstCommentStatus === "failed"
        ? "Gagal"
        : "Belum dikirim";

const primaryButton =
  "inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg bg-[#4969EA] hover:bg-blue-500 text-white transition cursor-pointer";
const secondaryButton =
  "inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border border-tint/10 bg-tint/[0.03] text-body hover:bg-tint/[0.08] transition cursor-pointer";

interface Confirmation {
  title: string;
  message: string;
  action: string;
  run: () => void;
}

/** Dialog sendiri, karena window.confirm tidak bisa diandalkan di webview Tauri. */
function ConfirmDialog({
  data,
  onClose,
}: {
  data: Confirmation;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        aria-describedby="confirm-message"
        className="droply-card w-full max-w-sm p-5 space-y-3"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="confirm-title" className="font-display font-bold text-strong">
          {data.title}
        </h2>
        <p id="confirm-message" className="text-sm text-muted">
          {data.message}
        </p>
        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            autoFocus
            onClick={onClose}
            className={secondaryButton}
          >
            Kembali
          </button>
          <button
            type="button"
            onClick={() => {
              data.run();
              onClose();
            }}
            className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white transition cursor-pointer"
          >
            {data.action}
          </button>
        </div>
      </div>
    </div>
  );
}

function statusPill(status: TargetStatus) {
  switch (status) {
    case "succeeded":
      return {
        label: "Berhasil",
        cls: "bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 border-emerald-500/30",
        icon: CheckCircle2,
      };
    case "uploading":
      return {
        label: "Mengunggah",
        cls: "bg-blue-500/20 text-blue-700 dark:text-blue-200 border-blue-500/40",
        icon: Loader2,
      };
    case "processing":
      return {
        label: "Diproses",
        cls: "bg-indigo-500/20 text-indigo-700 dark:text-indigo-200 border-indigo-500/40",
        icon: Loader2,
      };
    case "scheduled":
      return {
        label: "Terjadwal",
        cls: "bg-violet-500/15 text-violet-700 dark:text-violet-200 border-violet-500/30",
        icon: Clock,
      };
    case "needs_confirmation":
      return {
        label: "Perlu konfirmasi",
        cls: "bg-amber-500/15 text-amber-800 dark:text-amber-200 border-amber-500/30",
        icon: AlertTriangle,
      };
    case "queued":
      return {
        label: "Antre",
        cls: "bg-sky-500/15 text-sky-700 dark:text-sky-200 border-sky-500/30",
        icon: Clock,
      };
    case "failed":
      return {
        label: "Gagal",
        cls: "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30",
        icon: XCircle,
      };
    case "cancelled":
      return {
        label: "Dijeda",
        cls: "bg-amber-500/15 text-amber-800 dark:text-amber-200 border-amber-500/30",
        icon: Pause,
      };
    case "draft":
    default:
      return {
        label: "Draf",
        cls: "bg-tint/[0.06] text-soft border-tint/10",
        icon: Clock,
      };
  }
}

export function QueueHistoryView({
  posts,
  targets,
  uploadLogs,
  dryRunMode,
  onRetryTarget,
  onPauseTarget,
  onResumeTarget,
  onRunScheduledNow,
  onCancelSchedule,
  onScheduleDraft,
  queueOffline,
  onRetryAllFailed,
  onDeletePost,
  onGoToComposer,
  onGoToAccounts,
}: QueueHistoryViewProps) {
  const [filter, setFilter] = useState<FilterKey>("all");
  const [openPostId, setOpenPostId] = useState<string | null>(null);
  const [openLogTargetId, setOpenLogTargetId] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [schedulingPostId, setSchedulingPostId] = useState<string | null>(null);
  const [scheduleAt, setScheduleAt] = useState("");

  const items = posts.map((post) => {
    const postTargets = targets.filter((t) => t.postId === post.id);
    const times = postTargets
      .filter((t) => WAITING.includes(t.status) && t.scheduledAt)
      .map((t) => t.scheduledAt!);
    return {
      post,
      postTargets,
      group: groupOf(postTargets),
      nextAt: times.length ? Math.min(...times) : undefined,
    };
  });

  const sections = GROUPS.filter(
    (g) => filter === "all" || filter === g.id,
  ).map((g) => ({
    ...g,
    items: items
      .filter((item) => item.group === g.id)
      .sort((a, b) =>
        g.id === "active"
          ? (a.nextAt ?? 0) - (b.nextAt ?? 0)
          : b.post.updatedAt - a.post.updatedAt,
      ),
  }));
  const visibleCount = sections.reduce((sum, s) => sum + s.items.length, 0);

  const filters: Array<{ id: FilterKey; label: string; count: number }> = [
    { id: "all", label: "Semua", count: items.length },
    ...GROUPS.map((g) => ({
      id: g.id,
      label: g.id === "active" ? "Terjadwal" : g.label,
      count: items.filter((item) => item.group === g.id).length,
    })),
  ];

  const askCancel = (list: DesktopPostTargetRecord[]) =>
    setConfirmation({
      title: "Batalkan jadwal?",
      message: `${list.map(accountName).join(", ")} tidak akan diposting sesuai jadwal. Postingan kembali jadi draf, videonya tetap tersimpan.`,
      action: "Batalkan jadwal",
      run: () => list.forEach((t) => onCancelSchedule(t.id)),
    });

  const askDelete = (
    post: PostRecord,
    postTargets: DesktopPostTargetRecord[],
  ) =>
    setConfirmation({
      title: "Hapus postingan?",
      message: postTargets.some((t) => t.serverJob && t.status !== "succeeded")
        ? `"${post.title || post.videoFileName}" masih tersimpan di server. Videonya dihapus, jadwalnya batal, dan riwayatnya hilang.`
        : `"${post.title || post.videoFileName}" dan riwayatnya akan dihapus. Ini tidak bisa dibatalkan.`,
      action: "Hapus",
      run: () => onDeletePost(post.id),
    });

  // Menjalankan ulang upload asli yang hasilnya tidak pasti bisa membuat video dobel.
  const askRun = (list: DesktopPostTargetRecord[]) => {
    const run = () => list.forEach((t) => onRunScheduledNow(t.id));
    if (!list.some((t) => t.live && t.status === "needs_confirmation"))
      return run();
    setConfirmation({
      title: "Sudah cek YouTube Studio?",
      message:
        "Upload sebelumnya mungkin sudah masuk. Kalau dijalankan lagi, videonya bisa dobel.",
      action: "Jalankan",
      run,
    });
  };

  const renderError = (target: DesktopPostTargetRecord) => (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-rose-500/10 border border-rose-500/25 px-3 py-2 text-xs text-rose-700 dark:text-rose-200">
      <span>
        <strong>{accountName(target)}:</strong> {target.lastErrorMessage}
      </span>
      {target.errorAction === "REAUTH_ACCOUNT" && (
        <button
          type="button"
          onClick={onGoToAccounts}
          className="font-semibold underline cursor-pointer"
        >
          Hubungkan ulang akun
        </button>
      )}
    </div>
  );

  const renderDetail = (target: DesktopPostTargetRecord) => {
    const pill = statusPill(target.status);
    const targetLogs = uploadLogs.filter((l) => l.postTargetId === target.id);
    const logsOpen = openLogTargetId === target.id;
    const dryRun = target.publishMode === "DRY_RUN";

    return (
      <div
        key={target.id}
        className="rounded-xl bg-inset border border-tint/[0.08] p-3.5 space-y-2"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0 text-xs">
            <span
              className={`inline-flex items-center gap-1.5 font-semibold px-2 py-0.5 rounded-full border ${platformBadgeClasses(target.platform)}`}
            >
              <PlatformIcon platform={target.platform} className="w-3 h-3" />
              {accountName(target)}
            </span>
            <span className="text-muted">
              {pill.label}
              {WAITING.includes(target.status) && target.scheduledAt
                ? ` · ${formatTime(target.scheduledAt)}`
                : ""}
              {target.attempts > 1 ? ` · percobaan ke-${target.attempts}` : ""}
            </span>
            {!dryRun && (
              <span className="font-bold text-emerald-800 dark:text-emerald-300">
                {target.live
                  ? `Upload asli · ${target.livePrivacy ?? target.live.privacy ?? "private"}`
                  : target.publishMode === "INBOX_DRAFT"
                    ? "Draf di aplikasi"
                    : "Posting langsung"}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {WAITING.includes(target.status) && (
              <>
                <button
                  type="button"
                  onClick={() => askRun([target])}
                  className={secondaryButton}
                >
                  Jalankan
                </button>
                <button
                  type="button"
                  onClick={() => askCancel([target])}
                  className={secondaryButton}
                >
                  Batalkan
                </button>
              </>
            )}
            {!target.serverJob && dryRun && RUNNING.includes(target.status) && (
              <button
                type="button"
                onClick={() => onPauseTarget(target.id)}
                className={secondaryButton}
              >
                <Pause className="w-3 h-3" /> Jeda
              </button>
            )}
            {dryRun && target.status === "cancelled" && (
              <button
                type="button"
                onClick={() => onResumeTarget(target.id)}
                className={secondaryButton}
              >
                <Play className="w-3 h-3" /> Lanjutkan
              </button>
            )}
            {target.serverJob && target.status === "failed" && (
              <button
                type="button"
                onClick={() => onRunScheduledNow(target.id)}
                className={secondaryButton}
              >
                <RotateCw className="w-3 h-3" /> Coba lagi
              </button>
            )}
            {dryRun &&
              target.status === "failed" &&
              target.lastErrorCode !== "SIMULATION_SNAPSHOT_ERROR" && (
                <button
                  type="button"
                  onClick={() => onRetryTarget(target.id)}
                  className={secondaryButton}
                >
                  <RotateCw className="w-3 h-3" /> Coba lagi
                </button>
              )}
          </div>
        </div>

        {RUNNING.includes(target.status) && target.totalBytes ? (
          <p className="text-[11px] text-muted font-mono">
            {formatBytes(target.bytesUploaded ?? 0)} /{" "}
            {formatBytes(target.totalBytes)}
          </p>
        ) : null}

        {/* {target.remotePostUrl && (
          <a href={target.remotePostUrl} target="_blank" rel="noopener noreferrer" className="inline-block text-xs font-semibold text-blue-700 dark:text-blue-300 underline">
            Lihat di YouTube Studio
          </a>
        )} */}

        {target.resolvedCaption && (
          <p className="text-xs text-soft whitespace-pre-line">
            {target.resolvedCaption}
          </p>
        )}

        {target.firstCommentText && (
          <p className="text-[11px] text-muted">
            Komentar pertama ({firstCommentLabel(target)}):{" "}
            {target.firstCommentText}
          </p>
        )}

        {target.status === "succeeded" &&
          target.manualReminders &&
          target.manualReminders.length > 0 && (
            <div className="rounded-lg bg-amber-500/[0.07] border border-amber-500/20 p-2 text-[11px] text-amber-800 dark:text-amber-200">
              <p className="font-bold">Kerjakan manual:</p>
              <ul className="list-disc list-inside">
                {target.manualReminders.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            </div>
          )}

        {targetLogs.length > 0 && (
          <button
            type="button"
            aria-expanded={logsOpen}
            onClick={() => setOpenLogTargetId(logsOpen ? null : target.id)}
            className="inline-flex items-center gap-1 text-[11px] font-semibold text-muted hover:text-body cursor-pointer"
          >
            Log teknis ({targetLogs.length})
            {logsOpen ? (
              <ChevronUp className="w-3 h-3" />
            ) : (
              <ChevronDown className="w-3 h-3" />
            )}
          </button>
        )}
        {logsOpen && (
          <div className="rounded-lg bg-field border border-tint/10 p-2 max-h-40 overflow-y-auto space-y-1 font-mono text-[11px]">
            {targetLogs.map((log) => (
              <div
                key={log.id}
                className={
                  log.level === "error"
                    ? "text-rose-700 dark:text-rose-300"
                    : log.level === "warn"
                      ? "text-amber-800 dark:text-amber-300"
                      : "text-soft"
                }
              >
                <span className="text-faint">[{log.step}]</span> {log.message}
              </div>
            ))}
          </div>
        )}
      </div>
    );
  };

  const renderPost = ({
    post,
    postTargets,
    nextAt,
  }: (typeof items)[number]) => {
    const open = openPostId === post.id;
    const waiting = postTargets.filter((t) => WAITING.includes(t.status));
    const missed = postTargets.some((t) => t.status === "needs_confirmation");
    const running = postTargets.filter((t) => RUNNING.includes(t.status));
    const pausable = running.filter(
      (t) => !t.serverJob && t.publishMode === "DRY_RUN",
    );
    const paused = postTargets.filter(
      (t) => t.publishMode === "DRY_RUN" && t.status === "cancelled",
    );
    const retryable = postTargets.filter(
      (t) =>
        t.publishMode === "DRY_RUN" &&
        t.status === "failed" &&
        t.lastErrorCode !== "SIMULATION_SNAPSHOT_ERROR",
    );
    const progress = postTargets.length
      ? Math.round(
          postTargets.reduce((sum, t) => sum + t.progress, 0) /
            postTargets.length,
        )
      : 0;
    const title = post.title || post.videoFileName || "Postingan";
    const serverFailed = postTargets.filter(
      (t) => t.serverJob && t.status === "failed",
    );
    const uploading = running.some((t) => t.live);
    const studioUrl = postTargets.find((t) => t.remotePostUrl)?.remotePostUrl;
    const drafts = postTargets.filter(
      (t) => t.status === "draft" && t.serverJob,
    );
    const oldDraft = postTargets.some(
      (t) => t.status === "draft" && !t.serverJob,
    );
    const scheduling = schedulingPostId === post.id && drafts.length > 0;
    const scheduleTime = Date.parse(scheduleAt);
    const submitSchedule = (at: number) => {
      onScheduleDraft(
        drafts.map((t) => t.id),
        at,
      );
      setSchedulingPostId(null);
    };

    return (
      <article
        key={post.id}
        data-post={post.id}
        className="droply-card p-4 space-y-3"
      >
        <div className="flex items-start gap-3">
          <div className="w-12 h-16 rounded-lg overflow-hidden bg-black/50 border border-tint/10 shrink-0 flex items-center justify-center">
            {post.thumbnailDataUrl ? (
              <img
                src={post.thumbnailDataUrl}
                alt=""
                className="w-full h-full object-cover"
              />
            ) : (
              <Film className="w-5 h-5 text-faint" />
            )}
          </div>
          <div className="min-w-0 flex-1 space-y-1.5">
            <h3 className="text-sm font-bold text-strong truncate">{title}</h3>
            <p className="text-xs text-muted">
              {nextAt ? (
                <span className="font-semibold text-body">
                  Jadwal {formatTime(nextAt)}
                </span>
              ) : (
                <span>Diubah {formatTime(post.updatedAt)}</span>
              )}
              {post.videoSizeBytes
                ? ` · ${formatBytes(post.videoSizeBytes)}`
                : ""}
              {post.durationMs ? ` · ${formatDuration(post.durationMs)}` : ""}
            </p>
            <ul className="flex flex-wrap gap-1.5">
              {postTargets.map((target) => {
                const pill = statusPill(target.status);
                const PillIcon = pill.icon;
                const otherTime =
                  WAITING.includes(target.status) &&
                  target.scheduledAt &&
                  target.scheduledAt !== nextAt;
                return (
                  <li
                    key={target.id}
                    className={`inline-flex items-center gap-1.5 text-[11px] font-semibold px-2 py-0.5 rounded-full border ${pill.cls}`}
                  >
                    <PlatformIcon
                      platform={target.platform}
                      className="w-3 h-3"
                    />
                    <span className="sr-only">{accountName(target)}: </span>
                    <PillIcon
                      className={`w-3 h-3 ${target.status === "uploading" || target.status === "processing" ? "animate-spin" : ""}`}
                    />
                    {pill.label}
                    {target.live ? " · asli" : ""}
                    {otherTime ? ` · ${formatTime(target.scheduledAt!)}` : ""}
                  </li>
                );
              })}
            </ul>
          </div>
          <button
            type="button"
            onClick={() => askDelete(post, postTargets)}
            disabled={running.length > 0}
            title={
              running.length > 0
                ? "Tunggu atau jeda dulu sebelum menghapus"
                : "Hapus postingan"
            }
            aria-label={`Hapus ${title}`}
            className="shrink-0 p-2 rounded-lg text-muted hover:text-rose-700 dark:hover:text-rose-300 hover:bg-rose-500/10 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        </div>

        {running.length > 0 && (
          <div
            className="h-1.5 w-full rounded-full bg-tint/[0.08] overflow-hidden"
            role="progressbar"
            aria-valuenow={progress}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div
              className="h-full rounded-full bg-gradient-to-r from-[#4969EA] to-violet-400 transition-all duration-300"
              style={{ width: `${progress}%` }}
            />
          </div>
        )}

        {uploading && (
          <p className="text-xs text-muted">
            Mengupload ke YouTube… Video besar bisa beberapa menit.
          </p>
        )}
        {/* {studioUrl && (
          <a href={studioUrl} target="_blank" rel="noopener noreferrer" className="inline-block text-xs font-semibold text-blue-700 dark:text-blue-300 underline">
            Lihat di YouTube Studio
          </a>
        )} */}
        {missed && (
          <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
            Jadwal terlewat atau prosesnya terpotong, jadi tidak dijalankan
            otomatis. Pilih jalankan sekarang atau batalkan.
          </p>
        )}
        {postTargets
          .filter((t) => t.lastErrorMessage)
          .map((t) => (
            <div key={t.id}>{renderError(t)}</div>
          ))}

        {oldDraft && (
          <p className="text-xs text-muted">
            Video draf lama ini tidak tersimpan. Buat ulang postingannya untuk
            menjadwalkan.
          </p>
        )}

        <div className="flex flex-wrap items-center gap-2">
          {drafts.length > 0 && (
            <button
              type="button"
              aria-expanded={scheduling}
              onClick={() => {
                setSchedulingPostId(scheduling ? null : post.id);
                setScheduleAt("");
              }}
              className={primaryButton}
            >
              <Clock className="w-3.5 h-3.5" /> Jadwalkan
            </button>
          )}
          {waiting.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => askRun(waiting)}
                className={missed ? primaryButton : secondaryButton}
              >
                <Play className="w-3.5 h-3.5" /> Jalankan sekarang
              </button>
              <button
                type="button"
                onClick={() => askCancel(waiting)}
                className={secondaryButton}
              >
                Batalkan jadwal
              </button>
            </>
          )}
          {serverFailed.length > 0 && (
            <button
              type="button"
              onClick={() =>
                serverFailed.forEach((t) => onRunScheduledNow(t.id))
              }
              className={primaryButton}
            >
              <RotateCw className="w-3.5 h-3.5" /> Coba lagi yang gagal (
              {serverFailed.length})
            </button>
          )}
          {retryable.length > 0 && (
            <button
              type="button"
              onClick={() => onRetryAllFailed(post.id)}
              className={primaryButton}
            >
              <RotateCw className="w-3.5 h-3.5" /> Coba lagi yang gagal (
              {retryable.length})
            </button>
          )}
          {pausable.length > 0 && (
            <button
              type="button"
              onClick={() => pausable.forEach((t) => onPauseTarget(t.id))}
              className={secondaryButton}
            >
              <Pause className="w-3.5 h-3.5" /> Jeda
            </button>
          )}
          {paused.length > 0 && (
            <button
              type="button"
              onClick={() => paused.forEach((t) => onResumeTarget(t.id))}
              className={primaryButton}
            >
              <Play className="w-3.5 h-3.5" /> Lanjutkan
            </button>
          )}
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpenPostId(open ? null : post.id)}
            className="ml-auto inline-flex items-center gap-1 text-xs font-semibold text-muted hover:text-body cursor-pointer"
          >
            Detail
            {open ? (
              <ChevronUp className="w-3.5 h-3.5" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5" />
            )}
          </button>
        </div>

        {scheduling && (
          <form
            className="flex flex-wrap items-end gap-2 rounded-lg border border-tint/10 bg-inset p-3"
            onSubmit={(e) => {
              e.preventDefault();
              // Dicek ulang karena jam yang dipilih bisa sudah lewat.
              if (scheduleTime > Date.now()) submitSchedule(scheduleTime);
              else setScheduleAt("");
            }}
          >
            <label className="text-xs text-soft">
              Tanggal dan jam
              <input
                type="datetime-local"
                required
                value={scheduleAt}
                onChange={(e) => setScheduleAt(e.target.value)}
                className="block mt-1 rounded-lg bg-field border border-tint/10 px-2 py-1.5 text-body"
              />
            </label>
            <button type="submit" className={primaryButton}>
              Simpan jadwal
            </button>
            <button
              type="button"
              onClick={() => submitSchedule(Date.now())}
              className={secondaryButton}
            >
              Jalankan sekarang
            </button>
          </form>
        )}

        {open && (
          <div className="space-y-2">{postTargets.map(renderDetail)}</div>
        )}
      </article>
    );
  };

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-extrabold text-strong tracking-tight">
            Antrean
          </h1>
          <p className="text-sm text-muted mt-1">
            Pantau progres tiap postingan, ulangi yang gagal, dan lihat
            riwayatnya.
          </p>
        </div>
        {dryRunMode && (
          <span className="inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-full bg-amber-500/10 text-amber-800 dark:text-amber-200 border border-amber-500/30">
            <FlaskConical className="w-3.5 h-3.5" />
            Mode Simulasi (Dry-Run) aktif
          </span>
        )}
      </header>

      {queueOffline && (
        <p
          role="alert"
          className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
        >
          Server tidak bisa dihubungi, jadi status jadwal di bawah mungkin belum
          terbaru. Jalankan droply-server.
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        {filters.map((f) => (
          <button
            key={f.id}
            type="button"
            aria-pressed={filter === f.id}
            onClick={() => setFilter(f.id)}
            className={`text-xs font-semibold px-3.5 py-1.5 rounded-full border transition cursor-pointer ${
              filter === f.id
                ? "bg-[#4969EA] text-white border-[#4969EA]"
                : f.id === "action" && f.count > 0
                  ? "bg-amber-500/10 text-amber-800 dark:text-amber-200 border-amber-500/30"
                  : "bg-tint/[0.03] text-muted border-tint/[0.08] hover:text-body"
            }`}
          >
            {f.label} ({f.count})
          </button>
        ))}
      </div>

      {visibleCount === 0 ? (
        <div className="droply-card p-12 text-center">
          <div className="w-14 h-14 rounded-2xl bg-tint/[0.05] border border-tint/10 flex items-center justify-center mx-auto mb-3">
            <Film className="w-6 h-6 text-blue-700 dark:text-blue-300" />
          </div>
          <p className="font-display font-bold text-strong">
            {GROUPS.find((g) => g.id === filter)?.empty ??
              "Antrean masih kosong"}
          </p>
          {items.length === 0 && (
            <>
              <p className="text-xs text-muted mt-1 mb-5">
                Postingan yang dijadwalkan atau disimulasikan akan muncul di
                sini.
              </p>
              <button
                type="button"
                onClick={onGoToComposer}
                className="droply-glow-btn px-5 py-2.5 rounded-xl text-xs font-bold text-white cursor-pointer"
              >
                Buat postingan
              </button>
            </>
          )}
        </div>
      ) : (
        <div className="space-y-6">
          {sections
            .filter((s) => s.items.length > 0)
            .map((section) => (
              <section key={section.id} className="space-y-3">
                <h2 className="text-xs font-bold uppercase tracking-wide text-muted">
                  {section.label}
                </h2>
                {section.items.map(renderPost)}
              </section>
            ))}
        </div>
      )}

      {confirmation && (
        <ConfirmDialog
          data={confirmation}
          onClose={() => setConfirmation(null)}
        />
      )}
    </div>
  );
}
