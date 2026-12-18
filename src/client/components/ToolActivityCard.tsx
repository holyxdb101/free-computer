import { useState } from 'react';
import {
  Activity as ActivityPulse,
  Archive,
  ArrowDown,
  Cpu,
  BookOpen,
  Camera,
  Check,
  ChevronDown,
  Clock,
  Download,
  Eye,
  FileCode2,
  FilePlus,
  FilePen,
  FileText,
  Film,
  Folder,
  FolderPlus,
  Globe,
  Image as ImageIcon,
  Keyboard,
  Layers,
  Loader2,
  Mail,
  MoveRight,
  ExternalLink,
  SquareTerminal,
  MousePointerClick,
  PenLine,
  Reply,
  Search,
  Send,
  Sparkles,
  Tag,
  Trash2,
  Type,
  Upload,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { ToolActivity } from '../types';
import { describeTool, formatDuration } from '../utils';

function ToolIcon({ name }: { name: string }) {
  const common = { size: 15, strokeWidth: 2 };
  switch (name) {
    case 'browser_search':
      return <Search {...common} />;
    case 'browser_navigate':
      return <Globe {...common} />;
    case 'browser_observe':
      return <Eye {...common} />;
    case 'browser_read_page':
      return <BookOpen {...common} />;
    case 'browser_click':
      return <MousePointerClick {...common} />;
    case 'browser_type':
      return <Type {...common} />;
    case 'browser_press':
      return <Keyboard {...common} />;
    case 'browser_scroll':
      return <ArrowDown {...common} />;
    case 'browser_tabs':
      return <Layers {...common} />;
    case 'browser_screenshot':
      return <Camera {...common} />;
    case 'browser_upload':
      return <Upload {...common} />;
    case 'browser_list_downloads':
      return <Download {...common} />;
    case 'browser_console':
      return <SquareTerminal {...common} />;
    case 'browser_network':
      return <ActivityPulse {...common} />;
    case 'browser_find':
      return <Search {...common} />;
    case 'computer_status':
      return <Cpu {...common} />;
    case 'gmail_send_message':
    case 'gmail_send_draft':
      return <Send {...common} />;
    case 'gmail_reply':
      return <Reply {...common} />;
    case 'gmail_archive':
      return <Archive {...common} />;
    case 'gmail_trash':
      return <Trash2 {...common} />;
    case 'gmail_create_draft':
      return <PenLine {...common} />;
    case 'gmail_list_labels':
      return <Tag {...common} />;
    case 'gmail_read_message':
    case 'gmail_list_messages':
    case 'gmail_list_drafts':
      return <FileText {...common} />;
    case 'file_read':
    case 'file_search':
      return <Search {...common} />;
    case 'file_list':
      return <Folder {...common} />;
    case 'file_write':
      return <FilePlus {...common} />;
    case 'file_edit':
      return <FilePen {...common} />;
    case 'file_move':
      return <MoveRight {...common} />;
    case 'file_make_dir':
      return <FolderPlus {...common} />;
    case 'terminal_run':
      return <SquareTerminal {...common} />;
    case 'sandbox_preview':
      return <ExternalLink {...common} />;
    case 'generate_image':
      return <Sparkles {...common} />;
    case 'youtube_transcript':
      return <Film {...common} />;
    case 'get_current_time':
      return <Clock {...common} />;
    default:
      if (name.startsWith('gmail_')) return <Mail {...common} />;
      if (name.startsWith('browser_')) return <Globe {...common} />;
      if (name.startsWith('file_')) return <FileCode2 {...common} />;
      return <Wrench {...common} />;
  }
}

function downloadName(label: string | undefined, mime: string, index: number): string {
  const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg';
  if (label && /\.[a-z0-9]{2,5}$/i.test(label)) return label;
  const base = (label || `image-${index + 1}`).replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase();
  return `${base || 'image'}.${ext}`;
}

export function ToolActivityCard({ tool }: { tool: ToolActivity }) {
  const [expanded, setExpanded] = useState(false);
  const running = tool.status === 'running';
  const failed = tool.status === 'error';
  const title = running ? describeTool(tool.name, tool.args) : tool.summary || describeTool(tool.name, tool.args);
  const hasDetails = Object.keys(tool.args || {}).length > 0 || Boolean(tool.detail);
  const images = tool.images || [];

  return (
    <div className={`tool-card ${tool.status}`}>
      <button
        type="button"
        className="tool-head"
        onClick={() => hasDetails && setExpanded((value) => !value)}
        aria-expanded={expanded}
        disabled={!hasDetails}
        title={hasDetails ? 'Show tool details' : undefined}
      >
        <span className="tool-icon">
          <ToolIcon name={tool.name} />
        </span>
        <span className="tool-title">{title}</span>
        {!running && typeof tool.durationMs === 'number' && (
          <span className="tool-time">{formatDuration(tool.durationMs)}</span>
        )}
        <span className="tool-state" aria-hidden="true">
          {running ? <Loader2 size={14} className="spin" /> : failed ? <XCircle size={15} /> : <Check size={15} />}
        </span>
        {hasDetails && <ChevronDown size={14} className={`tool-chevron ${expanded ? 'is-open' : ''}`} />}
      </button>
      {images.length > 0 && (
        <div className={`tool-images ${images.length === 1 ? 'single' : ''}`}>
          {images.map((image, index) => {
            const src = `data:${image.mime};base64,${image.data}`;
            return (
              <div className="tool-image" key={index}>
                <img src={src} alt={image.label || 'Image from the AI operator'} loading="lazy" />
                <a className="tool-image-save" href={src} download={downloadName(image.label, image.mime, index)}>
                  <Download size={13} /> Save
                </a>
              </div>
            );
          })}
        </div>
      )}
      {expanded && hasDetails && (
        <div className="tool-body">
          <div className="tool-body-label">
            <code>{tool.name}</code>
          </div>
          {Object.keys(tool.args || {}).length > 0 && (
            <pre className="tool-args">{JSON.stringify(tool.args, null, 2)}</pre>
          )}
          {tool.detail && (
            <>
              <div className="tool-body-label secondary">Result preview</div>
              <pre className="tool-detail">{tool.detail}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}
