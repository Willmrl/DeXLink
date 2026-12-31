import { ArrowUp, Download, File as FileIcon, Folder, RefreshCw, Upload, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RemoteFileEntry } from '../types';
import { dexlinkApi } from '../api/bridge';

interface FileDrawerProps {
  open: boolean;
  serial: string;
  onClose: () => void;
  onToast: (msg: string) => void;
}

const QUICK_DIRS = [
  { label: 'İndirilenler', path: '/sdcard/Download' },
  { label: 'Kamera', path: '/sdcard/DCIM/Camera' },
  { label: 'Belgeler', path: '/sdcard/Documents' },
];

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function FileDrawer({ open, serial, onClose, onToast }: FileDrawerProps) {
  const [currentPath, setCurrentPath] = useState('/sdcard/Download');
  const [entries, setEntries] = useState<RemoteFileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const request = useRef(0);
  const pathRef = useRef(currentPath);
  const loadDir = useCallback(
    async (targetPath: string) => {
      const id = ++request.current;
      setLoading(true);
      setError(null);
      try {
        const list = await dexlinkApi.listFiles(serial, targetPath);
        if (request.current !== id) return;
        pathRef.current = targetPath;
        setEntries(list);
        setCurrentPath(targetPath);
      } catch (err) {
        if (request.current === id) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (request.current === id) setLoading(false);
      }
    },
    [serial],
  );

  useEffect(() => {
    if (open) {
      void loadDir(pathRef.current);
    }
    return () => { request.current++; };
  }, [open, loadDir]);

  if (!open) return null;

  const goUp = () => {
    if (currentPath === '/sdcard') return;
    const parts = currentPath.split('/').filter(Boolean);
    parts.pop();
    const parent = parts.length === 0 ? '/sdcard' : `/${parts.join('/')}`;
    void loadDir(parent.startsWith('/sdcard') ? parent : '/sdcard');
  };

  const handleUpload = async () => {
    try {
      const id = request.current;
      const pushed = await dexlinkApi.pickAndPushFiles(serial, currentPath);
      if (pushed.length > 0) {
        onToast(`${pushed.length} dosya gönderildi`);
        if (request.current === id) await loadDir(currentPath);
      }
    } catch (err) {
      onToast(`Gönderme hatası: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDownload = async (entry: RemoteFileEntry) => {
    try {
      const saved = await dexlinkApi.pullFile(serial, entry.path, entry.name);
      if (saved) onToast(`İndirildi: ${entry.name}`);
    } catch (err) {
      onToast(`İndirme hatası: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <aside className="file-drawer" onMouseDown={(e) => e.stopPropagation()}>
      <div className="drawer-header">
        <div>
          <h3>Dosya Gezgini</h3>
          <span className="drawer-path" title={currentPath}>
            {currentPath}
          </span>
        </div>
        <button className="icon-btn" onClick={onClose} title="Kapat">
          <X size={18} />
        </button>
      </div>

      <div className="drawer-quick-dirs">
        {QUICK_DIRS.map((dir) => (
          <button
            key={dir.path}
            className={`chip-btn ${currentPath === dir.path ? 'active' : ''}`}
            onClick={() => void loadDir(dir.path)}
          >
            {dir.label}
          </button>
        ))}
      </div>

      <div className="drawer-actions">
        <button className="ghost-btn" onClick={goUp} disabled={currentPath === '/sdcard'}>
          <ArrowUp size={15} />
          Üst Klasör
        </button>
        <button className="ghost-btn" onClick={() => void loadDir(currentPath)}>
          <RefreshCw size={15} className={loading ? 'spin' : ''} />
        </button>
        <button className="primary-btn small" onClick={() => void handleUpload()}>
          <Upload size={15} />
          Gönder
        </button>
      </div>

      <div className="drawer-list">
        {error && <div className="drawer-empty error">{error}</div>}
        {!error && loading && entries.length === 0 && <div className="drawer-empty">Yükleniyor...</div>}
        {!error && !loading && entries.length === 0 && <div className="drawer-empty">Klasör boş</div>}
        {entries.map((entry) => (
          <div
            key={entry.path}
            className="file-row"
            onDoubleClick={() => {
              if (!entry.isDir) void handleDownload(entry);
            }}
          >
            <div
              className="file-row-main"
              onClick={() => {
                if (entry.isDir) void loadDir(entry.path);
              }}
            >
              {entry.isDir ? (
                <Folder size={17} className="file-icon folder" />
              ) : (
                <FileIcon size={17} className="file-icon" />
              )}
              <div className="file-meta">
                <span className="file-name" title={entry.name}>
                  {entry.name}
                </span>
                <span className="file-sub">
                  {entry.isDir ? 'Klasör' : formatSize(entry.size)} · {entry.modified}
                </span>
              </div>
            </div>
            {!entry.isDir && (
              <button
                className="icon-btn"
                title="Bilgisayara indir"
                onClick={() => void handleDownload(entry)}
              >
                <Download size={15} />
              </button>
            )}
          </div>
        ))}
      </div>
    </aside>
  );
}
