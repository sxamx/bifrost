import { NotebookActivity } from './NotebookActivity';
import { ContextPreviewRing } from './ContextPreviewRing';
import { NotebookPreview } from './NotebookPreview';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, DEFAULT_PLAYGROUND_SYSTEM_PROMPT } from '../api';
import type {
  NotebookToolActivity,
  NotebookStreamEvent,
  PlaygroundChatMessage,
  PlaygroundChatRequest,
  PlaygroundChatSettings,
  PlaygroundChatSummary,
  PlaygroundChatTurn,
  PlaygroundImageAttachment,
  ProviderModelItem,
  ReasoningEffort,
} from '../types';
import {
  MAX_PLAYGROUND_ATTACHMENTS,
  MAX_PLAYGROUND_TOTAL_ATTACHMENT_BYTES,
  PLAYGROUND_IMAGE_ACCEPT,
  formatBytesCompact,
  modelDeclaresImageInput,
  preparePlaygroundImageFile,
} from '../utils/playgroundImages';
import { InfoTip } from './InfoTip';

const DEFAULT_TEMPERATURE = 0.7;
const DEFAULT_MAX_TOKENS = 2048;
const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'none';

interface DisplayChatTurn extends PlaygroundChatTurn {
  error?: string | null;
  errorCode?: string | null;
}

function contextTurns(turns: DisplayChatTurn[]): DisplayChatTurn[] {
  return turns.filter((turn) => {
    const content = turn.content.trim();
    const error = (turn.error ?? '').trim();
    return !(turn.role === 'assistant' && (error || turn.errorCode) &&
      (!content || !error || content === error));
  });
}

function contextMessages(turns: DisplayChatTurn[]): PlaygroundChatRequest['messages'] {
  return contextTurns(turns).map(({ role, content, attachments }) => ({
    role, content, ...(attachments?.length ? { attachments } : {}),
  }));
}

interface PlaygroundErrorState {
  message: string;
  code?: string | null;
  status?: number | null;
}

function extractPlaygroundError(err: unknown, fallback: string): PlaygroundErrorState {
  if (err instanceof ApiError) {
    const bifrostCode =
      typeof err.data?.bifrost_code === 'string' && err.data.bifrost_code.trim().length > 0
        ? err.data.bifrost_code.trim()
        : null;
    const fallbackCode =
      typeof err.data?.code === 'string' && err.data.code.trim().length > 0
        ? err.data.code.trim()
        : null;
    return {
      message: err.message || fallback,
      code: bifrostCode ?? fallbackCode,
      status: err.status,
    };
  }
  return {
    message: err instanceof Error && err.message ? err.message : fallback,
    code: null,
    status: null,
  };
}

function isModalityNotSupportedCode(code?: string | null): boolean {
  return (code ?? '').trim().toLowerCase() === 'modality_not_supported';
}

function isRateLimitErrorState(code?: string | null, status?: number | null): boolean {
  const c = (code ?? '').trim().toLowerCase();
  return (
    status === 429 ||
    c === 'rate_limit' ||
    c === 'rate_limit_exceeded' ||
    c === 'quota_exceeded' ||
    c === 'too_many_requests' ||
    c === '429'
  );
}

function renderInlineMarkdown(text: string): React.ReactNode[] {
  const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return tokens.map((tok, i) => {
    if (tok.startsWith('`') && tok.endsWith('`') && tok.length > 2) {
      return (
        <code
          key={i}
          className="mono"
          style={{
            background: 'var(--surface-2)',
            padding: '1px 5px',
            borderRadius: 4,
            fontSize: '0.88em',
          }}
        >
          {tok.slice(1, -1)}
        </code>
      );
    }
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
      return <strong key={i}>{tok.slice(2, -2)}</strong>;
    }
    return <React.Fragment key={i}>{tok}</React.Fragment>;
  });
}

const SimpleMarkdown: React.FC<{ text: string }> = ({ text }) => {
  const parts = text.split(/(```[\s\S]*?```)/g);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, wordBreak: 'break-word' }}>
      {parts.map((part, idx) => {
        if (part.startsWith('```') && part.endsWith('```') && part.length >= 6) {
          const inner = part.slice(3, -3).replace(/^[a-zA-Z0-9_-]+\n/, '');
          return (
            <pre
              key={idx}
              className="mono"
              style={{
                margin: 0,
                padding: '9px 11px',
                borderRadius: 7,
                background: 'var(--panel)',
                border: '1px solid var(--line)',
                overflowX: 'auto',
                fontSize: '0.8rem',
                lineHeight: 1.45,
              }}
            >
              <code>{inner}</code>
            </pre>
          );
        }
        const lines = part.split('\n');
        return (
          <div key={idx} style={{ whiteSpace: 'pre-wrap' }}>
            {lines.map((line, lineIdx) => (
              <React.Fragment key={lineIdx}>
                {renderInlineMarkdown(line)}
                {lineIdx < lines.length - 1 ? '\n' : null}
              </React.Fragment>
            ))}
          </div>
        );
      })}
    </div>
  );
};

function formatRelativeTime(ts: number): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '';
  const ms = ts < 1_000_000_000_000 ? ts * 1000 : ts;
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 45) return 'ahora';
  if (diffSec < 3600) return `hace ${Math.floor(diffSec / 60)} min`;
  if (diffSec < 86400) return `hace ${Math.floor(diffSec / 3600)} h`;
  const days = Math.floor(diffSec / 86400);
  if (days === 1) return 'ayer';
  if (days < 7) return `hace ${days} d`;
  return new Intl.DateTimeFormat('es-ES', { day: '2-digit', month: 'short' }).format(new Date(ms));
}

function mapStoredMessageToTurn(msg: PlaygroundChatMessage): DisplayChatTurn {
  const m = msg.metrics;
  const hasUsage =
    m &&
    (typeof m.promptTokens === 'number' ||
      typeof m.completionTokens === 'number' ||
      typeof m.reasoningTokens === 'number');
  const promptTokens = m?.promptTokens ?? 0;
  const completionTokens = m?.completionTokens ?? 0;
  const reasoningTokens = m?.reasoningTokens ?? 0;

  return {
    id: msg.id,
    role: msg.role === 'assistant' ? 'assistant' : 'user',
    content: msg.content,
    reasoningContent: msg.reasoningContent ?? undefined,
    attachments:
      Array.isArray(msg.attachments) && msg.attachments.length > 0 ? msg.attachments : undefined,
    model: msg.modelFullId ?? undefined,
    notebookToolActivity: m?.notebookToolActivity,
    notebookTurn: m?.notebookTurn,
    ttftMs: m?.ttftMs ?? null,
    tokensPerSec: m?.tokensPerSec ?? null,
    usage: hasUsage
      ? {
          promptTokens,
          completionTokens,
          reasoningTokens,
          totalTokens: promptTokens + completionTokens + reasoningTokens,
        }
      : undefined,
    error: m?.error ?? null,
    errorCode: m?.errorCode ?? null,
    createdAt: msg.createdAt,
  };
}

function upsertChatSummary(
  list: PlaygroundChatSummary[],
  updated: PlaygroundChatSummary
): PlaygroundChatSummary[] {
  const rest = list.filter((c) => c.id !== updated.id);
  return [updated, ...rest].sort((a, b) => b.updatedAt - a.updatedAt);
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String((err as { name?: unknown }).name) : '';
  return name === 'AbortError';
}

function parseClampedMaxTokens(raw: string): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_TOKENS;
  return Math.max(64, Math.min(32768, parsed));
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function advanceUtf16Index(target: string, currentIndex: number, step: number): number {
  let next = Math.min(target.length, currentIndex + step);
  if (next > 0 && next < target.length) {
    const prevCode = target.charCodeAt(next - 1);
    // Avoid splitting UTF-16 surrogate pairs (emojis / astral plane characters)
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      next = Math.min(target.length, next + 1);
    }
  }
  return next;
}

interface PlaygroundTabProps {
  initialModelFullId?: string | null;
  onInitialModelConsumed?: () => void;
}

