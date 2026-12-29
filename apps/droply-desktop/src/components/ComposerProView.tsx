import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  AtSign,
  Check,
  CheckCircle2,
  Film,
  FlaskConical,
  Hash,
  MessageSquare,
  Plus,
  RefreshCw,
  Rocket,
  Save,
  Shuffle,
  Sparkles,
  Trash2,
  UploadCloud,
  XCircle
} from 'lucide-react';
import {
  PLATFORM_SPECS,
  PLATFORMS,
  type AiCaptionResponse,
  type Platform,
  type PlatformValidationResult
} from '@droply/contracts';
import {
  PLATFORM_LIMITS,
  type CopyStrategy,
  type CopyTemplatePro,
  type CopyTierLayer,
  type HashtagPool,
  type InstagramMetadata,
  type MentionContact,
  type MissingMentionPolicy,
  type OverrideMode,
  type TikTokMetadata,
  type TikTokPrivacyLevel,
  type Workspace,
  type YouTubeMetadata
} from '@droply/shared';
import { generateId, type DesktopAccountRecord } from '../lib/db';
import { getMediaSlots, matrixTargetKey, planBatchMatrix, type BatchMatrix, type MatrixMedia } from '../lib/batchMatrix';
import type { DryRunScenario } from '../lib/uploadEngine/adapter';
import {
  formatAspectRatio,
  formatBytes,
  formatDuration,
  probeVideoFile,
  validateVideoAllPlatforms
} from '../lib/videoValidator';
import { AiCaptionStudio } from './AiCaptionStudio';
import { PlatformIcon, platformBadgeClasses } from './PlatformIcon';

export interface BatchMediaItem extends MatrixMedia {
  previewUrl: string;
  file: File;
}

export interface ComposerProSubmitPayload {
  matrix: BatchMatrix;
  copyStrategy: CopyStrategy;
  globalCaption: string;
  dryRunScenario: DryRunScenario;
  schedule?: { at: number; gapMs: number };
  /** File video per id slot, dikirim ke server saat dijadwalkan. */
  files: Record<string, File>;
  /** Ada jika akun YouTube asli dipilih. */
  liveYouTube?: {
    accountId: string; channelId: string; handle: string; madeForKids: boolean;
    privacy: YouTubeMetadata['privacyStatus'];
  };
}

interface ComposerProViewProps {
  workspaces: Workspace[];
  accounts: DesktopAccountRecord[];
  mentionContacts: MentionContact[];
  hashtagPools: HashtagPool[];
  copyTemplates: CopyTemplatePro[];
  serverUrl: string;
  preferredAiModel?: string;
  defaultDryRunMode: boolean;
  similarityThreshold: number;
  missingMentionPolicy: MissingMentionPolicy;
  autoTruncate: boolean;
  defaultFirstCommentDelaySec: number;
  initialTemplate?: CopyTemplatePro | null;
  onClearInitialTemplate?: () => void;
  onSaveDraft: (payload: ComposerProSubmitPayload) => void;
  onSubmitBatch: (payload: ComposerProSubmitPayload) => void;
  isSubmitting: boolean;
  /** Channel YouTube yang tersimpan di server, jika ada. */
  youtubeChannel: { id: string; name: string; handle: string } | null;
  onGoToAccounts: () => void;
  onGoToVault: () => void;
  onChangePreferredAiModel?: (model: string) => void;
}

const DYNAMIC_VARIABLES = [
  { key: 'judul', label: 'Judul video' },
  { key: 'brand', label: 'Nama brand/klien' },
  { key: 'tanggal', label: 'Tanggal hari ini' },
  { key: 'hari', label: 'Nama hari' },
  { key: 'cta', label: 'Call to Action' },
  { key: 'link_bio', label: 'Link di bio' },
  { key: 'akun_pengirim', label: 'Handle akun pengirim' },
  { key: 'urutan_batch', label: 'Nomor urut batch' }
] as const;

const STEPS = ['Video', 'Akun', 'Caption', 'Cek & jalankan'] as const;

const STRATEGIES = [
  { id: 'shared', label: 'Sama persis', hint: 'Semua akun memakai caption yang sama.' },
  { id: 'template_spin', label: 'Variasi otomatis', hint: 'Kata dalam {a|b|c} diacak supaya tiap akun sedikit berbeda.' },
  { id: 'per_platform', label: 'Per platform', hint: 'Instagram, TikTok, dan YouTube bisa punya caption sendiri.' },
  { id: 'per_account', label: 'Per akun', hint: 'Setiap akun bisa punya caption sendiri.' }
] as const;

const VARIABLE_FIELD_CLASS = 'mt-1 w-full rounded-lg bg-field border border-tint/10 px-2.5 py-2 text-xs text-body outline-none focus:border-[#4969EA]';

const SPINTAX_SNIPPETS = [
  '{Halo|Hai|Yo} {guys|teman-teman|semuanya}!',
  '{Cek|Intip|Simak} tips {cepat|praktis|simpel} ini',
  '{Simpan dulu|Catat ini} biar gak lupa ✨'
] as const;

const PRIVACY_LABEL = { private: 'Private', unlisted: 'Unlisted', public: 'Public' } as const;

