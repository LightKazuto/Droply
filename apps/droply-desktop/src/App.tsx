import { PlatformMetadataUnionSchema } from '@droply/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LicenseRecord, Platform, PostRecord } from '@droply/contracts';
import type {
  CopyTemplatePro,
  HashtagPool,
  MentionContact,
  UploadLogEntry
} from '@droply/shared';
import {
  ComposerProView,
  type ComposerProSubmitPayload
} from './components/ComposerProView';
import { AccountsView } from './components/AccountsView';
import { getSession } from './lib/session';
import { fetchItems, mergeFromServer, pendingChanges, pushChanges } from './lib/librarySync';
import { YouTubePilotPanel } from './components/YouTubePilotPanel';
import { getLocalPilotUrl, YOUTUBE_CALLBACK, getSavedChannel } from './lib/youtubePilot';
import { MentionVaultView } from './components/MentionVaultView';
import { QueueHistoryView } from './components/QueueHistoryView';
import { SettingsLicenseView } from './components/SettingsLicenseView';
import { Sidebar, type NavTab } from './components/Sidebar';
import {
  generateId,
  getOrCreateDeviceId,

  loadDatabase,
  loadSettings,
  saveDatabase,
  saveSettings,
  type DesktopAccountRecord,
  type DesktopPostTargetRecord,
  type DesktopSettings,
  type LocalDatabaseSnapshot,
  withLiveYouTube
} from './lib/db';
import { getRuntimeBadgeLabel, getRuntimeInfo } from './lib/platform';
import { UploadOrchestrator } from './lib/uploadEngine/orchestrator';
import { MockDryRunAdapter } from './lib/uploadEngine/adapters/mockDryRun';
import { createBatchRecords } from './lib/batchRecords';
import { cancelServerTarget, deleteServerTarget, listServerTargets, runServerTarget, scheduleServerTarget, submitSchedule } from './lib/queueClient';
import type { DryRunScenario } from './lib/uploadEngine/adapter';