export const PlaygroundTab: React.FC<PlaygroundTabProps> = ({
  initialModelFullId,
  onInitialModelConsumed,
}) => {
  const [models, setModels] = useState<ProviderModelItem[]>([]);
  const [disabledModelsMap, setDisabledModelsMap] = useState<Record<string, ProviderModelItem>>({});
  const [modelsLoading, setModelsLoading] = useState(true);

  // HU-43 / HU-43b Encrypted Per-Account Chat History State
  const [chats, setChats] = useState<PlaygroundChatSummary[]>([]);
  const [chatsLoading, setChatsLoading] = useState(true);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [activeChatInProgress, setActiveChatInProgress] = useState(false);
  const [loadingChatId, setLoadingChatId] = useState<string | null>(null);
  const [contextMode, setContextMode] = useState<'off' | 'trim' | 'compact'>('off');
  const [contextThreshold, setContextThreshold] = useState(85);
  const [contextTarget, setContextTarget] = useState(65);
  const [contextTurnCount, setContextTurnCount] = useState(1);
  const [pendingTrim, setPendingTrim] = useState<number | null>(null);
  const [contextBusy, setContextBusy] = useState(false);
  const [contextNotice, setContextNotice] = useState('');
  const [contextSummary, setContextSummary] = useState<{ text: string; coveredMessages: number }>();
  const [contextOmitted, setContextOmitted] = useState(0);
  const [creatingChat, setCreatingChat] = useState(Boolean(initialModelFullId));
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth > 940 : true
  );

  // Rename / Delete / Clear confirmation states
  const [renamingChatId, setRenamingChatId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [savingRename, setSavingRename] = useState(false);
  const [chatToDelete, setChatToDelete] = useState<PlaygroundChatSummary | null>(null);
  const [clearModalOpen, setClearModalOpen] = useState(false);
  const [modalBusy, setModalBusy] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  // Configuration Panel State (persisted encrypted per chat in HU-43b)
  const [selectedModel, setSelectedModel] = useState(initialModelFullId ?? '');
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(DEFAULT_REASONING_EFFORT);
  const [temperature, setTemperature] = useState(DEFAULT_TEMPERATURE);
  const [maxTokensInput, setMaxTokensInput] = useState(String(DEFAULT_MAX_TOKENS));
  const [systemPrompt, setSystemPrompt] = useState('');
  const [useDefaultSystemPrompt, setUseDefaultSystemPrompt] = useState(true);
  const [paramsOpen, setParamsOpen] = useState(false);
  const [paramsSection, setParamsSection] = useState<'general' | 'context'>('general');
  const [memoryOpen, setMemoryOpen] = useState(false);

  // Chat Multi-Turn & Multimodal Attachment State (PG-MEDIA-01)
  const [turns, setTurns] = useState<DisplayChatTurn[]>([]);
  const [promptInput, setPromptInput] = useState('');
  const [pendingAttachments, setPendingAttachments] = useState<PlaygroundImageAttachment[]>([]);
  const [processingImages, setProcessingImages] = useState(false);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [isDragActive, setIsDragActive] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<PlaygroundImageAttachment | null>(null);
  const [streamingContent, setStreamingContent] = useState<string | null>(null);
  const [streamingReasoning, setStreamingReasoning] = useState('');
  const [liveNotebookEvents, setLiveNotebookEvents] = useState<NotebookToolActivity[]>([]);
  const [notebookPhase, setNotebookPhase] = useState<Extract<NotebookStreamEvent, { phase: string }> | null>(null);
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState<PlaygroundErrorState | null>(null);

  const scrollBoxRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const processingImagesRef = useRef(false);
  const attachmentEpochRef = useRef(0);
  const isNearBottomRef = useRef(true);
  const reqIdRef = useRef(0);
  const loadChatReqIdRef = useRef(0);
  const isMountedRef = useRef(true);
  const activeChatIdRef = useRef<string | null>(null);
  const initialModelRef = useRef(initialModelFullId);
  const createChatInFlightRef = useRef(false);
  const streamAbortRef = useRef<AbortController | null>(null);
  const settingsDebounceRef = useRef<number | null>(null);
  const bgPollTimerRef = useRef<number | null>(null);

  // Adaptive 60fps stream smoothing buffers (avoid setState per micro-chunk SSE)
  const streamTargetContentRef = useRef('');
  const streamTargetReasoningRef = useRef('');
  const streamDisplayedContentRef = useRef('');
  const streamDisplayedReasoningRef = useRef('');
  const streamRafRef = useRef<number | null>(null);

  useEffect(() => {
    activeChatIdRef.current = activeChatId;
  }, [activeChatId]);

  const stopBackgroundPolling = useCallback(() => {
    if (bgPollTimerRef.current !== null) {
      window.clearInterval(bgPollTimerRef.current);
      bgPollTimerRef.current = null;
    }
  }, []);

  const clearSettingsDebounce = useCallback(() => {
    if (settingsDebounceRef.current !== null) {
      window.clearTimeout(settingsDebounceRef.current);
      settingsDebounceRef.current = null;
    }
  }, []);

  const cancelStreamSmoothing = useCallback((resetState = true) => {
    if (streamRafRef.current !== null) {
      window.cancelAnimationFrame(streamRafRef.current);
      streamRafRef.current = null;
    }
    streamTargetContentRef.current = '';
    streamTargetReasoningRef.current = '';
    streamDisplayedContentRef.current = '';
    streamDisplayedReasoningRef.current = '';
    if (resetState) {
      setStreamingContent(null);
      setStreamingReasoning('');
      setLiveNotebookEvents([]);
      setNotebookPhase(null);
    }
  }, []);

  const scheduleStreamSmoothing = useCallback((expectedReqId: number) => {
    if (streamRafRef.current !== null) return;

    const stepFrame = () => {
      streamRafRef.current = null;
      if (!isMountedRef.current || reqIdRef.current !== expectedReqId) return;

      const targetR = streamTargetReasoningRef.current;
      const displayedR = streamDisplayedReasoningRef.current;
      const backlogR = targetR.length - displayedR.length;
      if (backlogR > 0) {
        const stepR = Math.max(2, Math.ceil(backlogR / 6));
        const nextIdxR = advanceUtf16Index(targetR, displayedR.length, stepR);
        const nextR = targetR.slice(0, nextIdxR);
        streamDisplayedReasoningRef.current = nextR;
        setStreamingReasoning(nextR);
      }

      const targetC = streamTargetContentRef.current;
      const displayedC = streamDisplayedContentRef.current;
      const backlogC = targetC.length - displayedC.length;
      if (backlogC > 0) {
        const stepC = Math.max(2, Math.ceil(backlogC / 6));
        const nextIdxC = advanceUtf16Index(targetC, displayedC.length, stepC);
        const nextC = targetC.slice(0, nextIdxC);
        streamDisplayedContentRef.current = nextC;
        setStreamingContent(nextC);
      }

      const remainingR =
        streamTargetReasoningRef.current.length - streamDisplayedReasoningRef.current.length;
      const remainingC =
        streamTargetContentRef.current.length - streamDisplayedContentRef.current.length;
      if (remainingR > 0 || remainingC > 0) {
        streamRafRef.current = window.requestAnimationFrame(stepFrame);
      }
    };

    streamRafRef.current = window.requestAnimationFrame(stepFrame);
  }, []);

  const pushStreamBuffer = useCallback(
    (expectedReqId: number, partialContent: string, partialReasoning = '') => {
      if (!isMountedRef.current || reqIdRef.current !== expectedReqId) return;
      streamTargetContentRef.current = partialContent;
      streamTargetReasoningRef.current = partialReasoning;

      if (prefersReducedMotion()) {
        if (streamRafRef.current !== null) {
          window.cancelAnimationFrame(streamRafRef.current);
          streamRafRef.current = null;
        }
        streamDisplayedContentRef.current = partialContent;
        streamDisplayedReasoningRef.current = partialReasoning;
        setStreamingContent(partialContent);
        setStreamingReasoning(partialReasoning);
        return;
      }

      scheduleStreamSmoothing(expectedReqId);
    },
    [scheduleStreamSmoothing]
  );

  const abortLocalStream = useCallback(() => {
    if (streamAbortRef.current) {
      streamAbortRef.current.abort();
      streamAbortRef.current = null;
    }
    reqIdRef.current += 1;
    cancelStreamSmoothing(true);
    setSending(false);
  }, [cancelStreamSmoothing]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      reqIdRef.current += 1;
      loadChatReqIdRef.current += 1;
      if (streamAbortRef.current) {
        streamAbortRef.current.abort();
        streamAbortRef.current = null;
      }
      if (streamRafRef.current !== null) {
        window.cancelAnimationFrame(streamRafRef.current);
        streamRafRef.current = null;
      }
      if (settingsDebounceRef.current !== null) {
        window.clearTimeout(settingsDebounceRef.current);
        settingsDebounceRef.current = null;
      }
      if (bgPollTimerRef.current !== null) {
        window.clearInterval(bgPollTimerRef.current);
        bgPollTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setModalError(null);
  }, [chatToDelete, clearModalOpen]);

  useEffect(() => {
    if (!chatToDelete && !clearModalOpen && !lightboxImage) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (lightboxImage) {
          setLightboxImage(null);
          return;
        }
        if (!modalBusy) {
          setChatToDelete(null);
          setClearModalOpen(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [chatToDelete, clearModalOpen, lightboxImage, modalBusy]);

  const applyChatSettings = useCallback((settings?: PlaygroundChatSettings | null) => {
    setReasoningEffort(settings?.reasoningEffort ?? DEFAULT_REASONING_EFFORT);
    setTemperature(
      typeof settings?.temperature === 'number' && Number.isFinite(settings.temperature)
        ? settings.temperature
        : DEFAULT_TEMPERATURE
    );
    setMaxTokensInput(
      typeof settings?.maxTokens === 'number' && Number.isFinite(settings.maxTokens)
        ? String(settings.maxTokens)
        : String(DEFAULT_MAX_TOKENS)
    );
    setSystemPrompt(typeof settings?.systemPrompt === 'string' ? settings.systemPrompt : '');
    setContextMode(settings?.contextPolicy?.mode ?? 'off');
    setContextThreshold(settings?.contextPolicy?.triggerPct ?? 85);
    setContextTarget(settings?.contextPolicy?.targetPct ?? 65);
  }, []);

  const persistChatConfig = useCallback(
    (
      chatId: string,
      nextModelFullId: string,
      nextSettings: PlaygroundChatSettings,
      debounceMs = 0
    ) => {
      clearSettingsDebounce();
      const execute = () => {
        void api
          .updatePlaygroundChat(chatId, {
            modelFullId: nextModelFullId || null,
            settings: nextSettings,
          })
          .then((updated) => {
            if (isMountedRef.current) {
              setChats((prev) => upsertChatSummary(prev, updated));
            }
          })
          .catch(() => {
            // Non-blocking settings sync
          });
      };

      if (debounceMs > 0) {
        settingsDebounceRef.current = window.setTimeout(() => {
          settingsDebounceRef.current = null;
          execute();
        }, debounceMs);
      } else {
        execute();
      }
    },
    [clearSettingsDebounce]
  );

  const startBackgroundPolling = useCallback(
    (chatId: string) => {
      stopBackgroundPolling();
      let polling = false;

      const tick = async () => {
        if (!isMountedRef.current || polling || activeChatIdRef.current !== chatId) return;
        polling = true;
        try {
          const detail = await api.getPlaygroundChat(chatId);
          if (!isMountedRef.current || activeChatIdRef.current !== chatId) return;
          const stillRunning = Boolean(detail.inProgress ?? detail.chat.inProgress);
          setActiveChatInProgress(stillRunning);
          setChats((prev) => upsertChatSummary(prev, { ...detail.chat, inProgress: stillRunning }));
          setTurns(
            detail.messages
              .filter((m) => m.role === 'user' || m.role === 'assistant')
              .map(mapStoredMessageToTurn)
          );
          if (!stillRunning) {
            stopBackgroundPolling();
          }
        } catch {
          // Keep polling quietly on transient errors
        } finally {
          polling = false;
        }
      };

      bgPollTimerRef.current = window.setInterval(() => {
        void tick();
      }, 2000);
    },
    [stopBackgroundPolling]
  );

  const loadChatDetail = useCallback(
    async (chatId: string, activeModels?: ProviderModelItem[]) => {
      if (createChatInFlightRef.current) return;
      // Allow switching away freely while another chat streams; backend continues persisting it
      if (activeChatIdRef.current !== chatId) {
        abortLocalStream();
      }
      stopBackgroundPolling();
      clearSettingsDebounce();

      const reqId = ++loadChatReqIdRef.current;
      isNearBottomRef.current = true;
      setLoadingChatId(chatId);
      setChatError(null);
      setHistoryError(null);
      attachmentEpochRef.current += 1;
      setPendingAttachments([]);
      setAttachmentError(null);
      try {
        const detail = await api.getPlaygroundChat(chatId);
        if (!isMountedRef.current || reqId !== loadChatReqIdRef.current) return;
        const inProgress = Boolean(detail.inProgress ?? detail.chat.inProgress);
        setPendingTrim(null);
        setContextNotice('');
        setContextSummary(detail.contextSummary);
        setContextOmitted(detail.contextOmittedMessages ?? 0);
        setActiveChatId(detail.chat.id);
        activeChatIdRef.current = detail.chat.id;
        setActiveChatInProgress(inProgress);
        setChats((prev) => upsertChatSummary(prev, { ...detail.chat, inProgress }));
        setTurns(
          detail.messages
            .filter((m) => m.role === 'user' || m.role === 'assistant')
            .map(mapStoredMessageToTurn)
        );
        const list = activeModels ?? models;
        if (detail.chat.modelFullId) {
          const isKnownActive = list.some((m) => m.fullId === detail.chat.modelFullId);
          if (isKnownActive || detail.chat.modelFullId in disabledModelsMap) {
            setSelectedModel(detail.chat.modelFullId);
          } else {
            // Preserve stored model ID even if retired/disabled so the disabled warning is shown (LOG-14)
            setSelectedModel(detail.chat.modelFullId);
          }
        }
        applyChatSettings(detail.settings ?? detail.chat.settings ?? null);
        if (inProgress) {
          startBackgroundPolling(detail.chat.id);
        }
        if (typeof window !== 'undefined' && window.innerWidth <= 940) {
          setHistoryOpen(false);
        }
      } catch (err) {
        if (!isMountedRef.current || reqId !== loadChatReqIdRef.current) return;
        setHistoryError(
          err instanceof ApiError ? err.message : 'No se pudo cargar la conversación seleccionada.'
        );
      } finally {
        if (isMountedRef.current && reqId === loadChatReqIdRef.current) {
          setLoadingChatId(null);
        }
      }
    },
    [
      abortLocalStream,
      applyChatSettings,
      clearSettingsDebounce,
      models,
      startBackgroundPolling,
      stopBackgroundPolling,
    ]
  );

  useEffect(() => {
    let cancelled = false;
    setModelsLoading(true);
    setChatsLoading(true);

    Promise.allSettled([api.getModels(), api.getPlaygroundChats()]).then(
      async ([modelsRes, chatsRes]) => {
        if (cancelled) return;
        const allFetched = modelsRes.status === 'fulfilled' ? modelsRes.value : [];
        const activeModels = allFetched.filter((m) => m.active !== false && !m.disabledByAdmin);
        const disabledMap: Record<string, ProviderModelItem> = {};
        for (const m of allFetched) {
          if (m.active === false || m.disabledByAdmin) {
            disabledMap[m.fullId] = m;
          }
        }
        setModels(activeModels);
        setDisabledModelsMap(disabledMap);
        const requestedModel = initialModelRef.current;
        if (!requestedModel && activeModels.length > 0) {
          setSelectedModel((prev) =>
            prev && (activeModels.some((m) => m.fullId === prev) || Boolean(disabledMap[prev]))
              ? prev
              : activeModels[0].fullId
          );
        }
        setModelsLoading(false);

        const sorted = chatsRes.status === 'fulfilled'
          ? [...chatsRes.value].sort((a, b) => b.updatedAt - a.updatedAt)
          : [];
        setChats(sorted);
        setChatsLoading(false);

        if (requestedModel) {
          initialModelRef.current = null;
          onInitialModelConsumed?.();
          setSelectedModel(requestedModel);
          if (!activeModels.some((model) => model.fullId === requestedModel)) {
            setCreatingChat(false);
            setHistoryError('El modelo solicitado ya no está disponible. Selecciona otro modelo activo.');
            return;
          }
          await createChatForModel(requestedModel);
        } else if (sorted.length > 0) {
          await loadChatDetail(sorted[0].id, activeModels);
        }
      }
    );

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleChatScroll = useCallback(() => {
    const el = scrollBoxRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    isNearBottomRef.current = distanceFromBottom <= 72;
  }, []);

  useEffect(() => {
    if (scrollBoxRef.current && isNearBottomRef.current) {
      scrollBoxRef.current.scrollTop = scrollBoxRef.current.scrollHeight;
    }
  }, [turns, streamingContent, streamingReasoning, activeChatInProgress, liveNotebookEvents, notebookPhase]);

  const currentModelObj = models.find((m) => m.fullId === selectedModel) ?? null;
  const disabledModelObj = !currentModelObj && selectedModel ? disabledModelsMap[selectedModel] ?? null : null;
  const isSelectedModelDisabled = Boolean(
    selectedModel && !modelsLoading && !currentModelObj
  );
  const includedTurns = contextTurns(turns);
  const contextualTurnIndexes = new Map(includedTurns.map((turn, index) => [turn.id, index]));
  const includedSummary = contextSummary;
  const estimatedHistoryTokens = includedTurns.slice(includedSummary?.coveredMessages ?? 0)
    .reduce((sum, turn) => sum + Math.ceil((turn.content.length + 12) / 4) +
      (turn.attachments?.length ?? 0) * 64, 0);
  const estimatedSummaryTokens = includedSummary
    ? Math.ceil((JSON.stringify(includedSummary.text).length + 72) / 4) : 0;
  const effectiveSystemText = systemPrompt.trim() || (useDefaultSystemPrompt ? DEFAULT_PLAYGROUND_SYSTEM_PROMPT : '');
  const estimatedSystemTokens = effectiveSystemText ? Math.ceil((effectiveSystemText.length + 12) / 4) : 0;
  const estimatedDraftTokens = promptInput.trim() || pendingAttachments.length
    ? Math.ceil((promptInput.trim().length + 12) / 4) + pendingAttachments.length * 64 : 0;
  const estimatedContextTokens = estimatedHistoryTokens + estimatedSystemTokens + estimatedDraftTokens + estimatedSummaryTokens;
  const inputBudget = !currentModelObj?.isVirtualRoute && currentModelObj?.contextLength
    ? currentModelObj.contextLength - parseClampedMaxTokens(maxTokensInput) : null;
  const supportsReasoning = Boolean(currentModelObj?.capabilities?.reasoning);
  const supportsImageInput = modelDeclaresImageInput(currentModelObj);
  const fallbackVisionModel =
    models.find((m) => m.fullId !== selectedModel && modelDeclaresImageInput(m)) ?? null;
  const totalPendingAttachmentBytes = pendingAttachments.reduce(
    (acc, item) => acc + (item.sizeBytes || 0),
    0
  );
  const activeChat = chats.find((c) => c.id === activeChatId) ?? null;

  const canAttachMoreImages =
    !sending &&
    !creatingChat &&
    !processingImages &&
    !activeChatInProgress &&
    !isSelectedModelDisabled &&
    models.length > 0 &&
    pendingAttachments.length < MAX_PLAYGROUND_ATTACHMENTS;

  async function handleAddImageFiles(rawFiles: FileList | File[]) {
    if (
      processingImagesRef.current ||
      creatingChat ||
      sending ||
      activeChatInProgress ||
      isSelectedModelDisabled ||
      models.length === 0
    ) {
      return;
    }
    const files = Array.from(rawFiles);
    if (files.length === 0) return;

    setAttachmentError(null);
    setChatError(null);

    const remainingSlots = MAX_PLAYGROUND_ATTACHMENTS - pendingAttachments.length;
    if (remainingSlots <= 0) {
      setAttachmentError(
        `Solo puedes adjuntar hasta ${MAX_PLAYGROUND_ATTACHMENTS} imágenes por mensaje.`
      );
      return;
    }

    const toProcess = files.slice(0, remainingSlots);
    const errors: string[] = [];
    if (files.length > remainingSlots) {
      const excess = files.length - remainingSlots;
      errors.push(
        `${excess === 1 ? 'Se omitió 1 imagen' : `Se omitieron ${excess} imágenes`}: el máximo es ${MAX_PLAYGROUND_ATTACHMENTS} por mensaje.`
      );
    }

    const epoch = attachmentEpochRef.current;
    processingImagesRef.current = true;
    setProcessingImages(true);
    try {
      const existingDataUrls = new Set(pendingAttachments.map((a) => a.dataUrl));
      let runningBytes = totalPendingAttachmentBytes;
      const added: PlaygroundImageAttachment[] = [];

      for (const file of toProcess) {
        try {
          const prepared = await preparePlaygroundImageFile(file);
          if (!isMountedRef.current || attachmentEpochRef.current !== epoch) return;
          if (existingDataUrls.has(prepared.dataUrl)) {
            continue;
          }
          if (runningBytes + prepared.sizeBytes > MAX_PLAYGROUND_TOTAL_ATTACHMENT_BYTES) {
            errors.push(
              `No se pudo añadir «${prepared.name ?? 'imagen'}»: se supera el tope total de 2 MiB por mensaje.`
            );
            continue;
          }
          existingDataUrls.add(prepared.dataUrl);
          runningBytes += prepared.sizeBytes;
          added.push(prepared);
        } catch (err) {
          errors.push(
            err instanceof Error ? err.message : 'No se pudo procesar una de las imágenes.'
          );
        }
      }

      if (!isMountedRef.current || attachmentEpochRef.current !== epoch) return;
      if (added.length > 0) {
        setPendingAttachments((prev) => [...prev, ...added].slice(0, MAX_PLAYGROUND_ATTACHMENTS));
      }
      if (errors.length > 0) {
        setAttachmentError(errors.join(' '));
      }
    } finally {
      processingImagesRef.current = false;
      if (isMountedRef.current) {
        setProcessingImages(false);
      }
    }
  }

  function handleRemovePendingAttachment(index: number) {
    if (sending || processingImages || processingImagesRef.current) return;
    setPendingAttachments((prev) => prev.filter((_, idx) => idx !== index));
    setAttachmentError(null);
  }

  function handleComposerPaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const items = e.clipboardData?.items;
    if (!items || items.length === 0) return;

    const pastedImages: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          pastedImages.push(file);
        }
      }
    }
    if (pastedImages.length === 0) return;

    const plainText = e.clipboardData.getData('text/plain');
    if (!plainText) {
      e.preventDefault();
    }
    void handleAddImageFiles(pastedImages);
  }

  function handleDragEnter(e: React.DragEvent<HTMLElement>) {
    if (!canAttachMoreImages || !e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    if (!isDragActive) {
      setIsDragActive(true);
    }
  }

  function handleDragOver(e: React.DragEvent<HTMLElement>) {
    if (!canAttachMoreImages || !e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
  }

  function handleDragLeave(e: React.DragEvent<HTMLElement>) {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragActive(false);
    }
  }

  function handleDrop(e: React.DragEvent<HTMLElement>) {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragActive(false);
    if (!canAttachMoreImages) return;
    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      void handleAddImageFiles(e.dataTransfer.files);
    }
  }

  function handleCancelGeneration() {
    const partialText = streamTargetContentRef.current || streamDisplayedContentRef.current;
    const partialReasoning =
      streamTargetReasoningRef.current || streamDisplayedReasoningRef.current;
    abortLocalStream();
    stopBackgroundPolling();
    setActiveChatInProgress(false);
    if (activeChatIdRef.current) {
      const targetId = activeChatIdRef.current;
      setChats((prev) =>
        prev.map((c) => (c.id === targetId ? { ...c, inProgress: false } : c))
      );
    }
    if (partialText || partialReasoning) {
      setTurns((prev) => [
        ...prev,
        {
          id: `a-cancel-${Date.now()}`,
          role: 'assistant',
          content: partialText || '(Generación detenida antes de emitir texto)',
          reasoningContent: partialReasoning || undefined,
          model: selectedModel || undefined,
          createdAt: Date.now(),
        },
      ]);
    }
    setChatError({ message: 'Generación cancelada.', code: null, status: null });
  }

  function buildCurrentSettings(overrides?: Partial<PlaygroundChatSettings>): PlaygroundChatSettings {
    const rawPrompt =
      overrides?.systemPrompt !== undefined ? overrides.systemPrompt : systemPrompt;
    const normalizedPrompt = typeof rawPrompt === 'string' && rawPrompt.trim().length > 0
      ? rawPrompt
      : null;
    return {
      reasoningEffort: overrides?.reasoningEffort ?? reasoningEffort,
      temperature: overrides?.temperature !== undefined ? overrides.temperature : temperature,
      maxTokens:
        overrides?.maxTokens !== undefined
          ? overrides.maxTokens
          : parseClampedMaxTokens(maxTokensInput),
      systemPrompt: normalizedPrompt,
      contextPolicy: overrides?.contextPolicy ?? {
        mode: contextMode, triggerPct: contextThreshold, targetPct: contextTarget,
      },
    };
  }

  function handleModelChange(nextModel: string) {
    if (creatingChat || createChatInFlightRef.current) return;
    setSelectedModel(nextModel);
    if (activeChatId) {
      persistChatConfig(activeChatId, nextModel, buildCurrentSettings(), 0);
    }
  }

  function handleReasoningChange(nextEffort: ReasoningEffort) {
    setReasoningEffort(nextEffort);
    if (activeChatId) {
      persistChatConfig(
        activeChatId,
        selectedModel,
        buildCurrentSettings({ reasoningEffort: nextEffort }),
        0
      );
    }
  }

  function handleTemperatureChange(nextTemp: number) {
    setTemperature(nextTemp);
    if (activeChatId) {
      persistChatConfig(
        activeChatId,
        selectedModel,
        buildCurrentSettings({ temperature: nextTemp }),
        350
      );
    }
  }

  function handleMaxTokensChange(rawVal: string) {
    setMaxTokensInput(rawVal);
    if (activeChatId) {
      const parsed = Number.parseInt(rawVal, 10);
      if (Number.isFinite(parsed) && parsed >= 64 && parsed <= 32768) {
        persistChatConfig(
          activeChatId,
          selectedModel,
          buildCurrentSettings({ maxTokens: parsed }),
          450
        );
      }
    }
  }

  function handleMaxTokensBlur() {
    const clamped = parseClampedMaxTokens(maxTokensInput);
    setMaxTokensInput(String(clamped));
    if (activeChatId) {
      persistChatConfig(
        activeChatId,
        selectedModel,
        buildCurrentSettings({ maxTokens: clamped }),
        0
      );
    }
  }

  function handleSystemPromptChange(nextPrompt: string) {
    setSystemPrompt(nextPrompt);
    if (activeChatId) {
      persistChatConfig(
        activeChatId,
        selectedModel,
        buildCurrentSettings({ systemPrompt: nextPrompt }),
        500
      );
    }
  }

  async function handleCreateNewChat() {
    if (creatingChat || modelsLoading || chatsLoading) return;
    await createChatForModel(selectedModel || null);
  }

  async function createChatForModel(modelFullId: string | null) {
    if (createChatInFlightRef.current) return;
    createChatInFlightRef.current = true;
    abortLocalStream();
    stopBackgroundPolling();
    clearSettingsDebounce();
    loadChatReqIdRef.current += 1;
    setLoadingChatId(null);
    setCreatingChat(true);
    setHistoryError(null);
    setChatError(null);
    try {
      const created = await api.createPlaygroundChat({
        modelFullId,
        settings: buildCurrentSettings({ contextPolicy: { mode: 'off', triggerPct: 85, targetPct: 65 } }),
      });
      if (!isMountedRef.current) return;
      setChats((prev) => upsertChatSummary(prev, created));
      setActiveChatId(created.id);
      activeChatIdRef.current = created.id;
      setSelectedModel(modelFullId ?? '');
      setActiveChatInProgress(false);
      setContextMode('off');
      setContextThreshold(85);
      setContextTarget(65);
      setPendingTrim(null);
      setContextNotice('');
      setContextSummary(undefined);
      setContextOmitted(0);
      setTurns([]);
      setPromptInput('');
      attachmentEpochRef.current += 1;
      setPendingAttachments([]);
      setAttachmentError(null);
      setRenamingChatId(null);
      if (typeof window !== 'undefined' && window.innerWidth <= 940) {
        setHistoryOpen(false);
      }
    } catch (err) {
      if (!isMountedRef.current) return;
      setHistoryError(
        err instanceof ApiError ? err.message : 'No se pudo crear una nueva conversación.'
      );
    } finally {
      createChatInFlightRef.current = false;
      if (isMountedRef.current) setCreatingChat(false);
    }
  }

  function startRename(chat: PlaygroundChatSummary, e: React.MouseEvent) {
    e.stopPropagation();
    setRenamingChatId(chat.id);
    setRenameDraft(chat.title);
    setHistoryError(null);
  }

  async function handleSaveRename(chatId: string) {
    const clean = renameDraft.trim();
    if (!clean) {
      setRenamingChatId(null);
      return;
    }
    setSavingRename(true);
    setHistoryError(null);
    try {
      const updated = await api.updatePlaygroundChat(chatId, { title: clean });
      if (!isMountedRef.current) return;
      setChats((prev) => upsertChatSummary(prev, updated));
      setRenamingChatId(null);
    } catch (err) {
      if (!isMountedRef.current) return;
      setHistoryError(
        err instanceof ApiError ? err.message : 'No se pudo renombrar la conversación.'
      );
    } finally {
      if (isMountedRef.current) setSavingRename(false);
    }
  }

  async function handleConfirmDeleteChat() {
    if (!chatToDelete) return;
    setModalBusy(true);
    setModalError(null);
    try {
      await api.deletePlaygroundChat(chatToDelete.id);
      if (!isMountedRef.current) return;
      const deletedId = chatToDelete.id;
      const remaining = chats.filter((c) => c.id !== deletedId);
      setChats(remaining);
      setChatToDelete(null);
      if (activeChatId === deletedId) {
        abortLocalStream();
        stopBackgroundPolling();
        if (remaining.length > 0) {
          void loadChatDetail(remaining[0].id);
        } else {
          setActiveChatId(null);
          activeChatIdRef.current = null;
          setActiveChatInProgress(false);
          setTurns([]);
          attachmentEpochRef.current += 1;
          setPendingAttachments([]);
          setAttachmentError(null);
        }
      }
    } catch (err) {
      if (!isMountedRef.current) return;
      setModalError(
        err instanceof ApiError ? err.message : 'No se pudo eliminar la conversación.'
      );
    } finally {
      if (isMountedRef.current) setModalBusy(false);
    }
  }

  async function handleConfirmClearHistory() {
    setModalBusy(true);
    setModalError(null);
    try {
      await api.clearPlaygroundChats();
      if (!isMountedRef.current) return;
      abortLocalStream();
      stopBackgroundPolling();
      setChats([]);
      setActiveChatId(null);
      activeChatIdRef.current = null;
      setActiveChatInProgress(false);
      setTurns([]);
      attachmentEpochRef.current += 1;
      setPendingAttachments([]);
      setAttachmentError(null);
      setClearModalOpen(false);
    } catch (err) {
      if (!isMountedRef.current) return;
      setModalError(
        err instanceof ApiError ? err.message : 'No se pudo limpiar el historial de chats.'
      );
    } finally {
      if (isMountedRef.current) setModalBusy(false);
    }
  }

  function changeContextPolicy(mode: typeof contextMode, triggerPct: number, targetPct: number) {
    setContextMode(mode);
    setContextThreshold(triggerPct);
    setContextTarget(targetPct);
    if (activeChatId) {
      persistChatConfig(activeChatId, selectedModel, buildCurrentSettings({
        contextPolicy: { mode, triggerPct, targetPct },
      }), 0);
    }
  }

  async function manualContext(action: 'preview' | 'compact-only') {
    if (contextBusy || sending || activeChatInProgress || !selectedModel || turns.length === 0) return;
    if (action === 'compact-only' && !activeChatId) return;
    const chatId = activeChatId;
    setContextBusy(true);
    setContextNotice(action === 'compact-only' ? 'Compactando historial…' : 'Calculando recorte…');
    try {
      const result = await api.runPlaygroundContext({
        model: selectedModel,
        chatId: chatId ?? undefined,
        messages: contextMessages(turns),
        useDefaultSystemPrompt,
        systemPrompt: systemPrompt.trim(),
        maxTokens: parseClampedMaxTokens(maxTokensInput),
        context: { action, omitTurns: contextTurnCount },
      });
      if (activeChatIdRef.current !== chatId) return;
      if (action === 'preview') {
        setPendingTrim(result.context.omittedMessages > 0 ? contextTurnCount : null);
        setContextNotice(result.context.omittedMessages > 0
          ? `Se omitirán ${result.context.omittedMessages} mensajes en el próximo envío.`
          : 'No hay turnos anteriores para recortar.');
      } else if (chatId) {
        const detail = await api.getPlaygroundChat(chatId);
        if (activeChatIdRef.current !== chatId) return;
        setContextSummary(detail.contextSummary);
        setContextNotice(`${result.context.summarizedMessages ?? 0} mensajes incluidos en el resumen.`);
      }
    } catch (err) {
      if (activeChatIdRef.current === chatId) setContextNotice(
        err instanceof Error ? err.message : 'No se pudo preparar el contexto.',
      );
    } finally {
      setContextBusy(false);
    }
  }

  async function handleSendMessage(e: React.FormEvent) {
    e.preventDefault();
    setChatError(null);
    setHistoryError(null);
    setAttachmentError(null);

    const cleanPrompt = promptInput.trim();
    const attachmentsToSend = [...pendingAttachments];
    if (
      (!cleanPrompt && attachmentsToSend.length === 0) ||
      !selectedModel ||
      creatingChat ||
      createChatInFlightRef.current ||
      isSelectedModelDisabled ||
      contextBusy ||
      sending ||
      processingImages ||
      activeChatInProgress
    ) {
      return;
    }

    clearSettingsDebounce();
    const effectiveMaxTokens = parseClampedMaxTokens(maxTokensInput);
    setMaxTokensInput(String(effectiveMaxTokens));
    const effectiveReasoning: ReasoningEffort = supportsReasoning ? reasoningEffort : 'none';
    const trimmedSystemPrompt = systemPrompt.trim();
    const currentSettings = buildCurrentSettings({
      maxTokens: effectiveMaxTokens,
      reasoningEffort: effectiveReasoning,
      systemPrompt: trimmedSystemPrompt || null,
    });

    const prevTurnCount = turns.length;
    const reqId = ++reqIdRef.current;
    const userTurn: DisplayChatTurn = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: cleanPrompt,
      attachments: attachmentsToSend.length > 0 ? attachmentsToSend : undefined,
      createdAt: Date.now(),
    };

    const nextHistory = [...turns, userTurn];
    isNearBottomRef.current = true;
    cancelStreamSmoothing(false);
    attachmentEpochRef.current += 1;
    setTurns(nextHistory);
    setPromptInput('');
    setPendingAttachments([]);
    setSending(true);
    setStreamingReasoning('');
    setLiveNotebookEvents([]);
    setNotebookPhase(null);
    setStreamingContent('');

    const apiMessages = contextMessages(nextHistory);
    const action = pendingTrim !== null ? 'trim'
      : contextMode !== 'off' ? contextMode : contextSummary ? 'reuse' : null;
    setContextNotice(action === 'compact' ? 'Preparando contexto; se compactará si supera el umbral…'
      : action === 'trim' ? 'Preparando recorte de contexto…' : '');

    let targetChatId = activeChatId;
    try {
      if (!targetChatId) {
        const created = await api.createPlaygroundChat({
          modelFullId: selectedModel,
          settings: currentSettings,
        });
        if (!isMountedRef.current || reqId !== reqIdRef.current) return;
        targetChatId = created.id;
        setActiveChatId(created.id);
        activeChatIdRef.current = created.id;
        setChats((prev) => upsertChatSummary(prev, { ...created, inProgress: true }));
      } else {
        setChats((prev) =>
          prev.map((c) => (c.id === targetChatId ? { ...c, inProgress: true } : c))
        );
      }

      const controller = new AbortController();
      streamAbortRef.current = controller;

      // HU-43b + PG-MEDIA-01: Pass chatId, multimodal messages & useDefaultSystemPrompt
      const response = await api.streamPlaygroundChat(
        {
          model: selectedModel,
          messages: apiMessages,
          temperature,
          maxTokens: effectiveMaxTokens,
          reasoningEffort: effectiveReasoning,
          ...(trimmedSystemPrompt ? { systemPrompt: trimmedSystemPrompt } : {}),
          useDefaultSystemPrompt,
          ...(action ? { context: {
            action,
            triggerPct: contextThreshold,
            targetPct: contextTarget,
            ...(pendingTrim !== null ? { omitTurns: pendingTrim } : {}),
          } } : {}),
          chatId: targetChatId,
          stream: true,
        },
        (partial, partialReasoning) => {
          pushStreamBuffer(reqId, partial, partialReasoning ?? '');
        },
        { signal: controller.signal, onNotebook: (event) => {
          if (!isMountedRef.current || reqId !== reqIdRef.current || activeChatIdRef.current !== targetChatId) return;
          if ('activity' in event) {
            setLiveNotebookEvents(previous => [...previous, event.activity]);
            setNotebookPhase(null);
          } else {
            setNotebookPhase(event);
          }
        }, onContext: (result) => {
          if (reqId !== reqIdRef.current || activeChatIdRef.current !== targetChatId) return;
          setContextOmitted(result.omittedMessages);
          setPendingTrim(null);
          const notes: string[] = [];
          if (result.omittedMessages) notes.push(`${result.omittedMessages} mensajes omitidos.`);
          if (result.summarizedMessages) notes.push(`${result.summarizedMessages} mensajes resumidos.`);
          setContextNotice(notes.join(' '));
        } }
      );

      if (streamAbortRef.current === controller) {
        streamAbortRef.current = null;
      }
      if (!isMountedRef.current) return;

      if (reqId === reqIdRef.current && activeChatIdRef.current === targetChatId) {
        if (!action) setContextOmitted(0);
        cancelStreamSmoothing(true);
        const assistantTurn: DisplayChatTurn = {
          id: `a-${Date.now()}`,
          role: 'assistant',
          content: response.content || '(Respuesta vacía)',
          reasoningContent: response.reasoningContent,
          model: response.model ?? selectedModel,
          notebookToolActivity: response.notebookToolActivity,
          notebookTurn: response.notebookTurn,
          ttftMs: response.ttftMs,
          tokensPerSec: response.tokensPerSec,
          usage: response.usage,
          createdAt: Date.now(),
        };
        setTurns((prev) => [...prev, assistantTurn]);
        setSending(false);
        setActiveChatInProgress(false);

        // Sync authoritative chat summary (auto-title, messageCount, persisted IDs)
        if (targetChatId) {
          void api
            .getPlaygroundChat(targetChatId)
            .then((detail) => {
              if (!isMountedRef.current || activeChatIdRef.current !== targetChatId || reqId !== reqIdRef.current) return;
              setContextSummary(detail.contextSummary);
              setContextOmitted(detail.contextOmittedMessages ?? 0);
              const running = Boolean(detail.inProgress ?? detail.chat.inProgress);
              setActiveChatInProgress(running);
              setChats((prev) => upsertChatSummary(prev, { ...detail.chat, inProgress: running }));
              setTurns(
                detail.messages
                  .filter((m) => m.role === 'user' || m.role === 'assistant')
                  .map(mapStoredMessageToTurn)
              );
            })
            .catch(() => {
              // Keep optimistic turns if detail refresh fails
            });
        }
      } else {
        // User switched away before completion; refresh sidebar list
        void api
          .getPlaygroundChats()
          .then((list) => {
            if (isMountedRef.current) {
              setChats([...list].sort((a, b) => b.updatedAt - a.updatedAt));
            }
          })
          .catch(() => {
            // ignore
          });
      }
    } catch (err) {
      if (isAbortError(err)) {
        // User switched chats locally; server continues generating in background
        return;
      }
      if (!isMountedRef.current || reqId !== reqIdRef.current) return;

      streamAbortRef.current = null;
      cancelStreamSmoothing(true);
      setSending(false);
      setActiveChatInProgress(false);

      if (action) setContextNotice('');
      const parsedErr = extractPlaygroundError(
        err,
        'Error al completar la petición en el Playground.'
      );

      if (targetChatId) {
        // Check if backend already persisted the new user turn + assistant/error message (HU-43b)
        try {
          const detail = await api.getPlaygroundChat(targetChatId);
          if (!isMountedRef.current || activeChatIdRef.current !== targetChatId) return;
          const running = Boolean(detail.inProgress ?? detail.chat.inProgress);
          setActiveChatInProgress(running);
          setChats((prev) => upsertChatSummary(prev, { ...detail.chat, inProgress: running }));
          const restored = detail.messages
            .filter((m) => m.role === 'user' || m.role === 'assistant')
            .map(mapStoredMessageToTurn);
          const persistedNewTurn = running || restored.length > prevTurnCount;
          if (persistedNewTurn) {
            setTurns(restored);
            const lastRestored = restored[restored.length - 1];
            const hasPersistedError = Boolean(
              lastRestored?.role === 'assistant' && (lastRestored.error || lastRestored.errorCode)
            );
            if (!hasPersistedError && !running) {
              setChatError(parsedErr);
            }
            if (running) {
              startBackgroundPolling(targetChatId);
            }
            return;
          }
          // Request failed before backend persisted the new turn: keep authoritative history and restore composer
          setTurns(restored);
          setPromptInput(cleanPrompt);
          setPendingAttachments(attachmentsToSend);
          setChatError(parsedErr);
          return;
        } catch {
          // Fall back to local error display below
        }
      }

      setTurns((prev) => prev.filter((t) => t.id !== userTurn.id));
      setPromptInput(cleanPrompt);
      setPendingAttachments(attachmentsToSend);
      setChatError(parsedErr);
    }
  }

  function renderStructuredErrorCard(errState: PlaygroundErrorState) {
    if (isModalityNotSupportedCode(errState.code)) {
      return (
        <div className="pg-error-card modality" role="alert">
          <div className="pg-error-card-head">
            <span className="pg-error-card-title">
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <path d="m2 2 20 20" />
                <path d="M10.4 10.4a2 2 0 1 0 3.2 2.4" />
                <path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L14 13" />
              </svg>
              Modalidad no soportada por este modelo
            </span>
            <code className="pg-error-code-pill modality">modality_not_supported</code>
          </div>
          <p className="pg-error-card-desc">
            Este modelo o despliegue no acepta entradas multimedia (imágenes). Cambia a un modelo
            con capacidad de visión o envía el mensaje sin imágenes adjuntas. Tus claves no fueron
            penalizadas.
          </p>
          {errState.message ? (
            <span className="pg-error-card-detail mono">{errState.message}</span>
          ) : null}
          {fallbackVisionModel ? (
            <div style={{ marginTop: 4 }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={sending || activeChatInProgress}
                onClick={() => handleModelChange(fallbackVisionModel.fullId)}
              >
                Cambiar a {fallbackVisionModel.name} (Visión)
              </button>
            </div>
          ) : null}
        </div>
      );
    }

    if (isRateLimitErrorState(errState.code, errState.status)) {
      return (
        <div className="pg-error-card rate-limit" role="alert">
          <div className="pg-error-card-head">
            <span className="pg-error-card-title">
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="9" />
                <path d="M12 7v5l3 2" />
              </svg>
              Límite de cuota o frecuencia alcanzado (429)
            </span>
            <code className="pg-error-code-pill rate-limit">
              {errState.code || '429 rate_limit'}
            </code>
          </div>
          <p className="pg-error-card-desc">{errState.message}</p>
        </div>
      );
    }

    return (
      <div className="pg-turn-error" role="alert">
        <strong style={{ fontSize: '0.8rem' }}>Error al generar respuesta:</strong>
        <span>{errState.message}</span>
      </div>
    );
  }

  return (
    <>
      <header className="page-header">
        <div>
          <h1 className="page-title">Playground interactivo</h1>
          <p className="page-subtitle">
            Prueba tus modelos en vivo con failover real, medición instantánea de{' '}
            <code className="mono">TTFT</code> / <code className="mono">tok/s</code>, configuración
            por chat y persistencia cifrada en segundo plano.
          </p>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-secondary btn-sm pg-history-mobile-toggle"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen((prev) => !prev)}
          >
            Historial ({chats.length})
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={creatingChat || modelsLoading || chatsLoading}
            onClick={() => void handleCreateNewChat()}
          >
            {creatingChat ? 'Creando…' : '+ Nuevo chat'}
          </button>
        </div>
      </header>

      <div className="pg-workspace-layout">
        {/* HU-43 / HU-43b Encrypted Per-Account Chat History Sidebar */}
        <aside
          className={`card pg-history-sidebar${historyOpen ? '' : ' collapsed'}`}
          aria-label="Historial de chats cifrados"
        >
          <div className="pg-history-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
              <strong style={{ fontSize: '0.92rem', color: 'var(--fg)' }}>Conversaciones</strong>
              <span className="nav-tab-pill">{chats.length}</span>
            </div>
            {chats.length > 0 ? (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ fontSize: '0.75rem', padding: '2px 7px', color: 'var(--err)' }}
                disabled={creatingChat}
                onClick={() => setClearModalOpen(true)}
                title="Borrar todo tu historial de conversaciones"
              >
                Limpiar historial
              </button>
            ) : null}
          </div>

          {historyError ? (
            <div
              className="alert alert-error"
              role="alert"
              style={{ padding: '8px 10px', fontSize: '0.78rem' }}
            >
              <span>{historyError}</span>
            </div>
          ) : null}

          <div className="pg-history-list">
            {chatsLoading ? (
              <p className="field-hint" style={{ padding: '8px 4px', fontSize: '0.8rem' }}>
                Descifrando tu historial privado…
              </p>
            ) : chats.length === 0 ? (
              <div className="pg-history-empty">
                <p className="field-hint" style={{ fontSize: '0.8rem' }}>
                  Aún no tienes conversaciones guardadas. Envía un mensaje o pulsa{' '}
                  <strong>+ Nuevo chat</strong>.
                </p>
              </div>
            ) : (
              chats.map((chat) => {
                const isActive = chat.id === activeChatId;
                const isRenaming = renamingChatId === chat.id;
                const isLoadingThis = loadingChatId === chat.id;
                const isChatGenerating = Boolean(
                  chat.inProgress || (isActive && (sending || activeChatInProgress))
                );

                return (
                  <div
                    key={chat.id}
                    className={`pg-chat-item${isActive ? ' active' : ''}`}
                    role="button"
                    tabIndex={creatingChat ? -1 : 0}
                    aria-disabled={creatingChat}
                    onClick={() => {
                      if (!isRenaming && !creatingChat) {
                        void loadChatDetail(chat.id);
                      }
                    }}
                    onKeyDown={(e) => {
                      if (!isRenaming && !creatingChat && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        void loadChatDetail(chat.id);
                      }
                    }}
                  >
                    {isRenaming ? (
                      <div
                        style={{ display: 'flex', flexDirection: 'column', gap: 6, width: '100%' }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="text"
                          className="input"
                          style={{ padding: '5px 8px', fontSize: '0.82rem' }}
                          value={renameDraft}
                          autoFocus
                          disabled={savingRename}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void handleSaveRename(chat.id);
                            } else if (e.key === 'Escape') {
                              setRenamingChatId(null);
                            }
                          }}
                        />
                        <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            style={{ minHeight: 24, padding: '2px 8px', fontSize: '0.74rem' }}
                            disabled={savingRename}
                            onClick={() => setRenamingChatId(null)}
                          >
                            Cancelar
                          </button>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            style={{ minHeight: 24, padding: '2px 8px', fontSize: '0.74rem' }}
                            disabled={savingRename || !renameDraft.trim()}
                            onClick={() => void handleSaveRename(chat.id)}
                          >
                            {savingRename ? '…' : 'Guardar'}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="pg-chat-item-top">
                          <span className="pg-chat-title" title={chat.title}>
                            {isLoadingThis ? 'Cargando…' : chat.title}
                          </span>
                          <div className="pg-chat-actions" onClick={(e) => e.stopPropagation()}>
                            <button
                              type="button"
                              className="pg-chat-icon-btn"
                              aria-label={`Renombrar ${chat.title}`}
                              title="Renombrar conversación"
                              disabled={creatingChat}
                              onClick={(e) => startRename(chat, e)}
                            >
                              <svg
                                width="13"
                                height="13"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                aria-hidden="true"
                              >
                                <path d="M12 20h9" strokeLinecap="round" />
                                <path
                                  d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"
                                  strokeLinejoin="round"
                                />
                              </svg>
                            </button>
                            <button
                              type="button"
                              className="pg-chat-icon-btn danger"
                              aria-label={`Eliminar ${chat.title}`}
                              title="Eliminar conversación"
                              disabled={creatingChat}
                              onClick={() => setChatToDelete(chat)}
                            >
                              <svg
                                width="13"
                                height="13"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                aria-hidden="true"
                              >
                                <path
                                  d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                />
                              </svg>
                            </button>
                          </div>
                        </div>
                        <div className="pg-chat-meta">
                          <span className="mono pg-chat-model" title={chat.modelFullId ?? undefined}>
                            {chat.modelFullId ? chat.modelFullId.split('/').pop() : 'Sin modelo'}
                          </span>
                          {isChatGenerating ? (
                            <span
                              className="pg-inprogress-pill"
                              title="Generando respuesta en segundo plano"
                            >
                              <span className="pg-pulse-dot" aria-hidden="true" />
                              Generando…
                            </span>
                          ) : (
                            <span>
                              {chat.messageCount} msg
                              {chat.updatedAt ? ` · ${formatRelativeTime(chat.updatedAt)}` : ''}
                            </span>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {/* Privacy & Encryption Notice (HU-43 / HU-43b) */}
          <div className="pg-privacy-box" role="note" aria-label="Privacidad y cifrado del historial">
            <div
              style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, color: 'var(--fg)' }}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="var(--ok)"
                strokeWidth="2.1"
                aria-hidden="true"
              >
                <rect x="5" y="11" width="14" height="10" rx="2" />
                <path d="M8 11V7a4 4 0 0 1 8 0v4" strokeLinecap="round" />
              </svg>
              <span>Historial cifrado (AES-256-GCM)</span>
            </div>
            <p style={{ margin: 0, fontSize: '0.73rem', color: 'var(--sub)', lineHeight: 1.45 }}>
              Estrictamente privado por cuenta: tus chats y ajustes quedan cifrados en reposo,
              inaccesibles incluso para administradores y excluidos de backups{' '}
              <code className="mono">.bifrost.enc</code>.
            </p>
          </div>
        </aside>

        {/* Right Main Area: Compact Controls Bar + Chat Stream */}
        <section
          className={`playground-chat-card${isDragActive ? ' drag-active' : ''}`}
          aria-label="Conversación del Playground"
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {isDragActive ? (
            <div className="pg-drop-overlay" aria-live="polite">
              <div className="pg-drop-overlay-inner">
                <svg
                  width="26"
                  height="26"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <rect x="3" y="3" width="18" height="18" rx="2" />
                  <circle cx="9" cy="9" r="2" />
                  <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
                </svg>
                <strong>Suelta tus imágenes aquí</strong>
                <span className="field-hint">
                  JPG, PNG, WebP o GIF · máx. {MAX_PLAYGROUND_ATTACHMENTS} por mensaje (compresión
                  automática ≤ 512 KiB)
                </span>
              </div>
            </div>
          ) : null}

          {/* Top Compact Model & Parameters Strip */}
          <div className="pg-toolbar">
            <div className="pg-toolbar-row">
              <div className="pg-model-control" style={{ flex: '1 1 220px', minWidth: 0 }}>
                {modelsLoading ? (
                  <span className="field-hint">Cargando modelos…</span>
                ) : models.length === 0 ? (
                  <span className="field-error" style={{ fontSize: '0.8rem' }}>
                    No hay modelos activos disponibles para tu cuenta todavía.
                  </span>
                ) : (
                  <select
                    id="pg-model-select"
                    aria-label="Modelo (provider/model)"
                    className="input"
                    style={{ padding: '6px 32px 6px 10px', fontSize: '0.83rem' }}
                    value={selectedModel}
                    onChange={(e) => handleModelChange(e.target.value)}
                    disabled={creatingChat || sending || activeChatInProgress}
                  >
                    {isSelectedModelDisabled ? (
                      <option value={selectedModel}>
                        {disabledModelObj
                          ? `${disabledModelObj.name} (${selectedModel}) — Deshabilitado`
                          : `${selectedModel} — Deshabilitado / No disponible`}
                      </option>
                    ) : null}
                    {models.map((m) => (
                      <option key={m.fullId} value={m.fullId}>
                        {m.isVirtualRoute ? 'Ruta · ' : ''}{m.name} ({m.fullId})
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="pg-toolbar-controls" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>{currentModelObj?.isVirtualRoute ? (
                  <span className="meta-tag accent" title="Modelo virtual de enrutamiento condicional">
                    Ruta{currentModelObj.routeNodeCount !== undefined ? ` · ${currentModelObj.routeNodeCount} ${currentModelObj.routeNodeCount === 1 ? 'modelo' : 'modelos'}` : ''}
                  </span>
                ) : null}
                {isSelectedModelDisabled ? (
                  <span className="status-badge error">Modelo deshabilitado</span>
                ) : currentModelObj ? (
                  supportsImageInput ? (
                    <span
                      className="meta-tag verified"
                      title="Este modelo declara soporte de imágenes en modalities.input"
                    >
                      Visión
                    </span>
                  ) : (
                    <span
                      className="meta-tag"
                      title="Este modelo no declara soporte de imágenes en modalities.input"
                    >
                      Solo texto
                    </span>
                  )
                ) : null}
                <ContextPreviewRing limit={inputBudget} system={estimatedSystemTokens} history={estimatedContextTokens-estimatedSystemTokens-estimatedDraftTokens-estimatedSummaryTokens} user={includedTurns.slice(includedSummary?.coveredMessages ?? 0).filter(turn=>turn.role==='user').reduce((sum,turn)=>sum+Math.ceil((turn.content.length+12)/4)+(turn.attachments?.length??0)*64,0)} draft={estimatedDraftTokens} summary={estimatedSummaryTokens} />
                <span className="meta-tag mono" title="Temperatura y tope de salida activos">
                  T={temperature.toFixed(1)} · {parseClampedMaxTokens(maxTokensInput)} tok
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm pg-params-stable" aria-expanded={paramsOpen}
                  onClick={() => setParamsOpen((prev) => !prev)}
                >
                  <span>Parámetros</span><svg className="pg-params-chevron" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{transform:paramsOpen ? 'rotate(180deg)' : 'none'}}><path d="m4 6 4 4 4-4"/></svg>
                </button>
              </div>
            </div>

            {currentModelObj?.isVirtualRoute && currentModelObj.available === false ? (
              <div className="alert alert-warning" role="status">
                Ningún modelo de esta ruta tiene disponibilidad reportada actualmente.
              </div>
            ) : null}

            {isSelectedModelDisabled ? (
              <div className="alert alert-warning" role="alert" style={{ marginTop: 10 }}>
                <div style={{ flex: 1 }}>
                  El modelo <code className="mono">{selectedModel}</code> está deshabilitado o ya no
                  se encuentra activo. Selecciona otro modelo habilitado para continuar esta
                  conversación.
                </div>
                {models.length > 0 ? (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => handleModelChange(models[0].fullId)}
                  >
                    Usar {models[0].name}
                  </button>
                ) : null}
              </div>
            ) : null}

            {paramsOpen ? (
              <div className="pg-params-drawer">
<nav className="pg-parameter-tabs" aria-label="Parámetros del chat">
                  {([['general','General'],['context','Contexto']] as const).map(([id,label]) => <button type="button" key={id} className={paramsSection===id?'selected':''} aria-pressed={paramsSection===id} onClick={()=>setParamsSection(id)}>{label}</button>)}
                <button type="button" disabled={!activeChatId} onClick={()=>setMemoryOpen(true)}>Memoria <span aria-hidden="true">↗</span></button></nav>
{paramsSection==='general' && <>
                <div className="pg-params-grid">
                  <div className="field" style={!supportsReasoning ? { opacity: 0.56 } : undefined}>
                    <label htmlFor="pg-reasoning-select" className="field-label">
                      Esfuerzo de razonamiento
                      <InfoTip
                        text={
                          supportsReasoning
                            ? 'Este modelo declara soporte de razonamiento: ajusta cuánto presupuesto dedica a pensar.'
                            : 'Solo surte efecto en modelos con capacidad de reasoning habilitada.'
                        }
                      />
                    </label>
                    <select
                      id="pg-reasoning-select"
                      className="input"
                      style={!supportsReasoning ? { cursor: 'not-allowed' } : undefined}
                      value={supportsReasoning ? reasoningEffort : 'none'}
                      disabled={creatingChat || sending || activeChatInProgress || !supportsReasoning}
                      onChange={(e) => handleReasoningChange(e.target.value as ReasoningEffort)}
                    >
                      {!supportsReasoning ? (
                        <option value="none">No soportado por este modelo</option>
                      ) : (
                        <>
                          <option value="none">Desactivado / Estándar</option>
                          <option value="low">Bajo (low)</option>
                          <option value="medium">Medio (medium)</option>
                          <option value="high">Alto (high)</option>
                        </>
                      )}
                    </select>
                  </div>

                  <div className="field">
                    <label
                      htmlFor="pg-temp-range"
                      className="field-label"
                      style={{ justifyContent: 'space-between' }}
                    >
                      <span>Temperatura</span>
                      <code className="mono" style={{ color: 'var(--accent)' }}>
                        {temperature.toFixed(1)}
                      </code>
                    </label>
                    <input
                      id="pg-temp-range"
                      type="range"
                      min={0}
                      max={2}
                      step={0.1}
                      value={temperature}
                      disabled={creatingChat || sending || activeChatInProgress}
                      onChange={(e) => handleTemperatureChange(Number(e.target.value))}
                      style={{ accentColor: 'var(--accent)', cursor: 'pointer', marginTop: 6 }}
                    />
                  </div>

                  <div className="field">
                    <label htmlFor="pg-max-tokens" className="field-label">
                      Máximo de tokens de salida
                    </label>
                    <input
                      id="pg-max-tokens"
                      type="number"
                      min={64}
                      max={32768}
                      step={64}
                      className="input mono"
                      value={maxTokensInput}
                      disabled={creatingChat || sending || activeChatInProgress}
                      onChange={(e) => handleMaxTokensChange(e.target.value)}
                      onBlur={handleMaxTokensBlur}
                    />
                  </div>
                </div>

                <div className="field" style={{ marginTop: 10 }}>
                  <label htmlFor="pg-system-prompt" className="field-label">
                    Instrucción de sistema (System Prompt)
                    <InfoTip
                      text={`Si dejas este campo vacío, Bifrost inyecta automáticamente un prompt honesto anti-alucinación para evitar que modelos sin visión inventen el contenido de imágenes: «${DEFAULT_PLAYGROUND_SYSTEM_PROMPT}»`}
                    />
                  </label>
                  <textarea
                    id="pg-system-prompt"
                    rows={2}
                    className="input"
                    style={{ resize: 'vertical' }}
                    placeholder={
                      useDefaultSystemPrompt
                        ? `Vacío → activo automáticamente: «${DEFAULT_PLAYGROUND_SYSTEM_PROMPT}»`
                        : 'Sin instrucción de sistema (se enviará sin mensaje system)…'
                    }
                    value={systemPrompt}
                    disabled={creatingChat || sending || activeChatInProgress}
                    onChange={(e) => handleSystemPromptChange(e.target.value)}
                  />
                  {systemPrompt.trim().length === 0 ? (
                    <div className="pg-default-sys-row">
                      <label className="checkbox-row" style={{ fontSize: '0.78rem' }}>
                        <input
                          type="checkbox"
                          checked={useDefaultSystemPrompt}
                          disabled={creatingChat || sending || activeChatInProgress}
                          onChange={(e) => setUseDefaultSystemPrompt(e.target.checked)}
                        />
                        <span>Usar prompt anti-alucinación por defecto si está vacío</span>
                      </label>
                      <span
                        className={`meta-tag${useDefaultSystemPrompt ? ' verified' : ''}`}
                        style={{ fontSize: '0.7rem' }}
                      >
                        {useDefaultSystemPrompt ? 'Activo automáticamente' : 'Desactivado'}
                      </span>
                    </div>
                  ) : null}
                </div>
</>}
{paramsSection==='context' && <div className="pg-parameter-inner">
          <div className="pg-context-controls">

            <div className="pg-context-fields">
              <label><span>Al enviar <InfoTip text="Elige si se mantienen todos los mensajes, se omiten los más antiguos o se resumen automáticamente."/></span>
                <select className="input" aria-label="Gestión de contexto al enviar" value={contextMode}
                  disabled={sending || contextBusy}
                  onChange={(event) => changeContextPolicy(event.target.value as typeof contextMode, contextThreshold, contextTarget)}>
                  <option value="off">Desactivado</option>
                  <option value="trim">Recorte automático</option>
                  <option value="compact">Compactación automática</option>
                </select>
              </label>
              {contextMode!=='off' && <label><span>Umbral % <InfoTip text="Porcentaje del presupuesto de entrada que activa el recorte o la compactación automática."/></span>
                <input className="input" type="number" min={2} max={100} value={contextThreshold}
                  disabled={sending || contextBusy}
                  onChange={(event) => {
                    const value = Math.max(2, Math.min(100, Math.trunc(Number(event.target.value) || 2)));
                    changeContextPolicy(contextMode, value, Math.min(contextTarget, value - 1));
                  }} />
              </label>}
              {contextMode!=='off' && <label><span>Objetivo % <InfoTip text="Porcentaje de contexto al que se intenta reducir la conversación después de superar el umbral."/></span>
                <input className="input" type="number" min={1} max={contextThreshold - 1} value={contextTarget}
                  disabled={sending || contextBusy}
                  onChange={(event) => changeContextPolicy(contextMode, contextThreshold, Math.max(1,
                    Math.min(contextThreshold - 1, Math.trunc(Number(event.target.value) || 1))))} />
              </label>}
              <label><span>Turnos manuales <InfoTip text="Cantidad de turnos previos que se seleccionan para recortar o resumir manualmente. No cambia el umbral automático."/></span>
                <input className="input" type="number" min={1} max={100} value={contextTurnCount}
                  disabled={sending || contextBusy}
                  onChange={(event) => setContextTurnCount(Math.max(1,
                    Math.min(100, Math.trunc(Number(event.target.value) || 1))))} />
              </label>
              <button type="button" className="btn btn-secondary btn-sm"
                disabled={contextBusy || sending || activeChatInProgress || !selectedModel || !turns.length}
                onClick={() => void manualContext('preview')}>Recortar próximo envío</button>
              <button type="button" className="btn btn-secondary btn-sm"
                disabled={contextBusy || sending || activeChatInProgress || !selectedModel || !activeChatId || !turns.length}
                onClick={() => void manualContext('compact-only')}>Compactar ahora</button>
              {pendingTrim !== null && <button type="button" className="btn btn-ghost btn-sm"
                onClick={() => { setPendingTrim(null); setContextNotice(''); }}>Quitar recorte</button>}
            </div>
            <p className="field-hint">Los ajustes automáticos se aplican al enviar. También puedes recortar o compactar manualmente los turnos seleccionados. Compactar envía su texto al modelo para resumirlo.</p>

            {contextSummary && <details><summary>Ver resumen cifrado del chat</summary>
              <p className="pg-context-summary-text">{contextSummary.text}</p>
            </details>}
          </div>
                </div>}
                {memoryOpen && activeChatId && <NotebookPreview key={activeChatId} id={activeChatId} onClose={()=>setMemoryOpen(false)} />}
              </div>
            ) : null}
          </div>

          {activeChat ? (
            <div className="pg-active-chat-bar">
              <span
                style={{
                  fontSize: '0.82rem',
                  fontWeight: 600,
                  color: 'var(--fg)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
                title={activeChat.title}
              >
                {activeChat.title}
              </span>
              {activeChatInProgress || sending ? (
                <span className="pg-inprogress-pill" role="status" aria-live="polite">
                  <span className="pg-pulse-dot" aria-hidden="true" />
                  Generando en segundo plano…
                </span>
              ) : (
                <span className="field-hint" style={{ fontSize: '0.75rem', flexShrink: 0 }}>
                  Guardado cifrado automáticamente
                </span>
              )}
            </div>
          ) : null}

          <div
            ref={scrollBoxRef}
            className="chat-messages-scroll"
            onScroll={handleChatScroll}
          >
            {loadingChatId || creatingChat ? (
              <div className="empty-state" style={{ margin: 'auto 0' }}>
                <div className="spinner" aria-hidden="true" />
                <p className="field-hint">{creatingChat ? 'Creando conversación…' : 'Descifrando conversación…'}</p>
              </div>
            ) : turns.length === 0 && streamingContent === null && !activeChatInProgress ? (
              <div className="empty-state" style={{ margin: 'auto 0' }}>
                <h3 style={{ fontSize: '1.06rem' }}>Listo para conversar</h3>
                <p className="field-hint" style={{ maxWidth: 440 }}>
                  Envía un mensaje abajo para medir en tiempo real el{' '}
                  <code className="mono">TTFT (ms)</code>, los{' '}
                  <code className="mono">tokens/s</code> y guardar la conversación cifrada junto con
                  sus parámetros.
                </p>
              </div>
            ) : (
              <>
                {turns.map((turn) => {
                  const contextIndex = contextualTurnIndexes.get(turn.id);
                  const hasTurnError = Boolean(turn.error || turn.errorCode);
                  const turnErrorClass = hasTurnError
                    ? isModalityNotSupportedCode(turn.errorCode)
                      ? ' has-modality-error'
                      : isRateLimitErrorState(turn.errorCode, null)
                        ? ' has-ratelimit-error'
                        : ' has-error'
                    : '';
                  const errMessageForCard = turn.error || turn.content || '';
                  const isContentDuplicateOfError =
                    hasTurnError &&
                    turn.content.trim().length > 0 &&
                    (!turn.error || turn.content.trim() === turn.error.trim());

                  return (
                  <div
                    key={turn.id}
                    className={`chat-bubble ${turn.role}${turnErrorClass}`}
                  >
                    {contextIndex !== undefined && contextIndex < (contextSummary?.coveredMessages ?? 0) ? (
                      <span className="meta-tag">Incluido en el resumen</span>
                    ) : contextIndex !== undefined &&
                        contextIndex < (contextSummary?.coveredMessages ?? 0) + contextOmitted ? (
                      <span className="meta-tag">Omitido del contexto</span>
                    ) : null}
                    {turn.role === 'assistant' && <NotebookActivity events={turn.notebookToolActivity} report={turn.notebookTurn} /> }
                    {turn.reasoningContent ? (
                      <details
                        style={{
                          background: 'var(--panel)',
                          border: '1px solid var(--line)',
                          borderRadius: 8,
                          padding: '8px 12px',
                          fontSize: '0.82rem',
                          color: 'var(--sub)',
                        }}
                      >
                        <summary style={{ cursor: 'pointer', fontWeight: 700 }}>
                          Cadena de razonamiento
                        </summary>
                        <p style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>
                          {turn.reasoningContent}
                        </p>
                      </details>
                    ) : null}

                    {hasTurnError
                      ? renderStructuredErrorCard({
                          message: errMessageForCard,
                          code: turn.errorCode ?? null,
                          status: null,
                        })
                      : null}

                    {turn.attachments && turn.attachments.length > 0 ? (
                      <div
                        className="pg-msg-attachments-grid"
                        aria-label={`${turn.attachments.length} ${
                          turn.attachments.length === 1 ? 'imagen adjunta' : 'imágenes adjuntas'
                        }`}
                      >
                        {turn.attachments.map((att, attIdx) => (
                          <button
                            key={`${turn.id}-att-${attIdx}`}
                            type="button"
                            className="pg-msg-attachment-thumb"
                            onClick={() => setLightboxImage(att)}
                            title={
                              att.name
                                ? `Ampliar ${att.name} (${formatBytesCompact(att.sizeBytes)})`
                                : `Ampliar imagen adjunta (${formatBytesCompact(att.sizeBytes)})`
                            }
                          >
                            <img
                              src={att.dataUrl}
                              alt={att.name ?? `Imagen adjunta ${attIdx + 1}`}
                              loading="lazy"
                            />
                            <span className="pg-msg-attachment-caption mono">
                              {att.name ? `${att.name} · ` : ''}
                              {formatBytesCompact(att.sizeBytes)}
                            </span>
                          </button>
                        ))}
                      </div>
                    ) : null}

                    {turn.content && !isContentDuplicateOfError ? (
                      turn.role === 'assistant' ? (
                        <SimpleMarkdown text={turn.content} />
                      ) : (
                        <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                          {turn.content}
                        </div>
                      )
                    ) : null}

                    {turn.role === 'assistant' && !hasTurnError ? (
                      <div className="chat-telemetry-bar">
                        {turn.model ? <span>{turn.model}</span> : null}
                        {turn.ttftMs !== null && turn.ttftMs !== undefined ? (
                          <span className="meta-tag accent">
                            TTFT: {Math.round(turn.ttftMs)} ms
                          </span>
                        ) : null}
                        {turn.tokensPerSec !== null && turn.tokensPerSec !== undefined ? (
                          <span className="meta-tag verified">
                            {turn.tokensPerSec.toFixed(1)} tok/s
                          </span>
                        ) : null}
                        {turn.usage ? (
                          <span>
                            prompt: {turn.usage.promptTokens} · completion:{' '}
                            {turn.usage.completionTokens}
                            {turn.usage.reasoningTokens > 0
                              ? ` · reasoning: ${turn.usage.reasoningTokens}`
                              : ''}
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  );
                })}

                {streamingContent !== null ? (
                  <div className="chat-bubble assistant">
                    <NotebookActivity events={liveNotebookEvents} phase={notebookPhase} live />
                    {streamingReasoning ? (
                      <details
                        open
                        style={{
                          background: 'var(--panel)',
                          border: '1px solid var(--line)',
                          borderRadius: 8,
                          padding: '8px 12px',
                          fontSize: '0.82rem',
                          color: 'var(--sub)',
                        }}
                      >
                        <summary style={{ cursor: 'pointer', fontWeight: 700 }}>
                          Cadena de razonamiento
                        </summary>
                        <p style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>
                          {streamingReasoning}
                        </p>
                      </details>
                    ) : null}
                    <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                      {streamingContent ||
                        (streamingReasoning ? 'Redactando respuesta…' : 'Generando respuesta…')}
                    </div>
                  </div>
                ) : activeChatInProgress ? (
                  <div className="chat-bubble assistant" role="status" aria-live="polite">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <div
                        className="spinner"
                        style={{ width: 16, height: 16, borderWidth: 2, flexShrink: 0 }}
                        aria-hidden="true"
                      />
                      <span style={{ fontSize: '0.85rem', color: 'var(--sub)' }}>
                        Generando en segundo plano… Puedes cambiar de conversación y la respuesta se
                        guardará automáticamente al terminar.
                      </span>
                    </div>
                  </div>
                ) : null}
              </>
            )}

            {chatError ? renderStructuredErrorCard(chatError) : null}
          </div>

          {pendingAttachments.length > 0 && currentModelObj && !supportsImageInput ? (
            <div className="pg-modality-warning" role="status">
              <div style={{ flex: 1, minWidth: 0 }}>
                <strong>Modelo sin visión declarada:</strong>{' '}
                <code className="mono">{currentModelObj.name}</code> no declara{' '}
                <code className="mono">image</code> en <code className="mono">modalities.input</code>.
                Al enviar fotos podría responder <code className="mono">modality_not_supported</code>{' '}
                o indicar que no puede ver la imagen.
              </div>
              {fallbackVisionModel ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={creatingChat || sending || activeChatInProgress}
                  onClick={() => handleModelChange(fallbackVisionModel.fullId)}
                >
                  Usar {fallbackVisionModel.name}
                </button>
              ) : null}
            </div>
          ) : null}

          {attachmentError ? (
            <div
              className="alert alert-error"
              role="alert"
              style={{ margin: '0 16px 8px', padding: '8px 11px', fontSize: '0.78rem' }}
            >
              <span style={{ flex: 1 }}>{attachmentError}</span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ minHeight: 22, padding: '0 6px' }}
                onClick={() => setAttachmentError(null)}
                aria-label="Cerrar aviso de adjunto"
              >
                ×
              </button>
            </div>
          ) : null}

          {pendingAttachments.length > 0 || processingImages ? (
            <div className="pg-composer-attachments" aria-label="Imágenes listas para enviar">
              <div className="pg-composer-attachments-list">
                {pendingAttachments.map((att, idx) => (
                  <div key={`pending-att-${idx}-${att.sizeBytes}`} className="pg-composer-thumb">
                    <button
                      type="button"
                      className="pg-composer-thumb-preview"
                      onClick={() => setLightboxImage(att)}
                      title={
                        att.name
                          ? `Vista previa: ${att.name} (${formatBytesCompact(att.sizeBytes)})`
                          : `Vista previa (${formatBytesCompact(att.sizeBytes)})`
                      }
                    >
                      <img src={att.dataUrl} alt={att.name ?? `Imagen ${idx + 1}`} />
                    </button>
                    <span className="pg-composer-thumb-size mono">
                      {formatBytesCompact(att.sizeBytes)}
                    </span>
                    <button
                      type="button"
                      className="pg-composer-thumb-remove"
                      aria-label={`Quitar imagen ${att.name ?? idx + 1}`}
                      title="Quitar imagen"
                      disabled={sending || processingImages}
                      onClick={() => handleRemovePendingAttachment(idx)}
                    >
                      ×
                    </button>
                  </div>
                ))}
                {processingImages ? (
                  <div className="pg-composer-thumb processing" role="status">
                    <div
                      className="spinner"
                      style={{ width: 16, height: 16, borderWidth: 2 }}
                      aria-hidden="true"
                    />
                    <span style={{ fontSize: '0.68rem', color: 'var(--sub)' }}>Optimizando…</span>
                  </div>
                ) : null}
              </div>
              <span className="pg-composer-attachments-meta mono">
                {pendingAttachments.length}/{MAX_PLAYGROUND_ATTACHMENTS}{' '}
                {pendingAttachments.length === 1 ? 'imagen' : 'imágenes'} ·{' '}
                {formatBytesCompact(totalPendingAttachmentBytes)} / 2 MiB
              </span>
            </div>
          ) : null}

          {contextNotice && <p className="field-hint" role="status">{contextNotice}</p>}

          <form onSubmit={handleSendMessage} className="chat-composer">
            <input
              ref={fileInputRef}
              type="file"
              accept={PLAYGROUND_IMAGE_ACCEPT}
              multiple
              hidden
              onChange={(e) => {
                if (e.target.files && e.target.files.length > 0) {
                  void handleAddImageFiles(e.target.files);
                }
                e.target.value = '';
              }}
            />
            <button
              type="button"
              className={`btn btn-secondary pg-attach-btn${
                pendingAttachments.length > 0 ? ' has-files' : ''
              }`}
              disabled={
                creatingChat ||
                sending ||
                processingImages ||
                activeChatInProgress ||
                models.length === 0 ||
                isSelectedModelDisabled ||
                pendingAttachments.length >= MAX_PLAYGROUND_ATTACHMENTS
              }
              onClick={() => fileInputRef.current?.click()}
              title={
                pendingAttachments.length >= MAX_PLAYGROUND_ATTACHMENTS
                  ? `Máximo ${MAX_PLAYGROUND_ATTACHMENTS} imágenes por mensaje alcanzado`
                  : 'Adjuntar imágenes (también puedes pegar con Ctrl+V o arrastrar y soltar)'
              }
              aria-label="Adjuntar imágenes"
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <circle cx="9" cy="9" r="2" />
                <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
              </svg>
              {pendingAttachments.length > 0 ? (
                <span className="mono" style={{ fontSize: '0.72rem' }}>
                  {pendingAttachments.length}/{MAX_PLAYGROUND_ATTACHMENTS}
                </span>
              ) : null}
            </button>
            <textarea
              rows={2}
              className="input"
              style={{ flex: 1, resize: 'none' }}
              placeholder={
                models.length === 0
                  ? 'Instala y detecta al menos un modelo para enviar mensajes…'
                  : isSelectedModelDisabled
                    ? 'Este modelo está deshabilitado. Selecciona un modelo activo arriba…'
                    : activeChatInProgress
                      ? 'Esperando a que termine la respuesta en segundo plano…'
                      : 'Escribe tu prompt, pega imágenes (Ctrl+V) o arrástralas aquí…'
              }
              value={promptInput}
              disabled={creatingChat || sending || activeChatInProgress || models.length === 0 || isSelectedModelDisabled}
              onChange={(e) => setPromptInput(e.target.value)}
              onPaste={handleComposerPaste}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  void handleSendMessage(e);
                }
              }}
            />
            {sending ? (
              <button
                type="button"
                className="btn btn-danger"
                onClick={handleCancelGeneration}
                title="Cancelar generación en curso"
              >
                Detener
              </button>
            ) : (
              <button
                type="submit"
                className="btn btn-primary"
                disabled={
                  creatingChat ||
                  activeChatInProgress ||
                  processingImages ||
                  models.length === 0 ||
                  isSelectedModelDisabled ||
                  (!promptInput.trim() && pendingAttachments.length === 0)
                }
              >
                {activeChatInProgress ? 'Generando…' : 'Enviar'}
              </button>
            )}
          </form>
        </section>
      </div>

      {/* Image Attachment Lightbox Preview Modal */}
      {lightboxImage ? (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Vista ampliada de imagen adjunta"
          onClick={() => setLightboxImage(null)}
        >
          <div className="pg-lightbox-card" onClick={(e) => e.stopPropagation()}>
            <div className="pg-lightbox-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                <strong
                  style={{
                    fontSize: '0.86rem',
                    color: 'var(--fg)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {lightboxImage.name || 'Imagen adjunta'}
                </strong>
                <span className="meta-tag mono">
                  {lightboxImage.mimeType.replace('image/', '').toUpperCase()} ·{' '}
                  {formatBytesCompact(lightboxImage.sizeBytes)}
                </span>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setLightboxImage(null)}
              >
                Cerrar
              </button>
            </div>
            <div className="pg-lightbox-body">
              <img
                src={lightboxImage.dataUrl}
                alt={lightboxImage.name || 'Imagen adjunta ampliada'}
              />
            </div>
          </div>
        </div>
      ) : null}

      {/* Confirm Delete Single Chat Modal */}
      {chatToDelete ? (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-chat-modal-title"
          onClick={() => {
            if (!modalBusy) setChatToDelete(null);
          }}
        >
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h2
              id="delete-chat-modal-title"
              className="card-title"
              style={{ color: 'var(--err)' }}
            >
              Eliminar conversación
            </h2>
            <p style={{ color: 'var(--sub)', fontSize: '0.92rem' }}>
              ¿Seguro que deseas eliminar permanentemente{' '}
              <strong style={{ color: 'var(--fg)' }}>«{chatToDelete.title}»</strong> (
              {chatToDelete.messageCount}{' '}
              {chatToDelete.messageCount === 1 ? 'mensaje' : 'mensajes'})? Esta acción no se puede
              deshacer.
            </p>
            {modalError ? (
              <div className="alert alert-error" role="alert">
                <span>{modalError}</span>
              </div>
            ) : null}
            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-secondary"
                disabled={modalBusy}
                onClick={() => setChatToDelete(null)}
              >
                Cancelar
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={modalBusy}
                onClick={() => void handleConfirmDeleteChat()}
              >
                {modalBusy ? 'Eliminando…' : 'Sí, eliminar chat'}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Confirm Clear All History Modal */}
      {clearModalOpen ? (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="clear-chats-modal-title"
          onClick={() => {
            if (!modalBusy) setClearModalOpen(false);
          }}
        >
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h2
              id="clear-chats-modal-title"
              className="card-title"
              style={{ color: 'var(--err)' }}
            >
              Limpiar todo el historial del Playground
            </h2>
            <p style={{ color: 'var(--sub)', fontSize: '0.92rem' }}>
              Se eliminarán de forma irreversible tus{' '}
              <strong style={{ color: 'var(--fg)' }}>
                {chats.length} {chats.length === 1 ? 'conversación' : 'conversaciones'}
              </strong>{' '}
              cifradas del Playground asociadas a tu cuenta.
            </p>
            {modalError ? (
              <div className="alert alert-error" role="alert">
                <span>{modalError}</span>
              </div>
            ) : null}
            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-secondary"
                disabled={modalBusy}
                onClick={() => setClearModalOpen(false)}
              >
                Cancelar
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={modalBusy}
                onClick={() => void handleConfirmClearHistory()}
              >
                {modalBusy ? 'Limpiando…' : 'Sí, borrar todo mi historial'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
};
