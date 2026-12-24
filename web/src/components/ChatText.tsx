import { isValidElement, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, Copy, Download, ExternalLink, Film, FileText, FolderOpen, Forward, Image as ImageIcon, Music } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { copyToClipboard } from '../clipboard';
import { useI18n } from '../i18n';

const VIDEO_EXT_RE = /\.(?:mp4|mov|webm|mkv|m4v)$/i;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|heic)$/i;
const AUDIO_EXT_RE = /\.(?:mp3|wav|m4a|ogg|aac|flac)$/i;
const SANDBOX_EXT =
  '(?:mp4|mov|webm|mkv|m4v|png|jpe?g|webp|gif|svg|bmp|heic|mp3|wav|m4a|ogg|aac|flac|pdf|zip|tar|gz|md|txt|json|csv|html?|css|jsx?|tsx?|py|sh|ya?ml|xml|srt|vtt|docx?|xlsx?|pptx?)';
const SANDBOX_MD_RE = new RegExp(
  `!?\\[([^\\]]*)\\]\\((?:sandbox:\\/\\/)?(\\/?workspace\\/[A-Za-z0-9._\\/%-]+\\.${SANDBOX_EXT})\\)`,
  'gi',
);
const SANDBOX_BARE_RE = new RegExp(
  `sandbox:\\/\\/(\\/?workspace\\/[A-Za-z0-9._\\/%-]+\\.${SANDBOX_EXT})`,
  'gi',
);

