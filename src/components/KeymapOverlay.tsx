import { Plus, RotateCcw, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { formatBindingLabel } from '../input/hidKeymap';
import type { KeymapProfile } from '../types';

interface KeymapOverlayProps {
  videoWidth: number;
  videoHeight: number;
  profile: KeymapProfile;
  allProfiles: Record<KeymapProfile['id'], KeymapProfile>;
  editing: boolean;
  sensitivity: number;
  onChangeSensitivity: (val: number) => void;
  onSelectProfile: (id: KeymapProfile['id']) => void;
  onUpdateProfile: (next: KeymapProfile) => void;
  onResetProfile: () => void;
  onCloseEditor: () => void;
}

type DragTarget =
  | { kind: 'joystick' }
  | { kind: 'lookZone' }
  | { kind: 'button'; id: string };

export function KeymapOverlay({
  videoWidth,
  videoHeight,
  profile,
  allProfiles,
  editing,
  sensitivity,
  onChangeSensitivity,
  onSelectProfile,
  onUpdateProfile,
  onResetProfile,
  onCloseEditor,
}: KeymapOverlayProps) {
  const layerRef = useRef<HTMLDivElement | null>(null);
  const [dragTarget, setDragTarget] = useState<DragTarget | null>(null);
  const [waitingKeyBind, setWaitingKeyBind] = useState(false);

  useEffect(() => {
    setWaitingKeyBind(false);
    setDragTarget(null);
  }, [editing, profile.id]);

  // Capture next key press when user clicks "+ Tuş ekle"
  useEffect(() => {
    if (!editing || !waitingKeyBind) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.code === 'Escape') {
        setWaitingKeyBind(false);
        return;
      }
      if (e.repeat || !e.code || /^(Key[WASD]|Arrow(Up|Down|Left|Right)|Alt(Left|Right)|F8|F9|F11)$/.test(e.code)
          || profile.buttons.some((button) => button.code === e.code)) return;
      const label = formatBindingLabel(e.code);
      const id = `btn-${Date.now()}`;
      onUpdateProfile({
        ...profile,
        buttons: [
          ...profile.buttons,
          { id, code: e.code, label, x: 0.5, y: 0.5 },
        ],
      });
      setWaitingKeyBind(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [editing, waitingKeyBind, profile, onUpdateProfile]);

  useEffect(() => {
    if (!dragTarget || !editing) return;
    const onMove = (e: MouseEvent) => {
      const el = layerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const nx = Math.max(0.04, Math.min(0.96, (e.clientX - rect.left) / rect.width));
      const ny = Math.max(0.06, Math.min(0.94, (e.clientY - rect.top) / rect.height));

      if (dragTarget.kind === 'joystick') {
        onUpdateProfile({ ...profile, joystick: { ...profile.joystick, x: nx, y: ny } });
      } else if (dragTarget.kind === 'lookZone' && profile.lookZone) {
        onUpdateProfile({ ...profile, lookZone: { ...profile.lookZone, x: nx, y: ny } });
      } else if (dragTarget.kind === 'button') {
        onUpdateProfile({
          ...profile,
          buttons: profile.buttons.map((b) =>
            b.id === dragTarget.id ? { ...b, x: nx, y: ny } : b,
          ),
        });
      }
    };
    const onUp = () => setDragTarget(null);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onUp);
    };
  }, [dragTarget, editing, profile, onUpdateProfile]);

  const removeButton = (id: string) => {
    onUpdateProfile({
      ...profile,
      buttons: profile.buttons.filter((b) => b.id !== id),
    });
  };

  return (
    <div
      className={`keymap-overlay ${editing ? 'editing' : 'hud'}`}
      onMouseDown={(e) => {
        if (editing) e.stopPropagation();
      }}
    >
      {/* Match the canvas object-fit: contain rectangle, excluding letterbox bars. */}
      <div
        ref={layerRef}
        className="km-video"
        style={{
          width: `min(100%, ${100 * videoWidth / videoHeight}cqh)`,
          height: `min(100%, ${100 * videoHeight / videoWidth}cqw)`,
        }}
      >
        {/* WASD virtual joystick */}
        <div
          className="km-joystick"
          style={{
            left: `${profile.joystick.x * 100}%`,
            top: `${profile.joystick.y * 100}%`,
            width: `${profile.joystick.radius * 200}cqmin`,
            height: `${profile.joystick.radius * 200}cqmin`,
          }}
          onMouseDown={(e) => {
            if (!editing) return;
            e.preventDefault();
            e.stopPropagation();
            setDragTarget({ kind: 'joystick' });
          }}
        >
          <span>WASD</span>
        </div>

        {/* Mouse look camera zone */}
        {profile.lookZone && (
          <div
            className="km-lookzone"
            style={{
              left: `${profile.lookZone.x * 100}%`,
              top: `${profile.lookZone.y * 100}%`,
            }}
            onMouseDown={(e) => {
              if (!editing) return;
              e.preventDefault();
              e.stopPropagation();
              setDragTarget({ kind: 'lookZone' });
            }}
          >
            <span>Kamera (Fare)</span>
          </div>
        )}

        {/* Bound action buttons */}
        {profile.buttons.map((btn) => (
          <div
            key={btn.id}
            className="km-btn"
            style={{ left: `${btn.x * 100}%`, top: `${btn.y * 100}%` }}
            onMouseDown={(e) => {
              if (!editing) return;
              e.preventDefault();
              e.stopPropagation();
              setDragTarget({ kind: 'button', id: btn.id });
            }}
          >
            <strong>{formatBindingLabel(btn.code)}</strong>
            {editing && (
              <button
                className="km-del"
                title="Tuşu sil"
                onMouseDown={(e) => {
                  e.stopPropagation();
                  removeButton(btn.id);
                }}
              >
                <Trash2 size={10} />
              </button>
            )}
          </div>
        ))}

      </div>

      {/* Bottom floating editor bar when F9 is active */}
      {editing && (
        <div className="km-editor-bar" onMouseDown={(e) => e.stopPropagation()}>
          <div className="km-profiles">
            {(['fps', 'moba', 'custom'] as const).map((pid) => (
              <button
                key={pid}
                className={profile.id === pid ? 'active' : ''}
                onClick={() => onSelectProfile(pid)}
              >
                {allProfiles[pid].name}
              </button>
            ))}
          </div>

          <div className="km-sep" />

          <label className="km-sens">
            <span>Hassasiyet {sensitivity.toFixed(1)}x</span>
            <input
              type="range"
              min="0.2"
              max="3"
              step="0.1"
              value={sensitivity}
              onChange={(e) => onChangeSensitivity(Number.parseFloat(e.target.value))}
            />
          </label>

          <div className="km-sep" />

          <button
            className={`km-bar-btn ${waitingKeyBind ? 'active' : ''}`}
            onClick={() => setWaitingKeyBind((v) => !v)}
          >
            <Plus size={13} />
            {waitingKeyBind ? 'Bir tuşa basın...' : 'Tuş ekle'}
          </button>

          <button className="km-bar-btn" onClick={onResetProfile} title="Profili sıfırla">
            <RotateCcw size={13} />
            Sıfırla
          </button>

          <button className="km-bar-btn primary" onClick={onCloseEditor}>
            <X size={13} />
            Bitti (F9)
          </button>
        </div>
      )}
    </div>
  );
}