export function ComposerProView({
  youtubeChannel,
  workspaces,
  accounts,
  mentionContacts,
  hashtagPools,
  copyTemplates,
  serverUrl,
  preferredAiModel,
  defaultDryRunMode,
  similarityThreshold,
  missingMentionPolicy,
  autoTruncate,
  defaultFirstCommentDelaySec,
  initialTemplate,
  onClearInitialTemplate,
  onSaveDraft,
  onSubmitBatch,
  isSubmitting,
  onGoToAccounts,
  onGoToVault,
  onChangePreferredAiModel
}: ComposerProViewProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const captionRef = useRef<HTMLTextAreaElement | null>(null);

  const [step, setStep] = useState(1);
  const [scheduleLater, setScheduleLater] = useState(false);
  const [scheduleAt, setScheduleAt] = useState('');
  const [gapMinutes, setGapMinutes] = useState(0);
  // Langkah yang sudah dilewati lewat tombol "Lanjut".
  const [passedSteps, setPassedSteps] = useState<number[]>([]);

  // Batch media state
  const [isDragging, setIsDragging] = useState(false);
  const [isProbing, setIsProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [mediaItems, setMediaItems] = useState<BatchMediaItem[]>([]);
  const [activeMediaId, setActiveMediaId] = useState<string | null>(null);

  // Workspace & multi-account target selection
  const [wsFilter, setWsFilter] = useState<string>('all');
  const [selectedAccountIds, setSelectedAccountIds] = useState<string[]>(() =>
    // Akun asli tidak pernah terpilih otomatis.
    accounts.filter((a) => a.status === 'connected' && !a.live).slice(0, 3).map((a) => a.id)
  );

  // 3-Tier Copy Cascade
  const [copyStrategy, setCopyStrategy] = useState<CopyStrategy>('template_spin');
  const [globalTitle, setGlobalTitle] = useState(
    initialTemplate ? 'Campaign Kolaborasi {{brand}}' : ''
  );
  const [globalCaption, setGlobalCaption] = useState(
    initialTemplate?.bodyTemplate ??
      ''
  );
  const [globalFirstComment, setGlobalFirstComment] = useState(
    initialTemplate?.defaultFirstComment ??
      ''
  );
  const [platformLayers, setPlatformLayers] = useState<Record<Platform, CopyTierLayer>>({
    instagram: { mode: 'inherit' },
    tiktok: { mode: 'inherit' },
    youtube: { mode: 'inherit' }
  });
  const [accountLayers, setAccountLayers] = useState<Record<string, CopyTierLayer>>({});
  const [targetLayers, setTargetLayers] = useState<Record<string, CopyTierLayer>>({});
  const [spintaxSeeds, setSpintaxSeeds] = useState<Record<string, string>>({});

  // Variables & Hashtag Pools
  const [varJudul, setVarJudul] = useState('');
  const [varBrand, setVarBrand] = useState('Kopi Nusantara');
  const [varCta, setVarCta] = useState('klik link di bio');
  const [varLinkBio, setVarLinkBio] = useState('https://droply.id/bio');
  const [selectedPoolIds, setSelectedPoolIds] = useState<string[]>(() =>
    hashtagPools[0] ? [hashtagPools[0].id] : []
  );
  const [hashtagPickCount, setHashtagPickCount] = useState(4);

  // Native platform metadata
  const [igMeta, setIgMeta] = useState<InstagramMetadata>({
    platform: 'instagram',
    shareToFeed: true,
    thumbOffsetMs: 0,
    locationId: '',
    collaborators: [],
    userTags: [],
    altText: '',
    firstCommentDelaySec: defaultFirstCommentDelaySec
  });
  const [collabInput, setCollabInput] = useState('');

  const [ttMeta, setTtMeta] = useState<TikTokMetadata>({
    platform: 'tiktok',
    privacyLevel: 'INBOX_DRAFT',
    disableComment: false,
    disableDuet: false,
    disableStitch: false,
    videoCoverTimestampMs: 0,
    brandContentToggle: false,
    brandOrganicToggle: false,
    isAigc: false,
    publishMode: 'INBOX_DRAFT'
  });

  const [ytMeta, setYtMeta] = useState<YouTubeMetadata>({
    platform: 'youtube',
    title: '',
    tags: ['shorts', 'creator'],
    categoryId: '22',
    // Default tertutup, supaya upload asli tidak tayang ke publik tanpa dipilih.
    privacyStatus: 'private',
    publishAt: '',
    selfDeclaredMadeForKids: false,
    defaultLanguage: 'id',
    uploadCustomThumbnail: false,
    firstCommentDelaySec: defaultFirstCommentDelaySec
  });
  const [ytTagInput, setYtTagInput] = useState('shorts, creator');

  // UI popups & tabs
  const [activeOverrideTab, setActiveOverrideTab] = useState<Platform>('instagram');
  const [activeAccountOverrideId, setActiveAccountOverrideId] = useState<string>('');
  const [autocompleteMode, setAutocompleteMode] = useState<'mention' | 'var' | null>(null);
  const [autocompleteQuery, setAutocompleteQuery] = useState('');
  const [showTemplates, setShowTemplates] = useState(false);
  const [showAiStudio, setShowAiStudio] = useState(false);
  const [previewTargetId, setPreviewTargetId] = useState<string>('');
  const [dryRunScenario, setDryRunScenario] = useState<DryRunScenario>('normal');
  const previewUrls = useRef(new Set<string>());
  const probeController = useRef<AbortController | null>(null);

  useEffect(() => () => {
    probeController.current?.abort();
    for (const url of previewUrls.current) URL.revokeObjectURL(url);
    previewUrls.current.clear();
  }, []);

  useEffect(() => {
    if (initialTemplate) onClearInitialTemplate?.();
  }, [initialTemplate, onClearInitialTemplate]);

  const activeMedia = useMemo(
    () => mediaItems.find((m) => m.id === activeMediaId) ?? mediaItems[0] ?? null,
    [mediaItems, activeMediaId]
  );

  const validations = useMemo<Record<Platform, PlatformValidationResult> | null>(() => {
    if (!activeMedia) return null;
    return validateVideoAllPlatforms(activeMedia.metadata);
  }, [activeMedia]);

  const filteredAccounts = useMemo(
    () =>
      accounts.filter(
        (a) => a.status === 'connected' && (wsFilter === 'all' || a.workspaceId === wsFilter)
      ),
    [accounts, wsFilter]
  );

  const selectedAccounts = useMemo(
    () => accounts.filter((a) => selectedAccountIds.includes(a.id) && a.status === 'connected'),
    [accounts, selectedAccountIds]
  );

  const shuffleTargetSeed = (targetId: string) => {
    const seed = generateId('seed');
    setSpintaxSeeds((prev) => ({ ...prev, [targetId]: seed }));
  };

  const matrix = useMemo(() => {
    try {
      return planBatchMatrix({
        mediaItems, accounts: selectedAccounts, strategy: copyStrategy,
        globalLayer: { title: globalTitle || '{{judul}}', caption: globalCaption, firstComment: globalFirstComment },
        baseVariables: { judul: varJudul, brand: varBrand, cta: varCta, link_bio: varLinkBio },
        mentionContacts, hashtagPools, missingMentionPolicy, similarityThreshold, autoTruncate,
        platformLayers, accountLayers, targetLayers, seeds: spintaxSeeds,
        hashtagPoolIds: selectedPoolIds, hashtagPickCount: selectedPoolIds.length ? hashtagPickCount : 0,
        metadata: {
          instagram: { ...igMeta, collaborators: collabInput.split(/[\s,]+/).map((v) => v.replace(/^@+/, '')).filter(Boolean) },
          tiktok: ttMeta,
          youtube: { ...ytMeta, tags: ytTagInput.split(',').map((v) => v.trim()).filter(Boolean) }
        }
      });
    } catch {
      return null;
    }
  }, [mediaItems, selectedAccounts, copyStrategy, globalTitle, globalCaption, globalFirstComment,
    varJudul, varBrand, varCta, varLinkBio, mentionContacts, hashtagPools, missingMentionPolicy,
    similarityThreshold, autoTruncate, platformLayers, accountLayers, targetLayers, spintaxSeeds,
    selectedPoolIds, hashtagPickCount, igMeta, collabInput, ttMeta, ytMeta, ytTagInput]);

  const shuffleAllSeeds = () => {
    setSpintaxSeeds(Object.fromEntries((matrix?.targets ?? []).map((target) => [target.targetId, generateId('seed')])));
  };

  const handleFilesSelected = async (fileList: FileList | null) => {
    if (!fileList?.length || probeController.current) return;
    const controller = new AbortController();
    probeController.current = controller;
    setProbeError(null);
    setIsProbing(true);
    const added: BatchMediaItem[] = [];
    const failed: string[] = [];
    try {
      for (const picked of Array.from(fileList)) {
        try {
          const res = await probeVideoFile(picked, controller.signal);
          if (controller.signal.aborted) {
            URL.revokeObjectURL(res.previewUrl);
            return;
          }
          previewUrls.current.add(res.previewUrl);
          added.push({ id: generateId('media'), previewUrl: res.previewUrl, file: picked, metadata: res.metadata, coverOffsetMs: 0 });
        } catch {
          if (controller.signal.aborted) return;
          failed.push(picked.name);
        }
      }
      setMediaItems((prev) => [...prev, ...added]);
      setActiveMediaId((current) => current ?? added[0]?.id ?? null);
      if (failed.length) setProbeError(`Video tidak bisa dibaca atau format tidak didukung: ${failed.join(', ')}.`);
    } finally {
      probeController.current = null;
      if (!controller.signal.aborted) {
        setIsProbing(false);
        if (fileInputRef.current) fileInputRef.current.value = '';
      }
    }
  };

  const removeMediaItem = (id: string) => {
    const item = mediaItems.find((media) => media.id === id);
    if (item) {
      URL.revokeObjectURL(item.previewUrl);
      previewUrls.current.delete(item.previewUrl);
    }
    setMediaItems((prev) => prev.filter((media) => media.id !== id));
    if (activeMediaId === id) setActiveMediaId(null);
  };

  const toggleAccount = (accountId: string) => {
    setSelectedAccountIds((prev) =>
      prev.includes(accountId) ? prev.filter((id) => id !== accountId) : [...prev, accountId]
    );
  };

  const togglePool = (poolId: string) => {
    setSelectedPoolIds((prev) =>
      prev.includes(poolId) ? prev.filter((id) => id !== poolId) : [...prev, poolId]
    );
  };

  // Deteksi trigger autocomplete `{{@` (Smart Mention) atau `{{` (Variabel) saat mengetik
  const handleCaptionChange = (value: string, cursorPos: number) => {
    setGlobalCaption(value);
    const before = value.slice(0, cursorPos);
    const mentionMatch = before.match(/\{\{@([a-zA-Z0-9_.-]*)$/);
    if (mentionMatch) {
      setAutocompleteMode('mention');
      setAutocompleteQuery((mentionMatch[1] ?? '').toLowerCase());
      return;
    }
    const varMatch = before.match(/\{\{([a-zA-Z0-9_]*)$/);
    if (varMatch) {
      setAutocompleteMode('var');
      setAutocompleteQuery((varMatch[1] ?? '').toLowerCase());
      return;
    }
    setAutocompleteMode(null);
    setAutocompleteQuery('');
  };

  const insertToken = (token: string, replaceTrigger = false) => {
    const el = captionRef.current;
    if (!el) {
      setGlobalCaption((prev) => `${prev}${prev.endsWith(' ') || !prev ? '' : ' '}${token}`);
      setAutocompleteMode(null);
      return;
    }
    const pos = el.selectionStart ?? globalCaption.length;
    const before = globalCaption.slice(0, pos);
    const after = globalCaption.slice(el.selectionEnd ?? pos);
    const trimmedBefore = replaceTrigger
      ? before.replace(/\{\{@?[a-zA-Z0-9_.-]*$/, '')
      : before;
    const next = `${trimmedBefore}${token}${after}`;
    setGlobalCaption(next);
    setAutocompleteMode(null);
    setAutocompleteQuery('');
    requestAnimationFrame(() => {
      el.focus();
      const nextPos = trimmedBefore.length + token.length;
      el.setSelectionRange(nextPos, nextPos);
    });
  };

  const applyCopyTemplate = (tpl: CopyTemplatePro) => {
    setGlobalCaption(tpl.bodyTemplate);
    if (tpl.defaultFirstComment) setGlobalFirstComment(tpl.defaultFirstComment);
    setShowTemplates(false);
  };

  const applyAiPerPlatform = (ai: AiCaptionResponse) => {
    const master = [ai.masterCaption, ai.hashtags.join(' ')].filter(Boolean).join('\n\n');
    setGlobalCaption(master);
    setCopyStrategy('per_platform');
    setPlatformLayers({
      instagram: {
        mode: 'ai_variant',
        caption: ai.perPlatform.instagram
          ? [ai.perPlatform.instagram.caption, ai.perPlatform.instagram.hashtags.join(' ')].filter(Boolean).join('\n\n')
          : master
      },
      tiktok: {
        mode: 'ai_variant',
        caption: ai.perPlatform.tiktok
          ? [ai.perPlatform.tiktok.caption, ai.perPlatform.tiktok.hashtags.join(' ')].filter(Boolean).join('\n\n')
          : master
      },
      youtube: {
        mode: 'ai_variant',
        title: ai.perPlatform.youtube?.title ?? globalTitle,
        caption: ai.perPlatform.youtube
          ? [ai.perPlatform.youtube.caption, ai.perPlatform.youtube.hashtags.join(' ')].filter(Boolean).join('\n\n')
          : master
      }
    });
  };

  const submit = (action: (payload: ComposerProSubmitPayload) => void) => {
    if (!matrix || liveProblem) return;
    // Dicek ulang saat diklik karena jam yang dipilih bisa sudah lewat.
    if (scheduleLater && action === onSubmitBatch && !(scheduleTime > Date.now())) {
      setScheduleAt('');
      return;
    }
    action({
      matrix, copyStrategy, globalCaption, dryRunScenario,
      files: Object.fromEntries(mediaItems.map((media) => [media.id, media.file])),
      ...(liveAccount && youtubeChannel && {
        liveYouTube: { accountId: liveAccount.id, channelId: youtubeChannel.id, handle: youtubeChannel.handle, madeForKids: ytMeta.selfDeclaredMadeForKids, privacy: ytMeta.privacyStatus }
      }),
      ...(scheduleLater && scheduleValid && { schedule: { at: scheduleTime, gapMs: gapMinutes * 60_000 } })
    });
  };

  const matchingMentions = mentionContacts.filter(
    (c) =>
      c.alias.toLowerCase().includes(autocompleteQuery) ||
      c.displayName.toLowerCase().includes(autocompleteQuery)
  );
  const matchingVars = DYNAMIC_VARIABLES.filter(
    (v) =>
      v.key.includes(autocompleteQuery) || v.label.toLowerCase().includes(autocompleteQuery)
  );

  const liveAccount = selectedAccounts.find((a) => a.live);
  const liveYouTube = Boolean(liveAccount);
  const liveProblem = !liveAccount
    ? null
    : !youtubeChannel || youtubeChannel.id !== liveAccount.providerUserId
      ? 'Channel YouTube belum bisa dipakai. Cek droply-server dan tab Akun.'
      : !mediaItems.length || !mediaItems.every((m) => /\.(mp4|mov)$/i.test(m.file.name))
        ? 'Upload asli butuh file video MP4 atau MOV.'
        : mediaItems.some((m) => m.file.size > 100 * 1024 * 1024)
          ? 'Upload asli dibatasi 100 MB per video.'
          : null;
  const hasBlockers = !matrix || matrix.hasBlockers;
  const scheduleTime = Date.parse(scheduleAt);
  const scheduleValid = scheduleTime > Date.now();
  const canLaunch = !liveProblem && !isSubmitting && selectedAccounts.length > 0 && !hasBlockers && !isProbing && (!scheduleLater || scheduleValid);
  const formatTime = (time: number) => new Date(time).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
  const maxSim = matrix?.maxSimilarity ?? 0;
  const activeSlot = getMediaSlots(activeMedia ? [activeMedia] : [], varJudul)[0];
  const selectedPlatformsSet = new Set(selectedAccounts.map((a) => a.platform));
  const previewTargets = matrix?.targets.filter((target) => target.mediaId === activeSlot.id) ?? [];
  const activePreview = previewTargets.find((t) => t.accountId === previewTargetId) ?? previewTargets[0] ?? null;
  const overrideAccountId = selectedAccounts.find((a) => a.id === activeAccountOverrideId)?.id ?? selectedAccounts[0]?.id;
  const overrideKey = overrideAccountId ? matrixTargetKey(activeSlot.id, overrideAccountId) : null;
  const blockedMedia = matrix?.slots.filter((slot) => matrix.targets.some((target) => target.mediaId === slot.id && !target.canPublish)) ?? [];

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-extrabold text-strong tracking-tight">Buat postingan</h1>
          <p className="text-sm text-muted mt-1">
            {mediaItems.length} video · {selectedAccounts.length} akun · {matrix?.targets.length ?? 0} postingan akan dibuat
          </p>
        </div>
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-full border bg-amber-500/15 text-amber-800 dark:text-amber-200 border-amber-500/30">
          <FlaskConical className="w-3.5 h-3.5" />
          {liveYouTube ? `YouTube asli (${PRIVACY_LABEL[ytMeta.privacyStatus]}), lainnya simulasi` : defaultDryRunMode ? 'Mode simulasi: tidak ada yang terbit' : 'Publikasi live belum tersedia'}
        </span>
      </header>

      <nav aria-label="Langkah membuat postingan">
        <ol className="grid grid-cols-4 gap-2">
          {STEPS.map((label, index) => {
            // Ceklis hilang lagi kalau isian langkahnya dikosongkan.
            const done = passedSteps.includes(index + 1)
              && (index !== 1 || selectedAccounts.length > 0)
              && (index !== 2 || globalCaption.trim() !== '');
            return (
            <li key={label}>
              <button
                type="button"
                aria-current={step === index + 1 ? 'step' : undefined}
                onClick={() => setStep(index + 1)}
                className={`w-full h-full flex flex-col sm:flex-row items-center gap-1.5 sm:gap-2.5 rounded-xl border px-2 sm:px-3 py-2.5 text-xs sm:text-sm font-semibold transition cursor-pointer ${
                  step === index + 1
                    ? 'bg-[#4969EA]/15 border-[#4969EA] text-strong'
                    : 'bg-tint/[0.03] border-tint/10 text-muted hover:text-strong'
                }`}
              >
                <span
                  className={`w-6 h-6 shrink-0 rounded-full flex items-center justify-center text-xs font-bold ${
                    done ? 'bg-emerald-600 text-white' : step === index + 1 ? 'bg-[#4969EA] text-white' : 'bg-tint/[0.08] text-soft'
                  }`}
                >
                  {done ? <Check className="w-3.5 h-3.5" strokeWidth={3} aria-hidden="true" /> : index + 1}
                </span>
                {label}
                {done && <span className="sr-only">(selesai)</span>}
              </button>
            </li>
            );
          })}
        </ol>
      </nav>

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
        <div className={`min-w-0 space-y-4 ${step >= 3 ? 'xl:col-span-7' : 'xl:col-span-8 xl:col-start-3'}`}>
        {/* ================= PANE KIRI: Batch Media Tray & Cover ================= */}
        <section hidden={step !== 1} className="space-y-4">
          <div className="droply-card p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-bold uppercase tracking-wider text-soft flex items-center gap-1.5">
                <Film className="w-3.5 h-3.5 text-blue-700 dark:text-blue-400" />
                Video ({mediaItems.length})
              </h2>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1 text-xs font-semibold text-blue-700 dark:text-blue-300 hover:text-blue-700 dark:hover:text-blue-200 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                Tambah
              </button>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm"
              className="hidden"
              onChange={(e) => void handleFilesSelected(e.target.files)}
            />

            {!activeMedia ? (
              <div
                role="button"
                tabIndex={0}
                onClick={() => fileInputRef.current?.click()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') fileInputRef.current?.click();
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDragging(false);
                  void handleFilesSelected(e.dataTransfer.files);
                }}
                className={`rounded-2xl border-2 border-dashed p-6 text-center transition cursor-pointer flex flex-col items-center justify-center min-h-[240px] ${
                  isDragging
                    ? 'border-[#4969EA] bg-[#4969EA]/15'
                    : 'border-tint/15 bg-tint/[0.02] hover:border-[#4969EA]/60'
                }`}
              >
                <UploadCloud className="w-8 h-8 text-blue-700 dark:text-blue-300 mb-3" />
                <p className="text-xs font-bold text-strong">
                  {isProbing ? 'Membaca metadata...' : 'Drop 1 atau banyak video'}
                </p>
                <p className="text-xs text-muted mt-1">
                  MP4 / MOV · disarankan 9:16
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {/* Batch Thumbnail Strip */}
                {mediaItems.length > 0 && (
                  <div className="flex gap-2 overflow-x-auto pb-1">
                    {mediaItems.map((item) => (
                      <div
                        key={item.id}
                        className={`relative shrink-0 w-14 h-20 rounded-lg overflow-hidden border cursor-pointer ${
                          item.id === activeMedia.id
                            ? 'border-[#4969EA] ring-2 ring-[#4969EA]/40'
                            : 'border-tint/10 opacity-70 hover:opacity-100'
                        }`}
                        onClick={() => setActiveMediaId(item.id)}
                      >
                        {item.metadata.thumbnailDataUrl ? (
                          <img
                            src={item.metadata.thumbnailDataUrl}
                            alt={item.metadata.fileName}
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <div className="w-full h-full bg-black flex items-center justify-center">
                            <Film className="w-4 h-4 text-faint" />
                          </div>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            removeMediaItem(item.id);
                          }}
                          className="absolute top-0.5 right-0.5 p-0.5 rounded bg-black/70 text-white hover:text-rose-700 dark:hover:text-rose-300"
                          title="Hapus video"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="relative mx-auto w-full max-w-[190px] aspect-[9/16] rounded-xl overflow-hidden bg-black border border-tint/10">
                  <video src={activeMedia.previewUrl} controls className="w-full h-full object-contain" />
                </div>

                <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                  <div className="rounded-lg bg-tint/[0.03] border border-tint/[0.06] p-2">
                    <div className="text-faint">Resolusi</div>
                    <div className="text-body font-semibold">
                      {activeMedia.metadata.width}×{activeMedia.metadata.height} (
                      {formatAspectRatio(activeMedia.metadata.width, activeMedia.metadata.height)})
                    </div>
                  </div>
                  <div className="rounded-lg bg-tint/[0.03] border border-tint/[0.06] p-2">
                    <div className="text-faint">Ukuran / Durasi</div>
                    <div className="text-body font-semibold">
                      {formatBytes(activeMedia.metadata.fileSizeBytes)} •{' '}
                      {formatDuration(activeMedia.metadata.durationMs)}
                    </div>
                  </div>
                </div>

                {/* Pilih Frame Cover (Timestamp ms) */}
                <label className="block space-y-1">
                  <div className="flex justify-between text-[11px] text-muted">
                    <span>Cover Frame Timestamp</span>
                    <span className="font-mono text-blue-700 dark:text-blue-300">
                      {(activeMedia.coverOffsetMs / 1000).toFixed(1)}s
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={Math.max(0, activeMedia.metadata.durationMs - 1)}
                    step={250}
                    value={activeMedia.coverOffsetMs}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setMediaItems((prev) =>
                        prev.map((m) => (m.id === activeMedia.id ? { ...m, coverOffsetMs: val } : m))
                      );
                    }}
                    className="w-full accent-[#4969EA]"
                  />
                </label>
              </div>
            )}

            {probeError && (
              <div className="rounded-xl bg-rose-500/10 border border-rose-500/30 p-2.5 text-xs text-rose-700 dark:text-rose-200 flex items-start gap-2">
                <XCircle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-rose-700 dark:text-rose-400" />
                <span>{probeError}</span>
              </div>
            )}
          </div>

          {/* Checklist Kompatibilitas Ringkas */}
          {validations && (
            <div className="droply-card p-4 space-y-2">
              <h3 className="text-xs font-bold text-strong">Cek syarat video</h3>
              {PLATFORMS.map((p) => {
                const res = validations[p];
                const issues = res.checks.filter((c) => c.status !== 'pass');
                return (
                  <div key={p} className="text-xs rounded-lg bg-tint/[0.03] border border-tint/[0.06] px-2.5 py-2 space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="flex items-center gap-1.5 font-semibold text-body">
                        <PlatformIcon platform={p} className="w-3.5 h-3.5" />
                        {PLATFORM_SPECS[p].shortLabel}
                      </span>
                      {res.compatible ? (
                        <span className={`flex items-center gap-1 font-semibold ${issues.length ? 'text-amber-800 dark:text-amber-300' : 'text-emerald-800 dark:text-emerald-300'}`}>
                          {issues.length ? <AlertTriangle className="w-3 h-3" /> : <CheckCircle2 className="w-3 h-3" />}
                          {issues.length ? 'Bisa, ada catatan' : 'Siap'}
                        </span>
                      ) : (
                        <span className="flex items-center gap-1 font-semibold text-rose-700 dark:text-rose-300">
                          <XCircle className="w-3 h-3" />
                          Tidak memenuhi
                        </span>
                      )}
                    </div>
                    {issues.map((check) => (
                      <p key={check.key} className={check.status === 'fail' ? 'text-rose-700 dark:text-rose-300' : 'text-amber-800 dark:text-amber-300'}>
                        {check.label}: {check.detail}
                      </p>
                    ))}
                  </div>
                );
              })}
            </div>
          )}
        </section>

          {/* Multi-Select Accounts + Workspace Filter */}
          <div hidden={step !== 2} className="droply-card p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-xs font-bold uppercase tracking-wider text-soft">
                Pilih akun tujuan ({selectedAccounts.length} dipilih)
              </h2>
              <div className="flex items-center gap-2">
                <select
                  value={wsFilter}
                  onChange={(e) => setWsFilter(e.target.value)}
                  className="rounded-lg bg-field border border-tint/10 px-2 py-1 text-xs text-body outline-none"
                >
                  <option value="all">Semua Workspace</option>
                  {workspaces.map((ws) => (
                    <option key={ws.id} value={ws.id}>
                      {ws.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={onGoToAccounts}
                  className="text-xs text-blue-700 dark:text-blue-300 hover:text-blue-700 dark:hover:text-blue-200 cursor-pointer"
                >
                  Kelola
                </button>
              </div>
            </div>

            <p className="text-xs text-muted">Klik akun untuk memilih atau membatalkan.</p>
            {filteredAccounts.length === 0 && (
              <p className="text-xs text-amber-800 dark:text-amber-200">Belum ada akun di sini. Klik “Kelola” untuk menambahkan.</p>
            )}

            <div className="flex flex-wrap gap-2">
              {filteredAccounts.map((acc) => {
                const active = selectedAccountIds.includes(acc.id);
                return (
                  <button
                    key={acc.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => toggleAccount(acc.id)}
                    className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-xl border text-left transition cursor-pointer ${
                      active
                        ? 'bg-[#4969EA]/20 border-[#4969EA] text-strong'
                        : 'bg-tint/[0.02] border-tint/[0.08] text-muted hover:text-strong'
                    }`}
                  >
                    <span className={`p-1 rounded-md border ${platformBadgeClasses(acc.platform)}`}>
                      <PlatformIcon platform={acc.platform} className="w-3 h-3" />
                    </span>
                    <span className="text-xs font-semibold font-mono">{acc.handle}</span>
                    <span className={`text-[10px] font-bold ${acc.live ? 'text-emerald-800 dark:text-emerald-300' : 'text-faint'}`}>{acc.live ? 'ASLI' : 'demo'}</span>
                    {active && <CheckCircle2 className="w-3.5 h-3.5" />}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Caption: isian utama terlihat, sisanya di opsi lanjutan */}
          <div hidden={step !== 3} className="droply-card p-4 space-y-3">
            <div>
              <h2 className="text-base font-bold text-strong">Tulis caption</h2>
              <p className="text-xs text-muted">Cukup isi satu kotak ini. Hasilnya langsung terlihat di pratinjau.</p>
            </div>

            {/* Global Caption Textarea + Autocomplete Popup */}
            <div className="relative space-y-2">
              <label htmlFor="droply-caption" className="sr-only">Caption</label>
              <textarea
                id="droply-caption"
                ref={captionRef}
                rows={6}
                value={globalCaption}
                onChange={(e) => handleCaptionChange(e.target.value, e.target.selectionStart)}
                placeholder="Contoh: Halo teman-teman! Cek menu kopi terbaru kami ✨"
                className="w-full rounded-xl bg-field border border-tint/10 focus:border-[#4969EA] focus:ring-2 focus:ring-[#4969EA]/25 outline-none p-3 text-sm text-body leading-relaxed resize-y"
              />

              {autocompleteMode && (
                <div className="absolute left-0 right-0 top-full mt-1 rounded-xl bg-popover border border-[#4969EA]/50 shadow-2xl p-2 z-30 max-h-56 overflow-y-auto space-y-1">
                  <div className="flex items-center justify-between px-2 py-1 text-[11px] font-bold text-blue-700 dark:text-blue-300 uppercase">
                    <span>
                      {autocompleteMode === 'mention'
                        ? 'Pustaka mention'
                        : 'Variabel Dinamis'}
                    </span>
                    <button
                      type="button"
                      onClick={() => setAutocompleteMode(null)}
                      className="text-muted hover:text-strong cursor-pointer"
                    >
                      Tutup
                    </button>
                  </div>
                  {autocompleteMode === 'mention' ? (
                    matchingMentions.length === 0 ? (
                      <button
                        type="button"
                        onClick={onGoToVault}
                        className="w-full text-left px-2.5 py-2 text-xs text-amber-800 dark:text-amber-200 hover:bg-tint/[0.05] rounded-lg cursor-pointer"
                      >
                        Alias belum ditemukan — Tambah di Mention Vault →
                      </button>
                    ) : (
                      matchingMentions.map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() => insertToken(`{{@${c.alias}}}`, true)}
                          className="w-full text-left px-2.5 py-2 rounded-lg hover:bg-[#4969EA]/20 transition cursor-pointer"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-mono font-bold text-blue-700 dark:text-blue-200">
                              {'{{@'}{c.alias}{'}}'}
                            </span>
                            <span className="text-[11px] text-muted">{c.displayName}</span>
                          </div>
                          <div className="flex flex-wrap gap-1.5 mt-1 text-[11px] text-muted">
                            {(['instagram', 'tiktok', 'youtube'] as const).map((p) => {
                              const h = c.handles.find((x) => x.platform === p);
                              return (
                                <span
                                  key={p}
                                  className={h ? 'text-emerald-800 dark:text-emerald-300' : 'text-amber-800 dark:text-amber-300'}
                                >
                                  {PLATFORM_SPECS[p].shortLabel}: {h ? `@${h.handleWithoutAt}` : 'kosong'}
                                </span>
                              );
                            })}
                          </div>
                        </button>
                      ))
                    )
                  ) : (
                    matchingVars.map((v) => (
                      <button
                        key={v.key}
                        type="button"
                        onClick={() => insertToken(`{{${v.key}}}`, true)}
                        className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg hover:bg-[#4969EA]/20 text-xs cursor-pointer"
                      >
                        <span className="font-mono text-blue-700 dark:text-blue-200">{`{{${v.key}}}`}</span>
                        <span className="text-xs text-muted">{v.label}</span>
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setShowAiStudio(true)}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold bg-[#4969EA]/25 hover:bg-[#4969EA]/40 text-blue-700 dark:text-blue-100 border border-[#4969EA]/50 cursor-pointer"
              >
                <Sparkles className="w-3 h-3" />
                Asisten AI
              </button>
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setShowTemplates((v) => !v)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold bg-tint/[0.05] hover:bg-tint/[0.1] text-body border border-tint/10 cursor-pointer"
                >
                  Template
                </button>
                {showTemplates && (
                  <div className="absolute left-0 mt-1.5 w-64 rounded-xl bg-popover border border-tint/15 shadow-2xl p-1.5 z-30 space-y-1">
                    {copyTemplates.map((tpl) => (
                      <button
                        key={tpl.id}
                        type="button"
                        onClick={() => applyCopyTemplate(tpl)}
                        className="w-full text-left p-2 rounded-lg hover:bg-tint/[0.06] cursor-pointer"
                      >
                        <div className="text-xs font-bold text-strong">{tpl.name}</div>
                        <div className="text-[11px] text-muted truncate">{tpl.bodyTemplate}</div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {(copyStrategy === 'per_platform' || copyStrategy === 'per_account') && (
              <p className="text-xs text-amber-800 dark:text-amber-200">Sebagian akun memakai caption sendiri. Ubah di Opsi lanjutan.</p>
            )}

            <details className="rounded-xl border border-tint/10 p-3">
              <summary className="cursor-pointer text-sm font-semibold text-body">Opsi lanjutan <span className="font-normal text-muted">(boleh dilewati)</span></summary>
              <div className="mt-3 space-y-4">
            <div className="space-y-2">
              <h3 className="text-xs font-semibold text-soft">Perbedaan antar akun</h3>
              <div className="flex flex-wrap gap-1 p-1 rounded-lg bg-field border border-tint/[0.08]">
                {STRATEGIES.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    aria-pressed={copyStrategy === s.id}
                    onClick={() => setCopyStrategy(s.id)}
                    className={`flex-1 whitespace-nowrap px-2.5 py-1.5 rounded-md text-xs font-semibold transition cursor-pointer ${
                      copyStrategy === s.id ? 'bg-[#4969EA] text-white' : 'text-muted hover:text-body'
                    }`}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
              <p className="text-xs text-muted">{STRATEGIES.find((s) => s.id === copyStrategy)?.hint}</p>
            </div>


            <div className="space-y-2">
              <h3 className="text-xs font-semibold text-soft">Sisipkan ke caption</h3>
              <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setAutocompleteMode('mention');
                  setAutocompleteQuery('');
                }}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold bg-blue-500/15 hover:bg-blue-500/25 text-blue-700 dark:text-blue-200 border border-blue-500/30 cursor-pointer"
              >
                <AtSign className="w-3 h-3" />
                Mention
              </button>
              <button
                type="button"
                onClick={() => {
                  setAutocompleteMode('var');
                  setAutocompleteQuery('');
                }}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold bg-tint/[0.05] hover:bg-tint/[0.1] text-body border border-tint/10 cursor-pointer"
              >
                Isian otomatis
              </button>
              <button
                type="button"
                onClick={() =>
                  insertToken(
                    SPINTAX_SNIPPETS[Math.floor(Math.random() * SPINTAX_SNIPPETS.length)] ??
                      SPINTAX_SNIPPETS[0]
                  )
                }
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-800 dark:text-emerald-200 border border-emerald-500/30 cursor-pointer"
              >
                <Shuffle className="w-3 h-3" />
                Variasi kata
              </button>
              </div>
            </div>

            <details className="rounded-xl border border-tint/10 bg-tint/[0.02] p-3">
              <summary className="cursor-pointer text-xs font-semibold text-body">Isian otomatis: judul, brand, ajakan, link</summary>
              <p className="mt-2 text-xs text-muted">Nilai ini menggantikan {'{{judul}}'}, {'{{brand}}'}, {'{{cta}}'}, dan {'{{link_bio}}'} di caption.</p>
              <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-soft">
                <label>Judul<input type="text" value={varJudul} onChange={(e) => setVarJudul(e.target.value)} placeholder="Kosong = nama file" className={VARIABLE_FIELD_CLASS} /></label>
                <label>Brand<input type="text" value={varBrand} onChange={(e) => setVarBrand(e.target.value)} className={VARIABLE_FIELD_CLASS} /></label>
                <label>Ajakan (CTA)<input type="text" value={varCta} onChange={(e) => setVarCta(e.target.value)} className={VARIABLE_FIELD_CLASS} /></label>
                <label>Link di bio<input type="text" value={varLinkBio} onChange={(e) => setVarLinkBio(e.target.value)} className={VARIABLE_FIELD_CLASS} /></label>
              </div>
            </details>

            {/* First Comment Global */}
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-muted flex items-center gap-1.5">
                <MessageSquare className="w-3 h-3 text-blue-700 dark:text-blue-400" />
                Komentar pertama (otomatis di IG/YouTube, pengingat manual di TikTok)
              </label>
              <input
                type="text"
                value={globalFirstComment}
                onChange={(e) => setGlobalFirstComment(e.target.value)}
                placeholder="Komentar pertama otomatis setelah video terbit..."
                className="w-full rounded-xl bg-field border border-tint/10 focus:border-[#4969EA] outline-none px-3 py-2 text-xs text-body"
              />
            </div>

            {/* Hashtag Rotation Pools */}
            <details className="rounded-xl border border-tint/10 bg-tint/[0.02] p-3">
              <summary className="cursor-pointer text-xs font-semibold text-body">Hashtag ({selectedPoolIds.length} grup dipilih)</summary>
              <div className="mt-2 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-soft flex items-center gap-1.5">
                  <Hash className="w-3.5 h-3.5 text-blue-700 dark:text-blue-400" />
                  Grup hashtag
                </span>
                <span className="text-muted">
                  Ambil acak{' '}
                  <input
                    type="number"
                    min={0}
                    max={20}
                    value={hashtagPickCount}
                    onChange={(e) => setHashtagPickCount(Math.max(0, Math.min(20, Math.trunc(Number(e.target.value) || 0))))}
                    className="w-11 mx-1 rounded bg-field border border-tint/15 px-1.5 py-0.5 text-center text-strong"
                  />{' '}
                  tag unik
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {hashtagPools.map((pool) => {
                  const active = selectedPoolIds.includes(pool.id);
                  return (
                    <button
                      key={pool.id}
                      type="button"
                      onClick={() => togglePool(pool.id)}
                      className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border transition cursor-pointer ${
                        active
                          ? 'bg-emerald-500/20 text-emerald-800 dark:text-emerald-200 border-emerald-500/40'
                          : 'bg-tint/[0.03] text-muted border-tint/10 hover:text-strong'
                      }`}
                    >
                      {pool.name} ({pool.tags.length})
                    </button>
                  );
                })}
              </div>
              </div>
            </details>

            {/* Level 2 Override: Per Platform */}
            {(copyStrategy === 'per_platform' || copyStrategy === 'per_account') && (
              <div className="space-y-2.5 pt-2 border-t border-tint/[0.06]">
                <div className="text-xs font-bold text-blue-700 dark:text-blue-300">
                  Caption per platform
                </div>
                <div className="flex gap-1.5">
                  {PLATFORMS.map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => setActiveOverrideTab(p)}
                      className={`flex-1 inline-flex items-center justify-center gap-1.5 py-1.5 rounded-lg text-xs font-semibold border cursor-pointer ${
                        activeOverrideTab === p
                          ? 'bg-[#4969EA] text-white border-[#4969EA]'
                          : 'bg-field text-muted border-tint/10'
                      }`}
                    >
                      <PlatformIcon platform={p} className="w-3 h-3" />
                      {PLATFORM_SPECS[p].shortLabel}
                    </button>
                  ))}
                </div>
                <div className="flex items-center gap-2 text-xs">
                  <span className="text-muted">Mode:</span>
                  <select
                    value={platformLayers[activeOverrideTab].mode}
                    onChange={(e) =>
                      setPlatformLayers((prev) => ({
                        ...prev,
                        [activeOverrideTab]: {
                          ...prev[activeOverrideTab],
                          mode: e.target.value as OverrideMode,
                          caption: prev[activeOverrideTab].caption ?? globalCaption
                        }
                      }))
                    }
                    className="rounded-lg bg-field border border-tint/10 px-2 py-1 text-body"
                  >
                    <option value="inherit">Ikuti caption utama</option>
                    <option value="custom">Tulis sendiri</option>
                    <option value="template_spin">Variasi otomatis</option>
                    <option value="ai_variant">Hasil AI</option>
                  </select>
                </div>
                {platformLayers[activeOverrideTab].mode !== 'inherit' && (
                  <textarea
                    rows={3}
                    value={platformLayers[activeOverrideTab].caption ?? ''}
                    onChange={(e) =>
                      setPlatformLayers((prev) => ({
                        ...prev,
                        [activeOverrideTab]: { ...prev[activeOverrideTab], caption: e.target.value }
                      }))
                    }
                    className="w-full rounded-xl bg-field border border-tint/10 p-2.5 text-xs text-body outline-none focus:border-[#4969EA]"
                    placeholder={`Caption khusus ${activeOverrideTab}...`}
                  />
                )}
              </div>
            )}

            {/* Level 3 Override: Per Akun */}
            {copyStrategy === 'per_account' && selectedAccounts.length > 0 && (
              <div className="space-y-2.5 pt-2 border-t border-tint/[0.06]">
                <div className="text-xs font-bold text-emerald-800 dark:text-emerald-300">
                  Caption per akun
                </div>
                <select
                  value={overrideAccountId ?? ''}
                  onChange={(e) => setActiveAccountOverrideId(e.target.value)}
                  className="w-full rounded-lg bg-field border border-tint/10 px-2.5 py-1.5 text-xs text-body"
                >
                  {selectedAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.platform.toUpperCase()} — {acc.handle} ({acc.displayName})
                    </option>
                  ))}
                </select>
                {(() => {
                  const targetAccId = overrideAccountId ?? '';
                  const layer = accountLayers[targetAccId] ?? { mode: 'inherit' as OverrideMode };
                  return (
                    <div className="space-y-2">
                      <select
                        value={layer.mode}
                        onChange={(e) =>
                          setAccountLayers((prev) => ({
                            ...prev,
                            [targetAccId]: {
                              ...layer,
                              mode: e.target.value as OverrideMode,
                              caption: layer.caption ?? globalCaption
                            }
                          }))
                        }
                        className="rounded-lg bg-field border border-tint/10 px-2 py-1 text-xs text-body"
                      >
                        <option value="inherit">Ikuti caption platform/utama</option>
                        <option value="custom">Tulis sendiri</option>
                        <option value="template_spin">Variasi otomatis</option>
                      </select>
                      {layer.mode !== 'inherit' && (
                        <textarea
                          rows={3}
                          value={layer.caption ?? ''}
                          onChange={(e) =>
                            setAccountLayers((prev) => ({
                              ...prev,
                              [targetAccId]: { ...layer, caption: e.target.value }
                            }))
                          }
                          placeholder="Tulis kata-kata unik khusus akun ini..."
                          className="w-full rounded-xl bg-field border border-tint/10 p-2.5 text-xs text-body outline-none focus:border-emerald-500"
                        />
                      )}
                    </div>
                  );
                })()}
              </div>
            )}
              </div>
            </details>
          </div>

          {/* Ringkasan sebelum dijalankan */}
          <div hidden={step !== 4} className="space-y-4">
            <div className="droply-card p-4 space-y-3">
              <div>
                <h2 className="text-base font-bold text-strong">{matrix?.targets.length ?? 0} postingan akan dibuat</h2>
                <p className="text-xs text-muted">Klik salah satu untuk melihat hasilnya di pratinjau.</p>
              </div>
              {!globalCaption.trim() && (
                <p className="text-xs text-amber-800 dark:text-amber-200">Caption masih kosong.</p>
              )}
              <ul className="space-y-1.5">
                {(matrix?.targets ?? []).map((t, index) => (
                  <li key={t.targetId}>
                    <button
                      type="button"
                      aria-pressed={activePreview?.targetId === t.targetId}
                      onClick={() => {
                        setPreviewTargetId(t.accountId);
                        if (mediaItems.some((m) => m.id === t.mediaId)) setActiveMediaId(t.mediaId);
                      }}
                      className={`w-full flex items-center gap-3 rounded-xl border p-2.5 text-left cursor-pointer ${
                        activePreview?.targetId === t.targetId ? 'border-[#4969EA] bg-[#4969EA]/15' : 'border-tint/10 hover:bg-tint/[0.04]'
                      }`}
                    >
                      <span className={`p-1.5 rounded-lg border ${platformBadgeClasses(t.platform)}`}>
                        <PlatformIcon platform={t.platform} className="w-4 h-4" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-semibold text-strong">{t.accountHandle}</span>
                        <span className="block truncate text-xs text-muted">
                          {mediaItems.find((m) => m.id === t.mediaId)?.metadata.fileName ?? 'Contoh tanpa file video'}
                        </span>
                        {scheduleLater && scheduleValid && (
                          <span className="block text-xs text-blue-700 dark:text-blue-300">Jadwal: {formatTime(scheduleTime + index * gapMinutes * 60_000)}</span>
                        )}
                        {t.blockers.map((b, i) => (
                          <span key={i} className="block text-xs text-rose-700 dark:text-rose-300">{b}</span>
                        ))}
                      </span>
                      {t.canPublish
                        ? <span className="flex items-center gap-1 text-xs font-semibold text-emerald-800 dark:text-emerald-300"><CheckCircle2 className="w-4 h-4" /> Siap</span>
                        : <span className="flex items-center gap-1 text-xs font-semibold text-rose-700 dark:text-rose-300"><XCircle className="w-4 h-4" /> Bermasalah</span>}
                    </button>
                  </li>
                ))}
              </ul>
              {selectedAccounts.length === 0 && (
                <p className="text-xs text-amber-800 dark:text-amber-200">Belum ada akun dipilih. Kembali ke langkah “Akun”.</p>
              )}
            </div>

            <details className="droply-card p-4">
              <summary className="cursor-pointer text-sm font-semibold text-body">Pengaturan platform <span className="font-normal text-muted">(sudah diisi default)</span></summary>
              <div className="mt-3 space-y-3">
            {selectedPlatformsSet.has('instagram') && (
              <div className="rounded-xl bg-inset border border-pink-500/20 p-3 space-y-2 text-xs">
                <div className="font-bold text-pink-700 dark:text-pink-300 flex items-center gap-1.5">
                  <PlatformIcon platform="instagram" className="w-3.5 h-3.5" />
                  Instagram Reels
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={collabInput}
                    onChange={(e) => setCollabInput(e.target.value)}
                    placeholder="Collaborators (@user1, @user2)"
                    className="rounded-lg bg-raised border border-tint/10 px-2.5 py-1.5 text-xs text-body"
                  />
                  <input
                    type="text"
                    value={igMeta.locationId ?? ''}
                    onChange={(e) => setIgMeta((p) => ({ ...p, locationId: e.target.value }))}
                    placeholder="Location ID (opsional)"
                    className="rounded-lg bg-raised border border-tint/10 px-2.5 py-1.5 text-xs text-body"
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-soft">
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={igMeta.shareToFeed}
                      onChange={(e) => setIgMeta((p) => ({ ...p, shareToFeed: e.target.checked }))}
                      className="accent-[#4969EA]"
                    />
                    Share to Feed
                  </label>
                  <span className="text-[11px] text-amber-800 dark:text-amber-200">
                    Audio tren: gunakan audio tertanam di video
                  </span>
                </div>
              </div>
            )}

            {selectedPlatformsSet.has('tiktok') && (
              <div className="rounded-xl bg-inset border border-cyan-400/20 p-3 space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-cyan-800 dark:text-cyan-300 flex items-center gap-1.5">
                    <PlatformIcon platform="tiktok" className="w-3.5 h-3.5" />
                    TikTok
                  </span>
                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-tint/[0.06] text-soft">
                    {ttMeta.publishMode === 'INBOX_DRAFT' ? 'Draft Inbox' : 'Direct Post'}
                  </span>
                </div>
                <select
                  value={ttMeta.privacyLevel}
                  onChange={(e) => {
                    const level = e.target.value as TikTokPrivacyLevel;
                    setTtMeta((p) => ({
                      ...p,
                      privacyLevel: level,
                      publishMode: level === 'INBOX_DRAFT' ? 'INBOX_DRAFT' : 'DIRECT_POST'
                    }));
                  }}
                  className="w-full rounded-lg bg-raised border border-tint/10 px-2.5 py-1.5 text-xs text-body"
                >
                  <option value="INBOX_DRAFT">Inbox Draft (Tanpa wajib audit Direct Post)</option>
                  <option value="PUBLIC_TO_EVERYONE">Direct Post — Public</option>
                  <option value="MUTUAL_FOLLOW_FRIENDS">Direct Post — Friends</option>
                  <option value="SELF_ONLY">Direct Post — Private</option>
                </select>
                <div className="flex flex-wrap gap-3 text-soft">
                  <label className="flex items-center gap-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={!ttMeta.disableComment}
                      onChange={(e) => setTtMeta((p) => ({ ...p, disableComment: !e.target.checked }))}
                      className="accent-[#4969EA]"
                    />
                    Komentar
                  </label>
                  <label className="flex items-center gap-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={!ttMeta.disableDuet}
                      onChange={(e) => setTtMeta((p) => ({ ...p, disableDuet: !e.target.checked }))}
                      className="accent-[#4969EA]"
                    />
                    Duet
                  </label>
                  <label className="flex items-center gap-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={!ttMeta.disableStitch}
                      onChange={(e) => setTtMeta((p) => ({ ...p, disableStitch: !e.target.checked }))}
                      className="accent-[#4969EA]"
                    />
                    Stitch
                  </label>
                  <label className="flex items-center gap-1 cursor-pointer text-amber-800 dark:text-amber-200">
                    <input
                      type="checkbox"
                      checked={ttMeta.isAigc}
                      onChange={(e) => setTtMeta((p) => ({ ...p, isAigc: e.target.checked }))}
                      className="accent-[#4969EA]"
                    />
                    Label AI
                  </label>
                  <label className="flex items-center gap-1 cursor-pointer text-blue-700 dark:text-blue-200">
                    <input
                      type="checkbox"
                      checked={ttMeta.brandContentToggle}
                      onChange={(e) =>
                        setTtMeta((p) => ({ ...p, brandContentToggle: e.target.checked }))
                      }
                      className="accent-[#4969EA]"
                    />
                    Paid Promo
                  </label>
                </div>
              </div>
            )}

            {selectedPlatformsSet.has('youtube') && (
              <div className="rounded-xl bg-inset border border-red-500/20 p-3 space-y-2 text-xs">
                <div className="font-bold text-red-700 dark:text-red-300 flex items-center gap-1.5">
                  <PlatformIcon platform="youtube" className="w-3.5 h-3.5" />
                  YouTube Shorts
                </div>
                <input
                  type="text"
                  maxLength={100}
                  value={ytMeta.title}
                  onChange={(e) => setYtMeta((p) => ({ ...p, title: e.target.value }))}
                  placeholder="Judul khusus YouTube Shorts (maks 100 char)"
                  className="w-full rounded-lg bg-raised border border-tint/10 px-2.5 py-1.5 text-xs text-body"
                />
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={ytMeta.privacyStatus}
                    onChange={(e) =>
                      setYtMeta((p) => ({
                        ...p,
                        privacyStatus: e.target.value as YouTubeMetadata['privacyStatus']
                      }))
                    }
                    className="rounded-lg bg-raised border border-tint/10 px-2.5 py-1.5 text-xs text-body"
                  >
                    <option value="public">Public</option>
                    <option value="unlisted">Unlisted</option>
                    <option value="private">Private</option>
                  </select>
                  <input
                    type="text"
                    value={ytTagInput}
                    onChange={(e) => setYtTagInput(e.target.value)}
                    placeholder="tags: shorts, tips"
                    className="rounded-lg bg-raised border border-tint/10 px-2.5 py-1.5 text-xs text-body"
                  />
                </div>
                <div className="flex flex-wrap gap-3 text-soft">
                  <label className="flex items-center gap-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={ytMeta.selfDeclaredMadeForKids}
                      onChange={(e) =>
                        setYtMeta((p) => ({ ...p, selfDeclaredMadeForKids: e.target.checked }))
                      }
                      className="accent-[#4969EA]"
                    />
                    Made for Kids
                  </label>
                  <label className="flex items-center gap-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={ytMeta.uploadCustomThumbnail}
                      onChange={(e) =>
                        setYtMeta((p) => ({ ...p, uploadCustomThumbnail: e.target.checked }))
                      }
                      className="accent-[#4969EA]"
                    />
                    Upload Thumbnail (kuota+)
                  </label>
                </div>
              </div>
            )}
              </div>
            </details>

            <div className="droply-card p-4 space-y-3">
              <h2 className="text-base font-bold text-strong">Kapan dijalankan?</h2>
              <div className="grid grid-cols-2 gap-2">
                {([[false, 'Sekarang'], [true, 'Jadwalkan']] as const).map(([later, label]) => (
                  <button
                    key={label}
                    type="button"
                    aria-pressed={scheduleLater === later}
                    onClick={() => setScheduleLater(later)}
                    className={`rounded-xl border py-2 text-sm font-semibold cursor-pointer ${
                      scheduleLater === later ? 'border-[#4969EA] bg-[#4969EA]/15 text-strong' : 'border-tint/10 text-muted hover:text-strong'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {scheduleLater && (
                <div className="space-y-2">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-soft">
                    <label>Tanggal dan jam
                      <input type="datetime-local" value={scheduleAt} onChange={(e) => setScheduleAt(e.target.value)} className={VARIABLE_FIELD_CLASS} />
                    </label>
                    <label>Jeda antar postingan
                      <select value={gapMinutes} onChange={(e) => setGapMinutes(Number(e.target.value))} className={VARIABLE_FIELD_CLASS}>
                        <option value={0}>Tanpa jeda (bersamaan)</option>
                        <option value={15}>15 menit</option>
                        <option value={30}>30 menit</option>
                        <option value={60}>1 jam</option>
                      </select>
                    </label>
                  </div>
                  {!scheduleValid && <p className="text-xs text-amber-800 dark:text-amber-200">Pilih tanggal dan jam yang belum lewat.</p>}
                  <p className="text-xs text-muted">Masih simulasi. Jadwal dijalankan droply-server, jadi tab boleh ditutup asalkan server tetap menyala.</p>
                </div>
              )}
            {liveAccount && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-200 space-y-1">
                <p className="font-semibold">Upload asli ke YouTube: {liveAccount.displayName}</p>
                {liveProblem ? <p>{liveProblem}</p> : (
                  <>
                    <label className="flex items-center gap-2 pt-1">
                      Siapa yang bisa melihat
                      <select
                        value={ytMeta.privacyStatus}
                        onChange={(e) => setYtMeta((p) => ({ ...p, privacyStatus: e.target.value as YouTubeMetadata['privacyStatus'] }))}
                        className="rounded-lg bg-field border border-tint/10 px-2 py-1 text-body"
                      >
                        <option value="private">Private (cuma kamu)</option>
                        <option value="unlisted">Unlisted (yang punya link)</option>
                        <option value="public">Public (semua orang)</option>
                      </select>
                    </label>
                    {ytMeta.privacyStatus === 'public' && <p className="font-semibold">Video akan langsung tayang ke publik begitu terupload.</p>}
                    <p>Audiens: {ytMeta.selfDeclaredMadeForKids ? 'dibuat untuk anak-anak' : 'tidak dibuat untuk anak-anak'}. Akun demo tetap simulasi.</p>
                  </>
                )}
              </div>
            )}

            {/* Action Buttons */}
            <div className="space-y-2">
              <button
                type="button"
                disabled={!canLaunch}
                onClick={() => submit(onSubmitBatch)}
                className="w-full py-2.5 rounded-xl text-xs font-bold droply-glow-btn text-white disabled:opacity-40 flex items-center justify-center gap-2 transition cursor-pointer"
              >
                <FlaskConical className="w-4 h-4" />
                {isSubmitting ? 'Mengirim ke server…' : liveYouTube ? (scheduleLater ? 'Jadwalkan (YouTube asli)' : 'Upload sekarang (YouTube asli)') : scheduleLater ? 'Jadwalkan Simulasi' : 'Tes Simulasi (Dry-Run)'}: {matrix?.targets.length ?? 0} postingan
              </button>

              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={!matrix || isProbing || isSubmitting || Boolean(liveProblem)}
                   onClick={() => submit(onSaveDraft)}
                  className="px-4 py-2.5 rounded-xl text-xs font-semibold bg-tint/[0.05] hover:bg-tint/[0.1] text-body border border-tint/10 flex items-center justify-center gap-1.5 transition cursor-pointer"
                >
                  <Save className="w-3.5 h-3.5" />
                  Simpan draf
                </button>
                <p className="flex-1 self-center text-xs text-muted">{liveYouTube ? 'Draf tidak diupload sampai dijadwalkan atau dijalankan.' : 'Simulasi tidak menerbitkan apa pun.'}</p>
              </div>
              {hasBlockers && (
                <p className="text-xs text-rose-700 dark:text-rose-300 text-center">
                  {!matrix ? 'Input Copy Engine tidak valid.' : 'Periksa target yang diblokir di video: ' + blockedMedia.map((slot) => slot.media?.metadata.fileName ?? slot.title).join(', ')}
                </p>
              )}
            </div>
            {/* Pilihan skenario Dry-Run */}
            <details hidden={scheduleLater} className="rounded-xl bg-tint/[0.03] border border-tint/[0.06] p-3">
              <summary className="cursor-pointer text-xs font-semibold text-soft">Opsi uji lanjutan</summary>
              <p className="my-2 text-xs text-muted">Pilih skenario gangguan untuk disimulasikan.</p>
              <select
                value={dryRunScenario}
                onChange={(e) =>
                  setDryRunScenario(e.target.value as DryRunScenario)
                }
                className="w-full rounded-lg bg-field border border-tint/10 px-2.5 py-1.5 text-xs text-body"
              >
                <option value="normal">Normal (semua target sukses + first comment)</option>
                <option value="transient_429">Simulasi 429 Rate-Limit (uji auto-retry backoff)</option>
                <option value="expired_token">Simulasi Token Expired (uji aksi Hubungkan Ulang)</option>
              </select>
            </details>

            </div>
          </div>
          <div className="flex items-center justify-between gap-3">
            <button type="button" disabled={step === 1} onClick={() => setStep(step - 1)} className="px-4 py-2.5 rounded-xl text-sm font-semibold bg-tint/[0.05] hover:bg-tint/[0.1] text-body border border-tint/10 disabled:opacity-40 cursor-pointer">
              Kembali
            </button>
            {step < STEPS.length && (
              <button type="button" onClick={() => { setPassedSteps((prev) => (prev.includes(step) ? prev : [...prev, step])); setStep(step + 1); }} className="droply-glow-btn px-5 py-2.5 rounded-xl text-sm font-bold text-white cursor-pointer">
                Lanjut: {STEPS[step]}
              </button>
            )}
          </div>
        </div>

        {/* ================= PANE KANAN: Pratinjau target & Similarity ================= */}
        <section hidden={step < 3} className="xl:col-span-5 min-w-0 space-y-4 xl:sticky xl:top-4">
          <div className="droply-card p-4 space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button type="button" onClick={shuffleAllSeeds} disabled={copyStrategy === 'shared'} className="order-last inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold bg-tint/[0.05] hover:bg-tint/[0.1] text-body border border-tint/10 disabled:opacity-40 cursor-pointer">
                <Shuffle className="w-3.5 h-3.5 text-blue-700 dark:text-blue-300" />
                Acak semua
              </button>
              <h2 className="text-xs font-bold uppercase tracking-wider text-soft">
                Pratinjau hasil
              </h2>
            </div>

            <p className="text-xs text-muted">Video: {activeMedia?.metadata.fileName ?? 'Sampel simulasi (tanpa file)'}</p>
            {previewTargets.length === 0 ? (
              <p className="text-xs text-muted">
                Pilih minimal 1 akun di langkah “Akun” untuk melihat hasilnya.
              </p>
            ) : (
              <>
                <div className="flex flex-wrap gap-1.5">
                  {previewTargets.map((t) => (
                    <button
                      key={t.targetId}
                      type="button"
                      onClick={() => setPreviewTargetId(t.accountId)}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition cursor-pointer ${
                        activePreview?.targetId === t.targetId
                          ? 'bg-[#4969EA] text-white border-[#4969EA]'
                          : 'bg-field text-muted border-tint/10 hover:text-strong'
                      }`}
                    >
                      <PlatformIcon platform={t.platform} className="w-3 h-3" />
                      {t.accountHandle}
                      {t.blockers.length > 0 && <XCircle className="w-3 h-3 text-rose-700 dark:text-rose-300" />}
                    </button>
                  ))}
                </div>

                {activePreview && (
                  <div className="rounded-xl bg-field border border-tint/[0.09] p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className={`p-1.5 rounded-lg border ${platformBadgeClasses(activePreview.platform)}`}>
                          <PlatformIcon platform={activePreview.platform} className="w-3.5 h-3.5" />
                        </span>
                        <div>
                          <div className="text-xs font-bold text-strong">{activePreview.accountHandle}</div>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => shuffleTargetSeed(activePreview.targetId)}
                         disabled={copyStrategy === 'shared'}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-semibold bg-tint/[0.06] hover:bg-[#4969EA]/30 text-body border border-tint/10 cursor-pointer"
                        title="Acak ulang seed Spintax & hashtag hanya untuk video dan akun ini"
                      >
                        <RefreshCw className="w-3 h-3" />
                        Acak
                      </button>
                    </div>

                    {activePreview.platform === 'youtube' && activePreview.resolvedTitle && (
                      <div className="text-xs font-bold text-strong border-b border-tint/[0.06] pb-2">
                        {activePreview.resolvedTitle}
                      </div>
                    )}

                    <div className="text-xs text-body whitespace-pre-wrap leading-relaxed min-h-[72px]">
                      {activePreview.resolvedCaption || '(caption kosong)'}
                    </div>

                    {activePreview.resolvedFirstComment && (
                      <div className="rounded-lg bg-raised border border-tint/[0.06] p-2.5 text-xs text-soft">
                        <span className="text-blue-700 dark:text-blue-300 font-semibold">Komentar pertama:</span>{' '}
                        {activePreview.resolvedFirstComment}
                        {PLATFORM_LIMITS[activePreview.platform].capabilities.firstComment ===
                          'manual_reminder' && (
                          <span className="ml-1.5 text-[11px] text-amber-800 dark:text-amber-300">(manual reminder)</span>
                        )}
                      </div>
                    )}

                    <div className="flex flex-wrap gap-1.5 text-[11px] pt-2 border-t border-tint/[0.06]">
                      <span
                        className={`px-2 py-0.5 rounded-full border ${
                          activePreview.charLength > activePreview.maxCharLimit
                            ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30'
                            : 'bg-tint/[0.04] text-soft border-tint/10'
                        }`}
                      >
                        {activePreview.charLength}/{activePreview.maxCharLimit} karakter
                      </span>
                    </div>

                    {activePreview.blockers.map((b, i) => (
                      <div key={i} className="rounded-lg bg-rose-500/10 border border-rose-500/30 px-2.5 py-1.5 text-xs text-rose-700 dark:text-rose-200 flex items-start gap-1.5">
                        <XCircle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-rose-700 dark:text-rose-400" />
                        <span>{b}</span>
                      </div>
                    ))}
                    {activePreview.warnings.map((w, i) => (
                      <div key={i} className="rounded-lg bg-amber-500/10 border border-amber-500/25 px-2.5 py-1.5 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-800 dark:text-amber-400" />
                        <span>{w}</span>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}

          </div>
        </section>
      </div>

      <AiCaptionStudio
        open={showAiStudio}
        currentCaption={globalCaption}
        serverUrl={serverUrl}
        preferredModel={preferredAiModel}
        selectedPlatforms={Array.from(selectedPlatformsSet)}
        videoFileName={activeMedia?.metadata.fileName}
        durationSec={activeMedia ? Math.round(activeMedia.metadata.durationMs / 1000) : undefined}
        onApplyMaster={(txt) => setGlobalCaption(txt)}
        onApplyPerPlatform={applyAiPerPlatform}
        onChangePreferredModel={onChangePreferredAiModel}
        onClose={() => setShowAiStudio(false)}
      />
    </div>
  );
}