async function openLocalRoomFile(
  roomId: string,
  filePath: string,
  mode: 'open' | 'reveal' = 'open',
  senderName?: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/open-local-file`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: filePath, mode, sender: senderName }),
    });
    const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
    if (!res.ok || !data?.ok) {
      return { ok: false, error: data?.error || '无法在本地打开该文件' };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: '无法连接本地服务' };
  }
}

function isLocalFileHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed) return false;
  if (/^file:\/\//i.test(trimmed)) return true;
  if (/^(?:https?:|mailto:|tel:|data:|plugin:|#)/i.test(trimmed)) return false;
  if (trimmed.startsWith('/api/')) return false;
  // Relative project path or absolute local path (e.g. tynk-files/foo.md, lvy-library/a.jpg, /Users/...)
  return /\.[a-z0-9]{1,8}(?:#[^\s]*)?$/i.test(trimmed);
}

interface ParsedMediaItem {
  kind: 'local' | 'sandbox';
  ref: string;
}

function splitEmbeddedStatus(raw: string): { main: string; statusBlock: string | null; mediaItems: ParsedMediaItem[] } {
  const mediaItems: ParsedMediaItem[] = [];
  const seen = new Set<string>();
  const add = (kind: 'local' | 'sandbox', ref: string) => {
    const trimmed = ref.trim().replace(/^\/+/, '');
    const key = `${kind}:${trimmed}`;
    if (trimmed && !seen.has(key)) {
      seen.add(key);
      mediaItems.push({ kind, ref: trimmed });
    }
  };

  let withoutMedia = raw.replace(/\[media:\s*([^\]]+?)\s*\]/gi, (_, p: string) => {
    const t = p.trim();
    if (t.startsWith('sandbox://')) add('sandbox', t.slice('sandbox://'.length));
    else add('local', t);
    return '';
  });

  withoutMedia = withoutMedia.replace(SANDBOX_MD_RE, (_, _label: string, vmPath: string) => {
    add('sandbox', vmPath);
    return '';
  });

  withoutMedia = withoutMedia.replace(SANDBOX_BARE_RE, (_, vmPath: string) => {
    add('sandbox', vmPath);
    return '';
  });

  const cleaned = withoutMedia
    .replace(/\[\[hatch_widget:[^\]]+\]\]/gi, '')
    .replace(/\[PHASE:\s*(?:planning|building|verifying|waiting_decision|done)(?:\s*[|｜:-]\s*[^\]]+)?\]\s*/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const match = /(?:^|\n)\[STATUS\]\s*(#{1,4}\s*当前目标[\s\S]+)$/.exec(cleaned);
  if (!match) return { main: cleaned, statusBlock: null, mediaItems };
  return {
    main: cleaned.slice(0, match.index).trim(),
    statusBlock: match[1].trim(),
    mediaItems,
  };
}

function MediaAttachmentCard({
  roomId,
  item,
  senderName,
  forwardTargets,
  onForwardMedia,
}: {
  roomId: string;
  item: ParsedMediaItem;
  senderName?: string;
  forwardTargets?: Array<{ id: string; name: string }>;
  onForwardMedia?: (relPath: string, targetAgentName: string) => void | Promise<void>;
}) {
  const { tr } = useI18n();
  const [forwarding, setForwarding] = useState(false);
  const [opening, setOpening] = useState<'open' | 'reveal' | null>(null);
  const [openError, setOpenError] = useState('');
  const url =
    item.kind === 'sandbox'
      ? `/api/rooms/${encodeURIComponent(roomId)}/muse-media?path=${encodeURIComponent(item.ref)}${senderName ? `&sender=${encodeURIComponent(senderName)}` : ''}`
      : `/api/rooms/${encodeURIComponent(roomId)}/raw-file?path=${encodeURIComponent(item.ref)}`;
  const forwardRef = item.kind === 'sandbox' ? `sandbox://${item.ref}` : item.ref;
  const filename = item.ref.split('/').pop() || item.ref;
  const isVideo = VIDEO_EXT_RE.test(filename);
  const isImage = IMAGE_EXT_RE.test(filename);
  const isAudio = AUDIO_EXT_RE.test(filename);

  const handleForward = async (targetName: string) => {
    if (!targetName || !onForwardMedia || forwarding) return;
    setForwarding(true);
    try {
      await onForwardMedia(forwardRef, targetName);
    } finally {
      setForwarding(false);
    }
  };

  const handleOpenLocal = async (mode: 'open' | 'reveal') => {
    if (opening) return;
    setOpening(mode);
    setOpenError('');
    try {
      const res = await openLocalRoomFile(roomId, forwardRef, mode, senderName);
      if (!res.ok) {
        if (mode === 'open') {
          window.open(url, '_blank', 'noopener,noreferrer');
        } else {
          setOpenError(res.error || tr('Could not reveal in Finder', '无法在访达中显示'));
        }
      }
    } finally {
      setOpening(null);
    }
  };

  return (
    <div className="mt-2 overflow-hidden rounded-xl border border-slate-200/90 bg-white/95 shadow-2xs">
      {isVideo && (
        <video
          controls
          playsInline
          preload="metadata"
          src={url}
          className="max-h-72 w-full bg-black object-contain"
        />
      )}
      {isImage && (
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          onClick={(e) => {
            e.preventDefault();
            void handleOpenLocal('open');
          }}
          title={tr('Click to open locally', '点击用本机应用打开')}
          className="block bg-slate-50"
        >
          <img src={url} alt={filename} className="max-h-72 w-full object-contain" />
        </a>
      )}
      {isAudio && (
        <div className="bg-slate-50 px-3 py-2">
          <audio controls src={url} className="w-full" />
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 px-2.5 py-1.5 text-[11px] text-slate-600">
        <button
          type="button"
          onClick={() => void handleOpenLocal('open')}
          disabled={opening !== null}
          title={tr(`Open ${item.ref} on this Mac`, `在本地打开 ${item.ref}（可查看或编辑）`)}
          className="flex min-w-0 items-center gap-1.5 text-left text-slate-700 transition hover:text-blue-600 hover:underline disabled:opacity-60"
        >
          {isVideo ? (
            <Film size={13} className="shrink-0 text-blue-500" />
          ) : isImage ? (
            <ImageIcon size={13} className="shrink-0 text-emerald-500" />
          ) : isAudio ? (
            <Music size={13} className="shrink-0 text-violet-500" />
          ) : (
            <FileText size={13} className="shrink-0 text-slate-400" />
          )}
          <span className="truncate font-medium">{filename}</span>
        </button>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {forwardTargets && forwardTargets.length > 0 && onForwardMedia && (
            <label className="inline-flex items-center gap-1 rounded-md border border-blue-200/90 bg-blue-50/70 px-1.5 py-0.5 text-[10px] font-medium text-blue-700">
              <Forward size={11} className="shrink-0" />
              <select
                aria-label={tr('Hand off media to another AI', '把该文件转交给其他 AI')}
                value=""
                disabled={forwarding}
                onChange={(e) => {
                  if (e.target.value) void handleForward(e.target.value);
                }}
                className="cursor-pointer bg-transparent text-[10px] font-medium text-blue-700 outline-none"
              >
                <option value="" disabled>
                  {forwarding ? tr('Sending…', '转交中…') : tr('Send to AI…', '转交给 AI…')}
                </option>
                {forwardTargets.map((t) => (
                  <option key={t.id} value={t.name}>
                    @{t.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button
            type="button"
            disabled={opening !== null}
            onClick={() => void handleOpenLocal('open')}
            title={tr('Open in default local app to view or edit', '用本机默认应用打开，可直接查看或修改')}
            className="inline-flex items-center gap-0.5 rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-700 transition hover:border-blue-300 hover:bg-blue-50/60 hover:text-blue-700 disabled:opacity-50"
          >
            <ExternalLink size={11} />
            <span>{opening === 'open' ? tr('Opening…', '打开中…') : tr('Open locally', '本地打开')}</span>
          </button>
          <button
            type="button"
            disabled={opening !== null}
            onClick={() => void handleOpenLocal('reveal')}
            title={tr('Reveal in Finder', '在访达中定位该文件')}
            className="inline-flex items-center gap-0.5 rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] text-slate-600 transition hover:bg-slate-50 hover:text-slate-900 disabled:opacity-50"
          >
            <FolderOpen size={11} />
            <span>{tr('Finder', '访达')}</span>
          </button>
          <a
            href={url}
            download={filename}
            title={tr('Download file', '另存/下载文件')}
            className="inline-flex items-center gap-0.5 rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] text-slate-600 transition hover:bg-slate-50 hover:text-slate-900"
          >
            <Download size={11} />
            <span>{tr('Save', '下载')}</span>
          </a>
        </div>
      </div>
      {openError && (
        <div className="border-t border-rose-100 bg-rose-50/70 px-2.5 py-1 text-[10px] text-rose-700">
          {openError}
        </div>
      )}
    </div>
  );
}

function extractPlainText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractPlainText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractPlainText(node.props.children);
  return '';
}

function CodeBlockPre({ children, ...props }: React.HTMLAttributes<HTMLPreElement>) {
  const { tr } = useI18n();
  const [copied, setCopied] = useState(false);
  const child = Array.isArray(children) ? children[0] : children;
  const className = isValidElement<{ className?: string }>(child) ? child.props.className || '' : '';
  const langMatch = /language-([a-z0-9_+#.-]+)/i.exec(className);
  const lang = langMatch ? langMatch[1] : 'code';
  const rawCode = extractPlainText(children).replace(/\n$/, '');

  return (
    <div className="tynk-code-block">
      <div className="tynk-code-head">
        <span className="tynk-code-lang">{lang}</span>
        <button
          type="button"
          className="tynk-code-copy"
          onClick={async () => {
            if (await copyToClipboard(rawCode)) {
              setCopied(true);
              setTimeout(() => setCopied(false), 1600);
            }
          }}
        >
          {copied ? <Check size={12} className="text-emerald-500" /> : <Copy size={12} />}
          <span>{copied ? tr('Copied', '已复制') : tr('Copy', '复制')}</span>
        </button>
      </div>
      <pre {...props}>{children}</pre>
    </div>
  );
}

// Measure rendered Markdown so a table, a code block and a paragraph fold at
// the same visual height. Quoted text, delivery errors and actions stay outside.
export function ChatText({
  text,
  live = false,
  onResize,
  roomId,
  senderName,
  forwardTargets,
  onForwardMedia,
}: {
  text: string;
  live?: boolean;
  onResize: () => void;
  roomId?: string;
  senderName?: string;
  forwardTargets?: Array<{ id: string; name: string }>;
  onForwardMedia?: (relPath: string, targetAgentName: string) => void | Promise<void>;
}) {
  const { tr } = useI18n();
  const body = useRef<HTMLDivElement>(null);
  const toggled = useRef(false);
  const [expanded, expand] = useState(false);
  const [long, setLong] = useState(false);
  const parsed = useMemo(
    () => (live ? { main: text, statusBlock: null, mediaItems: [] as ParsedMediaItem[] } : splitEmbeddedStatus(text)),
    [text, live],
  );
  useLayoutEffect(() => {
    const node = body.current!;
    const measure = () => setLong(node.offsetHeight > 240);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!toggled.current) return;
    toggled.current = false;
    const row = body.current?.closest('.turn, .system-note');
    const viewport = row?.closest('.timeline');
    if (!expanded && row && viewport && row.getBoundingClientRect().top < viewport.getBoundingClientRect().top) {
      row.scrollIntoView({ block: 'start' });
    }
    onResize();
  }, [expanded, onResize]);

  const markdownComponents = useMemo(
    () => ({
      a: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => {
        const rawHref = typeof href === 'string' ? href : '';
        if (roomId && isLocalFileHref(rawHref)) {
          return (
            <span className="inline-flex items-center gap-0.5 align-baseline">
              <button
                type="button"
                onClick={() => void openLocalRoomFile(roomId, rawHref, 'open', senderName)}
                title={tr(`Open local file: ${rawHref}`, `本地打开：${rawHref}`)}
                className="inline-flex items-center gap-1 rounded-md border border-blue-200/80 bg-blue-50/60 px-1.5 py-0.5 text-[0.9em] font-medium text-blue-700 transition hover:bg-blue-100/80"
              >
                <FileText size={12} className="shrink-0" />
                <span>{children}</span>
              </button>
              <button
                type="button"
                onClick={() => void openLocalRoomFile(roomId, rawHref, 'reveal', senderName)}
                title={tr('Reveal in Finder', '在访达中定位')}
                className="inline-flex items-center rounded p-0.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
              >
                <FolderOpen size={12} />
              </button>
            </span>
          );
        }
        return (
          <a href={href} target="_blank" rel="noreferrer" {...props}>
            {children}
          </a>
        );
      },
      pre: CodeBlockPre,
    }),
    [roomId, senderName, tr],
  );

  const folded = long && !expanded;
  return (
    <>
      <div className={folded ? (live ? 'chat-excerpt live-tail' : 'chat-excerpt') : undefined}>
        <div ref={body} className={'markdown-body chat-copy' + (live ? ' is-live' : '')}
          onFocusCapture={() => {
            if (folded) { toggled.current = true; expand(true); }
          }}>
          {live ? (
            text + '▍'
          ) : (
            <>
              {parsed.main && (
                <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
                  {parsed.main}
                </ReactMarkdown>
              )}
              {parsed.statusBlock && (
                <details className="mt-2 rounded-lg border border-slate-200/80 bg-slate-50/70 px-2.5 py-1.5 text-xs">
                  <summary className="cursor-pointer select-none font-medium text-slate-600">
                    {tr('Project status snapshot (click to expand)', '已同步项目状态快照（点击展开详情）')}
                  </summary>
                  <div className="mt-2 border-t border-slate-200/60 pt-2">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{parsed.statusBlock}</ReactMarkdown>
                  </div>
                </details>
              )}
            </>
          )}
        </div>
      </div>
      {!live && roomId && parsed.mediaItems.length > 0 && (
        <div className="space-y-2">
          {parsed.mediaItems.map((item) => (
            <MediaAttachmentCard
              key={`${item.kind}:${item.ref}`}
              roomId={roomId}
              item={item}
              senderName={senderName}
              forwardTargets={forwardTargets}
              onForwardMedia={onForwardMedia}
            />
          ))}
        </div>
      )}
      {long && (
        <button type="button" className="chat-expand" aria-expanded={expanded}
          onClick={() => { toggled.current = true; expand(!expanded); }}>
          {expanded ? tr('Collapse', '收起') : tr('Show full message', '展开全文')}
          <ChevronDown size={14} />
        </button>
      )}
    </>
  );
}