export function App({ username, onSignOut }: { username: string; onSignOut: () => void }) {
  const [activeTab, setActiveTab] = useState<NavTab>(() => window.location.pathname === YOUTUBE_CALLBACK ? 'accounts' : 'composer');
  const [db, setDb] = useState<LocalDatabaseSnapshot>(() => loadDatabase());
  const [settings, setSettings] = useState<DesktopSettings>(() => loadSettings());
  const [toast, setToast] = useState<string | null>(null);
  const [initialTemplate, setInitialTemplate] = useState<CopyTemplatePro | null>(null);
  const [composerKey, setComposerKey] = useState(0);

  const toastTimerRef = useRef<number | null>(null);
  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const [orchestrator] = useState(() => new UploadOrchestrator({ maxRetries: 2, baseBackoffMs: 400, jitterRatio: 0.2 }));
  useEffect(() => orchestrator.setConcurrency(settings.maxConcurrentPerPlatform), [orchestrator, settings.maxConcurrentPerPlatform]);
  const deviceId = useMemo(() => getOrCreateDeviceId(), []);
  const runtimeInfo = useMemo(() => getRuntimeInfo(), []);
  const runtimeLabel = useMemo(() => getRuntimeBadgeLabel(runtimeInfo), [runtimeInfo]);
  const pilotUrl = import.meta.env.DEV && !runtimeInfo.isTauri && getLocalPilotUrl(window.location.origin)
    ? getLocalPilotUrl(settings.serverUrl) : null;


  useEffect(() => {
    saveDatabase(db);
  }, [db]);

  useEffect(() => {
    saveSettings(settings);
  }, [settings]);

  // Pustaka dan riwayat: ambil dari server dulu, baru kirim perubahan. Gagal = dicoba lagi.
  const [pulled, setPulled] = useState(false);
  const [syncTick, setSyncTick] = useState(0);
  const pushingRef = useRef(false);
  useEffect(() => {
    const timer = window.setInterval(() => setSyncTick((v) => v + 1), 15_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    if (pulled) return;
    let current = true;
    fetchItems(settings.serverUrl)
      .then((items) => {
        if (!current) return;
        setDb((prev) => mergeFromServer(prev, items));
        setPulled(true);
      })
      .catch(() => {});
    return () => { current = false; };
  }, [pulled, syncTick, settings.serverUrl]);
  useEffect(() => {
    if (!pulled) return;
    // Jeda singkat supaya perubahan beruntun (mis. progres) dikirim sekali.
    const timer = window.setTimeout(() => {
      if (pushingRef.current) return;
      const changes = pendingChanges(db);
      if (!changes.upsert.length && !changes.remove.length) return;
      pushingRef.current = true;
      pushChanges(settings.serverUrl, changes, (saved, removed) => setDb((prev) => {
        const synced = { ...prev.synced, ...saved };
        for (const key of removed) delete synced[key];
        return { ...prev, synced };
      }))
        .catch(() => {})
        .finally(() => { pushingRef.current = false; });
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [db, pulled, syncTick, settings.serverUrl]);

  const [youtubeChannel, setYoutubeChannel] = useState<{ id: string; name: string; handle: string } | null>(null);
  // Dibaca ulang saat tab berpindah, atau setelah channel dihubungkan/diputus di tab Akun.
  const [channelVersion, setChannelVersion] = useState(0);
  const refreshChannel = useCallback(() => setChannelVersion((v) => v + 1), []);

  useEffect(() => {
    if (!pilotUrl) return setYoutubeChannel(null);
    let current = true;
    getSavedChannel(pilotUrl)
      .then((channel) => {
        if (!current) return;
        setYoutubeChannel(channel);
        setDb((prev) => {
          const accounts = withLiveYouTube(prev.accounts, channel);
          return accounts.length === prev.accounts.length && accounts.every((a, i) => a === prev.accounts[i])
            ? prev : { ...prev, accounts };
        });
      })
      // Server mati: akun asli dibiarkan di daftar, tetapi tidak bisa dipakai. Belum login: disembunyikan.
      .catch(() => {
        if (!current) return;
        setYoutubeChannel(null);
        if (!getSession(pilotUrl)) setDb((prev) => prev.accounts.some((a) => a.live)
          ? { ...prev, accounts: withLiveYouTube(prev.accounts, null) } : prev);
      });
    return () => { current = false; };
  }, [pilotUrl, activeTab, channelVersion]);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  const appendLog = useCallback(
    (
      postTargetId: string,
      level: UploadLogEntry['level'],
      step: string,
      message: string
    ) => {
      const entry: UploadLogEntry = {
        id: generateId('log'),
        postTargetId,
        level,
        step,
        message,
        createdAt: Date.now()
      };
      setDb((prev) => ({
        ...prev,
        uploadLogs: [entry, ...prev.uploadLogs].slice(0, 400)
      }));
    },
    []
  );

  const executeOrchestratorTarget = async (target: DesktopPostTargetRecord, scenario: DryRunScenario = 'normal') => {
    if (target.publishMode !== 'DRY_RUN' || abortControllersRef.current.has(target.id)) return;
    const controller = new AbortController();
    abortControllersRef.current.set(target.id, controller);
    const update = (patch: Partial<DesktopPostTargetRecord>) => setDb((prev) => ({
      ...prev, postTargets: prev.postTargets.map((t) => t.id === target.id
        ? { ...t, ...patch, updatedAt: Date.now() } : t)
    }));
    update({ status: 'queued', startedAt: target.startedAt ?? Date.now(), lastErrorCode: null, lastErrorMessage: null, errorAction: null });
    try {
      const rawMetadata: unknown = JSON.parse(target.settingsJson);
      const metadata = PlatformMetadataUnionSchema.parse(rawMetadata);
      if (metadata.platform !== target.platform) throw new Error('Platform metadata tidak cocok.');
      const result = await orchestrator.runTarget(new MockDryRunAdapter(target.platform, { stepDelayMs: 260 }), {
        targetId: target.id, postId: target.postId, accountId: target.accountId,
        accountHandle: target.accountHandle ?? `@${target.platform}`, platform: target.platform,
        publishMode: 'DRY_RUN', resolvedTitle: target.resolvedTitle ?? '',
        resolvedCaption: target.resolvedCaption ?? target.captionSnapshot,
        firstCommentText: target.firstCommentText ?? '',
        firstCommentDelaySec: 'firstCommentDelaySec' in metadata ? metadata.firstCommentDelaySec : 0,
        metadata, totalBytes: target.totalBytes ?? 6_291_456, resumeFromBytes: target.bytesUploaded ?? 0,
        uploadSessionUrl: target.uploadSessionUrl, tokenExpiresAt: null, dryRunScenario: scenario,
        signal: controller.signal,
        getAccessToken: async () => { throw new Error('Mode simulasi tidak mengakses token.'); },
        onCheckpoint: ({ bytesUploaded, progress, uploadSessionUrl }) => update({ bytesUploaded, progress, uploadSessionUrl }),
        onStatus: (ev) => update({
          status: ev.phase === 'paused' ? 'cancelled' : ev.phase === 'failed' || ev.phase === 'succeeded' ? ev.phase
            : ['processing', 'publishing', 'first_comment'].includes(ev.phase) ? 'processing' : 'uploading',
          progress: ev.progress,
          ...(ev.bytesUploaded !== undefined && { bytesUploaded: ev.bytesUploaded }),
          ...(ev.remoteId && { remoteId: ev.remoteId }),
          ...(ev.firstCommentStatus && { firstCommentStatus: ev.firstCommentStatus })
        }),
        onLog: (level, step, message) => appendLog(target.id, level, step, message)
      });
      update({
        status: result.status === 'paused' ? 'cancelled' : result.status,
        attempts: target.attempts + result.attempts, remoteId: result.remoteMediaId ?? target.remoteId,
        firstCommentStatus: result.status === 'succeeded' ? result.firstCommentStatus : target.firstCommentStatus,
        manualReminders: result.manualReminders, lastErrorCode: result.status === 'paused' ? null : result.errorCode ?? null,
        lastErrorMessage: result.status === 'paused' ? null : result.errorMessage ?? null,
        errorAction: result.errorAction ?? null, completedAt: result.status === 'succeeded' ? Date.now() : null
      });
    } catch {
      const message = 'Snapshot metadata tidak valid atau simulasi tidak dapat dilanjutkan. Buat simulasi baru dari Composer.';
      update({ status: 'failed', lastErrorCode: 'SIMULATION_SNAPSHOT_ERROR', lastErrorMessage: message });
      appendLog(target.id, 'error', 'snapshot', message);
    } finally {
      abortControllersRef.current.delete(target.id);
    }
  };

  // Jadwal dipegang droply-server; di sini hanya menyalin statusnya.
  const serverRef = useRef({ targets: db.postTargets, url: settings.serverUrl });
  serverRef.current = { targets: db.postTargets, url: settings.serverUrl };
  const [queueOffline, setQueueOffline] = useState(false);
  const syncServerTargets = useCallback(async () => {
    const { targets, url } = serverRef.current;
    const userId = getSession(url)?.userId;
    const pending = new Set(targets.filter((t) => t.serverJob && t.status !== 'succeeded'
      && (!t.serverOwner || t.serverOwner === userId)).map((t) => t.id));
    if (!pending.size) return setQueueOffline(false);
    try {
      const remote = new Map((await listServerTargets(url)).map((t) => [t.id, t]));
      setQueueOffline(false);
      setDb((prev) => ({
        ...prev,
        postTargets: prev.postTargets.map((t) => {
          if (!t.serverJob || !pending.has(t.id)) return t;
          const next = remote.get(t.id);
          if (!next) {
            return { ...t, serverJob: false, status: 'failed', lastErrorCode: 'QUEUE_NOT_FOUND',
              lastErrorMessage: 'Jadwal tidak ditemukan di server.', updatedAt: Date.now() };
          }
          const scheduledAt = next.status === 'draft' ? undefined : next.scheduledAt;
          const error = next.error ?? null;
          if (next.status === t.status && next.progress === t.progress && scheduledAt === t.scheduledAt
            && (!t.live || error === (t.lastErrorMessage ?? null))) return t;
          const done = next.status === 'succeeded';
          return { ...t, status: next.status, progress: next.progress, scheduledAt,
            ...(t.live && {
              lastErrorMessage: error,
              livePrivacy: next.privacy ?? null,
              remotePostUrl: next.videoId ? `https://studio.youtube.com/video/${next.videoId}/edit` : null
            }),
            bytesUploaded: Math.round((t.totalBytes ?? 0) * next.progress / 100),
            attempts: done ? 1 : t.attempts, completedAt: done ? Date.now() : null, updatedAt: Date.now() };
        })
      }));
    } catch {
      setQueueOffline(true);
    }
  }, []);
  useEffect(() => {
    void syncServerTargets();
    const timer = window.setInterval(() => void syncServerTargets(), 2000);
    return () => window.clearInterval(timer);
  }, [syncServerTargets]);

  const handleRunScheduledNow = (targetId: string) => {
    runServerTarget(settings.serverUrl, targetId).then(syncServerTargets)
      .catch((err: Error) => showToast(err.message));
  };

  const handleCancelSchedule = (targetId: string) => {
    cancelServerTarget(settings.serverUrl, targetId).then(() => {
      setDb((prev) => ({
        ...prev,
        postTargets: prev.postTargets.map((t) => t.id === targetId
          ? { ...t, status: 'draft', scheduledAt: undefined, progress: 0, bytesUploaded: 0, updatedAt: Date.now() } : t)
      }));
    }).catch((err: Error) => showToast(err.message));
  };

  const [isSubmitting, setIsSubmitting] = useState(false);
  const submittingRef = useRef(false);
  // Mengirim post, target, dan videonya ke server. Mengembalikan false jika gagal atau sedang mengirim.
  const sendToServer = async (
    payload: ComposerProSubmitPayload, posts: PostRecord[], targets: DesktopPostTargetRecord[], draft = false
  ) => {
    if (submittingRef.current) return false;
    submittingRef.current = true;
    setIsSubmitting(true);
    try {
      // Urutan posts sama dengan urutan slot, jadi file bisa dipasangkan lewat indeks.
      const videos = posts.map((post, i) => ({ postId: post.id, file: payload.files[payload.matrix.slots[i]!.id] }));
      const used = new Set(targets.map((t) => t.postId));
      await submitSchedule(settings.serverUrl, posts.filter((p) => used.has(p.id)), targets, videos.filter((v) => used.has(v.postId)), draft);
      return true;
    } catch (err) {
      showToast((err as Error).message);
      return false;
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  // Target YouTube ditandai "asli" jika pengguna mencentangnya di Composer.
  const markLive = (payload: ComposerProSubmitPayload, targets: DesktopPostTargetRecord[]): DesktopPostTargetRecord[] => {
    const live = payload.liveYouTube;
    if (!live) return targets;
    return targets.map((t): DesktopPostTargetRecord => t.accountId !== live.accountId ? t : {
      ...t, publishMode: 'DIRECT_POST', accountHandle: live.handle,
      firstCommentStatus: t.firstCommentText ? 'manual_required' : 'none',
      live: { channelId: live.channelId, madeForKids: live.madeForKids, privacy: live.privacy }
    });
  };

  const handleSaveDraft = async (payload: ComposerProSubmitPayload) => {
    const records = createBatchRecords(payload.matrix, payload.globalCaption, payload.copyStrategy, 'draft');
    const posts = records.posts;
    const targets = markLive(payload, records.targets);
    if (!(await sendToServer(payload, posts, targets, true))) return;
    const serverOwner = getSession(settings.serverUrl)?.userId;
    setDb((prev) => ({
      ...prev,
      posts: [...posts, ...prev.posts],
      postTargets: [...targets.map((t) => ({ ...t, serverJob: true, serverOwner })), ...prev.postTargets]
    }));
    setComposerKey((k) => k + 1);
    setActiveTab('queue');
    showToast(`Draf tersimpan di server (${targets.length} target).`);
  };

  const handleScheduleDraft = async (targetIds: string[], at: number) => {
    try {
      for (const id of targetIds) await scheduleServerTarget(settings.serverUrl, id, at);
      showToast('Draf dijadwalkan.');
    } catch (err) {
      showToast((err as Error).message);
    }
    // Perbarui dari server, termasuk jika hanya sebagian yang berhasil.
    setDb((prev) => ({
      ...prev,
      postTargets: prev.postTargets.map((t) => targetIds.includes(t.id) ? { ...t, updatedAt: Date.now() } : t)
    }));
    await syncServerTargets();
  };

  const handleSubmitBatch = async (payload: ComposerProSubmitPayload) => {
    const records = createBatchRecords(payload.matrix, payload.globalCaption, payload.copyStrategy, 'queued', payload.schedule);
    const posts = records.posts;
    const now = Date.now();
    // Terjadwal: semua lewat server. Langsung: hanya upload asli yang lewat server, sisanya simulasi di aplikasi.
    const targets = markLive(payload, records.targets).map((t): DesktopPostTargetRecord =>
      payload.schedule ? { ...t, serverJob: true }
        : t.live ? { ...t, serverJob: true, status: 'scheduled', scheduledAt: now }
        : t);
    const serverTargets = targets.filter((t) => t.serverJob);
    if (serverTargets.length && !(await sendToServer(payload, posts, serverTargets))) return;
    setDb((prev) => ({
      ...prev,
      posts: [...posts, ...prev.posts],
      postTargets: [...targets.map((t) => t.serverJob ? { ...t, serverOwner: getSession(settings.serverUrl)?.userId } : t), ...prev.postTargets]
    }));
    // Sudah terkirim: kosongkan form supaya video yang sama tidak terkirim dua kali.
    setComposerKey((k) => k + 1);
    setActiveTab('queue');
    const liveCount = targets.filter((t) => t.live).length;
    if (payload.schedule) {
      showToast(liveCount
        ? `${targets.length} postingan dijadwalkan. ${liveCount} upload asli ke YouTube.`
        : `${targets.length} postingan dijadwalkan di server (simulasi).`);
      return;
    }
    showToast(liveCount ? `${liveCount} video dikirim ke YouTube.` : `Simulasi dimulai untuk ${targets.length} target.`);

    targets.filter((t) => !t.serverJob).forEach((target) => {
      void executeOrchestratorTarget(target, payload.dryRunScenario);
    });
  };

  const handleRetryTarget = (targetId: string) => {
    const existing = db.postTargets.find((t) => t.id === targetId);
    if (existing?.publishMode !== 'DRY_RUN' || existing.status !== 'failed' || existing.lastErrorCode === 'SIMULATION_SNAPSHOT_ERROR') return;
    void executeOrchestratorTarget(existing);
  };

  const handleRetryAllFailed = (postId: string) => {
    const failed = db.postTargets.filter((t) => t.postId === postId && t.status === 'failed');
    failed.forEach((t) => handleRetryTarget(t.id));
  };

  const handlePauseTarget = (targetId: string) => {
    abortControllersRef.current.get(targetId)?.abort();
  };

  const handleResumeTarget = (targetId: string) => {
    const existing = db.postTargets.find((t) => t.id === targetId);
    if (existing?.publishMode !== 'DRY_RUN' || existing.status !== 'cancelled') return;
    showToast(`Melanjutkan upload dari checkpoint byte...`);
    void executeOrchestratorTarget(existing, 'normal');
  };

  const handleDeletePost = async (postId: string) => {
    const scheduled = db.postTargets.filter((t) => t.postId === postId && t.serverJob && t.status !== 'succeeded');
    try {
      for (const t of scheduled) await deleteServerTarget(settings.serverUrl, t.id);
    } catch (err) {
      showToast((err as Error).message);
      return;
    }
    const ids = new Set(db.postTargets.filter((t) => t.postId === postId).map((t) => t.id));
    if (Array.from(ids).some((id) => abortControllersRef.current.has(id))) return;
    setDb((prev) => ({
      ...prev,
      posts: prev.posts.filter((p) => p.id !== postId),
      uploadLogs: prev.uploadLogs.filter((log) => !ids.has(log.postTargetId)),
      postTargets: prev.postTargets.filter((t) => t.postId !== postId)
    }));
    showToast('Batch postingan dihapus.');
  };

  const handleCreateWorkspace = (name: string, colorHex: string) => {
    const now = Date.now();
    setDb((prev) => ({
      ...prev,
      workspaces: [
        ...prev.workspaces,
        { id: generateId('ws'), name, description: '', colorHex, createdAt: now, updatedAt: now }
      ]
    }));
    showToast(`Workspace "${name}" dibuat.`);
  };

  const handleConnectDemoAccount = (
    platform: Platform,
    workspaceId: string,
    handle: string,
    displayName: string
  ) => {
    const now = Date.now();
    const acc: DesktopAccountRecord = {
      id: generateId(`acc_${platform}`),
      workspaceId,
      platform,
      providerUserId: `${platform}_${now}`,
      displayName,
      handle,
      accountType: platform === 'youtube' ? 'channel' : 'creator',
      capabilities: {
        directPublish: platform !== 'tiktok',
        inboxDraft: platform === 'tiktok',
        firstComment: platform !== 'tiktok',
        collaborators: platform === 'instagram',
        commercialDisclosure: platform === 'tiktok',
        aiLabel: platform === 'tiktok',
        nativeSchedule: platform === 'youtube',
        auditStatus: platform === 'tiktok' ? 'draft_only' : 'audited'
      },
      status: 'connected',
      scopes:
        platform === 'instagram'
          ? ['instagram_basic', 'instagram_content_publish']
          : platform === 'tiktok'
            ? ['user.info.basic', 'video.upload']
            : ['youtube.upload', 'youtube.force-ssl'],
      credentialRef: `keychain://droply/${platform}/${now}`,
      tokenExpiresAt: now + 30 * 86400000,
      createdAt: now,
      updatedAt: now
    };
    setDb((prev) => ({ ...prev, accounts: [...prev.accounts, acc] }));
    showToast(`Akun ${handle} ditambahkan!`);
  };

  const handleDisconnectAccount = (accountId: string) => {
    setDb((prev) => ({ ...prev, accounts: prev.accounts.filter((a) => a.id !== accountId) }));
    showToast('Akun diputuskan.');
  };

  const handleCreateContact = (contact: Omit<MentionContact, 'id' | 'createdAt' | 'updatedAt'>) => {
    const now = Date.now();
    setDb((prev) => ({
      ...prev,
      mentionContacts: [
        { ...contact, id: generateId('mc'), createdAt: now, updatedAt: now },
        ...prev.mentionContacts
      ]
    }));
    showToast(`Alias {{@${contact.alias}}} disimpan!`);
  };

  const handleDeleteContact = (id: string) => {
    setDb((prev) => ({
      ...prev,
      mentionContacts: prev.mentionContacts.filter((c) => c.id !== id)
    }));
  };

  const handleCreatePool = (pool: Omit<HashtagPool, 'id' | 'createdAt' | 'updatedAt'>) => {
    const now = Date.now();
    setDb((prev) => ({
      ...prev,
      hashtagPools: [
        { ...pool, id: generateId('pool'), createdAt: now, updatedAt: now },
        ...prev.hashtagPools
      ]
    }));
    showToast(`Hashtag pool "${pool.name}" disimpan!`);
  };

  const handleDeletePool = (id: string) => {
    setDb((prev) => ({ ...prev, hashtagPools: prev.hashtagPools.filter((p) => p.id !== id) }));
  };

  const handleCreateCopyTemplate = (tpl: Omit<CopyTemplatePro, 'id' | 'createdAt' | 'updatedAt'>) => {
    const now = Date.now();
    setDb((prev) => ({
      ...prev,
      copyTemplates: [
        { ...tpl, id: generateId('ctpl'), createdAt: now, updatedAt: now },
        ...prev.copyTemplates
      ]
    }));
    showToast(`Template "${tpl.name}" disimpan!`);
  };

  const handleDeleteCopyTemplate = (id: string) => {
    setDb((prev) => ({
      ...prev,
      copyTemplates: prev.copyTemplates.filter((t) => t.id !== id)
    }));
  };

  const handleUseCopyTemplate = (tpl: CopyTemplatePro) => {
    setInitialTemplate(tpl);
    setComposerKey((k) => k + 1);
    setActiveTab('composer');
    showToast(`Template "${tpl.name}" dimuat ke Composer Pro!`);
  };

  const handleUpdateLicense = (next: LicenseRecord | null) => {
    setDb((prev) => ({ ...prev, license: next }));
  };

  const activeQueueCount = useMemo(
    () => db.postTargets.filter((t) => ['queued', 'uploading', 'processing'].includes(t.status)).length,
    [db.postTargets]
  );

  const connectedAccountsCount = useMemo(
    () => db.accounts.filter((a) => a.status === 'connected').length,
    [db.accounts]
  );

  return (
    <div className="min-h-screen flex flex-col md:flex-row bg-field text-body">
      <Sidebar
        activeTab={activeTab}
        onChangeTab={setActiveTab}
        activeQueueCount={activeQueueCount}
        connectedAccountsCount={connectedAccountsCount}
        mentionCount={db.mentionContacts.length}
        dryRunMode={settings.dryRunMode}
        licenseActive={db.license?.status === 'active'}

        runtimeLabel={runtimeLabel}
      />

      <main className="flex-1 min-w-0 overflow-y-auto px-4 py-5 pb-24 md:px-6 md:py-6 lg:px-8">
        <div className="max-w-[1480px] mx-auto">
          {/* Tetap terpasang agar video dan isian tidak hilang saat pindah halaman. */}
          <div hidden={activeTab !== 'composer'}>
            <ComposerProView
              key={composerKey}
              workspaces={db.workspaces}
              accounts={db.accounts}
              mentionContacts={db.mentionContacts}
              hashtagPools={db.hashtagPools}
              copyTemplates={db.copyTemplates}
              serverUrl={settings.serverUrl}
              preferredAiModel={settings.preferredAiModel}
              defaultDryRunMode={settings.dryRunMode}
              similarityThreshold={settings.similarityThreshold}
              missingMentionPolicy={settings.missingMentionPolicy}
              autoTruncate={settings.autoTruncate}
              defaultFirstCommentDelaySec={settings.defaultFirstCommentDelaySec}
              initialTemplate={initialTemplate}
              onClearInitialTemplate={() => setInitialTemplate(null)}
              onSaveDraft={handleSaveDraft}
              onSubmitBatch={(payload) => void handleSubmitBatch(payload)}
              isSubmitting={isSubmitting}
              youtubeChannel={youtubeChannel}
              onGoToAccounts={() => setActiveTab('accounts')}
              onGoToVault={() => setActiveTab('vault')}
              onChangePreferredAiModel={(model) =>
                setSettings((prev) => ({ ...prev, preferredAiModel: model }))
              }
            />
          </div>

          {activeTab === 'queue' && (
            <QueueHistoryView
              posts={db.posts}
              targets={db.postTargets}
              uploadLogs={db.uploadLogs}
              dryRunMode={settings.dryRunMode}
              onRetryTarget={handleRetryTarget}
              onPauseTarget={handlePauseTarget}
              onResumeTarget={handleResumeTarget}
              onRunScheduledNow={handleRunScheduledNow}
              onCancelSchedule={handleCancelSchedule}
              onScheduleDraft={handleScheduleDraft}
              queueOffline={queueOffline}
              onRetryAllFailed={handleRetryAllFailed}
              onDeletePost={handleDeletePost}
              onGoToComposer={() => setActiveTab('composer')}
              onGoToAccounts={() => setActiveTab('accounts')}
            />
          )}

          {activeTab === 'vault' && (
            <MentionVaultView
              mentionContacts={db.mentionContacts}
              hashtagPools={db.hashtagPools}
              copyTemplates={db.copyTemplates}
              onCreateContact={handleCreateContact}
              onDeleteContact={handleDeleteContact}
              onCreatePool={handleCreatePool}
              onDeletePool={handleDeletePool}
              onCreateCopyTemplate={handleCreateCopyTemplate}
              onDeleteCopyTemplate={handleDeleteCopyTemplate}
              onUseCopyTemplate={handleUseCopyTemplate}
            />
          )}

          {activeTab === 'accounts' && (
            <AccountsView
              connection={<>
                <section className="droply-card p-5 flex flex-wrap items-center justify-between gap-2 text-sm text-muted">
                  <span>Masuk sebagai <strong className="text-strong">{username}</strong></span>
                  <button type="button" onClick={onSignOut} className="rounded-lg border border-tint/15 px-3 py-1.5 text-xs font-semibold text-body hover:bg-tint/[0.08] cursor-pointer">Keluar</button>
                </section>
                {pilotUrl && <YouTubePilotPanel key={`${pilotUrl}:${channelVersion}`} serverUrl={pilotUrl} onChanged={refreshChannel} />}
              </>}
              workspaces={db.workspaces}
              accounts={db.accounts}
              onCreateWorkspace={handleCreateWorkspace}
              onConnectDemoAccount={handleConnectDemoAccount}
              onDisconnectAccount={handleDisconnectAccount}
            />
          )}

          {activeTab === 'settings' && (
            <SettingsLicenseView
              settings={settings}
              license={db.license}
              deviceId={deviceId}
              onUpdateSettings={setSettings}
              onUpdateLicense={handleUpdateLicense}
            />
          )}
        </div>
      </main>

      {toast && (
        <div className="fixed bottom-20 md:bottom-6 right-4 md:right-6 z-50 rounded-xl bg-popover border border-[#4969EA]/50 px-4 py-3 text-xs font-semibold text-strong">
          {toast}
        </div>
      )}
    </div>
  );
}

export default App;
